# Q

Async task queue for Claude Code. A worker daemon drains the queue when Claude quota is available, running Claude Code CLI sessions per ticket via isolated project containers, streaming output to the browser in real time via SSE.

## Architecture

Four logical pieces running in one Node.js process (q):

- **Fastify** — REST API, SSE streaming, serves built Vue UI as static files
- **Scheduler** — polls PostgreSQL every `POLL_INTERVAL_MS`, runs up to `MAX_CONCURRENT_TICKETS` in parallel
- **Provisioner** — creates/stops Docker per-ticket containers on demand via dockerode
- **SSE Broker** — in-memory fan-out from worker to open browser connections

Each ticket gets an ephemeral **container** — a `node:24-slim` image with the `claude` CLI installed, running `sleep infinity`. q invokes the CLI directly via `dockerode.exec()` and parses its streaming JSON stdout. No sidecar HTTP server, no SDK dependency in q itself.

## Tech Stack

- **Runtime**: Node.js 24 LTS, TypeScript (compiled to CommonJS)
- **Claude**: `claude` CLI — invoked inside project containers via `docker exec`
- **Database**: PostgreSQL (external, configured via env vars)
- **HTTP**: Fastify 4 + `@fastify/static`
- **Docker**: `dockerode` — q manages project containers via Docker socket
- **Frontend**: Vue 3 + Vite + Tailwind CSS
- **Notifications**: ntfy (HTTP POST)

## Project Structure

```
src/
  main.ts                # Entrypoint
  config.ts              # Env var loading + validation + scrubEnv()
  db/
    connection.ts        # PostgreSQL pool
    queries.ts           # All DB operations
  models/types.ts        # Shared TypeScript types
  broker/broker.ts       # SSE fan-out
  worker/
    scheduler.ts         # Poll loop + dispatch
    provisioner.ts       # Docker container lifecycle (create/stop/idle timeout)
    claude-client.ts     # docker exec CLI invocation (NDJSON streaming)
    session.ts           # buildInitialMessages(), isQuestion(), runDrySession()
    notify.ts            # ntfy notifications
    branch-archive.ts    # save/delete branch on manual archive, restore on unarchive, merge PR + archive
    claude-auth.ts       # UI-driven `claude auth login` in a helper container
  proxy/
    proxy.ts             # Dev container HTTP/WebSocket reverse proxy
  api/
    server.ts            # Fastify setup
    tickets.ts           # Ticket CRUD
    projects.ts          # Project CRUD
    messages.ts          # Thread + reply routes
    stream.ts            # SSE route
    status.ts            # Queue status
    auth.ts              # Claude login routes

Dockerfile               # q image (no SDK — q doesn't call Claude)
Dockerfile.project        # project container (node:24-slim + claude CLI + sleep infinity)

ui/src/
  main.ts                # Vue app + router
  App.vue                # Shell + dry-run banner
  api.ts                 # Typed fetch client
  merges.ts              # Background PR merges: in-progress + failed state
  chime.ts               # Sound when a ticket is done or needs input + mute setting
  views/
    NewTicket.vue         # `/` and `/new`: empty conversation with the new-ticket composer at the bottom
    TicketDetail.vue      # SSE chat view + reply composer
    Auth.vue              # Claude login status + login flow
  components/
    Composer.vue          # Shared bottom input box: text, images, drag-to-resize, options slot
    StatusChip.vue
    PriorityPips.vue
    ProjectTree.vue       # Left sidebar: projects + tickets grouped
```

## Environment Variables

Required (fail fast on missing). DB credentials are **deleted from `process.env` immediately after startup** — project containers never receive them.

```bash
DB_HOST=
DB_NAME=
DB_USER=
DB_PASSWORD=
PROJECTS_DIR=                   # base directory for project working directories
```

Optional:

```bash
DB_PORT=5432
ANTHROPIC_API_KEY=              # required if DRY_RUN=false; passed per-exec to containers
NTFY_URL=                       # ntfy push notification endpoint
API_PORT=3200
POLL_INTERVAL_MS=5000
RETRY_DELAY_MS=60000
MAX_CONCURRENT_TICKETS=2           # how many tickets to run in parallel
CONTAINER_IDLE_TIMEOUT_MS=600000   # stop container after 10 min idle
PROJECT_IMAGE=q-project         # Docker image name for project containers
CONTAINER_USER=dev              # non-root user inside project containers (must match Dockerfile.project build arg)
DRY_RUN=false                   # set true to skip Docker + Claude entirely
PROXY_DOMAIN=                   # dev proxy domain (empty=disabled); e.g. "dev.localhost"
PROXY_PORT=3201                 # port for the dev proxy server
DEV_SERVER_PORT=5173            # port on the container to proxy to (e.g. Vite)
ATTACHMENTS_DIR=${SESSIONS_DIR}/.attachments  # uploaded images; q writes here directly (see Image Attachments)
```

## Commands

