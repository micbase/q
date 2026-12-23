<template>
  <!-- Message box docked at the bottom of a conversation (paste or drop images onto it) -->
  <div
    ref="rootEl"
    :class="['relative border-t px-4 pt-3 pb-3 flex flex-col gap-2 shrink-0 transition-colors', dragActive ? 'border-blue-400 bg-blue-50' : 'border-gray-200']"
    @dragover.prevent="onDragOver"
    @dragleave="dragActive = false"
    @drop.prevent="onDrop"
  >
    <!-- Drag handle: resizes the text box -->
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize input"
      tabindex="0"
      title="Drag to resize, double-click to reset"
      class="group absolute inset-x-0 -top-1.5 h-4 flex items-center justify-center cursor-row-resize touch-none select-none focus:outline-none"
      @pointerdown="onResizeStart"
      @pointermove="onResizeMove"
      @pointerup="onResizeEnd"
      @pointercancel="onResizeEnd"
      @dblclick="resetHeight"
      @keydown.up.prevent="nudge(24)"
      @keydown.down.prevent="nudge(-24)"
    >
      <div
        class="h-1 w-10 rounded-full transition-colors group-hover:bg-blue-400 group-focus-visible:bg-blue-400"
        :class="resizing ? 'bg-blue-500' : 'bg-gray-300'"
      ></div>
    </div>

    <p v-if="error" class="text-red-600 text-sm break-words">{{ error }}</p>

    <!-- Options (model, effort, ...) -->
    <slot />

    <!-- Pending image attachments -->
    <div v-if="images.length || preparing" class="flex flex-wrap gap-2 max-h-40 overflow-y-auto pt-1.5 -mt-1.5">
      <div v-for="(img, i) in images" :key="img.previewUrl" class="relative">
        <img :src="img.previewUrl" :alt="img.name ?? 'image'" :title="img.name" class="h-16 w-16 object-cover rounded-lg border border-gray-200" />
        <button
          type="button"
          @click="removeImage(i)"
          :disabled="disabled"
          title="Remove image"
          class="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-gray-700 text-white text-xs leading-none flex items-center justify-center hover:bg-gray-900"
        >×</button>
      </div>
      <div v-if="preparing" class="h-16 w-16 rounded-lg border border-dashed border-gray-300 flex items-center justify-center text-xs text-gray-400 animate-pulse">…</div>
    </div>

    <div class="flex gap-2">
      <input
        ref="fileInputEl"
        type="file"
        accept="image/*"
        multiple
        class="hidden"
        @change="onFileInput"
      />
      <textarea
        ref="textareaEl"
        v-model="text"
        @paste="onPaste"
        :placeholder="placeholder"
        :disabled="disabled"
        @keydown.enter.meta.prevent="submit"
        @keydown.enter.ctrl.prevent="submit"
        :rows="rows"
        :style="{ height: height === null ? undefined : `${height}px`, minHeight: `${MIN_HEIGHT}px`, maxHeight: `${MAX_VIEWPORT_FRACTION * 100}vh` }"
        class="flex-1 min-w-0 border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 disabled:bg-gray-50 resize-none"
      ></textarea>
      <!-- Attach + submit split the text box's height -->
      <div class="flex flex-col gap-1.5 shrink-0">
        <button
          type="button"
          @click="fileInputEl?.click()"
          :disabled="disabled || images.length >= MAX_ATTACHMENTS"
          title="Attach images (you can also paste or drop them)"
          class="flex-1 min-h-0 flex items-center justify-center border border-gray-300 text-gray-500 rounded-lg hover:bg-gray-50 hover:text-gray-800 disabled:opacity-50"
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="w-5 h-5">
            <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </button>
        <button
          type="button"
          @click="submit"
          :disabled="!canSubmit"
          class="flex-1 min-h-0 flex items-center justify-center border border-transparent bg-blue-600 text-white px-4 rounded-lg text-base font-medium hover:bg-blue-700 disabled:opacity-50"
        >{{ submitLabel }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { prepareImage, imageFilesFrom, MAX_ATTACHMENTS, type PendingImage } from '../images'
import type { AttachmentInput } from '../../../shared/types'

const props = withDefaults(defineProps<{
  submitLabel: string
  heightKey: string        // localStorage key remembering the dragged height
  placeholder?: string
  disabled?: boolean
  incomplete?: boolean     // other required options are missing, so submitting isn't possible yet
  rows?: number
}>(), { placeholder: '', rows: 2 })

const text = defineModel<string>({ required: true })
const error = defineModel<string>('error', { default: '' })
const emit = defineEmits<{ submit: [attachments: AttachmentInput[]]; resize: [] }>()

// ─── Images ──────────────────────────────────────────────────────────────────

const images = ref<PendingImage[]>([])
const preparing = ref(0)
const dragActive = ref(false)
const fileInputEl = ref<HTMLInputElement | null>(null)

const canSubmit = computed(() =>
  !props.disabled && !props.incomplete && preparing.value === 0 && (!!text.value.trim() || images.value.length > 0)
)

function submit() {
  if (!canSubmit.value) return
  emit('submit', images.value.map(({ media_type, data, name }) => ({ media_type, data, name })))
}

async function addImages(files: File[]) {
  if (!files.length) return
  error.value = ''
  const room = MAX_ATTACHMENTS - images.value.length - preparing.value
  if (files.length > room) {
    error.value = `At most ${MAX_ATTACHMENTS} images per message`
    files = files.slice(0, Math.max(0, room))
  }
  await Promise.all(files.map(async (f) => {
    preparing.value++
    try {
      images.value.push(await prepareImage(f))
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to attach image'
    } finally {
      preparing.value--
    }
  }))
}

function removeImage(i: number) {
  const [img] = images.value.splice(i, 1)
  if (img) URL.revokeObjectURL(img.previewUrl)
}

function clearImages() {
  for (const img of images.value) URL.revokeObjectURL(img.previewUrl)
  images.value = []
}

function onPaste(e: ClipboardEvent) {
  if (props.disabled) return
  const files = imageFilesFrom(e.clipboardData)
  if (!files.length) return // plain text paste — let the textarea handle it
  e.preventDefault()
  void addImages(files)
}

function onDragOver(e: DragEvent) {
  if (props.disabled) return
  if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) dragActive.value = true
}

