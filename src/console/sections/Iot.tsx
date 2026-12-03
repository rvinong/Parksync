// IoT monitoring: link state of the ESP32 gateway and Arduino Uno, sensor readings, the command queue and
// communication errors. Link state is always derived from heartbeat age — a past success never shows as online.
import { useMemo } from 'react'
import { AlertTriangle, Cpu, Fan, ListChecks, RefreshCw, Router, Thermometer } from 'lucide-react'
import '../../styles/console-iot.css'
import type { ConsoleContext } from '../context'
import { Button, Card, Chip, EmptyState, Loading, Notice, PageHeader, Stat, type Tone } from '../../ui'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { useTelemetry } from '../../hooks/useTelemetry'
import { OFFLINE_AFTER_MS, STALE_AFTER_MS, fetchCommands, fetchControllerConfig, fetchDevices, hardwareSource, linkState, subscribeToCommands, subscribeToConfig, subscribeToDevices, type Link } from '../../services/hardware'
import { fetchLogs, subscribeToLogs } from '../../services/logs'
import { fmtAgo, fmtDateTime, fmtNumber, fmtTimeSec } from '../../lib/format'
import type { DeviceStatus, ParkingSlot } from '../../types'
import { CommandChip } from '../iot/commands'
import { LINK_META, commandTypeLabel, dutyPct, fmtSeconds, fmtUptime, payloadSummary, rssiQuality, sampleAge } from '../iot/util'

const simulated = hardwareSource === 'simulated'
const COMM_ERRORS = ['HARDWARE_ERROR', 'COMMAND_FAILED', 'FAN_FAULT']
const DEVICE_META: Record<DeviceStatus['deviceId'], { name: string; role: string; icon: typeof Cpu }> = {
  'esp32-gateway': { name: 'ESP32 gateway', role: 'Wi-Fi bridge: posts telemetry and heartbeats to the Edge Function and polls for operator commands.', icon: Router },
  'arduino-uno': { name: 'Arduino Uno', role: 'Fan controller: reads the DHT11, runs the PID loop locally, drives PWM and reads the tachometer.', icon: Cpu },
}
const LINK_TEXT: Record<Link, string> = {
  online: `Heartbeat received within the last ${STALE_AFTER_MS / 1000} s.`,
  stale: `No heartbeat for more than ${STALE_AFTER_MS / 1000} s — the readings below may be out of date.`,
  offline: `No heartbeat for more than ${OFFLINE_AFTER_MS / 1000} s. Treat the device as disconnected.`,
  never: 'No heartbeat has ever been recorded for this device.',
  simulated: 'No physical device is connected — the in-browser controller model stands in for it.',
}
const SENSOR_TONE: Record<ParkingSlot['sensorState'], { tone: Tone; label: string }> = {
  CLEAR: { tone: 'ok', label: 'Clear' },
  VEHICLE_DETECTED: { tone: 'busy', label: 'Vehicle detected' },
  UNKNOWN: { tone: 'off', label: 'Unknown' },
}

function DeviceCard({ device, now }: { device: DeviceStatus; now: number }) {
  const link = linkState(device.lastSeenAt, now)
  const meta = DEVICE_META[device.deviceId]
  const Icon = meta.icon
  const quality = rssiQuality(device.rssi)
  return <Card className="ci-card" tone={LINK_META[link].tone} title={<span className="ui-row"><Icon size={18} aria-hidden="true" />{meta.name}</span>} subtitle={meta.role} actions={<Chip tone={LINK_META[link].tone} pulse={link === 'online'}>{LINK_META[link].label}</Chip>}>
    <p className="ci-note">{LINK_TEXT[link]}</p>
    <dl className="ci-kv ci-device-meta">
      <dt>Last heartbeat</dt><dd>{simulated ? 'n/a (simulated)' : fmtAgo(device.lastSeenAt, now)}{device.lastSeenAt && <small>{fmtDateTime(device.lastSeenAt)} · {fmtTimeSec(device.lastSeenAt)}</small>}</dd>
      <dt>Firmware</dt><dd>{device.firmwareVersion ?? '—'}</dd>
      <dt>Wi-Fi RSSI</dt><dd>{device.rssi === null ? '—' : `${device.rssi} dBm`}{quality && <small>{quality} signal</small>}</dd>
      <dt>Uptime</dt><dd>{fmtUptime(device.uptimeSeconds)}{device.uptimeSeconds !== null && <small>as of last heartbeat</small>}</dd>
      <dt>Last error</dt><dd className={device.lastError ? 'ci-error-text' : undefined}>{device.lastError ?? 'none reported'}{device.lastErrorAt && <small>{fmtDateTime(device.lastErrorAt)} · {fmtAgo(device.lastErrorAt, now)}</small>}</dd>
    </dl>
  </Card>
}

