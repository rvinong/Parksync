// Smart ventilation & PID control. The Arduino runs the PID loop; this page only stages a configuration, queues it
// as one validated SET_CONFIG command, follows that command until the Arduino acknowledges it, and plots telemetry.
import { useMemo, useState } from 'react'
import { Fan, Pause, Play, Plus, Power, PowerOff, RotateCcw, Send, Trash2 } from 'lucide-react'
import '../../styles/console-iot.css'
import type { ConsoleContext } from '../context'
import { Button, Card, Chip, Dialog, EmptyState, Field, Loading, Notice, PageHeader, Segmented, Stat, ConfirmDialog } from '../../ui'
import { notify } from '../../ui/toast'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { useTelemetry } from '../../hooks/useTelemetry'
import { autoTargetForTemperature } from '../../hooks/useDemoTelemetry'
import { STALE_AFTER_MS, applyControllerConfig, fetchControllerConfig, hardwareSource, queueCommand, subscribeToConfig } from '../../services/hardware'
import { fmtAgo, fmtDateTime, fmtNumber, fmtTimeSec } from '../../lib/format'
import type { AutoZone, ControlMode, ControllerConfig, HardwareCommand, TelemetryPoint } from '../../types'
import { CommandTracker } from '../iot/commands'
import { CHART_TITLES, ChartLegend, LEGENDS, TelemetryChart, type ChartKind } from '../iot/charts'
import { GAIN_MAX, MAX_PWM, MODE_TEXT, RPM_MAX, RPM_MIN, dutyPct, fmtSeconds, sampleAge } from '../iot/util'

const simulated = hardwareSource === 'simulated'
const MODES = [['AUTO', 'AUTO'], ['PID', 'PID'], ['MANUAL', 'MANUAL']] as const
const WINDOWS = [['30', '30 s'], ['60', '60 s'], ['all', 'All loaded']] as const
type Win = typeof WINDOWS[number][0]
const ZONE_MIN_C = -55, ZONE_MAX_C = 125 // DS18B20 measuring range
const MAX_ZONES = 6
type Applied = Omit<ControllerConfig, 'updatedAt'>

interface ZoneDraft { key: string; maxCelsius: string; rpm: string }
interface Draft { mode: ControlMode; targetRpm: string; kp: string; ki: string; kd: string; manualPwm: string; zones: ZoneDraft[] }
type FieldKey = 'targetRpm' | 'kp' | 'ki' | 'kd' | 'manualPwm' | 'zones'
interface Validation { errors: Partial<Record<FieldKey, string>>; zoneErrors: { maxCelsius?: string; rpm?: string }[]; value: Applied | null }

let zoneSeq = 0
const newKey = () => `zone-${++zoneSeq}`
const toDraft = (c: ControllerConfig): Draft => ({ mode: c.mode, targetRpm: String(c.targetRpm), kp: String(c.kp), ki: String(c.ki), kd: String(c.kd), manualPwm: String(c.manualPwm), zones: c.autoZones.map((z, i) => ({ key: `stored-${i}`, maxCelsius: String(z.maxCelsius), rpm: String(z.rpm) })) })
const parse = (s: string) => s.trim() === '' ? NaN : Number(s)
const decimals = (s: string) => (s.trim().split('.')[1] ?? '').length

