<script setup lang="ts">
const props = withDefaults(defineProps<{
  open: boolean
  title: string
  description?: string
}>(), { description: '' })

const emit = defineEmits<{ close: [] }>()

const drawer = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const titleId = 'mm-drawer-title'
const descriptionId = 'mm-drawer-description'
let previouslyFocused: HTMLElement | null = null
let previousBodyOverflow = ''

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

function focusableElements(): HTMLElement[] {
  if (!drawer.value) return []
  return Array.from(drawer.value.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((element) => element.getClientRects().length > 0)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (event.key !== 'Tab') return

  const items = focusableElements()
  if (!items.length) {
    event.preventDefault()
    return
  }

  const first = items[0]!
  const last = items[items.length - 1]!
  const active = document.activeElement as HTMLElement | null

  if (!drawer.value?.contains(active)) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    target.focus()
    return
  }

  if (event.shiftKey && active === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
  }
}

watch(
  () => props.open,
  async (open) => {
    if (!import.meta.client) return

    if (open) {
      previouslyFocused = document.activeElement as HTMLElement | null
      previousBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      document.addEventListener('keydown', onKeydown)
      await nextTick()
      closeButton.value?.focus()
    } else {
      document.removeEventListener('keydown', onKeydown)
      document.body.style.overflow = previousBodyOverflow
      previouslyFocused?.focus()
      previouslyFocused = null
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  if (!import.meta.client) return
  document.removeEventListener('keydown', onKeydown)
  document.body.style.overflow = previousBodyOverflow
})
</script>

<template>
  <Teleport v-if="open" to="body">
    <div class="mm-drawer-scrim" aria-hidden="true" @click="emit('close')" />
    <aside
      ref="drawer"
      class="mm-drawer"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      :aria-describedby="description ? descriptionId : undefined"
    >
      <header class="mm-drawer__header">
        <div>
          <p class="mm-drawer__eyebrow">Dispatch request</p>
          <h2 :id="titleId">{{ title }}</h2>
          <p v-if="description" :id="descriptionId" class="mm-drawer__description">
            {{ description }}
          </p>
        </div>
        <button
          ref="closeButton"
          class="mm-btn mm-btn--secondary mm-drawer__close"
          type="button"
          aria-label="Close request details"
          @click="emit('close')"
        >
          Close
        </button>
      </header>
      <div class="mm-drawer__body"><slot /></div>
    </aside>
  </Teleport>
</template>
