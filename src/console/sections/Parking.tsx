import { useMemo, useState } from 'react'
import { ParkingSquare, Wrench } from 'lucide-react'
import { STATUS, Twin } from '../../Landing'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { navigate } from '../../hooks/useRoute'
import { fmtAgo, fmtTimeSec, fmtDate } from '../../lib/format'
import { fetchLogs, subscribeToLogs } from '../../services/logs'
import { setSlotEnabled } from '../../services/parking'
import { fetchReservations, friendlyError, subscribeToReservations } from '../../services/reservations'
import type { LogEntry, ParkingSlot, Reservation } from '../../types'
import { Button, Card, Chip, ConfirmDialog, EmptyState, Loading, Notice, PageHeader, type Tone } from '../../ui'
import { notify } from '../../ui/toast'
import type { ConsoleContext } from '../context'
import '../../styles/console-ops.css'

const PARKING_EVENTS = new Set(['PARKING_SENSOR', 'SLOT_ENABLED', 'SLOT_MAINTENANCE'])
const HOLDING = new Set(['PENDING', 'CONFIRMED', 'CHECKED_IN'])
const SEVERITY: Record<LogEntry['severity'], Tone> = { INFO: 'demo', SUCCESS: 'ok', WARNING: 'held', ERROR: 'busy' }
const SENSOR: Record<ParkingSlot['sensorState'], string> = { CLEAR: 'Clear', VEHICLE_DETECTED: 'Vehicle detected', UNKNOWN: 'Unknown' }
const OCCUPANCY: Record<ParkingSlot['occupancy'], string> = { AVAILABLE: 'Empty', OCCUPIED: 'Occupied', UNAVAILABLE: 'Unavailable' }

