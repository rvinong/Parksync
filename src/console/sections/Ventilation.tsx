// Smart ventilation & PID control — a compact control-room view: live telemetry and the controller side by side.
// The Arduino runs the PID loop. This page stages a configuration (draft), queues it as one validated SET_CONFIG
// command (pending), treats it as applied only after the Arduino — or the simulator — acknowledges it, and plots what
// the controller actually reports (telemetry). Draft and pending values appear on the charts as guides, never as data.
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Pause, Play, Plus, Power, PowerOff, RotateCcw, Send, Trash2, X } from 'lucide-react'
import '../../styles/console-iot.css'
import '../../styles/console-vent.css'
import type { ConsoleContext } from '../context'
import { Button, Chip, ConfirmDialog, Dialog, Loading, Notice, Segmented } from '../../ui'
import { notify } from '../../ui/toast'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { useTelemetry } from '../../hooks/useTelemetry'
import { autoTargetForTemperature } from '../../lib/fanModel'
import { downsample } from '../../lib/downsample'
import { STALE_AFTER_MS, applyControllerConfig, fetchCommands, fetchControllerConfig, hardwareSource, queueCommand, subscribeToCommands, subscribeToConfig } from '../../services/hardware'
import { fmtAgo, fmtDateTime, fmtNumber, fmtTimeSec } from '../../lib/format'
import type { AutoZone, ControlMode, ControllerConfig, HardwareCommand, TelemetryPoint } from '../../types'
import { CHART_TITLES, TelemetryChart, type ChartGuide, type ChartMarker } from '../iot/charts'
import { GAIN_DECIMALS, GAIN_MAX, MAX_PWM, RPM_MAX, RPM_MIN, dutyPct, fmtSeconds, sampleAge } from '../iot/util'

const simulated = hardwareSource === 'simulated'
const device = simulated ? 'simulator' : 'Arduino'
const MODES = [['AUTO', 'AUTO'], ['PID', 'PID'], ['MANUAL', 'MANUAL']] as const
const WINDOWS = [['30', '30 s'], ['60', '1 min'], ['120', '2 min'], ['300', '5 min']] as const
type Win = typeof WINDOWS[number][0]
const MAX_CHART_POINTS = 360
const ZONE_MIN_C = -55, ZONE_MAX_C = 125 // generous bounds; the DHT11 itself reads 0–50 °C, the top zone covers anything above
const MAX_ZONES = 6
const COLOR = { draft: '#d6c9ff', pending: '#e2a336', applied: '#3fd99a' }
const MODE_HINT: Record<ControlMode, string> = {
  AUTO: 'Temperature picks the target from the zone table; the Arduino PID holds it.',
  PID: 'You set the target RPM; the Arduino PID loop holds it with these gains.',
  MANUAL: 'Fixed PWM duty. Closed-loop RPM regulation is bypassed; firmware safety limits stay active.',
}
type Applied = Omit<ControllerConfig, 'updatedAt'>

// ── Draft model + validation (mirrors queue_hardware_command('SET_CONFIG') and the pid_config column types) ──────
interface ZoneDraft { key: string; maxCelsius: string; rpm: string }
interface Draft { mode: ControlMode; targetRpm: string; kp: string; ki: string; kd: string; manualPwm: string; zones: ZoneDraft[] }
type FieldKey = 'targetRpm' | 'kp' | 'ki' | 'kd' | 'manualPwm' | 'zones'
interface Validation { errors: Partial<Record<FieldKey, string>>; zoneErrors: { maxCelsius?: string; rpm?: string }[]; value: Applied | null }

let zoneSeq = 0
const newKey = () => `zone-${++zoneSeq}`
const toDraft = (c: Applied): Draft => ({ mode: c.mode, targetRpm: String(c.targetRpm), kp: String(c.kp), ki: String(c.ki), kd: String(c.kd), manualPwm: String(c.manualPwm), zones: c.autoZones.map((z, i) => ({ key: `stored-${i}`, maxCelsius: String(z.maxCelsius), rpm: String(z.rpm) })) })
const parse = (s: string) => s.trim() === '' ? NaN : Number(s)
const decimals = (s: string) => (s.trim().split('.')[1] ?? '').length

