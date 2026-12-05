// Shared pieces for the customer pages: entry-PIN display and the reservation fact list.
import type { ReactNode } from 'react'
import { fmtDate, fmtDateTime, fmtDuration, fmtTime } from '../lib/format'
import type { Reservation } from '../types'
import '../styles/customer.css'

// "14:30 – 16:30", or with the end date when the booking runs past midnight.
export function fmtWindow(startIso: string, endIso: string) {
  const sameDay = new Date(startIso).toDateString() === new Date(endIso).toDateString()
  return `${fmtTime(startIso)} – ${sameDay ? fmtTime(endIso) : fmtDateTime(endIso)}`
}

export function AccessCodes({ code, access, slotId }: { code: string; access: { pin: string }; slotId?: string }) {
  return <div className="cu-access">
    <div className="cu-codes">
      <div><span className="cu-code-label">Six-digit PIN</span><strong className="cu-pin" aria-label={`PIN ${access.pin.split('').join(' ')}`}>{access.pin}</strong></div>
      <div><span className="cu-code-label">Reservation code</span><strong className="cu-ref">{code}</strong></div>
      {slotId && <div><span className="cu-code-label">Space</span><strong className="cu-ref">{slotId}</strong></div>}
    </div>
  </div>
}

export function Facts({ items }: { items: [string, ReactNode, boolean?][] }) {
  return <dl className="cu-facts">{items.map(([label, value, mono]) => <div key={label}><dt>{label}</dt><dd className={mono ? 'ui-mono' : undefined}>{value}</dd></div>)}</dl>
}

export function reservationFacts(r: Reservation, extra: { showContact?: boolean } = {}): [string, ReactNode, boolean?][] {
  const items: [string, ReactNode, boolean?][] = [
    ['Space', r.slotId, true],
    ['Date', fmtDate(r.start)],
    ['Time', fmtWindow(r.start, r.end), true],
    ['Duration', fmtDuration(r.start, r.end), true],
    ['Code', r.code, true],
    ['Plate', r.plate || '—', true],
  ]
  if (extra.showContact) items.splice(4, 0, ['Name', r.customer])
  return items
}
