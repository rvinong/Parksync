// Demo backend: used only when no Supabase project is configured. Mirrors the database rules (slot hold, maintenance,
// status transitions, audit log) so the app behaves the same, and persists to this browser only.
import { defaultAutoZones, demoReservations, demoSlots, type DemoSlotRow } from '../data'
import type { ControllerConfig, Experiment, GateInfo, HardwareCommand, LogEntry, Reservation, ReservationInput, ReservationStatus } from '../types'

interface DemoAccount { id: string; email: string; password: string; fullName: string | null; phone: string | null; isAdmin: boolean }
interface DemoState { slots: DemoSlotRow[]; reservations: Reservation[]; logs: LogEntry[]; commands: HardwareCommand[]; experiments: Experiment[]; config: ControllerConfig; accounts: DemoAccount[]; fanEnabled: boolean; gate: GateInfo; sessionUserId: string | null }

const KEY = 'parksync:demo:v3'
export const DEMO_OPERATOR = { email: 'operator@parksync.demo', password: 'demo-operator' }

function seed(): DemoState {
  const now = new Date().toISOString()
  return {
    slots: demoSlots(),
    reservations: demoReservations(),
    logs: [{ id: 'log-seed', timestamp: now, type: 'DEMO_STARTED', severity: 'INFO', description: 'Demo backend initialised in this browser' }],
    commands: [],
    experiments: [],
    config: { mode: 'AUTO', targetRpm: 12000, kp: 0.0015, ki: 0.00005, kd: 0, manualPwm: 0, autoZones: defaultAutoZones, updatedAt: null },
    accounts: [{ id: 'demo-operator', email: DEMO_OPERATOR.email, password: DEMO_OPERATOR.password, fullName: 'Demo Operator', phone: null, isAdmin: true }],
    sessionUserId: null,
    fanEnabled: true,
    gate: { state: 'CLOSED', locked: false, at: now },
  }
}
function load(): DemoState {
  try { const raw = localStorage.getItem(KEY); if (raw) return { ...seed(), ...JSON.parse(raw) as DemoState } } catch { /* storage blocked: fall back to a fresh in-memory demo */ }
  return seed()
}

let state = load()
const listeners = new Set<() => void>()
function commit(mutate: (s: DemoState) => void) {
  mutate(state)
  state = { ...state }
  try { localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* in-memory only */ }
  listeners.forEach(fn => fn())
}
export const demo = {
  get: () => state,
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
  // Keeps the signed-in demo account so an operator resetting data stays in the console.
  reset() { commit(s => { const keep = s.sessionUserId; const accounts = s.accounts; Object.assign(s, seed(), { accounts, sessionUserId: keep }) }) },
}

const fail = (code: string) => { throw new Error(code) }
const log = (s: DemoState, type: string, severity: LogEntry['severity'], description: string) => s.logs.unshift({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), type, severity, description })
const active = (r: Reservation) => ['PENDING', 'CONFIRMED', 'CHECKED_IN'].includes(r.status)
const release = (s: DemoState, slotId: string) => { const slot = s.slots.find(x => x.code === slotId); if (slot && !s.reservations.some(r => r.slotId === slotId && active(r))) { slot.hold = false; slot.updated = new Date().toISOString() } }

