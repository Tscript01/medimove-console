<script setup lang="ts">
import { ApiError } from '~/composables/useApi'
import type {
  BookingStatus,
  DispatchContactRecipient,
  DispatchContactTemplate,
  DispatchDetailResponse,
  DispatchRoundInput
} from '~/types/console'
import { errorMessage, isNetworkError, isOutOfScope } from '~/utils/errors'
import { formatEta, formatTimestamp, statusIsTerminal, statusLabel } from '~/utils/display'

definePageMeta({
  middleware: ['auth', 'dispatch-role']
})

const { user } = useAuth()
const { online } = useOnline()
const service = useConsoleService()

const BOOKING_STATUSES: BookingStatus[] = [
  'REQUESTED',
  'OFFERED',
  'ACCEPTED',
  'EN_ROUTE',
  'ARRIVED',
  'PATIENT_ON_BOARD',
  'AT_HOSPITAL',
  'COMPLETED',
  'CANCELLED',
  'FAILED'
]
const ASSIGNABLE_STATUSES: BookingStatus[] = ['REQUESTED', 'OFFERED', 'ACCEPTED', 'EN_ROUTE']
const CONTACT_RECIPIENTS: DispatchContactRecipient[] = ['REQUESTER', 'CREW', 'HOSPITAL']
const CONTACT_TEMPLATES: DispatchContactTemplate[] = [
  'CALLBACK_REQUESTED',
  'ETA_UPDATE',
  'STATUS_UPDATE',
  'GENERAL'
]
const CONTACT_RECIPIENT_LABELS: Record<DispatchContactRecipient, string> = {
  REQUESTER: 'Requester',
  CREW: 'Assigned crew',
  HOSPITAL: 'Hospital'
}
const CONTACT_TEMPLATE_LABELS: Record<DispatchContactTemplate, string> = {
  CALLBACK_REQUESTED: 'Callback requested',
  ETA_UPDATE: 'ETA update',
  STATUS_UPDATE: 'Status update',
  GENERAL: 'General message'
}
const ACTION_FIELD_LABELS: Record<string, string> = {
  candidateLimit: 'Crew to offer',
  ttlSeconds: 'Offer lifetime',
  selectedAssignmentKey: 'Crew and vehicle',
  reason: 'Reason'
}

function operatorNextStep(status: BookingStatus): string {
  switch (status) {
    case 'REQUESTED':
      return 'Send offers'
    case 'OFFERED':
      return 'Await crew or retry'
    case 'ACCEPTED':
    case 'EN_ROUTE':
    case 'PATIENT_ON_BOARD':
      return 'Monitor trip'
    case 'ARRIVED':
      return 'Crew on scene'
    case 'AT_HOSPITAL':
      return 'Closing trip'
    case 'COMPLETED':
    case 'CANCELLED':
    case 'FAILED':
      return 'No action'
    default:
      return 'Review'
  }
}

// --- Queue -------------------------------------------------------------------

const statusFilter = ref<'' | BookingStatus>('')
const activeFilter = ref<'true' | 'false'>('true')
const escalatedFilter = ref<'' | 'true' | 'false'>('')

const queueQuery = computed(() => {
  const query: {
    status?: BookingStatus
    active?: 'true' | 'false'
    escalated?: 'true' | 'false'
  } = { active: activeFilter.value }
  if (statusFilter.value) query.status = statusFilter.value
  if (escalatedFilter.value) query.escalated = escalatedFilter.value
  return query
})

const queueState = useResource(() => service.dispatchQueue(queueQuery.value))
const queueOutOfScope = computed(() => isOutOfScope(queueState.error.value))
const queueOffline = computed(() => !online.value || isNetworkError(queueState.error.value))

/** Even if a response leaked another state's records, do not display them. */
const visibleBookings = computed(() =>
  (queueState.data.value?.bookings ?? []).filter((booking) =>
    !user.value?.stateId || !booking.stateId || booking.stateId === user.value.stateId
  )
)

const rows = computed<Record<string, unknown>[]>(() =>
  visibleBookings.value.map((booking) => ({
    id: booking.id,
    reference: booking.reference,
    status: booking.status,
    emergencyCategory: booking.emergencyCategory,
    pickupAddress: booking.pickupAddress,
    destAddress: booking.destAddress,
    requestedAt: booking.requestedAt,
    nextStep: operatorNextStep(booking.status),
    flagged: booking.isEscalated
  }))
)

const queueView = computed(() => {
  if (queueOffline.value) return 'offline'
  if (queueState.pending.value && !queueState.data.value) return 'loading'
  if (queueOutOfScope.value) return 'empty'
  if (queueState.error.value) return 'error'
  if (!rows.value.length) return 'empty'
  return 'data'
})

function loadQueue(): void {
  if (online.value) void queueState.load()
}

function resetFilters(): void {
  statusFilter.value = ''
  activeFilter.value = 'true'
  escalatedFilter.value = ''
  loadQueue()
}

// --- Detail drawer -----------------------------------------------------------

const selectedId = ref<string | null>(null)
const detailState = useResource<DispatchDetailResponse | null>(async () => {
  const id = selectedId.value
  return id ? await service.dispatchBookingDetail(id) : null
})
const detail = computed(() => detailState.data.value)
const booking = computed(() => detail.value?.booking ?? null)

const candidateState = useResource(async () => {
  const id = selectedId.value
  return id ? await service.dispatchCandidates(id) : null
})
const ambulanceState = useResource(async () => {
  const current = booking.value
  return current ? await service.dispatchAmbulances({ providerId: current.providerId }) : null
})

const detailOutOfScope = computed(() => isOutOfScope(detailState.error.value))
const detailOffline = computed(() => !online.value || isNetworkError(detailState.error.value))

const detailView = computed(() => {
  if (!selectedId.value) return 'closed'
  if (detailOffline.value) return 'offline'
  if (detailState.pending.value && !detail.value) return 'loading'
  if (detailOutOfScope.value) return 'empty'
  if (detailState.error.value) return 'error'
  if (!detail.value || !booking.value) return 'empty'
  return 'data'
})

