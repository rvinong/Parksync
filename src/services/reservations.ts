import { supabase } from '../lib/supabase'
import { demo, demoOps } from './demo'
import type { Reservation, ReservationInput, ReservationStatus } from '../types'

const COLUMNS = 'id, reservation_code, customer_name, contact_number, vehicle_plate, start_time, end_time, status, created_at, user_id, checked_in_at, completed_at, cancelled_at, parking_slots(slot_code)'
interface Row { id: string; reservation_code: string; customer_name: string; contact_number?: string; vehicle_plate: string | null; start_time: string; end_time: string; status: ReservationStatus; created_at: string; user_id?: string | null; checked_in_at?: string | null; completed_at?: string | null; cancelled_at?: string | null; slot_code?: string; parking_slots?: { slot_code: string } | null }
const toReservation = (r: Row): Reservation => ({ id: r.id, code: r.reservation_code, customer: r.customer_name, contact: r.contact_number ?? '', plate: r.vehicle_plate, slotId: r.slot_code ?? r.parking_slots?.slot_code ?? '—', start: r.start_time, end: r.end_time, status: r.status, createdAt: r.created_at, userId: r.user_id ?? null, checkedInAt: r.checked_in_at ?? null, completedAt: r.completed_at ?? null, cancelledAt: r.cancelled_at ?? null })

// Database error codes → sentences a driver can act on.
const MESSAGES: Record<string, string> = {
  PARKING_SLOT_UNAVAILABLE: 'That space was just taken or is out of service. Choose another available space.',
  RESERVATION_CONFLICT: 'That space is already booked for an overlapping time.',
  START_IN_PAST: 'Choose an arrival time that has not already passed.',
  INVALID_WINDOW: 'Bookings must end after they start and last at most 24 hours.',
  START_TOO_FAR: 'Bookings can start at most 7 days ahead.',
  TOO_MANY_ACTIVE: 'You already have 2 active bookings. Cancel one or wait until it ends.',
  RATE_LIMITED: 'Too many bookings from this connection. Please try again in an hour.',
  PIN_UNAVAILABLE: 'Please try again — we could not issue a PIN.',
  NOT_AUTHENTICATED: 'Please sign in first.',
  NOT_AUTHORIZED: 'Your account is not allowed to do that.',
}
export function friendlyError(reason: unknown) {
  const message = reason instanceof Error ? reason.message : typeof reason === 'object' && reason && 'message' in reason ? String((reason as { message: unknown }).message) : 'Something went wrong.'
  const code = Object.keys(MESSAGES).find(key => message.includes(key))
  return code ? MESSAGES[code] : message
}
const unwrap = <T,>({ data, error }: { data: T; error: unknown }) => { if (error) throw new Error(friendlyError(error)); return data }

// Demo mode only: with Supabase the database generates the PIN and stores only its keyed hash.
export function newAccessCodes() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 900000 + 100000
  return { pin: String(n) }
}

export async function createReservation(input: ReservationInput, userId: string | null): Promise<Reservation> {
  try {
    if (!supabase) return demoOps.createReservation(input, newAccessCodes(), userId)
    const data = unwrap(await supabase.rpc('create_reservation', { p_customer_name: input.customer, p_contact_number: input.contact, p_vehicle_plate: input.plate || null, p_parking_slot_code: input.slotId, p_reservation_date: input.start.slice(0, 10), p_start_time: input.start, p_end_time: input.end })) as { reservation: Row; pin: string }
    return { ...toReservation(data.reservation), contact: input.contact, access: { pin: data.pin } }
  } catch (reason) { throw new Error(friendlyError(reason)) }
}

export async function lookupReservation(code: string, pin: string): Promise<Reservation | null> {
  if (!supabase) return demoOps.lookup(code, pin)
  const rows = unwrap(await supabase.rpc('lookup_reservation', { p_reservation_code: code.trim(), p_pin: pin.trim() })) as Row[]
  return rows?.[0] ? toReservation(rows[0]) : null
}
export async function cancelWithCode(code: string, pin: string) {
  if (!supabase) return demoOps.cancel(r => r.code.toUpperCase() === code.trim().toUpperCase() && r.access?.pin === pin.trim(), 'customer')
  return unwrap(await supabase.rpc('cancel_reservation', { p_reservation_code: code.trim(), p_pin: pin.trim() })) as boolean
}
export async function cancelMyReservation(id: string, userId: string) {
  if (!supabase) return demoOps.cancel(r => r.id === id && r.userId === userId, 'account holder')
  return unwrap(await supabase.rpc('cancel_my_reservation', { p_reservation_id: id })) as boolean
}
export async function reissueAccess(id: string, userId: string): Promise<{ pin: string }> {
  const fail = () => new Error('A new PIN can only be issued for upcoming reservations on your account.')
  if (!supabase) { const access = newAccessCodes(); if (!demoOps.reissue(id, userId, access)) throw fail(); return access }
  const pin = unwrap(await supabase.rpc('reissue_reservation_access', { p_reservation_id: id })) as string | null
  if (!pin) throw fail()
  return { pin }
}

// RLS decides the rows: an operator receives every reservation, a customer only their own.
export async function fetchReservations(scope: { userId?: string; all?: boolean }): Promise<Reservation[]> {
  if (!supabase) {
    const all = demo.get().reservations
    return scope.all ? all : all.filter(r => r.userId && r.userId === scope.userId)
  }
  let query = supabase.from('reservations').select(COLUMNS).order('start_time', { ascending: false }).limit(500)
  if (!scope.all && scope.userId) query = query.eq('user_id', scope.userId)
  return (unwrap(await query) as unknown as Row[]).map(toReservation)
}
export function subscribeToReservations(onChange: () => void) {
  if (!supabase) return demo.subscribe(onChange)
  const client = supabase
  const channel = client.channel(`parksync-reservations-${crypto.randomUUID()}`).on('postgres_changes', { event: '*', schema: 'public', table: 'reservations' }, onChange).subscribe()
  return () => { void client.removeChannel(channel) }
}
// Operator only (checked by the database). Permanent: the PIN stops working and the bay is released.
export async function deleteReservation(id: string) {
  const ok = !supabase ? demoOps.deleteReservation(id) : unwrap(await supabase.rpc('admin_delete_reservation', { p_reservation_id: id })) as boolean
  if (!ok) throw new Error('That reservation no longer exists.')
}
export async function setReservationStatus(id: string, status: ReservationStatus) {
  if (!supabase) return demoOps.setReservationStatus(id, status)
  unwrap(await supabase.rpc('admin_set_reservation_status', { p_reservation_id: id, p_status: status }))
}