```bash
# Backend (q)
npm run build          # compile TypeScript → dist/
npm start              # run compiled output
npm run dev            # tsx watch (hot reload)

# Frontend
cd ui && npm run dev   # Vite dev server (proxies /api → :3200)
cd ui && npm run build # build to ui/dist/ (served by Fastify in prod)
```

## Database

Run `sql/1.sql` once to create tables:

```bash
psql -U postgres -f sql/1.sql
```

Tables: `projects`, `tickets`, `messages`

- `tickets.project_id` references `projects.id`
- `tickets.container_status` tracks the Docker container lifecycle (`stopped` / `starting` / `running`)
- `tickets.dev_server_status` tracks the dev server process (`stopped` / `starting` / `running` / `error`)
- Deleting a project is a soft delete: `projects.status` becomes `deleted`, and its tickets and messages are kept but left out of listings
- Conversation history is derived from `messages` on the fly via `getConversation()`

### Schema changes

**Never modify `sql/1.sql`** — it is the initial bootstrap only. All schema changes must be written as a new numbered migration file (e.g. `sql/2.sql`, `sql/3.sql`) and applied with:

```bash
psql -U postgres -d q -f sql/<N>.sql
```

## Ticket Containers

Each ticket gets its own ephemeral Docker container built from `Dockerfile.project`: `node:24-slim` with the `claude` CLI installed and `sleep infinity` as the entrypoint. Container status is persisted to the `tickets.container_status` column and broadcast via `ContainerStatusChange` SSE events. The provisioner keeps only the Docker container ID and credential age in memory (needed for `docker exec` and token refresh).

q invokes the CLI via `dockerode.exec()`:
```
claude -p --output-format stream-json --dangerously-skip-permissions
```

The prompt is piped via stdin. `ANTHROPIC_API_KEY` is passed per-exec (not baked into the container env).

CLI output is streaming newline-delimited JSON. q maps these events to its internal `StreamEvent` type:

- `assistant` events → extract `text` and `tool_use` blocks
- `result` events → map to `done` (success) or `paused` (if `isQuestion()` matches) or `error`

## Session Management

Containers are stateless. Conversation history is derived from the `messages` table — no separate session state.

- **First run**: `buildInitialMessages(ticket)` returns `[{ role: 'user', content: systemPrompt + description }]`, inserts initial prompt into `messages`
- **Each run**: `getConversation(ticketId)` rolls up `messages` rows into `ConversationMsg[]`, flatten to prompt string, pipe to CLI
- All events (text, tool_use, done, paused, etc.) are persisted to `messages` during streaming

## Pause / Resume Flow

1. CLI result text triggers `isQuestion()` heuristic → q emits `paused` event
2. Paused event is persisted to `messages` table
3. User posts reply via `POST /api/tickets/:id/reply`
4. User reply is inserted into `messages`, ticket re-queued
5. Scheduler picks up ticket, derives conversation from `messages`, pipes to CLI

## Image Attachments

- The new-ticket and reply boxes (`Composer.vue`) accept images via the 📎 button, paste (Ctrl/Cmd+V), or drag-and-drop. `ui/src/images.ts` downscales/re-encodes as JPEG if an image is over 2000px on its long side, over 3.5 MB, or in a type Claude can't read (e.g. HEIC).
- `POST /api/tickets` and `POST /api/tickets/:id/reply` take `attachments: [{ media_type, data (base64), name? }]` (png/jpeg/gif/webp, max 10, ≤3.75 MB decoded each, which is the API's 5 MB base64 limit). `description`/`content` may be empty if images are attached.
- **Storage is on disk**, not in the DB: `${ATTACHMENTS_DIR}/<ticketId>/<id>.<ext>` (`src/worker/attachments.ts`). Files are written via temp file + rename inside the create/reply transaction and deleted if it fails. `messages.attachments` (JSONB) holds only metadata (`{id, file, media_type, name, size}`). `GET /api/tickets/:id/attachments/:file` serves the bytes; `file` must match `<21 [a-z0-9]>.<png|jpg|gif|webp>`, so paths can't escape the ticket dir.
- Unlike `PROJECTS_DIR`/`SESSIONS_DIR` (only used as Docker bind sources), q reads and writes `ATTACHMENTS_DIR` itself. If q runs in Docker, bind-mount it at the **same path** inside q as on the host (`-v /host/q/attachments:/host/q/attachments`). At startup `initAttachments()` disables uploads (503 with the reason; warning in logs) if the dir isn't writable, or if q is in a container and the dir resolves to the container's own filesystem (no bind mount, per `/proc/self/mountinfo`). In that case files would be invisible to ticket containers. It can't detect a mount at the same path that points at a *different* host dir.
- Each ticket container bind-mounts its dir read-only at `/attachments`. q creates the dir before creating the container, and later uploads appear through the mount.
- When the turn's user message has images (the ticket's first message on a new session, the last one on resume), `callClaude` adds `--input-format stream-json` and writes one user message to stdin: image blocks, then the text plus a note listing the `/attachments/...` paths, so Claude can both see the images and copy them into the repo. Turns without images still pipe plain text.
- Files are kept when a ticket is (soft-)deleted. Dry run ignores attachments.

