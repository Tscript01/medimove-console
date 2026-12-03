import { ApiError } from './useApi'
import type { DispatchBookingSummary, DispatchOffer } from '~/types/console'

/**
 * Dispatcher automation for the console.
 *
 * This is deliberately an *offer* engine, never an assignment engine:
 * - a REQUESTED booking gets a normal dispatch round;
 * - an OFFERED booking is retried only after every offer is no longer live;
 * - crew acceptance is still required for ACCEPTED.
 *
 * There is no background scheduler in the documented backend, so this runs
 * only while the console tab is open. It uses documented dispatch endpoints and
 * records only what the server returned. A production deployment should move
 * this behaviour into the backend.
 */

export type DispatchAutomationAction = 'offer' | 'retry'
export type DispatchAutomationTone = 'success' | 'warning' | 'danger'

export interface DispatchAutomationEvent {
  id: string
  at: string
  bookingId: string
  reference: string
  action: DispatchAutomationAction
  tone: DispatchAutomationTone
  message: string
}

interface AutomationSettings {
  autoOffer: boolean
  autoRetry: boolean
}

interface DispatchAutomationOptions {
  /** Do not touch a booking while the operator is working on it in the drawer. */
  isManualLocked: (bookingId: string) => boolean
  /** Called after at least one server mutation so the page can refresh its reads. */
  onMutated?: () => void
}

const SETTINGS_KEY_BASE = 'medimove:dispatch-automation:v1'
const LOCK_KEY_BASE = 'medimove:dispatch-automation-lock:v1'
const TICK_MS = 12_000
const LOCK_TTL_MS = 35_000
const MAX_ACTIONS_PER_TICK = 5
const MAX_OFFER_READS_PER_TICK = 10
const MAX_EVENTS = 12
const FAILURE_COOLDOWN_MS = 15_000
const LIVE_OFFER_RECHECK_MS = 15_000

const tabId = import.meta.client && typeof crypto !== 'undefined' && 'randomUUID' in crypto
  ? crypto.randomUUID()
  : `console-${Math.random().toString(36).slice(2)}`

function toApiError(caught: unknown, fallback: string): ApiError {
  return caught instanceof ApiError
    ? caught
    : new ApiError(fallback, { code: 'UNEXPECTED_ERROR' })
}

function isDispatchEscalation(error: ApiError): boolean {
  return error.code === 'DISPATCH_ESCALATED' || error.code === 'NO_DISPATCH_CANDIDATES'
}

function isConcurrentChange(error: ApiError): boolean {
  return error.code === 'BOOKING_NOT_DISPATCHABLE'
    || error.code === 'BOOKING_NOT_OFFERED'
    || error.code === 'CONCURRENT_MODIFICATION'
    || error.code === 'OFFER_ALREADY_HANDLED'
    || error.status === 404
    || error.status === 403
}