// Mirrors queue_hardware_command('SET_CONFIG') and the pid_config column types, so the server never sees a payload
// it would reject. Zone bounds are additionally kept inside the DS18B20 range.
function validate(d: Draft): Validation {
  const errors: Validation['errors'] = {}
  const int = (s: string, min: number, max: number, unit: string) => { const n = parse(s); return Number.isInteger(n) && n >= min && n <= max ? null : `Whole number from ${min} to ${max}${unit}` }
  const t = int(d.targetRpm, RPM_MIN, RPM_MAX, ' rpm'); if (t) errors.targetRpm = t
  for (const k of ['kp', 'ki', 'kd'] as const) {
    const n = parse(d[k])
    if (!Number.isFinite(n) || n < 0 || n > GAIN_MAX) errors[k] = `Number from 0 to ${GAIN_MAX}`
    else if (decimals(d[k]) > 4) errors[k] = 'At most 4 decimal places'
  }
  const p = int(d.manualPwm, 0, MAX_PWM, ''); if (p) errors.manualPwm = p
  const zoneErrors = d.zones.map(() => ({} as { maxCelsius?: string; rpm?: string }))
  if (d.zones.length < 1 || d.zones.length > MAX_ZONES) errors.zones = `Use 1 to ${MAX_ZONES} zones`
  let prev = -Infinity
  d.zones.forEach((z, i) => {
    const c = parse(z.maxCelsius)
    if (!Number.isFinite(c) || c < ZONE_MIN_C || c > ZONE_MAX_C) zoneErrors[i].maxCelsius = `Bound must be ${ZONE_MIN_C} to ${ZONE_MAX_C} °C`
    else if (c <= prev) zoneErrors[i].maxCelsius = 'Bounds must strictly increase down the table'
    else if (decimals(z.maxCelsius) > 2) zoneErrors[i].maxCelsius = 'At most 2 decimal places'
    if (Number.isFinite(c)) prev = Math.max(prev, c)
    const r = int(z.rpm, RPM_MIN, RPM_MAX, ' rpm'); if (r) zoneErrors[i].rpm = r
  })
  if (zoneErrors.some(z => z.maxCelsius || z.rpm)) errors.zones ??= 'Fix the highlighted zone rows'
  const value: Applied | null = Object.keys(errors).length ? null : { mode: d.mode, targetRpm: parse(d.targetRpm), kp: parse(d.kp), ki: parse(d.ki), kd: parse(d.kd), manualPwm: parse(d.manualPwm), autoZones: d.zones.map(z => ({ maxCelsius: parse(z.maxCelsius), rpm: parse(z.rpm) })) }
  return { errors, zoneErrors, value }
}

const zonesText = (zones: AutoZone[]) => zones.map(z => `< ${z.maxCelsius} °C → ${z.rpm}`).join(' · ')
function changesBetween(next: Applied, cur: ControllerConfig) {
  const out: { label: string; from: string; to: string }[] = []
  const add = (label: string, a: string | number, b: string | number) => { if (String(a) !== String(b)) out.push({ label, from: String(a), to: String(b) }) }
  add('Mode', cur.mode, next.mode)
  add('Target RPM', cur.targetRpm, next.targetRpm)
  add('Kp', cur.kp, next.kp); add('Ki', cur.ki, next.ki); add('Kd', cur.kd, next.kd)
  add('Manual PWM', cur.manualPwm, next.manualPwm)
  add('AUTO zones', zonesText(cur.autoZones), zonesText(next.autoZones))
  return out
}
const zoneIndexFor = (temperature: number, zones: AutoZone[]) => { const i = zones.findIndex(z => temperature < z.maxCelsius); return i < 0 ? zones.length - 1 : i }

function Architecture() {
  return <Card title="Control architecture" subtitle="Where each decision is made. The website never computes PID output or talks to the Arduino directly.">
    <ol className="ci-arch">
      <li><strong>DS18B20 temperature sensor</strong><span>Measures the parking-level air temperature.</span></li>
      <li><strong>Target selection (Arduino)</strong><span>AUTO: zone table picks the RPM from temperature. PID: fixed target. MANUAL: fixed PWM, loop bypassed.</span></li>
      <li><strong>PID loop on the Arduino Uno</strong><span>Computes the PWM correction from target − actual RPM using Kp, Ki, Kd.</span></li>
      <li><strong>PWM output → fan</strong><span>Duty cycle 0–255 drives the fan motor.</span></li>
      <li className="is-feedback"><strong>Tachometer feedback</strong><span>Measured RPM returns to the PID loop as the actual value.</span></li>
    </ol>
    <p className="ci-arch-gw"><b>ESP32 = Wi-Fi gateway only.</b> It posts telemetry and heartbeats to the Supabase Edge Function and polls for queued operator commands, which the Arduino acknowledges.</p>
  </Card>
}