function validate(d: Draft): Validation {
  const errors: Validation['errors'] = {}
  const int = (s: string, min: number, max: number, unit: string) => { const n = parse(s); return Number.isInteger(n) && n >= min && n <= max ? null : `Whole number ${min}–${max}${unit}` }
  const t = int(d.targetRpm, RPM_MIN, RPM_MAX, ' rpm'); if (t) errors.targetRpm = t
  for (const k of ['kp', 'ki', 'kd'] as const) {
    const n = parse(d[k])
    if (!Number.isFinite(n) || n < 0 || n > GAIN_MAX) errors[k] = `0–${GAIN_MAX}`
    else if (decimals(d[k]) > GAIN_DECIMALS) errors[k] = `Max ${GAIN_DECIMALS} decimals`
  }
  const p = int(d.manualPwm, 0, MAX_PWM, ''); if (p) errors.manualPwm = p
  const zoneErrors = d.zones.map(() => ({} as { maxCelsius?: string; rpm?: string }))
  if (d.zones.length < 1 || d.zones.length > MAX_ZONES) errors.zones = `Use 1 to ${MAX_ZONES} zones`
  let prev = -Infinity
  d.zones.forEach((z, i) => {
    const c = parse(z.maxCelsius)
    if (!Number.isFinite(c) || c < ZONE_MIN_C || c > ZONE_MAX_C) zoneErrors[i].maxCelsius = `Bound ${ZONE_MIN_C}–${ZONE_MAX_C} °C`
    else if (c <= prev) zoneErrors[i].maxCelsius = 'Bounds must increase down the table'
    else if (decimals(z.maxCelsius) > 2) zoneErrors[i].maxCelsius = 'Max 2 decimals'
    if (Number.isFinite(c)) prev = Math.max(prev, c)
    const r = int(z.rpm, RPM_MIN, RPM_MAX, ' rpm'); if (r) zoneErrors[i].rpm = r
  })
  if (zoneErrors.some(z => z.maxCelsius || z.rpm)) errors.zones ??= 'Fix the highlighted zone rows'
  const value: Applied | null = Object.keys(errors).length ? null : { mode: d.mode, targetRpm: parse(d.targetRpm), kp: parse(d.kp), ki: parse(d.ki), kd: parse(d.kd), manualPwm: parse(d.manualPwm), autoZones: d.zones.map(z => ({ maxCelsius: parse(z.maxCelsius), rpm: parse(z.rpm) })) }
  return { errors, zoneErrors, value }
}

const zonesText = (zones: AutoZone[]) => zones.map(z => `<${z.maxCelsius}°C→${z.rpm}`).join(' ')
function changesBetween(next: Applied, cur: Applied) {
  const out: { label: string; from: string; to: string }[] = []
  const add = (label: string, a: string | number, b: string | number) => { if (String(a) !== String(b)) out.push({ label, from: String(a), to: String(b) }) }
  add('Mode', cur.mode, next.mode)
  add('Target RPM', cur.targetRpm, next.targetRpm)
  add('Kp', cur.kp, next.kp); add('Ki', cur.ki, next.ki); add('Kd', cur.kd, next.kd)
  add('Manual PWM', cur.manualPwm, next.manualPwm)
  add('AUTO zones', zonesText(cur.autoZones), zonesText(next.autoZones))
  return out
}
// SET_CONFIG payload (as queued and as acknowledged) → config shape.
function fromPayload(p: Record<string, unknown> | null | undefined): Applied | null {
  const n = (v: unknown) => typeof v === 'number' ? v : Number(v)
  if (!p || !['AUTO', 'PID', 'MANUAL'].includes(String(p.mode))) return null
  const zones = Array.isArray(p.auto_thresholds) ? (p.auto_thresholds as Record<string, unknown>[]).map(z => ({ maxCelsius: n(z.max_celsius), rpm: n(z.rpm) })) : []
  return { mode: p.mode as ControlMode, targetRpm: n(p.target_rpm), kp: n(p.kp), ki: n(p.ki), kd: n(p.kd), manualPwm: n(p.pwm), autoZones: zones }
}
const summary = (c: Applied) => c.mode === 'MANUAL' ? `MANUAL · PWM ${c.manualPwm} (${dutyPct(c.manualPwm)}%)` : c.mode === 'PID' ? `PID · ${c.targetRpm} rpm · ${c.kp}/${c.ki}/${c.kd}` : `AUTO · ${c.autoZones.length} zones · ${c.kp}/${c.ki}/${c.kd}`
// The value each config would drive on a chart: RPM target (PID/AUTO at a temperature) or PWM (MANUAL).
const targetAt = (c: Applied, temperature: number | undefined) => c.mode === 'PID' ? c.targetRpm : c.mode === 'AUTO' && temperature !== undefined && c.autoZones.length ? autoTargetForTemperature(temperature, c.autoZones) : null

