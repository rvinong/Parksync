import { useState, type FormEvent } from 'react'
import { DoorClosed, DoorOpen, Lock, LockOpen, OctagonX, ShieldCheck } from 'lucide-react'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { fmtAgo, fmtDate, fmtDateTime, fmtTimeSec, RESERVATION_STATUS } from '../../lib/format'
import { fetchCommands, fetchDevices, hardwareSource, linkState, queueCommand, subscribeToCommands, subscribeToDevices, type Link } from '../../services/hardware'
import { fetchLogs, subscribeToLogs } from '../../services/logs'
import { fetchReservations, friendlyError, setReservationStatus, subscribeToReservations } from '../../services/reservations'
import type { CommandStatus, GateState, HardwareCommand, LogEntry, Reservation } from '../../types'
import { Button, Card, Chip, ConfirmDialog, EmptyState, Field, Loading, Notice, PageHeader, ReservationBadge, type Tone } from '../../ui'
import { notify } from '../../ui/toast'
import type { ConsoleContext } from '../context'
import '../../styles/console-ops.css'

type GateAction = 'OPEN' | 'CLOSE' | 'STOP' | 'LOCK' | 'UNLOCK'
const GATE: { action: GateAction; label: string; icon: typeof DoorOpen; confirm?: string }[] = [
  { action: 'OPEN', label: 'Open', icon: DoorOpen },
  { action: 'CLOSE', label: 'Close', icon: DoorClosed },
  { action: 'STOP', label: 'Stop', icon: OctagonX },
  { action: 'LOCK', label: 'Lock', icon: Lock, confirm: 'The Arduino will refuse every OPEN — including drivers with a valid PIN — until you unlock it. Locking does not move the arm; close the gate first if it is open.' },
  { action: 'UNLOCK', label: 'Unlock', icon: LockOpen, confirm: 'Verified arrivals and operator commands can open the gate again.' },
]
const GATE_STATE: Record<GateState, { tone: Tone; label: string }> = {
  CLOSED: { tone: 'ok', label: 'Closed' }, OPEN: { tone: 'held', label: 'Open' }, OPENING: { tone: 'sync', label: 'Opening' },
  CLOSING: { tone: 'sync', label: 'Closing' }, UNKNOWN: { tone: 'off', label: 'Unknown' }, FAULT: { tone: 'busy', label: 'Fault' },
}
const simulated = hardwareSource === 'simulated'
const COMMAND: Record<CommandStatus, { tone: Tone; label: string; detail: (c: HardwareCommand) => string }> = {
  PENDING: { tone: 'held', label: 'Queued', detail: () => 'Queued — waiting for device acknowledgement.' },
  ACKNOWLEDGED: { tone: 'ok', label: 'Acknowledged', detail: c => `${simulated ? 'Acknowledged by the simulator' : 'Acknowledged — the Arduino applied the command'}${c.acknowledgedAt ? ` at ${fmtTimeSec(c.acknowledgedAt)}` : ''}.` },
  FAILED: { tone: 'busy', label: 'Failed', detail: c => `The device rejected the command${c.error ? `: ${c.error}` : '.'}` },
  EXPIRED: { tone: 'off', label: 'Expired', detail: c => `The device did not pick the command up before it expired, so it was not applied${c.error ? ` (${c.error})` : ''}.` },
}
const LINK: Record<Link, { tone: Tone; label: string }> = {
  online: { tone: 'ok', label: 'Online' }, stale: { tone: 'held', label: 'Stale' }, offline: { tone: 'busy', label: 'Offline' },
  never: { tone: 'off', label: 'Never seen' }, simulated: { tone: 'demo', label: 'Simulated' },
}
const VERIFY_EVENTS = new Set(['PIN_VERIFIED', 'ACCESS_DENIED', 'RESERVATION_CHECKED_IN'])
const SEVERITY: Record<LogEntry['severity'], Tone> = { INFO: 'demo', SUCCESS: 'ok', WARNING: 'held', ERROR: 'busy' }
const actionOf = (c: HardwareCommand) => String(c.payload?.action ?? '—')

