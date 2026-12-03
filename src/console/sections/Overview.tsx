import { useMemo } from 'react'
import { CalendarClock, Cpu, DoorOpen, ParkingSquare, ScrollText, Thermometer } from 'lucide-react'
import { summarize } from '../../Landing'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { useTelemetry } from '../../hooks/useTelemetry'
import { fmtAgo, fmtDateTime, fmtNumber, fmtTimeSec } from '../../lib/format'
import { fetchControllerConfig, fetchDevices, hardwareSource, linkState, subscribeToConfig, subscribeToDevices, type Link } from '../../services/hardware'
import { fetchLogs, subscribeToLogs } from '../../services/logs'
import { fetchReservations, subscribeToReservations } from '../../services/reservations'
import type { DeviceStatus, LogEntry } from '../../types'
import { Button, Card, Chip, EmptyState, Loading, Notice, PageHeader, ReservationBadge, Stat, type Tone } from '../../ui'
import type { ConsoleContext } from '../context'
import '../../styles/console-ops.css'

const LINK: Record<Link, { tone: Tone; label: string }> = {
  online: { tone: 'ok', label: 'Online' }, stale: { tone: 'held', label: 'Stale' }, offline: { tone: 'busy', label: 'Offline' },
  never: { tone: 'off', label: 'Never seen' }, simulated: { tone: 'demo', label: 'Simulated' },
}
const SEVERITY: Record<LogEntry['severity'], Tone> = { INFO: 'demo', SUCCESS: 'ok', WARNING: 'held', ERROR: 'busy' }
const DEVICES: { id: DeviceStatus['deviceId']; label: string; role: string }[] = [
  { id: 'esp32-gateway', label: 'ESP32 gateway', role: 'Wi-Fi, QR/PIN verification, telemetry upload' },
  { id: 'arduino-uno', label: 'Arduino Uno', role: 'Fan PID loop, barrier actuation' },
]
const ACTIVE = new Set(['PENDING', 'CONFIRMED', 'CHECKED_IN'])