// ── Live readouts: own subscription, own re-render cadence ─────────────────────────────────────────────────────
const Readouts = memo(function Readouts() {
  const { latest, loaded, error } = useTelemetry({ frameMs: 500 })
  const now = useNow(1000)
  const { age, stale } = sampleAge(latest, now)
  const cells: [string, string, string?, string?][] = latest ? [
    ['Actual', fmtNumber(latest.actual), 'rpm', stale ? 'off' : 'demo'],
    ['Target', latest.mode === 'MANUAL' ? '—' : fmtNumber(latest.target), 'rpm'],
    ['Error', latest.mode === 'MANUAL' ? '—' : `${latest.error > 0 ? '+' : ''}${fmtNumber(latest.error)}`, 'rpm', stale ? 'off' : latest.mode === 'MANUAL' ? undefined : Math.abs(latest.error) <= Math.max(50, latest.target * 0.03) ? 'ok' : 'held'],
    ['PWM', fmtNumber(latest.pwm), `${dutyPct(latest.pwm)}%`],
    ['Temp', fmtNumber(latest.temperature, 1), latest.humidity !== null && latest.humidity !== undefined ? `°C · ${fmtNumber(latest.humidity)}%RH` : '°C'],
    ['Mode', latest.mode ?? '—', latest.fanStatus ? `fan ${latest.fanStatus.toLowerCase()}` : undefined, latest.fanStatus === 'FAULT' ? 'busy' : undefined],
  ] : []
  return <section className="cv-readouts" aria-label="Live readouts from telemetry">
    {!loaded ? <Loading label="Loading telemetry…" /> : error && !latest ? <Notice tone="error" title="Telemetry unavailable">{error}</Notice>
      : !latest ? <p className="cv-muted">No telemetry yet — readouts appear when the {simulated ? 'simulator' : 'ESP32 gateway'} posts the first sample.</p>
      : <>{cells.map(([label, value, unit, tone]) => <div key={label} className={`cv-metric ${tone ? `tone-${tone} has-tone` : ''}`}><span>{label}</span><strong>{value}{unit && <small>{unit}</small>}</strong></div>)}
        <div className="cv-metric is-status"><span>Telemetry</span><Chip tone={stale ? 'held' : simulated ? 'demo' : 'live'} pulse={!stale}>{stale ? `Stale ${fmtSeconds(age)}` : simulated ? 'Simulated' : 'Live'}</Chip><small>{fmtTimeSec(latest.timestamp)}</small></div></>}
    {latest && stale && <p className="cv-warn" role="status">No sample for {fmtSeconds(age)} (limit {STALE_AFTER_MS / 1000} s) — values are the last reported, not the fan's current state.</p>}
  </section>
})

// ── Charts: own subscription; draft/pending shown as guides, acknowledgements as markers ───────────────────────
const Charts = memo(function Charts({ draft, pending, markers }: { draft: Applied | null; pending: Applied | null; markers: ChartMarker[] }) {
  const telemetry = useTelemetry({ frameMs: 333 })
  const [win, setWin] = useState<Win>('60')
  const [frozen, setFrozen] = useState<TelemetryPoint[] | null>(null)
  const source = frozen ?? telemetry.points
  const end = source.at(-1)?.timestamp ?? 0
  const domain = useMemo<[number, number]>(() => [end - Number(win) * 1000, end], [end, win])
  // One slice per frame, then per-series visual downsampling (spikes kept); stored samples stay full resolution.
  const view = useMemo(() => { const from = end - Number(win) * 1000; let i = source.length; while (i > 0 && source[i - 1].timestamp >= from) i--; return source.slice(i) }, [source, end, win])
  const series = useMemo(() => ({ rpm: downsample(view, 'actual', MAX_CHART_POINTS), error: downsample(view, 'error', MAX_CHART_POINTS), pwm: downsample(view, 'pwm', MAX_CHART_POINTS), temperature: downsample(view, 'temperature', MAX_CHART_POINTS) }), [view])
  const temp = telemetry.latest?.temperature
  const tempKey = temp === undefined ? undefined : Math.round(temp * 2) / 2 // guides move in 0.5 °C steps, not every frame
  const guides = useMemo(() => {
    const rpm: ChartGuide[] = [], pwm: ChartGuide[] = []
    const add = (c: Applied | null, label: string, color: string) => {
      if (!c) return
      if (c.mode === 'MANUAL') { pwm.push({ y: c.manualPwm, label: `${label} PWM ${c.manualPwm}`, color, dashed: true }); return }
      const t = targetAt(c, tempKey)
      if (t !== null) rpm.push({ y: t, label: `${label} ${t} rpm${c.mode === 'AUTO' ? ' (AUTO)' : ''}`, color, dashed: true })
    }
    add(pending, 'Pending', COLOR.pending)
    add(draft, 'Draft', COLOR.draft)
    return { rpm, pwm }
  }, [draft, pending, tempKey])
  const visibleMarkers = useMemo(() => markers.filter(m => m.x >= domain[0] && m.x <= domain[1]), [markers, domain])
  return <section className="cv-charts ui-card" aria-label="Live telemetry charts">
    <header className="cv-charts-head">
      <h2>Live response</h2>
      <ul className="cv-key" aria-label="Chart key">
        <li><i style={{ background: 'repeating-linear-gradient(90deg,#e2a336 0 4px,transparent 4px 7px)' }} />Target (reported)</li>
        <li><i style={{ background: '#a78bfa' }} />Actual</li>
        {draft && <li><i className="is-guide" style={{ borderColor: COLOR.draft }} />Draft (not sent)</li>}
        {pending && <li><i className="is-guide" style={{ borderColor: COLOR.pending }} />Pending ack</li>}
        {visibleMarkers.length > 0 && <li><i style={{ background: COLOR.applied, width: 2, height: 12 }} />Acknowledged</li>}
      </ul>
      <span className="ui-spacer" />
      <Segmented label="Chart window" options={WINDOWS} value={win} onChange={setWin} />
      <Button variant="subtle" size="sm" icon={frozen ? <Play size={14} /> : <Pause size={14} />} onClick={() => setFrozen(frozen ? null : telemetry.points)} disabled={!frozen && !telemetry.points.length} aria-pressed={!!frozen}>{frozen ? 'Resume' : 'Pause'}</Button>
    </header>
    {frozen && <p className="cv-paused" role="status">Paused at {fmtTimeSec(frozen.at(-1)?.timestamp ?? null)} — readouts and the controller stay live.</p>}
    {!telemetry.loaded ? <Loading label="Loading telemetry…" /> : <div className="cv-grid">
      <figure className="cv-chart is-main"><figcaption>{CHART_TITLES.rpm}<small>rpm · {view.length} samples · {WINDOWS.find(w => w[0] === win)?.[1]}</small></figcaption>
        <TelemetryChart data={series.rpm} kind="rpm" domain={domain} guides={guides.rpm} markers={visibleMarkers} height={210} compact /></figure>
      <figure className="cv-chart"><figcaption>RPM error <small>rpm · target − actual</small></figcaption><TelemetryChart data={series.error} kind="error" domain={domain} markers={visibleMarkers} height={138} compact /></figure>
      <figure className="cv-chart"><figcaption>PWM output <small>duty 0–{MAX_PWM}</small></figcaption><TelemetryChart data={series.pwm} kind="pwm" domain={domain} guides={guides.pwm} markers={visibleMarkers} height={138} compact /></figure>
      <figure className="cv-chart"><figcaption>Temperature <small>DHT11, °C</small></figcaption><TelemetryChart data={series.temperature} kind="temperature" domain={domain} height={138} compact /></figure>
    </div>}
  </section>
})

// Which AUTO zone the current temperature selects with the draft table (slow cadence; text only).
function AutoPreview({ zones }: { zones: AutoZone[] | null }) {
  const { latest } = useTelemetry({ frameMs: 1000 })
  if (!latest) return null
  if (!zones?.length) return <p className="cv-hint">Fix the zone table to preview the AUTO target.</p>
  const idx = zones.findIndex(z => latest.temperature < z.maxCelsius)
  return <p className="cv-hint" aria-live="polite">At <b>{latest.temperature.toFixed(1)} °C</b> → zone {(idx < 0 ? zones.length - 1 : idx) + 1} → <b>{autoTargetForTemperature(latest.temperature, zones)} rpm</b> with this table</p>
}

// ── Page ────────────────────────────────────────────────────────────────────────────────────────────────────────
export default function Ventilation({ ctx }: { ctx: ConsoleContext }) {
  const config = useLiveData(fetchControllerConfig, subscribeToConfig)
  const configCmds = useLiveData(() => fetchCommands({ type: 'SET_CONFIG' }), subscribeToCommands)
  const fanCmds = useLiveData(() => fetchCommands({ type: 'SET_FAN' }), subscribeToCommands)
  const stored = config.data

  // Three distinct states: draft (being edited) · pending (queued, unacknowledged) · applied (acknowledged).
  const cmds = configCmds.data ?? []
  const pendingCmd = cmds.find(c => c.status === 'PENDING') ?? null
  const ackedCmd = cmds.find(c => c.status === 'ACKNOWLEDGED') ?? null
  const lastCmd = cmds[0] ?? null
  const pending = useMemo(() => fromPayload(pendingCmd?.payload), [pendingCmd])
  // The simulator's stored config is only written on acknowledgement, so it *is* the applied state there.
  const applied = useMemo(() => fromPayload(ackedCmd?.payload) ?? (simulated ? stored : null), [ackedCmd, stored])

  const [draft, setDraft] = useState<Draft | null>(null)
  const [zonesOpen, setZonesOpen] = useState(false)
  const base = stored ? { ...stored } as Applied : null
  const form = draft ?? (base ? toDraft(base) : null)
  const check = useMemo(() => form ? validate(form) : null, [form])
  const changes = useMemo(() => check?.value && base ? changesBetween(check.value, base) : [], [check, base])
  const draftValue = draft && changes.length && check?.value ? check.value : null
  const update = (patch: Partial<Draft>) => form && setDraft({ ...form, ...patch })
  const updateZone = (i: number, patch: Partial<ZoneDraft>) => form && update({ zones: form.zones.map((z, j) => j === i ? { ...z, ...patch } : z) })

  // Chart markers for acknowledged configuration changes (stable between telemetry frames).
  const markers = useMemo<ChartMarker[]>(() => cmds.filter(c => c.status === 'ACKNOWLEDGED' && c.acknowledgedAt).map(c => ({ x: Date.parse(c.acknowledgedAt!), label: 'Applied', color: COLOR.applied })), [cmds])

  // Outcome toasts for the command queued from this page (only on transitions actually observed).
  const [trackId, setTrackId] = useState<number | null>(null)
  const tracked = cmds.find(c => c.id === trackId) ?? null
  const seen = useRef<string | null>(null)
  useEffect(() => {
    if (!tracked || seen.current === `${tracked.id}:${tracked.status}`) return
    const first = seen.current === null || !seen.current.startsWith(`${tracked.id}:`)
    seen.current = `${tracked.id}:${tracked.status}`
    if (first && tracked.status === 'PENDING') return
    if (tracked.status === 'ACKNOWLEDGED') notify(`Configuration acknowledged by the ${device}.`, 'success')
    else if (tracked.status === 'FAILED') notify(`Configuration rejected by the device${tracked.error ? `: ${tracked.error}` : '.'}`, 'error')
    else if (tracked.status === 'EXPIRED') notify('Configuration expired before the gateway picked it up.', 'warning')
  }, [tracked])
  // Safety net for a missed Realtime event: re-read the queue while something is pending.
  const fanPending = fanCmds.data?.[0]?.status === 'PENDING'
  const { refresh: refreshConfigCmds } = configCmds, { refresh: refreshFanCmds } = fanCmds
  useEffect(() => {
    if (!pendingCmd && !fanPending) return
    const id = window.setInterval(() => { void refreshConfigCmds(); void refreshFanCmds() }, 4000)
    return () => window.clearInterval(id)
  }, [pendingCmd, fanPending, refreshConfigCmds, refreshFanCmds])

  const [confirmApply, setConfirmApply] = useState(false)
  const [applying, setApplying] = useState(false)
  const apply = async () => {
    if (!check?.value) return
    setApplying(true)
    try {
      const cmd = await applyControllerConfig(check.value)
      setTrackId(cmd.id); setDraft(null); void configCmds.refresh()
      notify(`Queued — takes effect only when the ${device} acknowledges it.`, 'info')
    } catch (reason) { notify(`Configuration was not queued: ${reason instanceof Error ? reason.message : 'unknown error'}`, 'error') }
    finally { setApplying(false); setConfirmApply(false) }
  }

  const [fanAsk, setFanAsk] = useState<boolean | null>(null)
  const [fanBusy, setFanBusy] = useState(false)
  const fanCmd = fanCmds.data?.[0] ?? null
  const sendFan = async () => {
    if (fanAsk === null) return
    setFanBusy(true)
    try { await queueCommand('SET_FAN', { enabled: fanAsk }); void fanCmds.refresh(); notify(`Fan ${fanAsk ? 'start' : 'stop'} queued — waiting for the ${device} to acknowledge.`, 'info') }
    catch (reason) { notify(`Fan command was not queued: ${reason instanceof Error ? reason.message : 'unknown error'}`, 'error') }
    finally { setFanBusy(false); setFanAsk(null) }
  }
  const [dismissed, setDismissed] = useState<number | null>(null)
  const problem = lastCmd && (lastCmd.status === 'FAILED' || lastCmd.status === 'EXPIRED') && dismissed !== lastCmd.id ? lastCmd : null

  return <div className="cv">
    <header className="cv-head">
      <h1>Ventilation &amp; PID <small>Facility systems · control room</small></h1>
      <span className="ui-spacer" />
      <Chip tone={simulated ? 'demo' : 'live'} pulse={!simulated}>{simulated ? 'Simulated controller — no hardware' : 'Live hardware'}</Chip>
    </header>

    <Readouts />

    <div className="cv-main">
      <Charts draft={draftValue} pending={pending} markers={markers} />

      <aside className="cv-panel ui-card" aria-label="Controller">
        {config.loading && !stored ? <Loading label="Loading controller configuration…" />
          : config.error && !stored ? <Notice tone="error" title="Controller configuration unavailable" action={<Button variant="subtle" size="sm" onClick={() => void config.refresh()}>Retry</Button>}>{config.error}</Notice>
          : form && check && <form onSubmit={e => { e.preventDefault(); if (check.value && changes.length) setConfirmApply(true) }} noValidate>
            <header className="cv-panel-head"><h2>Controller</h2>{draftValue ? <Chip tone="demo">Draft · {changes.length} change{changes.length === 1 ? '' : 's'}</Chip> : draft && !check.value ? <Chip tone="error">Draft has errors</Chip> : pendingCmd ? <Chip tone="held" pulse>Pending ack</Chip> : <Chip tone="ok">In sync</Chip>}</header>

            <Segmented label="Control mode" options={MODES} value={form.mode} onChange={mode => update({ mode })} />
            <p className="cv-hint">{MODE_HINT[form.mode]}</p>

            {form.mode === 'PID' && <div className="cv-field">
              <label htmlFor="cv-target">Target RPM <small>{RPM_MIN}–{RPM_MAX}</small></label>
              <div className="cv-range">
                <input type="range" min={RPM_MIN} max={RPM_MAX} step={100} aria-label="Target RPM slider" value={Number.isFinite(parse(form.targetRpm)) ? Math.min(RPM_MAX, Math.max(RPM_MIN, parse(form.targetRpm))) : RPM_MIN} onChange={e => update({ targetRpm: e.target.value })} />
                <input id="cv-target" type="number" inputMode="numeric" min={RPM_MIN} max={RPM_MAX} step={100} value={form.targetRpm} aria-invalid={!!check.errors.targetRpm} onChange={e => update({ targetRpm: e.target.value })} />
              </div>
              {check.errors.targetRpm && <span className="cv-err" role="alert">{check.errors.targetRpm}</span>}
            </div>}

            {form.mode === 'MANUAL' && <div className="cv-field">
              <label htmlFor="cv-pwm">Manual PWM <small>{Number.isFinite(parse(form.manualPwm)) ? `${dutyPct(parse(form.manualPwm))}% duty` : `0–${MAX_PWM}`}</small></label>
              <div className="cv-range">
                <input type="range" min={0} max={MAX_PWM} step={1} aria-label="Manual PWM slider" value={Number.isFinite(parse(form.manualPwm)) ? Math.min(MAX_PWM, Math.max(0, parse(form.manualPwm))) : 0} onChange={e => update({ manualPwm: e.target.value })} />
                <input id="cv-pwm" type="number" inputMode="numeric" min={0} max={MAX_PWM} step={1} value={form.manualPwm} aria-invalid={!!check.errors.manualPwm} onChange={e => update({ manualPwm: e.target.value })} />
              </div>
              {check.errors.manualPwm && <span className="cv-err" role="alert">{check.errors.manualPwm}</span>}
            </div>}

            {form.mode !== 'MANUAL' && <div className="cv-field">
              <span className="cv-label">PID gains <small>0–{GAIN_MAX}</small></span>
              <div className="cv-gains">{(['kp', 'ki', 'kd'] as const).map(k => <label key={k}><span>{k === 'kp' ? 'Kp' : k === 'ki' ? 'Ki' : 'Kd'}</span>
                <input type="number" inputMode="decimal" min={0} max={GAIN_MAX} step="any" value={form[k]} aria-invalid={!!check.errors[k]} onChange={e => update({ [k]: e.target.value } as Partial<Draft>)} />
                {check.errors[k] && <span className="cv-err" role="alert">{check.errors[k]}</span>}</label>)}</div>
            </div>}

            <details className="cv-details" open={zonesOpen || !!check.errors.zones} onToggle={e => setZonesOpen(e.currentTarget.open)}>
              <summary>AUTO temperature zones <small>{form.zones.length} zone{form.zones.length === 1 ? '' : 's'}{form.mode !== 'AUTO' ? ' · used in AUTO' : ''}</small>{check.errors.zones && <span className="cv-err">· {check.errors.zones}</span>}</summary>
              <div className="cv-zones" role="group" aria-label="AUTO temperature zones">
                <div className="cv-zone is-head" aria-hidden="true"><span>#</span><span>Below °C</span><span>RPM</span><span /></div>
                {form.zones.map((z, i) => { const err = check.zoneErrors[i] ?? {}; return <div key={z.key}>
                  <div className={`cv-zone ${err.maxCelsius || err.rpm ? 'has-error' : ''}`}>
                    <span className="cv-zone-n">{i + 1}</span>
                    <input type="number" inputMode="decimal" step={0.5} aria-label={`Zone ${i + 1} upper temperature bound, °C`} aria-invalid={!!err.maxCelsius} value={z.maxCelsius} onChange={e => updateZone(i, { maxCelsius: e.target.value })} />
                    <input type="number" inputMode="numeric" min={RPM_MIN} max={RPM_MAX} step={50} aria-label={`Zone ${i + 1} fan RPM`} aria-invalid={!!err.rpm} value={z.rpm} onChange={e => updateZone(i, { rpm: e.target.value })} />
                    <button type="button" className="ui-icon-btn" aria-label={`Remove zone ${i + 1}`} disabled={form.zones.length <= 1} onClick={() => update({ zones: form.zones.filter((_, j) => j !== i) })}><Trash2 size={14} /></button>
                  </div>
                  {(err.maxCelsius || err.rpm) && <p className="cv-err" role="alert">{[err.maxCelsius, err.rpm].filter(Boolean).join(' · ')}</p>}
                </div> })}
                <Button type="button" variant="subtle" size="sm" icon={<Plus size={14} />} disabled={form.zones.length >= MAX_ZONES} onClick={() => { const last = form.zones.at(-1); update({ zones: [...form.zones, { key: newKey(), maxCelsius: last ? String(Math.min(ZONE_MAX_C, parse(last.maxCelsius) + 5 || 0)) : '30', rpm: last?.rpm ?? '12000' }] }) }}>Add zone</Button>
                <AutoPreview zones={check.value?.autoZones ?? null} />
              </div>
            </details>

            <div className="cv-fan">
              <span>Fan</span>
              <FanState pending={fanCmd?.status === 'PENDING'} />
              <span className="ui-spacer" />
              <Button type="button" variant="subtle" size="sm" icon={<Power size={14} />} disabled={fanCmd?.status === 'PENDING'} onClick={() => setFanAsk(true)}>Start</Button>
              <Button type="button" variant="subtle" size="sm" icon={<PowerOff size={14} />} disabled={fanCmd?.status === 'PENDING'} onClick={() => setFanAsk(false)}>Stop</Button>
            </div>
            <dl className="cv-states" aria-label="Configuration states">
              <div className={draftValue ? 'is-draft' : ''}><dt>Draft</dt><dd>{draftValue ? summary(draftValue) : draft && !check.value ? 'Has errors — fix to apply' : 'No changes'}</dd></div>
              <div className={pending ? 'is-pending' : ''}><dt>Pending</dt><dd>{pending && pendingCmd ? <>{summary(pending)}<small>queued {fmtAgo(pendingCmd.createdAt)} · awaiting {device} ack</small></> : 'Nothing queued'}</dd></div>
              <div className="is-applied"><dt>Applied</dt><dd>{applied ? <>{summary(applied)}<small>{ackedCmd?.acknowledgedAt ? `acknowledged ${fmtTimeSec(ackedCmd.acknowledgedAt)}` : simulated ? 'simulator defaults' : ''}</small></> : `No acknowledgement in recent history`}</dd></div>
            </dl>
            {problem && <div className="cv-problem" role="alert"><span>Last configuration {problem.status === 'FAILED' ? `was rejected${problem.error ? `: ${problem.error}` : ''}` : 'expired before the gateway picked it up'} — it was never applied.</span><button type="button" className="ui-icon-btn" aria-label="Clear status" onClick={() => setDismissed(problem.id)}><X size={14} /></button></div>}

            <div className="cv-actions">
              <Button type="submit" size="sm" icon={<Send size={14} />} disabled={!check.value || !changes.length || applying}>Apply</Button>
              <Button type="button" size="sm" variant="ghost" icon={<RotateCcw size={14} />} disabled={!draft} onClick={() => setDraft(null)}>Discard</Button>
            </div>

          </form>}
      </aside>
    </div>

    <div className="cv-more">
      <details className="cv-details ui-card">
        <summary>Configuration record <small>requested · applied · reported</small></summary>
        {stored && <dl className="ci-kv">
          <dt>Requested (stored)</dt><dd>{summary(stored)}<small>{stored.updatedAt ? `${fmtDateTime(stored.updatedAt)} · ${fmtAgo(stored.updatedAt)}` : 'defaults — never requested'}</small></dd>
          <dt>Applied (acknowledged)</dt><dd>{applied ? summary(applied) : '—'}<small>{ackedCmd?.acknowledgedAt ? `${fmtDateTime(ackedCmd.acknowledgedAt)} · command #${ackedCmd.id}` : simulated ? 'simulator defaults' : 'no acknowledgement in recent history'}</small></dd>
          <dt>AUTO zones (applied)</dt><dd>{(applied ?? stored).autoZones.map((z, i) => <small key={i}>{i + 1}: below {z.maxCelsius} °C → {z.rpm} rpm</small>)}</dd>
          <dt>Recent config commands</dt><dd>{cmds.length ? cmds.slice(0, 5).map(c => <small key={c.id}>#{c.id} · {c.status.toLowerCase()} · {fmtTimeSec(c.createdAt)}{c.error ? ` · ${c.error}` : ''}</small>) : 'none'}</dd>
        </dl>}
        <p className="cv-hint">Telemetry (the readouts and the reported target line) shows what the {device} is actually doing.</p>
      </details>
      <details className="cv-details ui-card">
        <summary>Control architecture <small>where each decision is made</small></summary>
        <ol className="ci-arch">
          <li><strong>DHT11 temperature &amp; humidity sensor</strong><span>Measures the parking-level air temperature (and humidity).</span></li>
          <li><strong>Target selection (Arduino)</strong><span>AUTO: zone table picks the RPM. PID: fixed target. MANUAL: fixed PWM, loop bypassed.</span></li>
          <li><strong>PID loop on the Arduino Uno</strong><span>Computes the PWM correction from target − actual RPM using Kp, Ki, Kd.</span></li>
          <li><strong>PWM output → fan</strong><span>Duty cycle 0–255 drives the fan motor.</span></li>
          <li className="is-feedback"><strong>Tachometer feedback</strong><span>Measured RPM returns to the PID loop.</span></li>
        </ol>
        <p className="ci-arch-gw"><b>ESP32 = Wi-Fi gateway only.</b> It posts telemetry and heartbeats to the Supabase Edge Function and polls for queued commands, which the Arduino acknowledges. This page never computes PID output.</p>
      </details>
    </div>

    <Dialog open={confirmApply} title="Apply controller configuration?" onClose={() => !applying && setConfirmApply(false)}
      footer={<><Button variant="ghost" onClick={() => setConfirmApply(false)} disabled={applying}>Keep editing</Button><Button loading={applying} icon={<Send size={15} />} onClick={() => void apply()}>Queue for {simulated ? 'simulator' : 'Arduino'}</Button></>}>
      <p>Queues one SET_CONFIG command{simulated ? ' for the simulator' : ' for the Arduino via the ESP32 gateway'}. The fan keeps its current behaviour until the command is acknowledged.</p>
      <ul className="ci-dialog-list">{changes.map(c => <li key={c.label}><b>{c.label}</b>: {c.from} → <b>{c.to}</b></li>)}</ul>
    </Dialog>
    <ConfirmDialog open={fanAsk !== null} title={fanAsk ? 'Start the fan?' : 'Stop the fan?'} busy={fanBusy} danger={fanAsk === false} confirmLabel={fanAsk ? 'Queue start' : 'Queue stop'}
      body={fanAsk ? 'Queues SET_FAN (enabled: true). The fan resumes in the applied mode after the controller acknowledges.' : 'Queues SET_FAN (enabled: false). Ventilation stops once the controller acknowledges — temperature will no longer be regulated.'}
      onConfirm={() => void sendFan()} onClose={() => !fanBusy && setFanAsk(null)} />
  </div>
}

// Fan state from telemetry (slow cadence); a queued start/stop shows as pending until acknowledged.
function FanState({ pending }: { pending: boolean }) {
  const { latest } = useTelemetry({ frameMs: 1000 })
  const now = useNow(2000)
  const { stale } = sampleAge(latest, now)
  if (pending) return <Chip tone="held" pulse>Command pending</Chip>
  return <Chip tone={latest?.fanStatus === 'ON' && !stale ? 'ok' : latest?.fanStatus === 'FAULT' ? 'error' : 'off'}>{latest?.fanStatus ? `${latest.fanStatus}${stale ? ' (stale)' : ''}` : 'Unknown'}</Chip>
}