## Model Selection

- `tickets.model` — requested model (alias like `opus`/`sonnet`/`haiku` or a full model ID; NULL = CLI default). Set on create, via `PATCH /api/tickets/:id` (any non-running status), or via `model` in the `POST /api/tickets/:id/reply` body. Passed as `claude --model` on the next run (works with `--resume`).
- `tickets.effort` — requested effort level (`low`/`medium`/`high`/`xhigh`/`max`; NULL = CLI default). Set the same ways as `model` (`effort` in the request body) and passed as `claude --effort`.
- UI model picker offers family aliases (always latest), pinned model IDs (`ui/src/models.ts`), and a free-text custom model ID.
- `tickets.current_model` — model the CLI actually resolved, read from the stream-json `system`/`init` event each run and broadcast as a `TicketModelChange` SSE event. Shown in the ticket header.

## Claude Authentication

All ticket containers bind-mount one shared OAuth credentials file, `${SESSIONS_DIR}/.credentials.json`, at `~/.claude/.credentials.json`. Log in from the UI (**Auth** page, `/auth`) instead of shelling into a container:

1. `POST /api/auth/login` starts a helper container (project image, `SESSIONS_DIR` mounted at `/q-sessions`) and runs `claude auth login` in it. The CLI works without a TTY: q reads the OAuth URL from its stdout and returns it.
2. The user opens the URL, authorizes, and pastes the code shown into the UI → `POST /api/auth/login/code`. q writes the code to the CLI's stdin.
3. If the CLI wrote `~/.claude/.credentials.json`, q copies it over the shared file with `cat >`. That keeps the inode, so running containers' file bind mounts pick up the change. The helper container is then removed.

`GET /api/auth/status` reads the shared file through a helper container and returns only metadata (subscription type, expiry). Tokens never leave the container. `DELETE /api/auth/login` cancels a pending login, and logins time out after 10 minutes.

## Dry Run Mode

Set `DRY_RUN=true` to test the full pipeline without Docker or Claude.

- Provisioner is skipped entirely — no containers created
- Scheduler calls `runDrySession()` directly (same event types)
- P1/P2 tickets simulate a pause/resume question
- UI shows an orange "DRY RUN MODE" banner

## Dev Container HTTP Proxy

Set `PROXY_DOMAIN` to enable reverse-proxying into dev servers running inside ticket containers.

- Host pattern: `<project_name>-<ticket_id>.<PROXY_DOMAIN>` (e.g. `myapp-abc123.dev.localhost`); ticket IDs contain only `[a-z0-9]` (no dashes), so the last `-` in the subdomain separates project name from ticket ID
- HTTP requests and WebSocket upgrades are forwarded to `containerIp:DEV_SERVER_PORT`
- Runs on `PROXY_PORT` (default 3201), separate from the API server
- Container IP is resolved via `getContainerIp()` with a 30s TTL cache
- Returns 404 (bad host / ticket not found), 503 (container not running), 502 (upstream error)

## Key Decisions

- **Parallel execution** — up to `MAX_CONCURRENT_TICKETS` (default 2) run simultaneously, each in its own container
- **SSE over WebSocket** — simpler, auto-reconnects on mobile, no upgrade handshake
- **Git branch per ticket** — Claude works in `q/{ticket_id}`, pushes on done. When the merge watcher auto-archives a ticket (PR merged) it deletes the remote branch, but only if its tip still equals the merged PR head. Manual archive (`POST /api/tickets/:id/archive`) closes the PR and deletes the branch after saving its tip to the hidden ref `refs/q-archive/{ticket_id}`; unarchive recreates the branch from that ref, drops the ref and reopens the closed PR (`src/worker/branch-archive.ts`). The **Merge PR** button (`POST /api/tickets/:id/merge`, ticket must be done/paused/failed) merges the PR via the GitHub App (squash, or whichever method the repo allows), archives the ticket and deletes the merged branch; if GitHub refuses, its message is shown and the ticket is left as is. The UI merges in the background: state lives in `ui/src/merges.ts`, so the user can switch tickets meanwhile, and failures show as a banner in `App.vue`
- **PostgreSQL external** — no compose file; `DB_HOST` etc. point at wherever PostgreSQL runs
- **q invokes claude CLI via docker exec** — no SDK dependency in q; CLI runs inside project containers
- **Containers are stateless** — full conversation history flattened and piped each run; no ~/.claude/ persistence needed
- **Per-ticket containers** — each ticket gets its own container with isolated claude session mount (`/.claude-sessions/{ticketId}`); idle timeout auto-removes them
- **Container status in DB** — `tickets.container_status` is the source of truth; provisioner keeps only docker ID + credential age in memory
- **API key passed per-exec** — not baked into container env; more secure
- **Env wiped at startup** — `scrubEnv()` clears all of `process.env`; config object already holds everything needed
