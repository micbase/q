import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg'
import { config } from '../config'

export interface DB {
  query<T extends QueryResultRow = any>(text: string, params?: unknown[]): Promise<QueryResult<T>>
}

let pool: Pool | null = null

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.user,
      password: config.db.password,
      max: 10,
      // Without this, a connect to a host that isn't answering yet (e.g. the
      // postgres container still starting at boot) can hang forever.
      connectionTimeoutMillis: 10_000,
    })
    pool.on('error', (err) => {
      console.error('[db] Unexpected pool error:', err.message)
    })
  }
  return pool
}

/** Default DB handle — uses the pool (auto-checkout per query). */
export const db: DB = { query: (...args) => getPool().query(...args) }

export async function withTransaction<T>(fn: (tx: DB) => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

/**
 * Wait for the database to accept connections. At boot q often starts before
 * PostgreSQL is reachable, so retry with backoff instead of failing (or hanging)
 * on the first attempt. Gives up after `maxWaitMs` so systemd/docker can restart us.
 */
export async function testConnection(maxWaitMs = 5 * 60_000): Promise<void> {
  const deadline = Date.now() + maxWaitMs
  let delay = 1000
  for (let attempt = 1; ; attempt++) {
    try {
      await getPool().query('SELECT 1')
      console.log('[db] Connection OK')
      return
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (Date.now() + delay > deadline) {
        throw new Error(`Database not reachable after ${attempt} attempts: ${msg}`)
      }
      console.warn(`[db] Connection attempt ${attempt} failed (${msg}); retrying in ${delay / 1000}s`)
      await new Promise(r => setTimeout(r, delay))
      delay = Math.min(delay * 2, 15_000)
    }
  }
}