// --- Actions and form state --------------------------------------------------

type ActionName = 'offers' | 'retry' | 'assign' | 'escalate' | 'contact'

interface AssignmentOption {
  key: string
  crewProfileId: string
  ambulanceId: string
  label: string
  source: string
}

interface PendingAction {
  name: ActionName
  title: string
  message: string
  confirmLabel: string
  successMessage: string
  task: (id: string) => Promise<unknown>
}

const activeAction = ref<ActionName | null>(null)
const pendingAction = ref<PendingAction | null>(null)
const actionError = ref<ApiError | null>(null)
const actionNotice = ref<string | null>(null)
const confirmButton = ref<HTMLButtonElement | null>(null)
let actionTrigger: HTMLElement | null = null

const automation = useDispatchAutomation({
  isManualLocked: (bookingId) =>
    selectedId.value === bookingId || activeAction.value !== null || pendingAction.value !== null,
  onMutated: () => loadQueue()
})
const automationBusy = computed(() => automation.isBusy(selectedId.value))

const candidateLimit = ref('')
const ttlSeconds = ref('')
const assignmentReason = ref('')
const selectedAssignmentKey = ref('')
const escalationReason = ref('')
const contactRecipient = ref<DispatchContactRecipient>('REQUESTER')
const contactTemplate = ref<DispatchContactTemplate>('STATUS_UPDATE')

const bookingStatus = computed(() => booking.value?.status ?? null)
const actionDisabled = computed(() =>
  !online.value
  || activeAction.value !== null
  || pendingAction.value !== null
  || automationBusy.value
)
const canOffer = computed(() => bookingStatus.value === 'REQUESTED' || bookingStatus.value === 'OFFERED')
const canRetry = computed(() => bookingStatus.value === 'OFFERED')
const canAssign = computed(() =>
  bookingStatus.value !== null && ASSIGNABLE_STATUSES.includes(bookingStatus.value)
)
const canEscalate = computed(() =>
  Boolean(booking.value && !booking.value.isEscalated && !statusIsTerminal(booking.value.status))
)
const canContact = computed(() => booking.value !== null)
const assignmentIsReassign = computed(() =>
  bookingStatus.value === 'ACCEPTED' || bookingStatus.value === 'EN_ROUTE'
)

const nextStep = computed(() => {
  switch (bookingStatus.value) {
    case 'REQUESTED':
      return {
        title: 'Send this request to eligible crew',
        detail: 'Start an offer round. The request becomes OFFERED while crew respond.'
      }
    case 'OFFERED':
      return {
        title: 'Waiting for a crew to accept',
        detail: 'Retry with the next eligible crew if offers expire. You can also assign a specific crew.'
      }
    case 'ACCEPTED':
      return {
        title: 'Crew assigned',
        detail: 'Monitor the trip. Reassign only if operations requires a different crew or vehicle.'
      }
    case 'EN_ROUTE':
      return {
        title: 'Crew is heading to pickup',
        detail: 'Monitor the server tracking. Reassignment is still available if needed.'
      }
    case 'ARRIVED':
      return {
        title: 'Crew has arrived',
        detail: 'Trip milestones are updated by the crew app. Dispatcher assignment is complete.'
      }
    case 'PATIENT_ON_BOARD':
      return {
        title: 'Patient is on board',
        detail: 'Monitor the trip to the destination hospital.'
      }
    case 'AT_HOSPITAL':
      return {
        title: 'Patient at hospital',
        detail: 'The trip is nearing completion. No dispatch action is needed.'
      }
    case 'COMPLETED':
      return {
        title: 'Trip completed',
        detail: 'No dispatch action is needed.'
      }
    case 'CANCELLED':
      return {
        title: 'Request cancelled',
        detail: 'No dispatch action is available.'
      }
    case 'FAILED':
      return {
        title: 'Request failed',
        detail: 'No dispatch action is available.'
      }
    default:
      return {
        title: 'Review this request',
        detail: 'Choose the next action from the controls below.'
      }
  }
})

const offerDisabledReason = computed(() => {
  const status = bookingStatus.value
  if (!status) return 'Open a request to start dispatch.'
  if (status === 'REQUESTED' || status === 'OFFERED') return ''
  if (statusIsTerminal(status)) return 'This request is closed. No further offers can be sent.'
  return 'A crew is already assigned. Use reassignment below only if operations requires a change.'
})

const assignDisabledReason = computed(() => {
  const current = booking.value
  if (!current) return ''
  if (statusIsTerminal(current.status)) return 'This request is closed and can no longer be assigned.'
  if (!canAssign.value) return 'This request has reached a stage where reassignment is not available.'
  return ''
})

const assignmentOptions = computed<AssignmentOption[]>(() => {
  const options = new Map<string, AssignmentOption>()

  function add(option: AssignmentOption): void {
    const existing = options.get(option.key)
    if (existing) {
      existing.source = `${existing.source} / ${option.source}`
      return
    }
    options.set(option.key, option)
  }

  for (const candidate of candidateState.data.value?.candidates ?? []) {
    const parts = [candidate.crewProfileId]
    if (candidate.vehicleCategory) parts.push(candidate.vehicleCategory)
    if (candidate.distanceKm !== null) parts.push(serverKm(candidate.distanceKm))
    if (candidate.capabilityMatch) parts.push('capability match')
    add({
      key: `${candidate.crewProfileId}:${candidate.ambulanceId}`,
      crewProfileId: candidate.crewProfileId,
      ambulanceId: candidate.ambulanceId,
      label: parts.join(' · '),
      source: 'Ranked candidate'
    })
  }

  for (const ambulance of ambulanceState.data.value?.ambulances ?? []) {
    if (!ambulance.crew?.crewProfileId) continue
    const parts = [ambulance.crew.crewProfileId, ambulance.registrationNumber]
    if (ambulance.vehicleType) parts.push(ambulance.vehicleType)
    if (ambulance.crew.availability) parts.push(ambulance.crew.availability)
    add({
      key: `${ambulance.crew.crewProfileId}:${ambulance.id}`,
      crewProfileId: ambulance.crew.crewProfileId,
      ambulanceId: ambulance.id,
      label: parts.join(' · '),
      source: 'Available vehicle'
    })
  }

  return [...options.values()]
})