export const demoOps = {
  createReservation(input: ReservationInput, access: { pin: string }, userId: string | null): Reservation {
    const start = new Date(input.start).getTime(), end = new Date(input.end).getTime()
    if (!(end > start) || end - start > 24 * 3600e3) fail('INVALID_WINDOW')
    if (start < Date.now() - 15 * 60e3) fail('START_IN_PAST')
    if (start > Date.now() + 7 * 86400e3) fail('START_TOO_FAR')
    if (state.reservations.filter(r => active(r) && (r.contact.trim().toLowerCase() === input.contact.trim().toLowerCase() || (userId && r.userId === userId))).length >= 2) fail('TOO_MANY_ACTIVE')
    const slot = state.slots.find(x => x.code === input.slotId)
    if (!slot || !slot.enabled || slot.occupancy !== 'AVAILABLE' || slot.hold) fail('PARKING_SLOT_UNAVAILABLE')
    const reservation: Reservation = { id: crypto.randomUUID(), code: `PS-${Math.random().toString(16).slice(2, 7).toUpperCase()}`, customer: input.customer, contact: input.contact, plate: input.plate || null, slotId: input.slotId, start: input.start, end: input.end, status: 'CONFIRMED', createdAt: new Date().toISOString(), userId, access }
    commit(s => { s.reservations.unshift(reservation); const target = s.slots.find(x => x.code === input.slotId)!; target.hold = true; target.updated = new Date().toISOString(); log(s, 'RESERVATION_CREATED', 'SUCCESS', `Reservation ${reservation.code} created for slot ${input.slotId}`) })
    return reservation
  },
  lookup(code: string, pin: string) { return state.reservations.find(r => r.code.toUpperCase() === code.trim().toUpperCase() && r.access?.pin === pin.trim()) ?? null },
  cancel(predicate: (r: Reservation) => boolean, who: string) {
    const r = state.reservations.find(x => predicate(x) && ['PENDING', 'CONFIRMED'].includes(x.status))
    if (!r) return false
    commit(s => { const t = s.reservations.find(x => x.id === r.id)!; t.status = 'CANCELLED'; t.cancelledAt = new Date().toISOString(); release(s, t.slotId); log(s, 'RESERVATION_CANCELLED', 'INFO', `Reservation ${t.code} cancelled by ${who}`) })
    return true
  },
  reissue(id: string, userId: string, access: { pin: string }) {
    const r = state.reservations.find(x => x.id === id && x.userId === userId && ['PENDING', 'CONFIRMED'].includes(x.status))
    if (!r) return false
    commit(s => { s.reservations.find(x => x.id === id)!.access = access; log(s, 'ACCESS_CODES_REISSUED', 'INFO', `Entry PIN reissued for ${r.code}`) })
    return true
  },
  setReservationStatus(id: string, next: ReservationStatus) {
    const r = state.reservations.find(x => x.id === id) ?? fail('RESERVATION_NOT_FOUND')
    const ok = (['PENDING', 'CONFIRMED'].includes(r.status) && ['CHECKED_IN', 'CANCELLED', 'EXPIRED'].includes(next)) || (r.status === 'CHECKED_IN' && ['COMPLETED', 'CANCELLED'].includes(next))
    if (!ok) fail(`INVALID_TRANSITION: ${r.status} -> ${next}`)
    commit(s => {
      const t = s.reservations.find(x => x.id === id)!; const now = new Date().toISOString(); t.status = next
      if (next === 'CHECKED_IN') t.checkedInAt = now; if (next === 'COMPLETED') t.completedAt = now; if (next === 'CANCELLED') t.cancelledAt = now
      if (['COMPLETED', 'CANCELLED', 'EXPIRED'].includes(next)) release(s, t.slotId)
      log(s, `RESERVATION_${next}`, next === 'CANCELLED' ? 'WARNING' : 'INFO', `Operator set ${t.code} to ${next}`)
    })
  },
  deleteReservation(id: string) {
    const r = state.reservations.find(x => x.id === id)
    if (!r) return false
    commit(s => { s.reservations = s.reservations.filter(x => x.id !== id); release(s, r.slotId); log(s, 'RESERVATION_DELETED', 'WARNING', `Operator deleted reservation ${r.code} (${r.status})`) })
    return true
  },
  setSlotEnabled(code: string, enabled: boolean) {
    commit(s => { const slot = s.slots.find(x => x.code === code) ?? fail('SLOT_NOT_FOUND'); slot.enabled = enabled; slot.updated = new Date().toISOString(); log(s, enabled ? 'SLOT_ENABLED' : 'SLOT_MAINTENANCE', enabled ? 'INFO' : 'WARNING', `Slot ${code} ${enabled ? 're-enabled' : 'placed in maintenance'}`) })
  },
  // The simulator plays the Arduino: it acknowledges after a short delay so the UI exercises the same pending → acked path.
  // `apply` may return an error code: the command then fails exactly as the device would reject it.
  queueCommand(type: string, payload: Record<string, unknown>, apply?: () => string | void): HardwareCommand {
    const command: HardwareCommand = { id: Date.now(), type, payload, status: 'PENDING', createdAt: new Date().toISOString(), acknowledgedAt: null, error: null }
    commit(s => { s.commands.unshift(command); s.commands.splice(50); log(s, 'COMMAND_QUEUED', 'INFO', `${type} queued for simulator`) })
    window.setTimeout(() => commit(s => { const c = s.commands.find(x => x.id === command.id); if (c && c.status === 'PENDING') { const error = apply?.(); c.acknowledgedAt = new Date().toISOString(); if (error) { c.status = 'FAILED'; c.error = error; log(s, 'COMMAND_FAILED', 'ERROR', `${type} rejected by simulator: ${error}`) } else { c.status = 'ACKNOWLEDGED'; log(s, 'COMMAND_ACKNOWLEDGED', 'SUCCESS', `${type} applied by simulator`) } } }), 900)
    return command
  },
  setFanEnabled(enabled: boolean) { commit(s => { s.fanEnabled = enabled }) },
  // Same rules as the Uno's gate state machine (firmware/arduino-uno), with a 1 s simulated move.
  applyGate(action: string): string | void {
    const g = state.gate, moving = g.state === 'OPENING' || g.state === 'CLOSING'
    const set = (next: Partial<GateInfo>) => { state.gate = { ...state.gate, ...next, at: new Date().toISOString() } }
    const move = (through: GateInfo['state'], to: GateInfo['state']) => { set({ state: through }); window.setTimeout(() => commit(s => { if (s.gate.state === through) s.gate = { ...s.gate, state: to, at: new Date().toISOString() } }), 1000) }
    if (action === 'STOP') { if (moving) set({ state: 'UNKNOWN' }); return }
    if (action === 'LOCK' || action === 'UNLOCK') { set({ locked: action === 'LOCK' }); return }
    if (action === 'OPEN') {
      if (g.locked) return 'arduino_rejected_LOCKED'
      if (g.state === 'OPEN' || g.state === 'OPENING') return
      if (g.state === 'CLOSING') return 'arduino_rejected_BUSY'
      if (g.state !== 'CLOSED') return 'arduino_rejected_HOME'
      move('OPENING', 'OPEN'); return
    }
    if (action === 'CLOSE') {
      if (g.state === 'CLOSED' || g.state === 'CLOSING') return
      if (g.state === 'OPENING') return 'arduino_rejected_BUSY'
      move('CLOSING', 'CLOSED'); return
    }
    return 'arduino_rejected_UNKNOWN'
  },
  setConfig(config: Omit<ControllerConfig, 'updatedAt'>) { commit(s => { s.config = { ...config, updatedAt: new Date().toISOString() } }) },
  saveExperiment(experiment: Experiment) { commit(s => { const i = s.experiments.findIndex(x => x.id === experiment.id); if (i >= 0) s.experiments[i] = experiment; else s.experiments.unshift(experiment) }) },
  deleteExperiment(id: string) { commit(s => { s.experiments = s.experiments.filter(x => x.id !== id) }) },
  log(type: string, severity: LogEntry['severity'], description: string) { commit(s => log(s, type, severity, description)) },
  // Accounts
  signIn(email: string, password: string) { const a = state.accounts.find(x => x.email.toLowerCase() === email.trim().toLowerCase() && x.password === password); if (!a) fail('Invalid email or password.'); commit(s => { s.sessionUserId = a!.id }); return a! },
  signUp(email: string, password: string, fullName: string) {
    if (state.accounts.some(x => x.email.toLowerCase() === email.trim().toLowerCase())) fail('An account with this email already exists.')
    if (password.length < 8) fail('Use at least 8 characters for your password.')
    const account: DemoAccount = { id: crypto.randomUUID(), email: email.trim(), password, fullName: fullName.trim() || null, phone: null, isAdmin: false }
    commit(s => { s.accounts.push(account); s.sessionUserId = account.id })
    return account
  },
  signOut() { commit(s => { s.sessionUserId = null }) },
  updateProfile(id: string, patch: { fullName: string | null; phone: string | null }) { commit(s => { const a = s.accounts.find(x => x.id === id); if (a) Object.assign(a, patch) }) },
}
