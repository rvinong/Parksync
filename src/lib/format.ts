import type { ReservationStatus } from '../types'

export const fmtTime = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'
export const fmtTimeSec = (iso: string | number | null | undefined) => iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'
export const fmtDate = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) : '—'
export const fmtDateTime = (iso: string | null | undefined) => iso ? `${fmtDate(iso)} · ${fmtTime(iso)}` : '—'
export function fmtAgo(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return 'never'
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}
export const fmtDuration = (startIso: string, endIso: string) => { const h = (Date.parse(endIso) - Date.parse(startIso)) / 3600e3; return h >= 1 ? `${Math.round(h * 10) / 10} h` : `${Math.round(h * 60)} min` }
export const fmtNumber = (n: number | null | undefined, digits = 0) => n === null || n === undefined || !Number.isFinite(n) ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })

// Reservation status → label + semantic tone (tones map to the shared .tone-* palette).
export const RESERVATION_STATUS: Record<ReservationStatus, { label: string; tone: string }> = {
  PENDING: { label: 'Pending', tone: 'held' },
  CONFIRMED: { label: 'Confirmed', tone: 'ok' },
  CHECKED_IN: { label: 'Checked in', tone: 'demo' },
  COMPLETED: { label: 'Completed', tone: 'off' },
  CANCELLED: { label: 'Cancelled', tone: 'busy' },
  EXPIRED: { label: 'Expired', tone: 'off' },
}
// Customer-facing grouping: a confirmed booking whose window has started counts as active.
export function reservationPhase(r: { status: ReservationStatus; start: string; end: string }, now = Date.now()): 'upcoming' | 'active' | 'completed' | 'cancelled' {
  if (r.status === 'CANCELLED' || r.status === 'EXPIRED') return 'cancelled'
  if (r.status === 'COMPLETED') return 'completed'
  if (r.status === 'CHECKED_IN') return 'active'
  if (Date.parse(r.end) < now) return 'completed'
  return Date.parse(r.start) <= now ? 'active' : 'upcoming'
}