const selectedAssignment = computed(() =>
  assignmentOptions.value.find((option) => option.key === selectedAssignmentKey.value) ?? null
)

const crewOptionsLoading = computed(() => candidateState.pending.value || ambulanceState.pending.value)
const crewOptionsError = computed(() => candidateState.error.value ?? ambulanceState.error.value)
const crewOptionsEmpty = computed(() =>
  !crewOptionsLoading.value && !crewOptionsError.value && assignmentOptions.value.length === 0
)

const assignmentEmptyMessage = computed(() => booking.value?.isEscalated
  ? 'Escalated — manual assignment flagged. No ranked candidates were returned by the server.'
  : 'No assignable crew was returned. Refresh the crew list or flag this request for manual assignment.'
)

function serverKm(value: number | null): string {
  return value === null ? 'Unavailable' : `${value} km (server)`
}

function coordinates(lat: number | null, lng: number | null): string {
  if (lat === null || lng === null) return 'Unavailable'
  return `${lat}, ${lng}`
}

function errorDetail(error: ApiError | null): string {
  if (!error?.details) return ''
  if (typeof error.details === 'string') return error.details
  try {
    return JSON.stringify(error.details) ?? ''
  } catch {
    return ''
  }
}

function resetForms(): void {
  candidateLimit.value = ''
  ttlSeconds.value = ''
  assignmentReason.value = ''
  selectedAssignmentKey.value = ''
  escalationReason.value = ''
  contactRecipient.value = 'REQUESTER'
  contactTemplate.value = 'STATUS_UPDATE'
}

async function refreshCrewOptions(): Promise<void> {
  if (!selectedId.value || !booking.value || !online.value) return
  await Promise.all([candidateState.load(), ambulanceState.load()])
}

async function loadDetail(): Promise<void> {
  if (!selectedId.value || !online.value) return
  await detailState.load()
  if (selectedId.value && booking.value) await refreshCrewOptions()
}

function openDetail(id: string): void {
  selectedId.value = id
  detailState.data.value = null
  detailState.error.value = null
  candidateState.data.value = null
  candidateState.error.value = null
  ambulanceState.data.value = null
  ambulanceState.error.value = null
  actionError.value = null
  actionNotice.value = null
  activeAction.value = null
  pendingAction.value = null
  actionTrigger = null
  resetForms()
  void loadDetail()
}

function closeDetail(): void {
  selectedId.value = null
  detailState.data.value = null
  detailState.error.value = null
  candidateState.data.value = null
  ambulanceState.data.value = null
  actionError.value = null
  actionNotice.value = null
  activeAction.value = null
  pendingAction.value = null
  actionTrigger = null
  resetForms()
}

function parseRoundInput(): DispatchRoundInput {
  const input: DispatchRoundInput = {}

  const limitRaw = candidateLimit.value.trim()
  if (limitRaw) {
    const limit = Number(limitRaw)
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new ApiError('Candidate limit must be a whole number between 1 and 20.', { field: 'candidateLimit' })
    }
    input.candidateLimit = limit
  }

  const ttlRaw = ttlSeconds.value.trim()
  if (ttlRaw) {
    const ttl = Number(ttlRaw)
    if (!Number.isInteger(ttl) || ttl < 10 || ttl > 300) {
      throw new ApiError('Offer lifetime must be a whole number between 10 and 300 seconds.', { field: 'ttlSeconds' })
    }
    input.ttlSeconds = ttl
  }

  return input
}

function setActionError(caught: unknown, fallback = 'Unable to complete this action.'): ApiError {
  const error = caught instanceof ApiError
    ? caught
    : new ApiError(fallback, { code: 'UNEXPECTED_ERROR' })
  actionError.value = error
  return error
}

function actionFieldLabel(field: string | undefined): string {
  return field ? ACTION_FIELD_LABELS[field] ?? field : ''
}

function restoreActionFocus(): void {
  if (!import.meta.client) return
  const trigger = actionTrigger
  actionTrigger = null
  if (!trigger?.isConnected) return
  if (trigger instanceof HTMLButtonElement && trigger.disabled) return
  trigger.focus()
}

function requestAction(
  name: ActionName,
  title: string,
  message: string,
  confirmLabel: string,
  task: (id: string) => Promise<unknown>,
  successMessage = 'The server accepted the update.'
): void {
  if (!selectedId.value || activeAction.value || pendingAction.value) return
  if (!online.value) {
    setActionError(new ApiError('You are offline. Reconnect before changing dispatch state.', {
      code: 'NETWORK_ERROR',
      isNetworkError: true
    }))
    return
  }

  actionTrigger = import.meta.client ? document.activeElement as HTMLElement | null : null
  actionError.value = null
  actionNotice.value = null
  pendingAction.value = { name, title, message, confirmLabel, successMessage, task }
  void nextTick(() => confirmButton.value?.focus())
}

async function cancelPendingAction(): Promise<void> {
  pendingAction.value = null
  await nextTick()
  restoreActionFocus()
}

async function confirmPendingAction(): Promise<void> {
  const action = pendingAction.value
  const id = selectedId.value
  if (!action || !id) return
  if (!online.value) {
    setActionError(new ApiError('You are offline. Reconnect before changing dispatch state.', {
      code: 'NETWORK_ERROR',
      isNetworkError: true
    }))
    return
  }

  pendingAction.value = null
  activeAction.value = action.name
  actionError.value = null
  actionNotice.value = null

  try {
    await action.task(id)
    await Promise.all([detailState.load(), queueState.load()])
    if (selectedId.value && booking.value) await refreshCrewOptions()
    actionNotice.value = action.successMessage
  } catch (caught) {
    const error = setActionError(caught)
    // The backend can escalate a booking while reporting that no offers were sent.
    if (error.code === 'DISPATCH_ESCALATED' || error.code === 'NO_DISPATCH_CANDIDATES') {
      void detailState.load()
      void queueState.load()
    }
  } finally {
    activeAction.value = null
    await nextTick()
    restoreActionFocus()
  }
}