export default function Iot({ ctx }: { ctx: ConsoleContext }) {
  const now = useNow(1000)
  const devices = useLiveData(fetchDevices, subscribeToDevices)
  const commands = useLiveData(fetchCommands, subscribeToCommands)
  const logs = useLiveData(() => fetchLogs(200), subscribeToLogs)
  const config = useLiveData(fetchControllerConfig, subscribeToConfig)
  const telemetry = useTelemetry()
  const latest = telemetry.latest
  const { age, stale } = sampleAge(latest, now)
  const commErrors = useMemo(() => (logs.data ?? []).filter(l => COMM_ERRORS.includes(l.type)).slice(0, 20), [logs.data])
  const refreshAll = () => { void devices.refresh(); void commands.refresh(); void logs.refresh() }
  const fan = latest?.fanStatus
  const valueTone = (tone: Tone) => stale ? 'off' : tone

  return <>
    <PageHeader eyebrow="Facility systems" title="IoT monitoring" body="Link health of the ESP32 gateway and Arduino Uno, live sensor readings, and every command queued for the hardware." actions={<Button variant="ghost" size="sm" icon={<RefreshCw size={15} />} onClick={refreshAll}>Refresh</Button>} />
    <div className="ui-stack">
      {simulated && <Notice tone="info" title="Simulated hardware — no ESP32 or Arduino is connected">Readings on this page come from the in-browser controller model, and commands are acknowledged by that simulator after a short delay. Configure a Supabase project in hardware mode to monitor real devices.</Notice>}

      <Card title="Link thresholds" subtitle="Device state is computed in the browser from the age of the last heartbeat, never from a status the device reports about itself.">
        <ul className="ci-thresholds">
          <li><Chip tone="ok">Online</Chip>≤ {STALE_AFTER_MS / 1000} s since last heartbeat</li>
          <li><Chip tone="held">Stale</Chip>≤ {OFFLINE_AFTER_MS / 1000} s</li>
          <li><Chip tone="busy">Offline</Chip>older than {OFFLINE_AFTER_MS / 1000} s</li>
          <li><Chip tone="off">Never seen</Chip>no heartbeat on record</li>
        </ul>
      </Card>

      {devices.loading && !devices.data ? <Card><Loading label="Loading device status…" /></Card>
        : devices.error && !devices.data ? <Notice tone="error" title="Device status unavailable" action={<Button variant="subtle" size="sm" onClick={() => void devices.refresh()}>Retry</Button>}>{devices.error}</Notice>
        : <div className="ui-grid cols-2">
          {(['esp32-gateway', 'arduino-uno'] as const).map(id => {
            const d = devices.data?.find(x => x.deviceId === id) ?? { deviceId: id, lastSeenAt: null, firmwareVersion: null, rssi: null, uptimeSeconds: null, lastError: null, lastErrorAt: null }
            return <DeviceCard key={id} device={d} now={now} />
          })}
        </div>}
      {devices.error && devices.data && <Notice tone="warning" title="Could not refresh device status">{devices.error} — showing the last loaded values; link state keeps ageing from those heartbeats.</Notice>}

      <Card className="ci-card" title={<span className="ui-row"><Thermometer size={18} aria-hidden="true" />Ventilation sensors & fan</span>}
        subtitle={latest ? `Latest telemetry sample ${fmtSeconds(age)} ago (${fmtTimeSec(latest.timestamp)})` : 'Newest telemetry sample from the Arduino via the gateway'}
        actions={latest ? <Chip tone={stale ? 'held' : simulated ? 'demo' : 'live'} pulse={!stale}>{stale ? 'Stale sample' : simulated ? 'Simulated' : 'Fresh'}</Chip> : undefined}>
        {!telemetry.loaded ? <Loading label="Loading telemetry…" />
          : telemetry.error && !latest ? <Notice tone="error" title="Telemetry unavailable">{telemetry.error}</Notice>
          : !latest ? <EmptyState icon={<Fan size={22} />} title="No telemetry received yet" body="The gateway has not posted any fan telemetry. Readings appear here as soon as the first sample arrives." />
          : <div className="ui-stack">
            {stale && <Notice tone="warning" title="Telemetry is stale">The newest sample is {fmtSeconds(age)} old (threshold {STALE_AFTER_MS / 1000} s). The values below are the last reported ones, not the current state of the fan.</Notice>}
            <div className="ui-grid cols-3">
              <Stat label="DHT11 temperature" value={fmtNumber(latest.temperature, 1)} unit="°C" tone={valueTone('ok')} hint={`${latest.humidity !== null && latest.humidity !== undefined ? `Humidity ${fmtNumber(latest.humidity)} % · ` : ''}Sample age ${fmtSeconds(age)}`} />
              <Stat label="Fan status" value={fan ?? '—'} tone={valueTone(fan === 'ON' ? 'ok' : fan === 'FAULT' ? 'error' : 'off')} hint={fan ? (fan === 'FAULT' ? 'Arduino reported a fan fault' : 'As reported by the Arduino') : 'Not reported in telemetry'} />
              <Stat label="Actual RPM" value={fmtNumber(latest.actual)} unit="rpm" tone={valueTone('demo')} hint="Tachometer feedback" />
              <Stat label="Target RPM" value={fmtNumber(latest.target)} unit="rpm" hint={latest.mode ? `Selected by the Arduino in ${latest.mode}` : 'Controller setpoint'} />
              <Stat label="PWM output" value={fmtNumber(latest.pwm)} unit={`/ 255 · ${dutyPct(latest.pwm)}%`} hint="Duty cycle driving the fan" />
              <Stat label="RPM error" value={`${latest.error > 0 ? '+' : ''}${fmtNumber(latest.error)}`} unit="rpm" tone={valueTone(Math.abs(latest.error) <= Math.max(50, latest.target * 0.05) ? 'ok' : 'held')} hint="Target − actual" />
            </div>
          </div>}
      </Card>

      <Card title="Parking bay sensors" subtitle="Occupancy sensors reported through the gateway. Age is the time since the sensor's last reading.">
        {!ctx.parkingReady ? <Loading label="Loading parking sensors…" />
          : ctx.slots.length === 0 ? <EmptyState title="No parking sensors" body="No parking slots are configured." />
          : <div className="ui-table-wrap"><table className="ui-table">
            <thead><tr><th scope="col">Slot</th><th scope="col">Zone</th><th scope="col">Sensor</th><th scope="col">Last reading</th></tr></thead>
            <tbody>{ctx.slots.map(s => <tr key={s.id}>
              <td><strong>{s.label}</strong>{!s.enabled && <small>In maintenance</small>}</td>
              <td>{s.zone}</td>
              <td><Chip tone={SENSOR_TONE[s.sensorState].tone}>{SENSOR_TONE[s.sensorState].label}</Chip></td>
              <td className="ui-mono">{fmtAgo(s.sensorUpdatedAt, now)}{s.sensorUpdatedAt && <small>{fmtDateTime(s.sensorUpdatedAt)}</small>}</td>
            </tr>)}</tbody>
          </table></div>}
      </Card>

      <Card className="ci-card" title={<span className="ui-row"><ListChecks size={18} aria-hidden="true" />Command queue</span>} subtitle="Commands wait as Pending until the Arduino acknowledges them through the gateway; the gateway expires commands it does not pick up in time.">
        {commands.loading && !commands.data ? <Loading label="Loading commands…" />
          : commands.error && !commands.data ? <Notice tone="error" title="Command queue unavailable" action={<Button variant="subtle" size="sm" onClick={() => void commands.refresh()}>Retry</Button>}>{commands.error}</Notice>
          : !commands.data?.length ? <EmptyState icon={<ListChecks size={22} />} title="No commands queued yet" body="Controller changes and fan start/stop from Ventilation & PID appear here." action={<Button variant="ghost" size="sm" onClick={() => ctx.go('ventilation')}>Open Ventilation & PID</Button>} />
          : <div className="ui-table-wrap"><table className="ui-table">
            <thead><tr><th scope="col">Type</th><th scope="col">Payload</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Acknowledged</th><th scope="col">Error</th></tr></thead>
            <tbody>{commands.data.map(c => <tr key={c.id}>
              <td><strong>{commandTypeLabel(c.type)}</strong><small className="ui-mono">#{c.id} · {c.type}</small></td>
              <td className="ui-mono" style={{ minWidth: 180 }}>{payloadSummary(c.type, c.payload)}</td>
              <td><CommandChip status={c.status} /></td>
              <td className="ui-mono">{fmtTimeSec(c.createdAt)}<small>{fmtAgo(c.createdAt, now)}</small></td>
              <td className="ui-mono">{c.acknowledgedAt ? <>{fmtTimeSec(c.acknowledgedAt)}<small>{fmtAgo(c.acknowledgedAt, now)}</small></> : '—'}</td>
              <td className={c.error ? 'ci-error-text' : 'ui-dim'}>{c.error ?? '—'}</td>
            </tr>)}</tbody>
          </table></div>}
      </Card>

      <Card className="ci-card" title={<span className="ui-row"><AlertTriangle size={18} aria-hidden="true" />Communication errors</span>} subtitle={`Gateway and device errors from the system log (${COMM_ERRORS.join(', ')}), newest first.`}
        actions={<Button variant="subtle" size="sm" onClick={() => ctx.go('logs')}>All logs</Button>}>
        {logs.loading && !logs.data ? <Loading label="Loading log entries…" />
          : logs.error && !logs.data ? <Notice tone="error" title="System log unavailable">{logs.error}</Notice>
          : !commErrors.length ? <EmptyState title="No communication errors" body="None of the latest 200 log entries is a hardware error, failed command or fan fault." />
          : <div className="ui-table-wrap"><table className="ui-table">
            <thead><tr><th scope="col">Time</th><th scope="col">Type</th><th scope="col">Description</th></tr></thead>
            <tbody>{commErrors.map(l => <tr key={l.id}>
              <td className="ui-mono">{fmtTimeSec(l.timestamp)}<small>{fmtAgo(l.timestamp, now)}</small></td>
              <td><Chip tone={l.type === 'FAN_FAULT' ? 'error' : l.severity === 'ERROR' ? 'busy' : 'held'}>{l.type}</Chip></td>
              <td>{l.description}</td>
            </tr>)}</tbody>
          </table></div>}
      </Card>
    </div>
  </>
}