export default function Ventilation({ ctx }: { ctx: ConsoleContext }) {
  const now = useNow(1000)
  const config = useLiveData(fetchControllerConfig, subscribeToConfig)
  const telemetry = useTelemetry(config.data)
  const latest = telemetry.latest
  const { age, stale } = sampleAge(latest, now)

  // Staged draft: null means "same as stored". Nothing reaches the hardware until Apply → confirm.
  const [draft, setDraft] = useState<Draft | null>(null)
  const form = draft ?? (config.data ? toDraft(config.data) : null)
  const check = useMemo(() => form ? validate(form) : null, [form])
  const changes = useMemo(() => check?.value && config.data ? changesBetween(check.value, config.data) : [], [check, config.data])
  const update = (patch: Partial<Draft>) => form && setDraft({ ...form, ...patch })
  const updateZone = (i: number, patch: Partial<ZoneDraft>) => form && update({ zones: form.zones.map((z, j) => j === i ? { ...z, ...patch } : z) })

  const [confirmApply, setConfirmApply] = useState(false)
  const [applying, setApplying] = useState(false)
  const [configCmd, setConfigCmd] = useState<HardwareCommand | null>(null)
  const apply = async () => {
    if (!check?.value) return
    setApplying(true)
    try {
      const cmd = await applyControllerConfig(check.value)
      setConfigCmd(cmd); setDraft(null)
      notify('Configuration queued. It takes effect only once the Arduino acknowledges it.', 'info')
    } catch (reason) { notify(`Configuration was not queued: ${reason instanceof Error ? reason.message : 'unknown error'}`, 'error') }
    finally { setApplying(false); setConfirmApply(false) }
  }

  const [fanAsk, setFanAsk] = useState<boolean | null>(null)
  const [fanBusy, setFanBusy] = useState(false)
  const [fanCmd, setFanCmd] = useState<HardwareCommand | null>(null)
  const sendFan = async () => {
    if (fanAsk === null) return
    setFanBusy(true)
    try { setFanCmd(await queueCommand('SET_FAN', { enabled: fanAsk })); notify(`Fan ${fanAsk ? 'start' : 'stop'} queued — waiting for the Arduino to acknowledge.`, 'info') }
    catch (reason) { notify(`Fan command was not queued: ${reason instanceof Error ? reason.message : 'unknown error'}`, 'error') }
    finally { setFanBusy(false); setFanAsk(null) }
  }

  // Chart window + pause (pause freezes the plotted snapshot; readouts stay live).
  const [win, setWin] = useState<Win>('60')
  const [frozen, setFrozen] = useState<TelemetryPoint[] | null>(null)
  const source = frozen ?? telemetry.points
  const shown = useMemo(() => {
    if (win === 'all' || !source.length) return source
    const end = source[source.length - 1].timestamp
    return source.filter(p => p.timestamp >= end - Number(win) * 1000)
  }, [source, win])

  const stored = config.data
  const reportedMismatch = stored && latest && !stale && latest.mode && latest.mode !== stored.mode
  const pidTargetMismatch = stored && latest && !stale && latest.mode === 'PID' && stored.mode === 'PID' && latest.target !== stored.targetRpm
  const temp = latest?.temperature
  const draftZones = check?.value?.autoZones ?? null
  const currentZone = temp !== undefined && draftZones?.length ? zoneIndexFor(temp, draftZones) : -1

  return <>
    <PageHeader eyebrow="Facility systems" title="Ventilation & PID control" body="Stage a controller configuration for the Arduino, queue it as one validated command, and watch the fan respond in telemetry."
      actions={<Chip tone={simulated ? 'demo' : 'live'} pulse={!simulated}>{simulated ? 'Simulated controller' : 'Live hardware'}</Chip>} />
    <div className="ui-stack">
      {simulated && <Notice tone="info" title="Simulated controller">No ESP32 or Arduino is connected. Telemetry below comes from an in-browser model of the fan loop, and the simulator acknowledges commands after a short delay — exactly like the real Arduino would.</Notice>}

      <Card className="ci-card" title="Live readouts" subtitle={latest ? `From telemetry · sample ${fmtSeconds(age)} old (${fmtTimeSec(latest.timestamp)})` : 'From telemetry reported by the Arduino'}
        actions={latest ? <Chip tone={stale ? 'held' : simulated ? 'demo' : 'live'} pulse={!stale}>{stale ? 'Stale' : 'Streaming'}</Chip> : undefined}>
        {!telemetry.loaded ? <Loading label="Loading telemetry…" />
          : telemetry.error && !latest ? <Notice tone="error" title="Telemetry unavailable">{telemetry.error}</Notice>
          : !latest ? <EmptyState icon={<Fan size={22} />} title="No telemetry yet" body="Readouts appear when the gateway posts the first fan sample." action={<Button variant="ghost" size="sm" onClick={() => ctx.go('iot')}>Check device links</Button>} />
          : <div className="ui-stack">
            {stale && <Notice tone="warning" title="Telemetry is stale">No new sample for {fmtSeconds(age)} (threshold {STALE_AFTER_MS / 1000} s). These are the last reported values, not the fan's current state.</Notice>}
            <div className="ui-grid cols-3">
              <Stat label="Actual RPM" value={fmtNumber(latest.actual)} unit="rpm" tone={stale ? 'off' : 'demo'} hint="Tachometer" />
              <Stat label="Target RPM" value={fmtNumber(latest.target)} unit="rpm" hint="Setpoint the Arduino is using" />
              <Stat label="RPM error" value={`${latest.error > 0 ? '+' : ''}${fmtNumber(latest.error)}`} unit="rpm" tone={stale ? 'off' : Math.abs(latest.error) <= Math.max(50, latest.target * 0.05) ? 'ok' : 'held'} hint="Target − actual" />
              <Stat label="PWM output" value={fmtNumber(latest.pwm)} unit={`/ ${MAX_PWM} · ${dutyPct(latest.pwm)}%`} hint="Duty cycle" />
              <Stat label="Temperature" value={fmtNumber(latest.temperature, 1)} unit="°C" hint="DS18B20" />
              <Stat label="Reported mode" value={latest.mode ?? '—'} tone={reportedMismatch ? 'held' : undefined} hint={latest.fanStatus ? `Fan ${latest.fanStatus}` : 'Fan status not reported'} />
            </div>
            {reportedMismatch && <Notice tone="warning" title="Arduino is not yet in the requested mode">Telemetry reports {latest.mode} while the stored request is {stored!.mode}. The Arduino switches after it acknowledges the configuration command.</Notice>}
            {pidTargetMismatch && <Notice tone="warning" title="Target differs from the request">Telemetry reports a {latest.target} rpm target while {stored!.targetRpm} rpm was requested.</Notice>}
          </div>}
      </Card>

      <Card className="ci-card" title="Telemetry charts" subtitle={frozen ? `Paused at ${fmtTimeSec(frozen.at(-1)?.timestamp ?? null)} — readouts above stay live` : `${shown.length} samples in view`}
        actions={<div className="ci-toolbar">
          <Segmented label="Chart window" options={WINDOWS} value={win} onChange={setWin} />
          <Button variant="subtle" size="sm" icon={frozen ? <Play size={15} /> : <Pause size={15} />} onClick={() => setFrozen(frozen ? null : [...telemetry.points])} disabled={!frozen && !telemetry.points.length}>{frozen ? 'Resume' : 'Pause'}</Button>
        </div>}>
        {!telemetry.loaded ? <Loading label="Loading telemetry…" /> : <div className="ci-charts">
          {(['rpm', 'error', 'pwm', 'temperature'] as ChartKind[]).map(kind => <div key={kind}>
            <h3 className="ci-chart-title">{CHART_TITLES[kind]}</h3>
            <ChartLegend items={LEGENDS[kind]} />
            <TelemetryChart data={shown} kind={kind} />
          </div>)}
        </div>}
      </Card>

      {config.loading && !stored ? <Card><Loading label="Loading controller configuration…" /></Card>
        : config.error && !stored ? <Notice tone="error" title="Controller configuration unavailable" action={<Button variant="subtle" size="sm" onClick={() => void config.refresh()}>Retry</Button>}>{config.error}</Notice>
        : stored && form && check && <div className="ui-grid side">
          <Card className="ci-card" title="Controller draft" subtitle="Nothing changes on the fan until you apply. Values are checked against the same limits the server enforces."
            actions={draft && (changes.length > 0 || !check.value) ? <Chip tone="held">Unsaved draft</Chip> : <Chip tone="off">Matches stored</Chip>}>
            <form onSubmit={e => { e.preventDefault(); if (check.value && changes.length) setConfirmApply(true) }} noValidate>
              <p className="ci-section-label">Mode</p>
              <Segmented label="Control mode" options={MODES} value={form.mode} onChange={mode => update({ mode })} />
              <p className="ci-note" style={{ marginTop: 10 }}>{MODE_TEXT[form.mode]}</p>
              {form.mode === 'MANUAL' && <div style={{ marginTop: 12 }}><Notice tone="warning" title="Closed-loop RPM regulation is bypassed">In MANUAL the fan speed follows the PWM duty only; load or supply changes are not corrected. The Arduino firmware's safety limits still apply.</Notice></div>}

              <p className="ci-section-label">Setpoint</p>
              <Field label="Target RPM" error={check.errors.targetRpm} hint={form.mode === 'PID' ? `${RPM_MIN}–${RPM_MAX} rpm, held by the PID loop` : `Used in PID mode (${RPM_MIN}–${RPM_MAX} rpm). ${form.mode === 'AUTO' ? 'AUTO takes its target from the zone table.' : 'Ignored in MANUAL.'}`}>
                {id => <div className="ci-range-row">
                  <input type="range" min={RPM_MIN} max={RPM_MAX} step={50} aria-label="Target RPM slider" value={Number.isFinite(parse(form.targetRpm)) ? Math.min(RPM_MAX, Math.max(RPM_MIN, parse(form.targetRpm))) : RPM_MIN} onChange={e => update({ targetRpm: e.target.value })} />
                  <input id={id} type="number" inputMode="numeric" min={RPM_MIN} max={RPM_MAX} step={50} value={form.targetRpm} aria-invalid={!!check.errors.targetRpm} onChange={e => update({ targetRpm: e.target.value })} />
                </div>}
              </Field>

              <p className="ci-section-label">PID gains {form.mode === 'MANUAL' && <span className="ui-dim">· not used in MANUAL</span>}</p>
              <div className="ui-form-grid cols-3">
                {(['kp', 'ki', 'kd'] as const).map(k => <Field key={k} label={k === 'kp' ? 'Kp' : k === 'ki' ? 'Ki' : 'Kd'} error={check.errors[k]} hint={`0–${GAIN_MAX}`}>
                  {id => <input id={id} type="number" inputMode="decimal" min={0} max={GAIN_MAX} step={0.01} value={form[k]} aria-invalid={!!check.errors[k]} onChange={e => update({ [k]: e.target.value } as Partial<Draft>)} />}
                </Field>)}
              </div>

              {form.mode === 'MANUAL' && <>
                <p className="ci-section-label">Manual output</p>
                <Field label="Manual PWM" error={check.errors.manualPwm} hint={Number.isFinite(parse(form.manualPwm)) ? `${dutyPct(parse(form.manualPwm))}% duty · 0–${MAX_PWM}` : `0–${MAX_PWM}`}>
                  {id => <div className="ci-range-row">
                    <input type="range" min={0} max={MAX_PWM} step={1} aria-label="Manual PWM slider" value={Number.isFinite(parse(form.manualPwm)) ? Math.min(MAX_PWM, Math.max(0, parse(form.manualPwm))) : 0} onChange={e => update({ manualPwm: e.target.value })} />
                    <input id={id} type="number" inputMode="numeric" min={0} max={MAX_PWM} step={1} value={form.manualPwm} aria-invalid={!!check.errors.manualPwm} onChange={e => update({ manualPwm: e.target.value })} />
                  </div>}
                </Field>
              </>}

              <p className="ci-section-label">AUTO temperature zones {form.mode !== 'AUTO' && <span className="ui-dim">· used in AUTO</span>}</p>
              <p className="ci-note" style={{ marginBottom: 10 }}>A temperature below a row's upper bound uses that row's RPM; above the last bound the last row applies. Bounds must strictly increase; {RPM_MIN}–{RPM_MAX} rpm; 1–{MAX_ZONES} rows.</p>
              <div className="ci-zones" role="group" aria-label="AUTO temperature zones">
                <div className="ci-zone is-head" aria-hidden="true"><span>#</span><span>Below (°C)</span><span>Fan RPM</span><span /></div>
                {form.zones.map((z, i) => { const err = check.zoneErrors[i] ?? {}; return <div key={z.key}>
                  <div className={`ci-zone ${i === currentZone ? 'is-current' : ''} ${err.maxCelsius || err.rpm ? 'has-error' : ''}`}>
                    <span className="ci-zone-n">{i + 1}</span>
                    <input className="ui-input" type="number" inputMode="decimal" step={0.5} aria-label={`Zone ${i + 1} upper temperature bound, °C`} aria-invalid={!!err.maxCelsius} value={z.maxCelsius} onChange={e => updateZone(i, { maxCelsius: e.target.value })} />
                    <input className="ui-input" type="number" inputMode="numeric" min={RPM_MIN} max={RPM_MAX} step={50} aria-label={`Zone ${i + 1} fan RPM`} aria-invalid={!!err.rpm} value={z.rpm} onChange={e => updateZone(i, { rpm: e.target.value })} />
                    <button type="button" className="ui-icon-btn" aria-label={`Remove zone ${i + 1}`} disabled={form.zones.length <= 1} onClick={() => update({ zones: form.zones.filter((_, j) => j !== i) })}><Trash2 size={15} /></button>
                  </div>
                  {(err.maxCelsius || err.rpm) && <p className="ci-zone-err" role="alert">{[err.maxCelsius, err.rpm].filter(Boolean).join(' · ')}</p>}
                </div> })}
              </div>
              <div className="ui-row" style={{ marginTop: 10 }}>
                <Button type="button" variant="subtle" size="sm" icon={<Plus size={15} />} disabled={form.zones.length >= MAX_ZONES} onClick={() => { const last = form.zones.at(-1); update({ zones: [...form.zones, { key: newKey(), maxCelsius: last ? String(Math.min(ZONE_MAX_C, parse(last.maxCelsius) + 5 || 0)) : '30', rpm: last?.rpm ?? '2500' }] }) }}>Add zone</Button>
                {check.errors.zones && <span className="ui-field-error">{check.errors.zones}</span>}
              </div>
              {temp !== undefined && <p className="ci-note" style={{ marginTop: 10 }} aria-live="polite">
                {draftZones?.length
                  ? <>Current temperature <b>{temp.toFixed(1)} °C</b>{stale ? ' (stale sample)' : ''} falls in <b>zone {currentZone + 1}</b> → <b>{autoTargetForTemperature(temp, draftZones)} rpm</b> with these zones{form.mode === 'AUTO' ? '' : ' (applies in AUTO)'}.</>
                  : 'Fix the zone table to preview which zone the current temperature selects.'}
              </p>}

              <div className="ci-form-actions">
                <Button type="submit" icon={<Send size={15} />} disabled={!check.value || !changes.length}>Apply to controller</Button>
                <Button type="button" variant="ghost" icon={<RotateCcw size={15} />} disabled={!draft} onClick={() => setDraft(null)}>Discard draft</Button>
                <span className="ui-dim" style={{ fontSize: 13 }}>{!check.value ? 'Fix the errors above to apply.' : changes.length ? `${changes.length} change${changes.length === 1 ? '' : 's'} staged` : 'No changes from the stored configuration'}</span>
              </div>
            </form>
            {configCmd && <div style={{ marginTop: 16 }}><CommandTracker key={configCmd.id} queued={configCmd} what="Controller configuration" onOpenIot={() => ctx.go('iot')} onDismiss={() => setConfigCmd(null)} /></div>}
          </Card>

          <div className="ui-stack">
            <Card className="ci-card" title="Stored configuration" subtitle="The last configuration requested by an operator. Telemetry confirms what the Arduino is actually doing." actions={<Chip tone="sync">Requested</Chip>}>
              <dl className="ci-kv">
                <dt>Mode</dt><dd>{stored.mode}</dd>
                <dt>Target RPM</dt><dd>{stored.targetRpm} rpm</dd>
                <dt>Gains</dt><dd>Kp {stored.kp} · Ki {stored.ki} · Kd {stored.kd}</dd>
                <dt>Manual PWM</dt><dd>{stored.manualPwm} ({dutyPct(stored.manualPwm)}%)</dd>
                <dt>AUTO zones</dt><dd>{stored.autoZones.map((z, i) => <small key={i}>{i + 1}: &lt; {z.maxCelsius} °C → {z.rpm} rpm</small>)}</dd>
                <dt>Requested</dt><dd>{stored.updatedAt ? <>{fmtDateTime(stored.updatedAt)}<small>{fmtAgo(stored.updatedAt, now)}</small></> : 'never (defaults)'}</dd>
              </dl>
              <p className="ci-section-label">Arduino reports (telemetry)</p>
              {latest ? <dl className="ci-kv">
                <dt>Mode</dt><dd>{latest.mode ?? 'not reported'}</dd>
                <dt>Target in use</dt><dd>{latest.target} rpm</dd>
                <dt>Sample</dt><dd>{fmtSeconds(age)} old{stale && <small>stale</small>}</dd>
              </dl> : <p className="ci-note">No telemetry yet — the request cannot be confirmed.</p>}
            </Card>

            <Card className="ci-card" title="Fan power" subtitle="Queues a SET_FAN command. The fan changes state only when the Arduino acknowledges it."
              actions={<Chip tone={latest?.fanStatus === 'ON' && !stale ? 'ok' : latest?.fanStatus === 'FAULT' ? 'error' : 'off'}>{latest?.fanStatus ? `Fan ${latest.fanStatus}${stale ? ' (stale)' : ''}` : 'Fan unknown'}</Chip>}>
              <div className="ui-row">
                <Button variant="primary" size="sm" icon={<Power size={15} />} onClick={() => setFanAsk(true)} disabled={fanCmd?.status === 'PENDING'}>Start fan</Button>
                <Button variant="danger" size="sm" icon={<PowerOff size={15} />} onClick={() => setFanAsk(false)} disabled={fanCmd?.status === 'PENDING'}>Stop fan</Button>
              </div>
              {fanCmd && <div style={{ marginTop: 14 }}><CommandTracker key={fanCmd.id} queued={fanCmd} what={`Fan ${fanCmd.payload.enabled ? 'start' : 'stop'}`} onOpenIot={() => ctx.go('iot')} onDismiss={() => setFanCmd(null)} /></div>}
            </Card>

            <Architecture />
          </div>
        </div>}
    </div>

    <Dialog open={confirmApply} title="Apply controller configuration?" onClose={() => !applying && setConfirmApply(false)}
      footer={<><Button variant="ghost" onClick={() => setConfirmApply(false)} disabled={applying}>Keep editing</Button><Button loading={applying} icon={<Send size={15} />} onClick={() => void apply()}>Queue for Arduino</Button></>}>
      <p>This queues one SET_CONFIG command{simulated ? ' for the simulator' : ' for the Arduino via the ESP32 gateway'}. The fan keeps its current behaviour until the command is acknowledged.</p>
      <ul className="ci-dialog-list">{changes.map(c => <li key={c.label}><b>{c.label}</b>: {c.from} → <b>{c.to}</b></li>)}</ul>
    </Dialog>
    <ConfirmDialog open={fanAsk !== null} title={fanAsk ? 'Start the fan?' : 'Stop the fan?'} busy={fanBusy} danger={fanAsk === false} confirmLabel={fanAsk ? 'Queue start' : 'Queue stop'}
      body={fanAsk ? 'Queues SET_FAN (enabled: true). The Arduino resumes driving the fan in the requested mode after it acknowledges.' : 'Queues SET_FAN (enabled: false). Ventilation stops once the Arduino acknowledges — temperature will no longer be regulated.'}
      onConfirm={() => void sendFan()} onClose={() => !fanBusy && setFanAsk(null)} />
  </>
}