function sendOffers(): void {
  let input: DispatchRoundInput
  try {
    input = parseRoundInput()
  } catch (caught) {
    setActionError(caught)
    return
  }

  requestAction(
    'offers',
    'Send dispatch offers',
    'Send offers to the best-ranked eligible crew? The request becomes OFFERED while crew respond.',
    'Send offers',
    async (id) => {
      await service.startDispatch(id, input)
    },
    'Offer round created by the server. Crew acceptance is still required.'
  )
}

function retryOffers(): void {
  let input: DispatchRoundInput
  try {
    input = parseRoundInput()
  } catch (caught) {
    setActionError(caught)
    return
  }

  requestAction(
    'retry',
    'Retry the offer round',
    'Offer this request to the next batch of eligible crew? Crew acceptance is still required.',
    'Retry next batch',
    async (id) => {
      await service.retryDispatch(id, input)
    },
    'Next offer round created by the server. Crew acceptance is still required.'
  )
}

function assignSelected(): void {
  const option = selectedAssignment.value
  if (!option) {
    setActionError(new ApiError('Select a crew member before assigning.', {
      field: 'selectedAssignmentKey'
    }))
    return
  }

  const reason = assignmentReason.value.trim()
  const reassign = assignmentIsReassign.value

  requestAction(
    'assign',
    reassign ? 'Reassign crew' : 'Assign crew',
    `${reassign ? 'Reassign' : 'Assign'} ${option.crewProfileId} with vehicle ${option.ambulanceId}? This immediately updates the booking.`,
    reassign ? 'Reassign crew' : 'Assign crew',
    async (id) => {
      await service.manualAssign(id, {
        crewProfileId: option.crewProfileId,
        ambulanceId: option.ambulanceId,
        reason: reason || undefined
      })
    },
    reassign ? 'Crew reassigned by the server.' : 'Crew assigned by the server.'
  )
}

function escalate(): void {
  const reason = escalationReason.value.trim()
  if (reason && reason.length < 3) {
    setActionError(new ApiError('Reason must be at least 3 characters.', { field: 'reason' }))
    return
  }

  requestAction(
    'escalate',
    'Flag for manual assignment',
    'Flag this request for manual assignment? Its booking status will not change.',
    'Flag request',
    async (id) => {
      await service.escalateBooking(id, reason ? { reason } : {})
    },
    'Request flagged for manual assignment. Status was not changed.'
  )
}

function sendContact(): void {
  const recipient = contactRecipient.value
  const template = contactTemplate.value
  const recipientLabel = CONTACT_RECIPIENT_LABELS[recipient]
  const templateLabel = CONTACT_TEMPLATE_LABELS[template]

  requestAction(
    'contact',
    'Send approved notification',
    `Send the approved ${templateLabel} notification to the ${recipientLabel.toLowerCase()}? No free-text or PHI is included.`,
    'Send notification',
    async (id) => {
      await service.contactParty(id, { recipient, template })
    },
    'Approved contact request accepted by the server.'
  )
}

watch(online, (nowOnline) => {
  if (!nowOnline) return
  if (!queueState.data.value) loadQueue()
  if (selectedId.value && !detail.value) void loadDetail()
})

onMounted(() => {
  if (online.value) loadQueue()
})
</script>