export default function Access({ ctx }: { ctx: ConsoleContext }) {
  void ctx
  const now = useNow()
  const commands = useLiveData(() => fetchCommands({ type: 'GATE' }), subscribeToCommands)
  const devices = useLiveData(fetchDevices, subscribeToDevices)
  const logs = useLiveData(() => fetchLogs(200), subscribeToLogs)
  const reservations = useLiveData(() => fetchReservations({ all: true }), subscribeToReservations)

  const [queueing, setQueueing] = useState<GateAction | null>(null)
  const [confirmGate, setConfirmGate] = useState<GateAction | null>(null)
  const [lastId, setLastId] = useState<number | null>(null)
  const [queueError, setQueueError] = useState<string | null>(null)

  const [code, setCode] = useState('')
  const [lookup, setLookup] = useState<{ reservation: Reservation | null; searched: string } | null>(null)
  const [checkInOpen, setCheckInOpen] = useState(false)
  const [checkingIn, setCheckingIn] = useState(false)

  const gateCommands = (commands.data ?? []).filter(c => c.type === 'GATE')
  const latest = lastId !== null ? gateCommands.find(c => c.id === lastId) ?? null : null
  const events = (logs.data ?? []).filter(l => VERIFY_EVENTS.has(l.type)).slice(0, 15)
  const esp = linkState(devices.data?.find(d => d.deviceId === 'esp32-gateway')?.lastSeenAt ?? null, now)
  const unoDevice = devices.data?.find(d => d.deviceId === 'arduino-uno')
  const uno = linkState(unoDevice?.lastSeenAt ?? null, now)
  const gate = unoDevice?.gate ?? null

  const sendGate = async (action: GateAction) => {
    setQueueing(action); setQueueError(null)
    try {
      const command = await queueCommand('GATE', { action })
      setLastId(command.id)
      notify(`Gate ${action} queued — waiting for device acknowledgement.`, 'info')
      setConfirmGate(null)
      void commands.refresh()
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Could not queue the command.'
      setQueueError(message); setConfirmGate(null)
      notify(`Gate ${action} was not queued: ${message}`, 'error')
    } finally { setQueueing(null) }
  }

  const find = (e: FormEvent) => {
    e.preventDefault()
    const wanted = code.trim().toUpperCase()
    if (!wanted || !reservations.data) return
    setLookup({ reservation: reservations.data.find(r => r.code.toUpperCase() === wanted) ?? null, searched: wanted })
  }
  // Re-read from the live list so the result reflects realtime changes after lookup.
  const found = lookup?.reservation ? reservations.data?.find(r => r.id === lookup.reservation!.id) ?? lookup.reservation : null
  const canCheckIn = found !== null && (found.status === 'PENDING' || found.status === 'CONFIRMED')

  const checkIn = async () => {
    if (!found) return
    setCheckingIn(true)
    try {
      await setReservationStatus(found.id, 'CHECKED_IN')
      notify(`Reservation ${found.code} checked in.`, 'success')
      setCheckInOpen(false)
      void reservations.refresh()
    } catch (reason) {
      setCheckInOpen(false)
      notify(`Could not check in ${found.code}: ${friendlyError(reason)}`, 'error')
    } finally { setCheckingIn(false) }
  }

  return <div className="ui-stack">
    <PageHeader eyebrow="Operations" title="Entrance & access" body="Queue barrier commands, follow their acknowledgement, and review verification activity at the entrance." />

    <Notice tone="info" title="How entrance verification works">
      The ESP32 at the entrance takes the driver's PIN on its keypad and verifies it through the hardware gateway (an Edge Function holding the gateway token). Only a confirmed reservation inside its window — from 15 minutes before start until end — is accepted and checked in. The ESP32 then has the Arduino open the barrier, and closes it once the booked bay detects the car (or after 30 seconds).
    </Notice>

    <div className="ui-grid cols-2">
      <Card title="Gate controls" subtitle="Commands are queued in the database; the ESP32 collects them and forwards them to the Arduino."
        actions={<><Chip tone={LINK[esp].tone}>ESP32 · {LINK[esp].label}</Chip><Chip tone={LINK[uno].tone}>Arduino · {LINK[uno].label}</Chip></>}>
        <div className="ui-stack">
          {simulated && <Notice tone="info" title="Simulated hardware">Commands are acknowledged by the in-browser simulator. No physical gate is driven.</Notice>}
          {!simulated && (esp === 'offline' || esp === 'never') && <Notice tone="warning" title="ESP32 not reporting">Commands stay queued until the gateway is back online and may expire before then.</Notice>}
          <div className="co-gate-state" role="status" aria-live="polite">
            <span className="ui-muted">Barrier</span>
            {gate ? <><Chip tone={GATE_STATE[gate.state].tone} pulse={gate.state === 'OPENING' || gate.state === 'CLOSING'}>{GATE_STATE[gate.state].label}</Chip>{gate.locked && <Chip tone="busy">Locked</Chip>}
              <span className="co-count">{simulated ? 'simulated' : `timed estimate · ${fmtAgo(gate.at, now)}${uno === 'online' ? '' : ' · last known'}`}</span></>
              : <span className="co-count">Not reported yet</span>}
          </div>
          <div className="co-gate">{GATE.map(g => <Button key={g.action} variant={g.action === 'STOP' ? 'danger' : g.action === 'OPEN' ? 'primary' : 'ghost'} icon={<g.icon size={16} />}
            loading={queueing === g.action} disabled={queueing !== null && queueing !== g.action}
            onClick={() => g.confirm ? setConfirmGate(g.action) : void sendGate(g.action)}>{g.label}</Button>)}</div>
          <p className="ui-muted" style={{ fontSize: 13, lineHeight: 1.5 }}>There are no limit switches: the arm runs for a calibrated time and stops, so Open and Closed are timed estimates. Look at the gate before relying on them. After a power cut the state is Unknown until the next Close.</p>
          {queueError && <Notice tone="error" title="Command not queued">{queueError}</Notice>}
          {latest && <div className={`co-cmd tone-${COMMAND[latest.status].tone}`} role="status" aria-live="polite">
            <div className="ui-row"><strong>Gate {actionOf(latest)}</strong><span className="ui-spacer" /><Chip tone={COMMAND[latest.status].tone} pulse={latest.status === 'PENDING'}>{COMMAND[latest.status].label}</Chip></div>
            <p>{COMMAND[latest.status].detail(latest)}</p>
            <p className="co-count">#{latest.id} · queued {fmtAgo(latest.createdAt, now)}</p>
          </div>}
        </div>
      </Card>

      <Card title="Manual check-in" subtitle="For a driver who cannot enter their PIN. This only updates the reservation; open the gate separately if needed.">
        <div className="ui-stack">
          <form className="co-toolbar" style={{ marginBottom: 0 }} onSubmit={find}>
            <Field label="Reservation code">{id => <input id={id} value={code} onChange={e => { setCode(e.target.value); setLookup(null) }} placeholder="PS-XXXXX" autoComplete="off" spellCheck={false} />}</Field>
            <Button type="submit" variant="ghost" disabled={!code.trim() || !reservations.data} loading={reservations.loading && !reservations.data}>Find</Button>
          </form>
          {reservations.error && !reservations.data && <Notice tone="error" title="Could not load reservations">{reservations.error}</Notice>}
          {lookup && !found && <Notice tone="warning" title="No reservation found">No reservation has the code {lookup.searched}.</Notice>}
          {found && <div className="ui-stack">
            <dl className="co-dl">
              <div><dt>Code</dt><dd className="ui-mono">{found.code}</dd></div>
              <div><dt>Status</dt><dd><ReservationBadge status={found.status} /></dd></div>
              <div><dt>Customer</dt><dd>{found.customer}</dd></div>
              <div><dt>Slot</dt><dd className="ui-mono">{found.slotId}</dd></div>
              <div><dt>Window</dt><dd>{fmtDateTime(found.start)} – {fmtDateTime(found.end)}</dd></div>
            </dl>
            {canCheckIn ? <div className="ui-row"><Button icon={<ShieldCheck size={16} />} onClick={() => setCheckInOpen(true)}>Check in {found.code}</Button></div>
              : <Notice tone="info">Only pending or confirmed reservations can be checked in. This one is {RESERVATION_STATUS[found.status].label.toLowerCase()}.</Notice>}
          </div>}
        </div>
      </Card>
    </div>

    <Card title="Recent gate commands" subtitle="Status as recorded by the hardware gateway.">
      {commands.loading && !commands.data ? <Loading label="Loading commands…" />
        : commands.error && !commands.data ? <Notice tone="error" title="Could not load commands">{commands.error}</Notice>
        : gateCommands.length === 0 ? <EmptyState title="No gate commands yet" body="Commands you queue appear here with their acknowledgement status." />
        : <div className="ui-table-wrap"><table className="ui-table">
          <thead><tr><th scope="col">Queued</th><th scope="col">Action</th><th scope="col">Status</th><th scope="col">Acknowledged</th><th scope="col">Error</th></tr></thead>
          <tbody>{gateCommands.map(c => <tr key={c.id}>
            <td>{fmtTimeSec(c.createdAt)}<small>{fmtDate(c.createdAt)}</small></td>
            <td className="ui-mono">{actionOf(c)}</td>
            <td><Chip tone={COMMAND[c.status].tone}>{COMMAND[c.status].label}</Chip>{c.status === 'PENDING' && <small>Waiting for device acknowledgement</small>}</td>
            <td>{fmtTimeSec(c.acknowledgedAt)}</td>
            <td>{c.error ?? '—'}</td>
          </tr>)}</tbody>
        </table></div>}
    </Card>

    <Card title="Verification activity" subtitle="PIN results from the entrance, plus check-ins from the console.">
      {logs.loading && !logs.data ? <Loading label="Loading activity…" />
        : logs.error && !logs.data ? <Notice tone="error" title="Could not load activity">{logs.error}</Notice>
        : events.length === 0 ? <EmptyState title="No verification activity yet" body="Entrance verifications and check-ins are recorded here." />
        : <ul className="co-events">{events.map(l => <li key={l.id}>
          <time dateTime={l.timestamp} title={fmtDate(l.timestamp)}>{fmtTimeSec(l.timestamp)}</time>
          <div><strong>{l.type}</strong><span>{l.description}</span></div>
          <Chip tone={SEVERITY[l.severity]}>{l.severity}</Chip>
        </li>)}</ul>}
    </Card>

    <ConfirmDialog open={confirmGate !== null} danger={confirmGate === 'LOCK'} busy={queueing !== null}
      title={confirmGate === 'LOCK' ? 'Lock the gate?' : 'Unlock the gate?'} body={GATE.find(g => g.action === confirmGate)?.confirm ?? ''}
      confirmLabel={confirmGate === 'LOCK' ? 'Queue lock' : 'Queue unlock'} onConfirm={() => { if (confirmGate) void sendGate(confirmGate) }} onClose={() => { if (queueing === null) setConfirmGate(null) }} />
    <ConfirmDialog open={checkInOpen} busy={checkingIn} title={`Check in ${found?.code ?? ''}?`}
      body={found ? `${found.customer} on slot ${found.slotId} is marked as arrived. The gate is not opened by this action.` : ''}
      confirmLabel="Check in" onConfirm={() => void checkIn()} onClose={() => { if (!checkingIn) setCheckInOpen(false) }} />
  </div>
}