function onDrop(e: DragEvent) {
  dragActive.value = false
  if (props.disabled) return
  void addImages(imageFilesFrom(e.dataTransfer))
}

function onFileInput(e: Event) {
  const input = e.target as HTMLInputElement
  void addImages(Array.from(input.files ?? []))
  input.value = '' // allow re-selecting the same file
}

// ─── Resizing ────────────────────────────────────────────────────────────────

const MIN_HEIGHT = 66 // two rows; also leaves room for the stacked buttons
const MAX_VIEWPORT_FRACTION = 0.6

const textareaEl = ref<HTMLTextAreaElement | null>(null)
const height = ref<number | null>(loadHeight()) // null = default size from `rows`
const resizing = ref(false)
let dragFrom = { y: 0, height: 0 }

function loadHeight(): number | null {
  try {
    return Number(localStorage.getItem(props.heightKey)) || null
  } catch {
    return null
  }
}

function saveHeight() {
  try {
    if (height.value === null) localStorage.removeItem(props.heightKey)
    else localStorage.setItem(props.heightKey, String(height.value))
  } catch { /* storage unavailable: the size just isn't remembered */ }
}

function setHeight(px: number | null) {
  height.value = px === null
    ? null
    : Math.round(Math.min(Math.max(px, MIN_HEIGHT), window.innerHeight * MAX_VIEWPORT_FRACTION))

}

function onResizeStart(e: PointerEvent) {
  if (e.button !== 0 || !textareaEl.value) return
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  dragFrom = { y: e.clientY, height: textareaEl.value.offsetHeight }
  resizing.value = true
}

function onResizeMove(e: PointerEvent) {
  if (resizing.value) setHeight(dragFrom.height + dragFrom.y - e.clientY)
}

function onResizeEnd() {
  if (!resizing.value) return
  resizing.value = false
  saveHeight()
}

function resetHeight() {
  setHeight(null)
  saveHeight()
}

function nudge(delta: number) {
  if (!textareaEl.value) return
  setHeight(textareaEl.value.offsetHeight + delta)
  saveHeight()
}

// Dragging, adding images, etc. all change how much room is left for the conversation above
const rootEl = ref<HTMLElement | null>(null)
const observer = new ResizeObserver(() => emit('resize'))
onMounted(() => { if (rootEl.value) observer.observe(rootEl.value) })

onUnmounted(() => {
  observer.disconnect()
  clearImages()
})

// For focusing without a tap: skipped on touch screens, where the on-screen keyboard would cover the conversation
function autoFocus() {
  if (!window.matchMedia('(pointer: coarse)').matches) textareaEl.value?.focus()
}

defineExpose({ clearImages, autoFocus })
</script>
