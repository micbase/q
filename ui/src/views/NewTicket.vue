<template>
  <div class="flex flex-col h-full">
    <!-- Empty conversation -->
    <div class="flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center text-center px-5 py-4">
      <h1 class="text-xl font-semibold text-gray-700">New ticket</h1>
      <p class="text-base text-gray-400 mt-1">Describe the task below, or select an existing ticket.</p>
      <p v-if="projectsLoaded && !projects.length" class="text-base text-gray-500 mt-3">
        No projects yet —
        <RouterLink to="/projects" class="text-blue-600 hover:underline">create one</RouterLink>.
      </p>
    </div>

    <Composer
      ref="composerEl"
      v-model="form.description"
      v-model:error="error"
      :disabled="submitting"
      :incomplete="!form.title.trim() || !form.project_id"
      :rows="4"
      placeholder="Describe the task in detail. Include relevant file paths, error messages, expected behavior..."
      :submit-label="submitting ? 'Creating…' : 'Create'"
      height-key="q:new-ticket-height"
      @submit="submit"
    >
      <div class="flex flex-wrap items-start gap-2 text-xs">
        <select v-model="form.project_id" :disabled="submitting" title="Project" aria-label="Project" :class="[COMPACT_SELECT, 'max-w-48']">
          <option value="" disabled>Select a project…</option>
          <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
        <select v-model="form.priority" :disabled="submitting" title="Priority" aria-label="Priority" :class="COMPACT_SELECT">
          <option v-for="p in PRIORITIES" :key="p.value" :value="p.value">P{{ p.value }} · {{ p.label }}</option>
        </select>
        <ModelPicker v-model="form.model" :disabled="submitting" title="Model" :select-class="COMPACT_SELECT" />
        <select v-model="form.effort" :disabled="submitting" title="Effort" aria-label="Effort" :class="COMPACT_SELECT">
          <option v-for="e in EFFORT_OPTIONS" :key="e.value" :value="e.value">{{ e.label }}</option>
        </select>
      </div>
      <input
        ref="titleEl"
        v-model="form.title"
        type="text"
        :disabled="submitting"
        placeholder="Title (required)"
        aria-label="Title"
        class="w-full border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50"
      />
    </Composer>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onActivated, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api, errorMessage } from '../api'
import type { AttachmentInput, Project } from '../../../shared/types'
import { EFFORT_OPTIONS, COMPACT_SELECT } from '../models'
import Composer from '../components/Composer.vue'
import ModelPicker from '../components/ModelPicker.vue'

// App.vue keeps this view alive by name so a draft survives visiting other pages
defineOptions({ name: 'NewTicket' })

const PRIORITIES = [
  { value: 1, label: 'Critical' },
  { value: 2, label: 'High' },
  { value: 3, label: 'Normal' },
  { value: 4, label: 'Low' },
  { value: 5, label: 'Whenever' },
]

const route = useRoute()
const router = useRouter()

const projects = ref<Project[]>([])
const projectsLoaded = ref(false)
const emptyForm = () => ({ title: '', description: '', project_id: '', priority: 3, model: '', effort: '' })
const form = ref(emptyForm())
const submitting = ref(false)
const error = ref('')
const composerEl = ref<InstanceType<typeof Composer> | null>(null)
const titleEl = ref<HTMLInputElement | null>(null)

async function submit(attachments: AttachmentInput[]) {
  submitting.value = true
  error.value = ''
  try {
    const ticket = await api.createTicket({
      ...form.value,
      title: form.value.title.trim(),
      description: form.value.description.trim(),
      ...(attachments.length && { attachments }),
    })
    // Keep the project selected: the next ticket is usually for the same one
    form.value = { ...emptyForm(), project_id: form.value.project_id }
    composerEl.value?.clearImages()
    // The user may have moved on to another page while images were uploading
    if (route.path === '/' || route.path === '/new') await router.push(`/tickets/${ticket.id}`)
  } catch (err) {
    error.value = errorMessage(err)
  } finally {
    submitting.value = false
  }
}

async function loadProjects() {
  try {
    projects.value = await api.listProjects()
    projectsLoaded.value = true
    if (!projects.value.some(p => p.id === form.value.project_id)) {
      form.value.project_id = projects.value[0]?.id ?? ''
    }
  } catch { /* ignore */ }
}

// "+ New Ticket" goes to /new; start typing right away
function focusTitle() {
  if (route.path === '/new') void nextTick(() => titleEl.value?.focus())
}

onActivated(() => { void loadProjects(); focusTitle() })
watch(() => route.path, focusTitle)
</script>