export default function Overview({ ctx }: { ctx: ConsoleContext }) {
  const now = useNow()
  const reservations = useLiveData(() => fetchReservations({ all: true }), subscribeToReservations)
  const devices = useLiveData(fetchDevices, subscribeToDevices)
  const config = useLiveData(fetchControllerConfig, subscribeToConfig)
  const logs = useLiveData(() => fetchLogs(8), subscribeToLogs)
  const telemetry = useTelemetry(config.data, config.data !== null)

  const parking = ctx.parkingReady ? summarize(ctx.slots) : null
  const show = (n: number | null | undefined) => parking ? fmtNumber(n) : '—'
  const simulated = hardwareSource === 'simulated'

  const res = useMemo(() => {
    const all = reservations.data ?? []
    const active = all.filter(r => ACTIVE.has(r.status))
    const upcoming = all.filter(r => (r.status === 'PENDING' || r.status === 'CONFIRMED') && Date.parse(r.end) > now).sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    return { active: active.length, checkedIn: active.filter(r => r.status === 'CHECKED_IN').length, upcoming }
  }, [reservations.data, now])

  const latest = telemetry.latest
  const tele = (n: number | undefined, digits = 0) => latest ? fmtNumber(n, digits) : '—'

  return <div className="ui-stack">
    <PageHeader eyebrow="Operations" title="Overview" body="Current state of the facility, bookings and controllers, read from the same data the rest of the console uses."
      actions={<>
        <Button variant="subtle" size="sm" icon={<ParkingSquare size={16} />} onClick={() => ctx.go('parking')}>Parking</Button>
        <Button variant="subtle" size="sm" icon={<CalendarClock size={16} />} onClick={() => ctx.go('reservations')}>Reservations</Button>
        <Button variant="subtle" size="sm" icon={<DoorOpen size={16} />} onClick={() => ctx.go('access')}>Entrance</Button>
        <Button variant="subtle" size="sm" icon={<ScrollText size={16} />} onClick={() => ctx.go('logs')}>Logs</Button>
      </>} />

    {!ctx.parkingReady && ctx.feed.tone === 'error' && <Notice tone="offline" title="Parking data unavailable">{ctx.feed.detail}</Notice>}

    <Card title="Parking" subtitle={ctx.parkingReady ? ctx.feed.detail : 'Figures appear once the parking service responds.'} actions={<Chip tone={ctx.feed.tone} pulse={ctx.feed.tone === 'live'}>{ctx.feed.chip}</Chip>}>
      <div className="ui-grid cols-3">
        <Stat label="Total spaces" value={show(parking?.total)} />
        <Stat label="Available" value={show(parking?.available)} tone={parking ? 'ok' : undefined} />
        <Stat label="Occupied" value={show(parking?.occupied)} tone={parking ? 'busy' : undefined} hint="Vehicle detected by sensor" />
        <Stat label="Reserved" value={show(parking?.reserved)} tone={parking ? 'held' : undefined} hint="Held for an arrival" />
        <Stat label="Out of service" value={show(parking?.offline)} tone={parking ? 'off' : undefined} hint="Maintenance or sensor unavailable" />
        <Stat label="Utilization" value={parking && parking.occupancy !== null ? parking.occupancy : '—'} unit={parking && parking.occupancy !== null ? '%' : undefined} hint="Occupied ÷ in-service spaces" />
      </div>
    </Card>

    <div className="ui-grid cols-2">
      <Card title="Reservations" subtitle="Active = pending, confirmed or checked in." actions={<Button variant="subtle" size="sm" onClick={() => ctx.go('reservations')}>Open</Button>}>
        {reservations.loading && !reservations.data ? <Loading label="Loading reservations…" />
          : reservations.error && !reservations.data ? <Notice tone="error" title="Could not load reservations" action={<Button variant="subtle" size="sm" onClick={() => void reservations.refresh()}>Retry</Button>}>{reservations.error}</Notice>
          : <div className="ui-stack">
            {reservations.error && <Notice tone="warning" title="Showing the last loaded reservations">{reservations.error}</Notice>}
            <div className="ui-grid cols-2 keep-2">
              <Stat label="Active" value={res.active} />
              <Stat label="Checked in" value={res.checkedIn} tone="demo" />
            </div>
            <div>
              <h3 className="ui-stat-label" style={{ marginBottom: 10 }}>Next arrivals</h3>
              {res.upcoming.length === 0 ? <EmptyState title="No upcoming arrivals" body="Confirmed bookings that have not started or checked in appear here." />
                : <div className="ui-table-wrap"><table className="ui-table">
                  <thead><tr><th scope="col">Arrival</th><th scope="col">Code</th><th scope="col">Slot</th><th scope="col">Status</th></tr></thead>
                  <tbody>{res.upcoming.slice(0, 5).map(r => <tr key={r.id}>
                    <td>{fmtDateTime(r.start)}<small>{r.customer}</small></td>
                    <td className="ui-mono">{r.code}</td>
                    <td className="ui-mono">{r.slotId}</td>
                    <td><ReservationBadge status={r.status} /></td>
                  </tr>)}</tbody>
                </table></div>}
            </div>
          </div>}
      </Card>

      <Card title="Hardware" subtitle={simulated ? 'Hardware data is simulated — no physical device is connected to this console.' : 'Link state from the last heartbeat each device sent through the gateway.'} actions={<Button variant="subtle" size="sm" onClick={() => ctx.go('iot')}>IoT monitoring</Button>}>
        {devices.loading && !devices.data ? <Loading label="Loading devices…" />
          : devices.error && !devices.data ? <Notice tone="error" title="Could not load device status">{devices.error}</Notice>
          : <div className="ui-stack">
            {DEVICES.map(d => {
              const row = devices.data?.find(x => x.deviceId === d.id)
              const link = linkState(row?.lastSeenAt ?? null, now)
              return <div key={d.id} className="ui-row">
                <Cpu size={18} aria-hidden="true" className="ui-dim" />
                <div style={{ flex: 1, minWidth: 0 }}><strong>{d.label}</strong><p className="ui-muted" style={{ fontSize: 13 }}>{link === 'simulated' ? d.role : row?.lastSeenAt ? `Last heartbeat ${fmtAgo(row.lastSeenAt, now)}` : 'No heartbeat received yet'}</p></div>
                <Chip tone={LINK[link].tone}>{LINK[link].label}</Chip>
              </div>
            })}
          </div>}
      </Card>
    </div>

    <Card title="Latest telemetry" subtitle={simulated ? 'Values come from the in-browser controller model, not from a device.' : latest ? `Last sample ${fmtAgo(new Date(latest.timestamp).toISOString(), now)}` : 'Waiting for the first telemetry row from the ESP32 gateway.'}
      actions={<>{simulated && <Chip tone="held">Simulated</Chip>}<Button variant="subtle" size="sm" onClick={() => ctx.go('ventilation')}>Ventilation</Button></>}>
      {config.error && !config.data ? <Notice tone="error" title="Could not load controller configuration">{config.error}</Notice>
        : <div className="ui-stack">
          {telemetry.error && <Notice tone="error" title="Telemetry unavailable">{telemetry.error}</Notice>}
          {!latest && !telemetry.error && (telemetry.loaded && config.data ? <Notice tone="info" title="No telemetry yet">Readings appear here as soon as the first sample arrives.</Notice> : <Loading label="Loading telemetry…" />)}
          <div className="ui-grid cols-4">
            <Stat label="Temperature" icon={<Thermometer size={13} />} value={tele(latest?.temperature, 1)} unit={latest ? '°C' : undefined} />
            <Stat label="Actual RPM" value={tele(latest?.actual)} />
            <Stat label="Target RPM" value={tele(latest?.target)} />
            <Stat label="Controller mode" value={latest?.mode ?? '—'} hint={config.data ? `Configured: ${config.data.mode}` : undefined} />
          </div>
        </div>}
    </Card>

    <Card title="Recent system events" subtitle="Latest entries in the audit log." actions={<Button variant="subtle" size="sm" onClick={() => ctx.go('logs')}>All logs</Button>}>
      {logs.loading && !logs.data ? <Loading label="Loading events…" />
        : logs.error && !logs.data ? <Notice tone="error" title="Could not load events">{logs.error}</Notice>
        : !logs.data?.length ? <EmptyState title="No events recorded yet" />
        : <ul className="co-events">{logs.data.map(l => <li key={l.id}>
          <time dateTime={l.timestamp}>{fmtTimeSec(l.timestamp)}</time>
          <div><strong>{l.type}</strong><span>{l.description}</span></div>
          <Chip tone={SEVERITY[l.severity]}>{l.severity}</Chip>
        </li>)}</ul>}
    </Card>
  </div>
}