<template>
  <div class="mm-page">
    <ModuleErrorBoundary module="Dispatch console">
      <RoleGate :roles="['DISPATCHER']" module="Dispatch console">
        <UiPageHeader
          title="Dispatch console"
          subtitle="Requests in your state queue. Patient contact details are intentionally not shown here."
        >
          <UiScopeBadge :role="user?.role" :state-id="user?.stateId" />
          <button
            class="mm-btn mm-btn--secondary"
            type="button"
            :disabled="!online || queueState.pending.value"
            @click="loadQueue"
          >
            Refresh queue
          </button>
        </UiPageHeader>

        <section class="mm-operator-guide" aria-labelledby="dispatch-guide-title">
          <h2 id="dispatch-guide-title">Operator flow</h2>
          <ol class="mm-flow">
            <li>
              <span class="mm-flow__step">1</span>
              <div>
                <strong>Open a request</strong>
                <p>Check pickup, destination and the current status.</p>
              </div>
            </li>
            <li>
              <span class="mm-flow__step">2</span>
              <div>
                <strong>Offer automatically or take control</strong>
                <p>Automatic dispatch sends offers and retries. Manual assignment is a dispatcher override.</p>
              </div>
            </li>
            <li>
              <span class="mm-flow__step">3</span>
              <div>
                <strong>Monitor acceptance and the trip</strong>
                <p>The server updates status, offers and tracking. Nothing here is inferred.</p>
              </div>
            </li>
          </ol>
          <p class="mm-operator-guide__rule">
            An offer is not an assignment. A request becomes <strong>ACCEPTED</strong> only when
            crew accepts or a dispatcher assigns.
          </p>
        </section>

        <section
          class="mm-card mm-automation"
          aria-labelledby="dispatch-automation-title"
          :aria-busy="automation.checking.value"
        >
          <div class="mm-automation__header">
            <div>
              <h2 id="dispatch-automation-title" class="mm-card__title">Automatic dispatch</h2>
              <p class="mm-muted">
                Keep the emergency queue moving without auto-assigning anyone. The server still
                requires crew acceptance, and manual assignment remains a dispatcher override.
              </p>
            </div>
            <span
              class="mm-badge"
              :class="`mm-badge--${automation.status.value.tone}`"
              role="status"
              aria-live="polite"
            >
              {{ automation.status.value.label }}
            </span>
          </div>

          <div class="mm-automation__options">
            <label class="mm-toggle">
              <input
                v-model="automation.autoOffer.value"
                type="checkbox"
                :disabled="!online"
              />
              <span>
                <strong>Send offers for new requests</strong>
                <small>
                  Sends a normal offer round for REQUESTED requests, including ones already waiting
                  when you turn this on. Uses the server’s default crew count and offer lifetime.
                </small>
              </span>
            </label>

            <label class="mm-toggle">
              <input
                v-model="automation.autoRetry.value"
                type="checkbox"
                :disabled="!online"
              />
              <span>
                <strong>Retry when offers expire</strong>
                <small>
                  Retries an OFFERED request only when no offer is live. The server escalates it
                  after the round limit or when no eligible crew remain.
                </small>
              </span>
            </label>
          </div>

          <div class="mm-automation__actions">
            <button
              class="mm-btn mm-btn--secondary"
              type="button"
              :disabled="!online || !automation.enabled.value || automation.checking.value"
              @click="automation.runCheck"
            >
              {{ automation.checking.value ? 'Checking…' : 'Check now' }}
            </button>
            <p class="mm-muted">
              Turning either option on checks immediately, then every 12 seconds while this dispatch
              page is open. The choice is saved for this operator in this browser. It never assigns a
              crew without acceptance.
            </p>
          </div>

          <p v-if="!online" class="mm-notice mm-notice--warning" role="status">
            Automatic dispatch is paused while offline. It resumes when the connection returns.
          </p>
          <p v-else-if="automation.leaderElsewhere.value" class="mm-notice mm-notice--warning" role="status">
            Another console tab is running automatic dispatch. Only one tab acts at a time to avoid
            duplicate rounds.
          </p>
          <p v-else-if="automation.lastError.value" class="mm-notice mm-notice--error" role="alert">
            {{ errorMessage(automation.lastError.value, 'The automatic check failed.') }}
          </p>
          <p class="mm-automation__meta">
            Last server check:
            <strong>{{ automation.lastCheckedAt.value ? formatTimestamp(automation.lastCheckedAt.value) : 'Not yet' }}</strong>
          </p>

          <div class="mm-automation__log" aria-live="polite">
            <h3>Automation activity</h3>
            <ul v-if="automation.events.value.length">
              <li v-for="event in automation.events.value" :key="event.id">
                <span class="mm-badge" :class="`mm-badge--${event.tone}`">
                  {{ event.action === 'offer' ? 'Offer' : 'Retry' }}
                </span>
                <strong class="mm-mono">{{ event.reference }}</strong>
                <span>{{ event.message }}</span>
                <time :datetime="event.at">{{ formatTimestamp(event.at) }}</time>
              </li>
            </ul>
            <p v-else class="mm-muted">
              No automatic actions in this tab yet. Activity appears here only after a real server
              response and clears on reload.
            </p>
          </div>

          <p class="mm-backend-gap">
            BOUNDARY: this automation runs in the browser because the documented backend has no
            background scheduler or auto-dispatch worker. The tab lock only coordinates this
            browser, so keep one console running automation per state. Move this behaviour to the
            backend before relying on it while no dispatcher has this page open.
          </p>
        </section>

        <section
          class="mm-card"
          aria-labelledby="dispatch-queue-title"
          :aria-busy="queueState.pending.value"
        >
          <div class="mm-queue-heading">
            <div>
              <h2 id="dispatch-queue-title" class="mm-card__title">Request queue</h2>
              <p class="mm-muted">
                Active requests in your state. Filters are applied by the server.
              </p>
            </div>
          </div>

          <UiFilterBar label="Queue filters">
            <label>
              Status
              <select v-model="statusFilter">
                <option value="">Any status</option>
                <option v-for="status in BOOKING_STATUSES" :key="status" :value="status">
                  {{ statusLabel(status) }}
                </option>
              </select>
            </label>
            <label>
              Show
              <select v-model="activeFilter">
                <option value="true">Active requests</option>
                <option value="false">All requests</option>
              </select>
            </label>
            <label>
              Manual assignment flag
              <select v-model="escalatedFilter">
                <option value="">Any</option>
                <option value="true">Flagged only</option>
                <option value="false">Not flagged</option>
              </select>
            </label>
            <button
              class="mm-btn"
              type="button"
              :disabled="!online || queueState.pending.value"
              @click="loadQueue"
            >
              Apply filters
            </button>
            <button class="mm-btn mm-btn--secondary" type="button" @click="resetFilters">
              Clear filters
            </button>
          </UiFilterBar>

          <UiStatePanel v-if="queueView === 'loading'" variant="loading" title="Loading request queue…" />
          <UiStatePanel
            v-else-if="queueView === 'offline'"
            variant="offline"
            title="Queue unavailable offline"
            message="Reconnect to load requests from the server."
            @retry="loadQueue"
          />
          <UiStatePanel
            v-else-if="queueView === 'error'"
            variant="error"
            title="Request queue could not be loaded"
            :message="errorMessage(queueState.error.value, 'The server did not return a queue.')"
            @retry="loadQueue"
          />
          <UiStatePanel
            v-else-if="queueView === 'empty'"
            variant="empty"
            :title="queueOutOfScope ? 'No dispatch data in your scope' : 'No requests match these filters'"
            :message="queueOutOfScope
              ? 'The server did not provide dispatch data for this role and state.'
              : 'Change the filters or wait for the server queue to receive a request.'"
          />
          <template v-else>
            <div class="mm-table-help">
              <p>
                Showing <strong>{{ rows.length }}</strong> request{{ rows.length === 1 ? '' : 's' }}
                returned by the server.
              </p>
              <p>Use <strong>Open request</strong> to review details and dispatch controls.</p>
            </div>
            <UiDataTable
              caption="Dispatch requests in your state"
              :columns="[
                { key: 'reference', label: 'Reference' },
                { key: 'status', label: 'Status' },
                { key: 'emergencyCategory', label: 'Emergency category' },
                { key: 'pickupAddress', label: 'Pickup' },
                { key: 'destAddress', label: 'Destination' },
                { key: 'requestedAt', label: 'Requested at (UTC)' },
                { key: 'nextStep', label: 'Next step' },
                { key: 'actions', label: 'Details' }
              ]"
              :rows="rows"
            >
              <template #cell-status="{ row, value }">
                <div class="mm-inline-badges">
                  <UiStatusBadge :status="String(value ?? '')" />
                  <span v-if="row.flagged" class="mm-badge mm-badge--warning">
                    Manual assignment flagged
                  </span>
                </div>
              </template>
              <template #cell-emergencyCategory="{ value }">
                {{ statusLabel(String(value ?? '')) }}
              </template>
              <template #cell-requestedAt="{ value }">
                {{ formatTimestamp(String(value ?? '')) }}
              </template>
              <template #cell-actions="{ row }">
                <button
                  class="mm-btn mm-btn--secondary"
                  type="button"
                  :aria-label="`Open request ${String(row.reference)}`"
                  @click="openDetail(String(row.id))"
                >
                  Open request
                </button>
              </template>
            </UiDataTable>
            <p class="mm-backend-gap" style="margin-top: 16px;">
              BACKEND GAP: there is no global live-fleet endpoint. A live map is outside this console;
              no vehicle positions or ETAs are inferred here.
            </p>
          </template>
        </section>

        <UiDetailDrawer
          :open="selectedId !== null"
          :title="booking ? `Request ${booking.reference}` : 'Request details'"
          description="Review the request, choose the next dispatch action, and contact parties only through approved templates."
          @close="closeDetail"
        >
          <UiStatePanel v-if="detailView === 'loading'" variant="loading" title="Loading request details…" />
          <UiStatePanel
            v-else-if="detailView === 'offline'"
            variant="offline"
            title="Request details unavailable offline"
            message="Reconnect to load this request from the server."
            @retry="loadDetail"
          />
          <UiStatePanel
            v-else-if="detailView === 'error'"
            variant="error"
            title="Request details could not be loaded"
            :message="errorMessage(detailState.error.value, 'The server did not return request details.')"
            @retry="loadDetail"
          />
          <UiStatePanel
            v-else-if="detailView === 'empty'"
            variant="empty"
            :title="detailOutOfScope ? 'Request outside your scope' : 'Request details unavailable'"
            :message="detailOutOfScope
              ? 'The server did not provide this request for your role and state.'
              : 'Select a request from the queue to see its server-backed details.'"
          />
          <template v-else-if="detail && booking">
            <div class="mm-operator-note">
              <strong>{{ nextStep.title }}</strong>
              <p>{{ nextStep.detail }}</p>
            </div>

            <section class="mm-detail-section" aria-labelledby="dispatch-summary-title">
              <h3 id="dispatch-summary-title">Request overview</h3>
              <div class="mm-inline-badges">
                <UiStatusBadge :status="booking.status" />
                <span v-if="booking.isEscalated" class="mm-badge mm-badge--warning">
                  Manual assignment flagged
                </span>
              </div>
              <dl class="mm-detail-list">
                <div>
                  <dt>Reference</dt>
                  <dd class="mm-mono">{{ booking.reference }}</dd>
                </div>
                <div>
                  <dt>Emergency category</dt>
                  <dd>{{ statusLabel(booking.emergencyCategory) }}</dd>
                </div>
                <div>
                  <dt>Requested</dt>
                  <dd>{{ formatTimestamp(booking.requestedAt) }}</dd>
                </div>
                <div>
                  <dt>Pickup</dt>
                  <dd>{{ booking.pickupAddress }}</dd>
                </div>
                <div>
                  <dt>Pickup coordinates</dt>
                  <dd class="mm-mono">{{ coordinates(booking.pickupLat, booking.pickupLng) }}</dd>
                </div>
                <div>
                  <dt>Destination</dt>
                  <dd>{{ booking.destAddress }}</dd>
                </div>
                <div>
                  <dt>Provider</dt>
                  <dd class="mm-mono">{{ booking.providerId }}</dd>
                </div>
                <div>
                  <dt>Assigned vehicle</dt>
                  <dd class="mm-mono">{{ booking.assignedAmbulanceId ?? 'Not assigned' }}</dd>
                </div>
                <div>
                  <dt>State</dt>
                  <dd class="mm-mono">{{ booking.stateId ?? 'Unavailable' }}</dd>
                </div>
                <div>
                  <dt>Dispatch round</dt>
                  <dd>{{ booking.dispatchRound }}</dd>
                </div>
              </dl>
              <p class="mm-muted">
                Patient identifiers, notes and medical detail are deliberately omitted by this endpoint.
              </p>
            </section>

            <section class="mm-detail-section" aria-labelledby="dispatch-tracking-title">
              <h3 id="dispatch-tracking-title">Where it is now</h3>
              <dl class="mm-detail-list">
                <div>
                  <dt>Tracking</dt>
                  <dd>{{ detail.tracking.isLive ? 'Live (server)' : 'Last known / not live' }}</dd>
                </div>
                <div>
                  <dt>ETA</dt>
                  <dd>{{ formatEta(detail.tracking.etaMinutes, detail.tracking.etaAt) }}</dd>
                </div>
                <div>
                  <dt>Distance remaining</dt>
                  <dd>{{ serverKm(detail.tracking.distanceRemainingKm) }}</dd>
                </div>
                <div>
                  <dt>Last fix recorded</dt>
                  <dd>{{ formatTimestamp(detail.tracking.location?.recordedAt) }}</dd>
                </div>
                <div>
                  <dt>Last fix status</dt>
                  <dd>{{ detail.tracking.location?.status ?? 'Unavailable' }}</dd>
                </div>
                <div>
                  <dt>Last fix source</dt>
                  <dd>{{ detail.tracking.lastKnownSource ?? detail.tracking.location?.source ?? 'Unavailable' }}</dd>
                </div>
              </dl>
              <p v-if="!detail.tracking.isLive" class="mm-muted">
                No live position is reported by the server. Last-known data is shown with its recorded time.
              </p>
            </section>

            <section class="mm-detail-section" aria-labelledby="dispatch-actions-title">
              <h3 id="dispatch-actions-title">Next action</h3>

              <p v-if="actionNotice" class="mm-notice" role="status">{{ actionNotice }}</p>
              <div v-if="actionError" class="mm-notice mm-notice--error" role="alert">
                <strong>{{ errorMessage(actionError, 'Unable to complete this action.') }}</strong>
                <span v-if="actionError.field" class="mm-field-error">
                  Check: {{ actionFieldLabel(actionError.field) }}
                </span>
                <span v-if="errorDetail(actionError)" class="mm-mono">{{ errorDetail(actionError) }}</span>
              </div>
              <p v-if="automationBusy" class="mm-notice mm-notice--warning" role="status">
                Automatic dispatch is working on this request. The controls re-enable when the
                server responds.
              </p>

              <section
                v-if="pendingAction"
                class="mm-confirm"
                role="group"
                aria-labelledby="dispatch-confirm-title"
                aria-describedby="dispatch-confirm-message"
              >
                <div>
                  <h4 id="dispatch-confirm-title">{{ pendingAction.title }}</h4>
                  <p id="dispatch-confirm-message">{{ pendingAction.message }}</p>
                </div>
                <div class="mm-action-card__actions">
                  <button
                    ref="confirmButton"
                    class="mm-btn"
                    type="button"
                    :disabled="!online || activeAction !== null"
                    @click="confirmPendingAction"
                  >
                    {{ activeAction ? 'Working…' : pendingAction.confirmLabel }}
                  </button>
                  <button
                    class="mm-btn mm-btn--secondary"
                    type="button"
                    :disabled="activeAction !== null"
                    @click="cancelPendingAction"
                  >
                    Cancel
                  </button>
                </div>
              </section>

              <fieldset class="mm-action-card">
                <legend>Primary: send to eligible crew</legend>
                <p class="mm-action-card__help">
                  Sending offers notifies the best-ranked eligible crew. The request stays
                  <strong>OFFERED</strong> until a crew accepts.
                </p>
                <div class="mm-action-card__actions">
                  <button
                    class="mm-btn"
                    type="button"
                    :disabled="!canOffer || actionDisabled"
                    @click="sendOffers"
                  >
                    {{ activeAction === 'offers' ? 'Sending offers…' : 'Send offers' }}
                  </button>
                  <button
                    v-if="bookingStatus === 'OFFERED'"
                    class="mm-btn mm-btn--secondary"
                    type="button"
                    :disabled="!canRetry || actionDisabled"
                    @click="retryOffers"
                  >
                    {{ activeAction === 'retry' ? 'Retrying…' : 'Retry next batch' }}
                  </button>
                </div>
                <p v-if="offerDisabledReason" class="mm-muted">{{ offerDisabledReason }}</p>
                <details class="mm-disclosure">
                  <summary>Offer settings (optional)</summary>
                  <div class="mm-disclosure__body">
                    <div class="mm-action-grid__row">
                      <label>
                        Crew to offer (1–20)
                        <input
                          v-model="candidateLimit"
                          type="number"
                          min="1"
                          max="20"
                          inputmode="numeric"
                          :disabled="actionDisabled"
                        />
                      </label>
                      <label>
                        Offer lifetime in seconds (10–300)
                        <input
                          v-model="ttlSeconds"
                          type="number"
                          min="10"
                          max="300"
                          inputmode="numeric"
                          :disabled="actionDisabled"
                        />
                      </label>
                    </div>
                    <p class="mm-muted">Leave both blank to use the server defaults.</p>
                  </div>
                </details>
              </fieldset>

              <fieldset class="mm-action-card">
                <legend>
                  Override: {{ assignmentIsReassign ? 'reassign a crew' : 'assign a crew manually' }}
                </legend>
                <p class="mm-action-card__help">
                  Use this when dispatch needs to choose a specific crew. The server checks provider
                  match, verification and vehicle availability.
                </p>

                <UiStatePanel
                  v-if="crewOptionsLoading"
                  variant="loading"
                  title="Loading crew options…"
                />
                <UiStatePanel
                  v-else-if="crewOptionsError"
                  variant="error"
                  title="Crew options could not be loaded"
                  :message="errorMessage(crewOptionsError, 'The server did not return crew options.')"
                  @retry="refreshCrewOptions"
                />
                <UiStatePanel
                  v-else-if="crewOptionsEmpty"
                  variant="empty"
                  title="No assignable crew returned"
                  :message="assignmentEmptyMessage"
                />
                <label v-else>
                  Crew and vehicle
                  <select v-model="selectedAssignmentKey" :disabled="actionDisabled">
                    <option value="">Select a crew member…</option>
                    <option v-for="option in assignmentOptions" :key="option.key" :value="option.key">
                      [{{ option.source }}] {{ option.label }}
                    </option>
                  </select>
                </label>

                <label>
                  Reason (optional)
                  <input
                    v-model="assignmentReason"
                    type="text"
                    maxlength="500"
                    placeholder="Recorded in the status history"
                    :disabled="actionDisabled"
                  />
                </label>
                <div class="mm-action-card__actions">
                  <button
                    class="mm-btn"
                    type="button"
                    :disabled="!canAssign || !selectedAssignment || actionDisabled"
                    @click="assignSelected"
                  >
                    {{ activeAction === 'assign'
                      ? (assignmentIsReassign ? 'Reassigning…' : 'Assigning…')
                      : (assignmentIsReassign ? 'Reassign crew' : 'Assign crew') }}
                  </button>
                  <button
                    class="mm-btn mm-btn--secondary"
                    type="button"
                    :disabled="!online || crewOptionsLoading || actionDisabled"
                    @click="refreshCrewOptions"
                  >
                    Refresh crew list
                  </button>
                </div>
                <p v-if="assignDisabledReason" class="mm-muted">{{ assignDisabledReason }}</p>
              </fieldset>

              <details class="mm-disclosure">
                <summary>More options: contact or flag for manual assignment</summary>
                <div class="mm-disclosure__body">
                  <fieldset class="mm-action-card">
                    <legend>Contact through an approved template</legend>
                    <p class="mm-action-card__help">
                      The server sends only the selected recipient and template. No free-text or PHI is accepted.
                    </p>
                    <div class="mm-action-grid__row">
                      <label>
                        Recipient
                        <select v-model="contactRecipient" :disabled="actionDisabled">
                          <option v-for="recipient in CONTACT_RECIPIENTS" :key="recipient" :value="recipient">
                            {{ CONTACT_RECIPIENT_LABELS[recipient] }}
                          </option>
                        </select>
                      </label>
                      <label>
                        Template
                        <select v-model="contactTemplate" :disabled="actionDisabled">
                          <option v-for="template in CONTACT_TEMPLATES" :key="template" :value="template">
                            {{ CONTACT_TEMPLATE_LABELS[template] }}
                          </option>
                        </select>
                      </label>
                    </div>
                    <button
                      class="mm-btn mm-btn--secondary"
                      type="button"
                      :disabled="!canContact || actionDisabled"
                      @click="sendContact"
                    >
                      {{ activeAction === 'contact' ? 'Sending…' : 'Send approved notification' }}
                    </button>
                  </fieldset>

                  <fieldset class="mm-action-card">
                    <legend>Flag for manual assignment</legend>
                    <p class="mm-action-card__help">
                      Flagging records a reason and surfaces the request in the queue. It does not change
                      the booking status.
                    </p>
                    <label>
                      Reason (optional, minimum 3 characters)
                      <input
                        v-model="escalationReason"
                        type="text"
                        maxlength="500"
                        placeholder="Recorded in the status trail"
                        :disabled="actionDisabled"
                      />
                    </label>
                    <button
                      class="mm-btn mm-btn--secondary"
                      type="button"
                      :disabled="!canEscalate || actionDisabled"
                      @click="escalate"
                    >
                      {{ activeAction === 'escalate' ? 'Flagging…' : 'Flag request' }}
                    </button>
                    <p v-if="booking.isEscalated" class="mm-notice mm-notice--warning">
                      Already flagged. Escalation does not change booking status.
                    </p>
                  </fieldset>
                </div>
              </details>
            </section>

            <section class="mm-detail-section" aria-labelledby="dispatch-activity-title">
              <h3 id="dispatch-activity-title">Activity and history</h3>

              <details class="mm-disclosure">
                <summary>Offers ({{ detail.offers.length }})</summary>
                <div class="mm-disclosure__body">
                  <div v-if="detail.offers.length" class="mm-table-wrap">
                    <table class="mm-table mm-table--compact">
                      <caption class="sr-only">Dispatch offers for this request</caption>
                      <thead>
                        <tr>
                          <th scope="col">Status</th>
                          <th scope="col">Round</th>
                          <th scope="col">Crew</th>
                          <th scope="col">Distance</th>
                          <th scope="col">Expires (UTC)</th>
                          <th scope="col">Responded</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="offer in detail.offers" :key="offer.id">
                          <td>
                            <span class="mm-mono">{{ offer.status }}</span>
                            <span v-if="offer.isLive" class="mm-badge mm-badge--success">Live</span>
                          </td>
                          <td>{{ offer.round }}</td>
                          <td class="mm-mono">{{ offer.crewProfileId }}</td>
                          <td>{{ serverKm(offer.distanceKm) }}</td>
                          <td>{{ formatTimestamp(offer.expiresAt) }}</td>
                          <td>
                            <span v-if="offer.respondedAt">{{ formatTimestamp(offer.respondedAt) }}</span>
                            <span v-else class="mm-muted">No response</span>
                            <span v-if="offer.rejectionReason" class="mm-muted">
                              {{ offer.rejectionReason }}
                            </span>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <p v-else class="mm-muted">No offers have been sent for this request.</p>
                  <p class="mm-muted">
                    Offer status is shown exactly as returned by the server. An offer is not an assignment.
                  </p>
                </div>
              </details>

              <details class="mm-disclosure">
                <summary>Status history ({{ detail.history.length }})</summary>
                <div class="mm-disclosure__body">
                  <ol v-if="detail.history.length" class="mm-timeline">
                    <li
                      v-for="entry in detail.history"
                      :key="entry.id ?? `${entry.createdAt}-${entry.toStatus}`"
                    >
                      <strong>{{ statusLabel(entry.toStatus) }}</strong>
                      <span v-if="entry.fromStatus && entry.fromStatus !== entry.toStatus" class="mm-muted">
                        From {{ statusLabel(entry.fromStatus) }}
                      </span>
                      <span v-if="entry.reason">{{ entry.reason }}</span>
                      <small v-if="entry.actorRole">Actor: {{ entry.actorRole }}</small>
                      <time v-if="entry.createdAt" :datetime="entry.createdAt">
                        {{ formatTimestamp(entry.createdAt) }}
                      </time>
                    </li>
                  </ol>
                  <p v-else class="mm-muted">The server returned no status history for this request.</p>
                </div>
              </details>

              <details class="mm-disclosure">
                <summary>Trip fixes ({{ detail.tripLocations.length }})</summary>
                <div class="mm-disclosure__body">
                  <div v-if="detail.tripLocations.length" class="mm-table-wrap">
                    <table class="mm-table mm-table--compact">
                      <caption class="sr-only">Trip fixes recorded by the server</caption>
                      <thead>
                        <tr>
                          <th scope="col">Recorded (UTC)</th>
                          <th scope="col">Status</th>
                          <th scope="col">Source</th>
                          <th scope="col">Coordinates</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="fix in detail.tripLocations" :key="fix.id ?? String(fix.recordedAt)">
                          <td>{{ formatTimestamp(fix.recordedAt) }}</td>
                          <td>{{ fix.status }}</td>
                          <td>{{ fix.source }}</td>
                          <td class="mm-mono">{{ coordinates(fix.latitude, fix.longitude) }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <p v-else class="mm-muted">No trip fixes have been recorded for this request.</p>
                </div>
              </details>
            </section>
          </template>
        </UiDetailDrawer>
      </RoleGate>
    </ModuleErrorBoundary>
  </div>
</template>