export function useDispatchAutomation(options: DispatchAutomationOptions) {
  const service = useConsoleService()
  const { online } = useOnline()
  const { user } = useAuth()

  // Automation must never resume for a different signed-in operator on the same browser.
  const scopeKey = computed(() => `${user.value?.role ?? 'anonymous'}:${user.value?.id ?? 'unknown'}`)
  const settingsKey = computed(() => `${SETTINGS_KEY_BASE}:${scopeKey.value}`)
  const lockKey = computed(() => `${LOCK_KEY_BASE}:${scopeKey.value}`)

  const autoOffer = ref(false)
  const autoRetry = ref(false)
  const settingsLoaded = ref(false)
  const checking = ref(false)
  const lastCheckedAt = ref<string | null>(null)
  const lastError = ref<ApiError | null>(null)
  const leaderElsewhere = ref(false)
  const busyIds = ref<string[]>([])
  const events = ref<DispatchAutomationEvent[]>([])

  let timer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  const cooldownUntil = new Map<string, number>()
  /** Known live-offer window, so a live offer is not re-read every tick. */
  const quietUntil = new Map<string, number>()
  /** Least-recently-read rotation keeps busy queues from starving older requests. */
  const lastOfferReadAt = new Map<string, number>()

  const enabled = computed(() => autoOffer.value || autoRetry.value)

  const status = computed<{ label: string, tone: 'success' | 'warning' | 'neutral' }>(() => {
    if (!enabled.value) return { label: 'Off', tone: 'neutral' }
    if (!online.value) return { label: 'Paused offline', tone: 'warning' }
    if (checking.value) return { label: 'Checking server…', tone: 'warning' }
    if (leaderElsewhere.value) return { label: 'Another console tab is active', tone: 'warning' }
    return { label: 'Running', tone: 'success' }
  })

  function isBusy(bookingId: string | null): boolean {
    return Boolean(bookingId && busyIds.value.includes(bookingId))
  }

  function addBusy(bookingId: string): void {
    if (!busyIds.value.includes(bookingId)) {
      busyIds.value = [...busyIds.value, bookingId]
    }
  }

  function removeBusy(bookingId: string): void {
    busyIds.value = busyIds.value.filter((id) => id !== bookingId)
  }

  function coolingDown(bookingId: string): boolean {
    return (cooldownUntil.get(bookingId) ?? 0) > Date.now()
  }

  function startCooldown(bookingId: string): void {
    cooldownUntil.set(bookingId, Date.now() + FAILURE_COOLDOWN_MS)
  }

  function isQuiet(bookingId: string): boolean {
    const until = quietUntil.get(bookingId) ?? 0
    if (until > Date.now()) return true
    quietUntil.delete(bookingId)
    return false
  }

  /** Records server-confirmed offer expiry so the next ticks can skip live offers. */
  function noteOffers(bookingId: string, offers: DispatchOffer[]): void {
    const readAt = Date.now()
    lastOfferReadAt.set(bookingId, readAt)

    const liveUntil = offers.reduce((latest, offer) => {
      if (!offer.isLive || !offer.expiresAt) return latest
      const expiresAt = Date.parse(offer.expiresAt)
      return Number.isFinite(expiresAt) ? Math.max(latest, expiresAt) : latest
    }, 0)

    // Do not burn a read every tick, but recheck before the full TTL so a round
    // where every crew member declined can be retried promptly.
    if (liveUntil > readAt) {
      quietUntil.set(bookingId, Math.min(liveUntil + 1_000, readAt + LIVE_OFFER_RECHECK_MS))
    } else {
      quietUntil.delete(bookingId)
    }
  }

  function pushEvent(
    booking: Pick<DispatchBookingSummary, 'id' | 'reference'>,
    action: DispatchAutomationAction,
    tone: DispatchAutomationTone,
    message: string
  ): void {
    events.value = [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        at: new Date().toISOString(),
        bookingId: booking.id,
        reference: booking.reference,
        action,
        tone,
        message
      },
      ...events.value
    ].slice(0, MAX_EVENTS)
  }

  function loadSettings(): void {
    if (!import.meta.client) return
    try {
      const raw = window.localStorage.getItem(settingsKey.value)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AutomationSettings>
        autoOffer.value = Boolean(parsed.autoOffer)
        autoRetry.value = Boolean(parsed.autoRetry)
      }
    } catch {
      // A corrupt setting is not a reason to fail the console; keep automation off.
      autoOffer.value = false
      autoRetry.value = false
    } finally {
      settingsLoaded.value = true
    }
  }

  function saveSettings(): void {
    if (!import.meta.client || !settingsLoaded.value) return
    try {
      window.localStorage.setItem(settingsKey.value, JSON.stringify({
        autoOffer: autoOffer.value,
        autoRetry: autoRetry.value
      } satisfies AutomationSettings))
    } catch {
      // Storage can be unavailable in private mode; the in-memory setting still works.
    }
  }

  function claimLeadership(): boolean {
    if (!import.meta.client) return false
    try {
      const now = Date.now()
      const raw = window.localStorage.getItem(lockKey.value)
      const lock = raw ? JSON.parse(raw) as { id?: string, expiresAt?: number } : null
      if (!lock?.id || lock.id === tabId || !lock.expiresAt || lock.expiresAt <= now) {
        window.localStorage.setItem(lockKey.value, JSON.stringify({
          id: tabId,
          expiresAt: now + LOCK_TTL_MS
        }))
        leaderElsewhere.value = false
        return true
      }
      leaderElsewhere.value = true
      return false
    } catch {
      // If storage is blocked, still allow this tab to run.
      leaderElsewhere.value = false
      return true
    }
  }

  function renewLeadership(): void {
    if (!import.meta.client) return
    try {
      const raw = window.localStorage.getItem(lockKey.value)
      const lock = raw ? JSON.parse(raw) as { id?: string } : null
      if (lock?.id === tabId) {
        window.localStorage.setItem(lockKey.value, JSON.stringify({
          id: tabId,
          expiresAt: Date.now() + LOCK_TTL_MS
        }))
      }
    } catch {
      // Best effort only.
    }
  }

  function releaseLeadership(): void {
    if (!import.meta.client) return
    try {
      const raw = window.localStorage.getItem(lockKey.value)
      const lock = raw ? JSON.parse(raw) as { id?: string } : null
      if (lock?.id === tabId) window.localStorage.removeItem(lockKey.value)
    } catch {
      // Best effort only.
    }
  }

  async function sendOffer(booking: DispatchBookingSummary): Promise<boolean> {
    addBusy(booking.id)
    try {
      const response = await service.startDispatch(booking.id, {})
      noteOffers(booking.id, response.offers)
      pushEvent(
        booking,
        'offer',
        'success',
        `Server created offer round ${response.round} for ${response.offers.length} crew.`
      )
      return true
    } catch (caught) {
      const error = toApiError(caught, 'The automatic offer round failed.')
      if (error.isNetworkError) throw error

      if (isDispatchEscalation(error)) {
        pushEvent(booking, 'offer', 'warning', 'Server escalated this request for manual assignment.')
      } else if (isConcurrentChange(error)) {
        pushEvent(booking, 'offer', 'warning', 'Request changed before offers were sent; skipped this check.')
      } else {
        pushEvent(booking, 'offer', 'danger', error.message)
      }
      startCooldown(booking.id)
      return true
    } finally {
      removeBusy(booking.id)
    }
  }

  async function retryOffer(booking: DispatchBookingSummary): Promise<boolean> {
    addBusy(booking.id)
    try {
      const response = await service.retryDispatch(booking.id, {})
      noteOffers(booking.id, response.offers)
      pushEvent(
        booking,
        'retry',
        'success',
        `Server created retry round ${response.round} for ${response.offers.length} crew.`
      )
      return true
    } catch (caught) {
      const error = toApiError(caught, 'The automatic retry failed.')
      if (error.isNetworkError) throw error

      if (isDispatchEscalation(error)) {
        pushEvent(booking, 'retry', 'warning', 'Server escalated this request for manual assignment.')
      } else if (isConcurrentChange(error)) {
        pushEvent(booking, 'retry', 'warning', 'Request changed before retry; skipped this check.')
      } else {
        pushEvent(booking, 'retry', 'danger', error.message)
      }
      startCooldown(booking.id)
      return true
    } finally {
      removeBusy(booking.id)
    }
  }

  async function offersFor(booking: DispatchBookingSummary): Promise<DispatchOffer[] | null> {
    lastOfferReadAt.set(booking.id, Date.now())
    try {
      const response = await service.bookingOffers(booking.id)
      noteOffers(booking.id, response.offers)
      return response.offers
    } catch (caught) {
      const error = toApiError(caught, 'The automatic retry check could not read this request.')
      if (error.isNetworkError) throw error
      startCooldown(booking.id)
      if (!isConcurrentChange(error)) {
        pushEvent(booking, 'retry', 'danger', error.message)
      }
      return null
    }
  }

  async function runCheck(): Promise<void> {
    if (!import.meta.client || checking.value) return
    if (!online.value) {
      lastError.value = new ApiError('Automatic dispatch is paused while offline.', {
        code: 'NETWORK_ERROR',
        isNetworkError: true
      })
      return
    }
    if (!enabled.value) return
    if (!claimLeadership()) return

    checking.value = true
    lastError.value = null

    try {
      // Query each status separately: a single active queue page can be filled by
      // trips already in progress, which would hide new emergency requests.
      const [requested, offered] = await Promise.all([
        autoOffer.value
          ? service.dispatchQueue({ status: 'REQUESTED', active: 'true', limit: 100 })
          : null,
        autoRetry.value
          ? service.dispatchQueue({ status: 'OFFERED', active: 'true', limit: 100 })
          : null
      ])
      lastCheckedAt.value = new Date().toISOString()

      const now = Date.now()
      for (const [bookingId, until] of quietUntil) {
        if (until <= now) quietUntil.delete(bookingId)
      }

      const isCandidate = (booking: DispatchBookingSummary) =>
        (!user.value?.stateId || !booking.stateId || booking.stateId === user.value.stateId)
        && !booking.isEscalated
        && !isBusy(booking.id)
        && !coolingDown(booking.id)
        && !isQuiet(booking.id)
        && !options.isManualLocked(booking.id)

      const requestedCandidates = (requested?.bookings ?? []).filter(isCandidate)
      // Read the least-recently-checked offers first, otherwise a busy queue always
      // re-reads the same newest requests and never reaches older expired rounds.
      const offeredCandidates = (offered?.bookings ?? [])
        .filter(isCandidate)
        .sort((a, b) => (lastOfferReadAt.get(a.id) ?? 0) - (lastOfferReadAt.get(b.id) ?? 0))

      const candidates = [...requestedCandidates, ...offeredCandidates]

      let actions = 0
      let offerReads = 0

      for (const booking of candidates) {
        if (disposed || !enabled.value || !online.value || actions >= MAX_ACTIONS_PER_TICK) break
        // The operator may open a drawer, start an action, or turn automation off
        // while this loop runs.
        if (options.isManualLocked(booking.id)) continue

        if (booking.status === 'REQUESTED') {
          if (!autoOffer.value) continue
          if (await sendOffer(booking)) actions += 1
          continue
        }

        if (booking.status !== 'OFFERED') continue
        if (!autoRetry.value) continue
        if (offerReads >= MAX_OFFER_READS_PER_TICK) break
        offerReads += 1

        const offers = await offersFor(booking)
        if (!offers) continue
        if (offers.some((offer) => offer.isLive)) continue

        if (await retryOffer(booking)) actions += 1
      }

      if (!disposed && actions > 0) options.onMutated?.()
    } catch (caught) {
      lastError.value = toApiError(caught, 'The automatic dispatch check failed.')
    } finally {
      checking.value = false
      renewLeadership()
    }
  }

  function stopTimer(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  function startTimer(): void {
    stopTimer()
    if (!import.meta.client || !enabled.value || !online.value) return
    timer = setInterval(() => { void runCheck() }, TICK_MS)
  }

  function restart(): void {
    startTimer()
    if (enabled.value && online.value) void runCheck()
  }

  function onVisibilityChange(): void {
    if (document.visibilityState === 'visible' && enabled.value && online.value) {
      void runCheck()
    }
  }

  watch([autoOffer, autoRetry], () => {
    saveSettings()
    restart()
  })

  watch(online, (isOnline) => {
    if (!isOnline) {
      releaseLeadership()
      leaderElsewhere.value = false
      stopTimer()
      return
    }
    restart()
  })

  watch(enabled, (isEnabled) => {
    if (!isEnabled) {
      releaseLeadership()
      leaderElsewhere.value = false
      lastError.value = null
      stopTimer()
    }
  })

  onMounted(() => {
    loadSettings()
    document.addEventListener('visibilitychange', onVisibilityChange)
    restart()
  })

  onBeforeUnmount(() => {
    disposed = true
    stopTimer()
    releaseLeadership()
    if (import.meta.client) {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  })

  return {
    autoOffer,
    autoRetry,
    enabled,
    status,
    checking,
    busyIds,
    lastCheckedAt,
    lastError,
    leaderElsewhere,
    events,
    isBusy,
    runCheck: () => runCheck()
  }
}