export default function Parking({ ctx }: { ctx: ConsoleContext }) {
  const now = useNow()
  const reservations = useLiveData(() => fetchReservations({ all: true }), subscribeToReservations)
  const logs = useLiveData(() => fetchLogs(200), subscribeToLogs)
  const [pending, setPending] = useState<ParkingSlot | null>(null)
  const [busy, setBusy] = useState(false)

  // The reservation currently holding each space: a checked-in stay first, otherwise the earliest pending/confirmed one.
  const holder = useMemo(() => {
    const map = new Map<string, Reservation>()
    for (const r of reservations.data ?? []) {
      if (!HOLDING.has(r.status)) continue
      const current = map.get(r.slotId)
      if (!current || (r.status === 'CHECKED_IN' && current.status !== 'CHECKED_IN') || (current.status !== 'CHECKED_IN' && r.status !== 'CHECKED_IN' && Date.parse(r.start) < Date.parse(current.start))) map.set(r.slotId, r)
    }
    return map
  }, [reservations.data])
  const events = (logs.data ?? []).filter(l => PARKING_EVENTS.has(l.type)).slice(0, 12)

  const toggle = async () => {
    if (!pending) return
    const next = !pending.enabled
    setBusy(true)
    try {
      await setSlotEnabled(pending.id, next)
      notify(next ? `Slot ${pending.id} returned to service.` : `Slot ${pending.id} placed in maintenance.`, 'success')
      setPending(null)
    } catch (reason) {
      notify(`Could not update slot ${pending.id}: ${friendlyError(reason)}`, 'error')
    } finally { setBusy(false) }
  }

  return <div className="ui-stack">
    <PageHeader eyebrow="Operations" title="Parking" body="Live facility map and per-space detail. Display status combines maintenance, sensor occupancy and reservation holds; the raw values are listed separately below." />

    <Card title="Facility map" subtitle={ctx.feed.detail}>
      <Twin slots={ctx.slots} feed={ctx.feed} ready={ctx.parkingReady} onReserve={id => navigate(id ? `/reserve?slot=${encodeURIComponent(id)}` : '/reserve')} />
    </Card>

    <Card title="Spaces" subtitle="Maintenance blocks new bookings for a space but never overwrites its sensor occupancy — a vehicle detected in a space under maintenance still reads as detected.">
      {!ctx.parkingReady ? (ctx.feed.tone === 'error' ? <Notice tone="offline" title="Parking data unavailable">{ctx.feed.detail}</Notice> : <Loading label="Loading parking spaces…" />)
        : ctx.slots.length === 0 ? <EmptyState icon={<ParkingSquare size={20} />} title="No parking spaces are configured" />
        : <div className="ui-stack">
          {reservations.error && <Notice tone="warning" title="Reservation details unavailable">{reservations.error}</Notice>}
          <div className="ui-table-wrap"><table className="ui-table">
            <thead><tr>
              <th scope="col">Space</th><th scope="col">Display status</th><th scope="col">Physical occupancy</th><th scope="col">Sensor update</th><th scope="col">Reservation hold</th><th scope="col">Maintenance</th><th scope="col"><span className="ui-dim">Action</span></th>
            </tr></thead>
            <tbody>{ctx.slots.map(slot => {
              const meta = STATUS[slot.status]
              const r = holder.get(slot.id)
              return <tr key={slot.id}>
                <td><span className="ui-mono">{slot.id}</span><small>{slot.zone} row</small></td>
                <td><Chip tone={meta.tone as Tone}>{meta.label}</Chip></td>
                <td>{OCCUPANCY[slot.occupancy]}<small>Sensor: {SENSOR[slot.sensorState]}</small></td>
                <td>{slot.sensorUpdatedAt ? <time dateTime={slot.sensorUpdatedAt} title={new Date(slot.sensorUpdatedAt).toLocaleString()}>{fmtAgo(slot.sensorUpdatedAt, now)}</time> : <span className="ui-dim">No sensor reading</span>}</td>
                <td>{slot.reservationHold ? 'Held' : 'None'}{r ? <small><span className="ui-mono">{r.code}</span> · {r.customer}</small> : slot.reservationHold && reservations.loading ? <small>Loading…</small> : null}</td>
                <td>{slot.enabled ? 'In service' : <Chip tone="off">Maintenance</Chip>}</td>
                <td><div className="ui-actions"><Button variant="subtle" size="sm" icon={<Wrench size={14} />} onClick={() => setPending(slot)} aria-label={slot.enabled ? `Put slot ${slot.id} in maintenance` : `Return slot ${slot.id} to service`}>{slot.enabled ? 'Maintenance' : 'Return to service'}</Button></div></td>
              </tr>
            })}</tbody>
          </table></div>
        </div>}
    </Card>

    <Card title="Recent parking events" subtitle="Sensor changes and maintenance actions from the audit log.">
      {logs.loading && !logs.data ? <Loading label="Loading events…" />
        : logs.error && !logs.data ? <Notice tone="error" title="Could not load parking events">{logs.error}</Notice>
        : events.length === 0 ? <EmptyState title="No parking events yet" body="Sensor readings and maintenance changes are recorded here." />
        : <ul className="co-events">{events.map(l => <li key={l.id}>
          <time dateTime={l.timestamp} title={fmtDate(l.timestamp)}>{fmtTimeSec(l.timestamp)}</time>
          <div><strong>{l.type}</strong><span>{l.description}</span></div>
          <Chip tone={SEVERITY[l.severity]}>{l.severity}</Chip>
        </li>)}</ul>}
    </Card>

    <ConfirmDialog open={pending !== null} busy={busy} danger={pending?.enabled ?? false}
      title={pending?.enabled ? `Put slot ${pending.id} in maintenance?` : `Return slot ${pending?.id ?? ''} to service?`}
      body={pending?.enabled
        ? `Slot ${pending.id} will be shown as out of service and cannot be booked. Existing reservations are not cancelled, and the sensor keeps reporting occupancy.`
        : `Slot ${pending?.id ?? ''} becomes bookable again when its sensor reports it empty and no reservation holds it.`}
      confirmLabel={pending?.enabled ? 'Put in maintenance' : 'Return to service'}
      onConfirm={() => void toggle()} onClose={() => { if (!busy) setPending(null) }} />
  </div>
}
