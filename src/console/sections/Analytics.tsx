// PID analytics & experiments. Part A plots the loaded telemetry history; part B runs step-response experiments
// whose metrics come only from computeStepMetrics via the experiments service (provisional on stop, final on finalize).
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Download, FlaskConical, Play, Plus, RefreshCw, Send, Square, Stamp, Trash2, X } from 'lucide-react'
import '../../styles/console-iot.css'
import type { ConsoleContext } from '../context'
import { Button, Card, Chip, ConfirmDialog, Dialog, EmptyState, Field, Loading, Notice, PageHeader, Segmented, Stat } from '../../ui'
import { notify } from '../../ui/toast'
import { useLiveData } from '../../hooks/useLiveData'
import { useTelemetry } from '../../hooks/useTelemetry'
import { applyControllerConfig, channel, fetchControllerConfig, fetchTelemetry, hardwareSource, subscribeToConfig } from '../../services/hardware'
import { createExperiment, deleteExperiment, fetchExperimentSamples, fetchExperiments, finalizeExperiment, recordSimulatedSample, startExperiment, stopExperiment } from '../../services/experiments'
import { demo } from '../../services/demo'
import { downloadCsv } from '../../lib/csv'
import { fmtAgo, fmtDateTime, fmtNumber, fmtTimeSec } from '../../lib/format'
import type { ControllerConfig, Experiment, ExperimentMetrics, HardwareCommand, TelemetryPoint } from '../../types'
import { CommandTracker } from '../iot/commands'
import { CHART_TITLES, ChartLegend, LEGENDS, ModeChart, TelemetryChart, type ChartKind } from '../iot/charts'
import { EXPERIMENT_LABEL, EXPERIMENT_TONE, GAIN_DECIMALS, GAIN_MAX, MAX_PWM, RPM_MAX, RPM_MIN, dutyPct } from '../iot/util'

const simulated = hardwareSource === 'simulated'
const subscribeExperiments = (fn: () => void) => hardwareSource === 'live' ? channel('pid_experiments', fn) : demo.subscribe(fn)
const noSubscribe = () => () => undefined
const CONTROLLERS = [['P', 'P'], ['PI', 'PI'], ['PID', 'PID']] as const
type Controller = Experiment['controller']
const MIN_SAMPLES = 10
const errText = (reason: unknown) => reason instanceof Error ? reason.message : 'unknown error'

type MetricKey = 'rise' | 'overshoot' | 'settling' | 'sse' | 'mae' | 'meanPwm'
const METRICS: { key: MetricKey; label: string; unit: string; digits: number; why: string }[] = [
  { key: 'rise', label: 'Rise time', unit: 's', digits: 1, why: 'No measurable step (start within 2 % of target) or 90 % of the step never reached' },
  { key: 'overshoot', label: 'Overshoot', unit: '%', digits: 1, why: 'Undefined for a zero target' },
  { key: 'settling', label: 'Settling time', unit: 's', digits: 1, why: 'Never settled: did not stay within ±5 % of target for ≥ 2 s (or 10 % of the run) before it ended' },
  { key: 'sse', label: 'Steady-state error', unit: 'rpm', digits: 1, why: 'Not computed' },
  { key: 'mae', label: 'Mean abs. error', unit: 'rpm', digits: 1, why: 'Not computed' },
  { key: 'meanPwm', label: 'Control effort (mean PWM)', unit: `/ ${MAX_PWM}`, digits: 1, why: 'No samples recorded' },
]
function nullReason(m: ExperimentMetrics, key: MetricKey | 'stability') {
  if (m.samples === 0) return 'No samples recorded'
  if (m.samples < MIN_SAMPLES && key !== 'meanPwm') return `Too few samples (${m.samples} of ${MIN_SAMPLES} needed)`
  return key === 'stability' ? 'Not computed' : METRICS.find(x => x.key === key)!.why
}

function ResultBadge({ exp }: { exp: Experiment }) {
  if (exp.status === 'RUNNING') return <span className="ci-badge tone-live">Recording</span>
  if (!exp.metrics) return <span className="ui-dim">—</span>
  return exp.finalized ? <span className="ci-badge tone-ok">Final</span> : <span className="ci-badge tone-held">Provisional</span>
}

// ─── Part A: telemetry history ───────────────────────────────────────────────────────────────────────────────────
function History({ config, stream }: { config: ControllerConfig | null; stream: ReturnType<typeof useTelemetry> }) {
  const history = useLiveData<TelemetryPoint[]>(simulated ? async () => [] : () => fetchTelemetry({ limit: 600 }), noSubscribe)
  const points = simulated ? stream.points : history.data ?? []
  const loaded = simulated ? stream.loaded : !history.loading || !!history.data
  const error = simulated ? stream.error : history.error
  const lastLoaded = points.at(-1)?.timestamp ?? 0
  const fresh = simulated ? 0 : stream.points.filter(p => p.timestamp > lastLoaded).length
  const span = points.length > 1 ? Math.round((points[points.length - 1].timestamp - points[0].timestamp) / 1000) : 0
  return <Card className="ci-card" title="Telemetry history" subtitle={simulated ? 'Simulated stream from the in-browser controller model (this browser session only).' : 'Latest 600 samples written by the ESP32 gateway.'}
    actions={!simulated ? <div className="ci-toolbar">{fresh > 0 && <Chip tone="live">{fresh} new since load</Chip>}<Button variant="subtle" size="sm" icon={<RefreshCw size={15} />} loading={history.loading && !!history.data} onClick={() => void history.refresh()}>Reload</Button></div> : <Chip tone="demo">Simulated</Chip>}>
    <div className="ui-stack">
      <div className="ui-grid cols-4">
        <Stat label="Samples" value={fmtNumber(points.length)} hint={points.length ? `${fmtTimeSec(points[0].timestamp)} → ${fmtTimeSec(points[points.length - 1].timestamp)}` : 'none loaded'} />
        <Stat label="Window" value={fmtNumber(span)} unit="s" hint="First to last loaded sample" />
        <Stat label="Requested gains" value={config ? `${config.kp} · ${config.ki} · ${config.kd}` : '—'} hint="Kp · Ki · Kd as stored (requested)" />
        <Stat label="Requested mode" value={config?.mode ?? '—'} hint={config ? `Target ${config.targetRpm} rpm${config.updatedAt ? ` · set ${fmtAgo(config.updatedAt)}` : ''}` : 'Configuration not loaded'} />
      </div>
      {!loaded ? <Loading label="Loading telemetry history…" />
        : error && !points.length ? <Notice tone="error" title="Telemetry history unavailable" action={!simulated ? <Button variant="subtle" size="sm" onClick={() => void history.refresh()}>Retry</Button> : undefined}>{error}</Notice>
        : !points.length ? <EmptyState title="No telemetry recorded" body="Charts appear once the gateway has written fan telemetry." />
        : <>
          <div className="ci-charts">
            {(['rpm', 'error', 'pwm', 'temperature'] as ChartKind[]).map(kind => <div key={kind}>
              <h3 className="ci-chart-title">{CHART_TITLES[kind]}</h3>
              <ChartLegend items={LEGENDS[kind]} />
              <TelemetryChart data={points} kind={kind} />
            </div>)}
          </div>
          <div>
            <h3 className="ci-chart-title">Controller mode reported by the Arduino</h3>
            <ModeChart data={points} />
          </div>
        </>}
    </div>
  </Card>
}

// ─── Part B: experiments ─────────────────────────────────────────────────────────────────────────────────────────
interface CreateDraft { name: string; controller: Controller; target: string; kp: string; ki: string; kd: string; notes: string }
const parse = (s: string) => s.trim() === '' ? NaN : Number(s)
const decimals = (s: string) => (s.trim().split('.')[1] ?? '').length
function validateCreate(d: CreateDraft) {
  const errors: Partial<Record<keyof CreateDraft, string>> = {}
  const name = d.name.trim()
  if (!name) errors.name = 'Give the experiment a name'
  else if (name.length > 80) errors.name = 'At most 80 characters'
  const t = parse(d.target)
  if (!Number.isInteger(t) || t < RPM_MIN || t > RPM_MAX) errors.target = `Whole number from ${RPM_MIN} to ${RPM_MAX} rpm`
  const gains = { kp: d.kp, ki: d.controller === 'P' ? '0' : d.ki, kd: d.controller === 'PID' ? d.kd : '0' }
  for (const k of ['kp', 'ki', 'kd'] as const) {
    const n = parse(gains[k])
    if (!Number.isFinite(n) || n < 0 || n > GAIN_MAX) errors[k] = `Number from 0 to ${GAIN_MAX}`
    else if (decimals(gains[k]) > GAIN_DECIMALS) errors[k] = `At most ${GAIN_DECIMALS} decimal places`
  }
  if (d.notes.length > 500) errors.notes = 'At most 500 characters'
  return { errors, ok: Object.keys(errors).length === 0, value: { name, controller: d.controller, target: t, kp: parse(gains.kp), ki: parse(gains.ki), kd: parse(gains.kd), notes: d.notes.trim() } }
}

function CreateForm({ config, onCreated }: { config: ControllerConfig | null; onCreated: () => void }) {
  const blank: CreateDraft = { name: '', controller: 'PID', target: '12000', kp: '0.0015', ki: '0.00005', kd: '0', notes: '' }
  const [d, setD] = useState<CreateDraft>(blank)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const v = validateCreate(d)
  const show = (k: keyof CreateDraft) => touched ? v.errors[k] : undefined
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setTouched(true)
    if (!v.ok) return
    setBusy(true)
    try { await createExperiment(v.value); notify(`Experiment "${v.value.name}" saved as a draft.`, 'success'); setD({ ...blank, controller: d.controller, target: d.target, kp: d.kp, ki: d.ki, kd: d.kd }); setTouched(false); onCreated() }
    catch (reason) { notify(`Experiment was not saved: ${errText(reason)}`, 'error') }
    finally { setBusy(false) }
  }
  const gainInput = (k: 'kp' | 'ki' | 'kd', label: string, locked: boolean) => <Field label={label} error={locked ? undefined : show(k)} hint={locked ? `Fixed at 0 for a ${d.controller} controller` : `0–${GAIN_MAX}`}>
    {id => <input id={id} type="number" inputMode="decimal" min={0} max={GAIN_MAX} step="any" value={locked ? '0' : d[k]} disabled={locked} aria-invalid={!locked && !!show(k)} onChange={e => setD({ ...d, [k]: e.target.value })} />}
  </Field>
  return <Card className="ci-card" title="New experiment" subtitle="Saved as a draft. Starting it records a step response at these gains."
    actions={config && <Button variant="subtle" size="sm" type="button" onClick={() => setD({ ...d, target: String(config.targetRpm), kp: String(config.kp), ki: String(config.ki), kd: String(config.kd) })}>Copy stored gains</Button>}>
    <form onSubmit={e => void submit(e)} noValidate className="ui-stack">
      <Field label="Name" error={show('name')}>{id => <input id={id} value={d.name} maxLength={120} placeholder="e.g. PI step 8000 → 12000" onChange={e => setD({ ...d, name: e.target.value })} />}</Field>
      <div className="ui-field"><span className="ui-field-hint" style={{ color: 'var(--muted)', fontWeight: 600, fontSize: 13 }}>Controller type</span>
        <Segmented label="Controller type" options={CONTROLLERS} value={d.controller} onChange={controller => setD({ ...d, controller })} />
        <span className="ui-field-hint">{d.controller === 'P' ? 'Proportional only: Ki and Kd are forced to 0.' : d.controller === 'PI' ? 'Proportional + integral: Kd is forced to 0.' : 'Full PID: all three gains are used.'}</span>
      </div>
      <Field label="Target RPM" error={show('target')} hint={`${RPM_MIN}–${RPM_MAX} rpm`}>{id => <input id={id} type="number" inputMode="numeric" min={RPM_MIN} max={RPM_MAX} step={50} value={d.target} onChange={e => setD({ ...d, target: e.target.value })} />}</Field>
      <div className="ui-form-grid cols-3">
        {gainInput('kp', 'Kp', false)}
        {gainInput('ki', 'Ki', d.controller === 'P')}
        {gainInput('kd', 'Kd', d.controller !== 'PID')}
      </div>
      <Field label="Notes" optional error={show('notes')}>{id => <textarea id={id} value={d.notes} maxLength={600} onChange={e => setD({ ...d, notes: e.target.value })} />}</Field>
      <div className="ui-row"><Button type="submit" icon={<Plus size={15} />} loading={busy}>Save draft</Button></div>
    </form>
  </Card>
}

function Detail({ exp, all, config, onClose, onChanged, onStopping, onOpenIot }: { exp: Experiment; all: Experiment[]; config: ControllerConfig | null; onClose: () => void; onChanged: () => void; onStopping: (id: string | null) => void; onOpenIot: () => void }) {
  const samples = useLiveData(() => fetchExperimentSamples(exp), noSubscribe, [exp.id, exp.status, exp.endTime])
  const running = exp.status === 'RUNNING'
  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => void samples.refresh(), 2000)
    return () => window.clearInterval(id)
  }, [running, samples.refresh])

  const [ask, setAsk] = useState<null | 'start' | 'stop' | 'finalize' | 'delete' | 'gains'>(null)
  const [busy, setBusy] = useState(false)
  const [applyGains, setApplyGains] = useState(true)
  const [gainsCmd, setGainsCmd] = useState<HardwareCommand | null>(null)
  const otherRunning = all.find(e => e.status === 'RUNNING' && e.id !== exp.id)
  const queueGains = async () => {
    if (!config) throw new Error('Controller configuration is not loaded.')
    const cmd = await applyControllerConfig({ mode: 'PID', targetRpm: exp.target, kp: exp.kp, ki: exp.ki, kd: exp.kd, manualPwm: config.manualPwm, autoZones: config.autoZones })
    setGainsCmd(cmd)
  }
  const run = async (action: NonNullable<typeof ask>) => {
    setBusy(true)
    try {
      if (action === 'start') {
        await startExperiment(exp, all)
        notify(`Recording "${exp.name}".`, 'success')
        if (applyGains) {
          try { await queueGains(); notify('Gains queued — waiting for the Arduino to acknowledge.', 'info') }
          catch (reason) { notify(`Recording started, but the gains were not queued: ${errText(reason)}`, 'error') }
        }
      } else if (action === 'gains') {
        await queueGains(); notify('Gains queued — waiting for the Arduino to acknowledge.', 'info')
      } else if (action === 'stop') {
        onStopping(exp.id)
        try { await stopExperiment(exp) } finally { onStopping(null) }
        notify('Experiment stopped. Provisional metrics were computed from the recorded samples.', 'success')
      } else if (action === 'finalize') {
        await finalizeExperiment(exp); notify('Results finalized.', 'success')
      } else {
        await deleteExperiment(exp); notify(`Experiment "${exp.name}" deleted.`, 'success'); onClose()
      }
      onChanged()
    } catch (reason) { notify(errText(reason), 'error') }
    finally { setBusy(false); setAsk(null) }
  }

  const pts = samples.data ?? []
  const t0 = exp.startTime ? Date.parse(exp.startTime) : pts[0]?.timestamp
  const m = exp.metrics
  const exportCsv = () => {
    const start = t0 ?? pts[0]?.timestamp ?? 0
    downloadCsv(`parksync-experiment-${exp.name.replace(/[^\w-]+/g, '_').slice(0, 40) || exp.id}.csv`, pts.map(p => ({ timestamp: new Date(p.timestamp).toISOString(), elapsed_s: Math.round((p.timestamp - start) / 100) / 10, target_rpm: p.target, actual_rpm: p.actual, rpm_error: p.error, pwm: p.pwm, duty_pct: dutyPct(p.pwm), temperature_c: p.temperature, mode: p.mode ?? '' })))
  }
  const finalizeBlock = !m ? 'No metrics yet — stop the run first.' : m.samples < MIN_SAMPLES ? `At least ${MIN_SAMPLES} samples are needed (recorded ${m.samples}).` : null

  return <Card className="ci-card" title={<span className="ui-row"><FlaskConical size={18} aria-hidden="true" />{exp.name}</span>} subtitle={`${exp.controller} controller · created ${fmtDateTime(exp.createdAt)}`}
    actions={<><Chip tone={EXPERIMENT_TONE[exp.status]} pulse={running}>{EXPERIMENT_LABEL[exp.status]}</Chip><button type="button" className="ui-icon-btn" aria-label="Close experiment" onClick={onClose}><X size={18} /></button></>}>
    <div className="ui-stack">
      <dl className="ci-kv">
        <dt>Target</dt><dd>{exp.target} rpm</dd>
        <dt>Gains</dt><dd>Kp {exp.kp} · Ki {exp.ki} · Kd {exp.kd}</dd>
        <dt>Started</dt><dd>{exp.startTime ? fmtDateTime(exp.startTime) : 'not started'}</dd>
        <dt>Ended</dt><dd>{exp.endTime ? fmtDateTime(exp.endTime) : '—'}{exp.startTime && exp.endTime && <small>{Math.round((Date.parse(exp.endTime) - Date.parse(exp.startTime)) / 1000)} s run</small>}</dd>
        {exp.notes && <><dt>Notes</dt><dd style={{ fontFamily: 'inherit', textAlign: 'left' }}>{exp.notes}</dd></>}
      </dl>

      <div className="ui-row">
        {exp.status === 'DRAFT' && <Button size="sm" icon={<Play size={15} />} disabled={!!otherRunning} onClick={() => { setApplyGains(true); setAsk('start') }}>Start recording</Button>}
        {running && <Button size="sm" variant="danger" icon={<Square size={15} />} onClick={() => setAsk('stop')}>Stop</Button>}
        {(exp.status === 'DRAFT' || running) && <Button size="sm" variant="ghost" icon={<Send size={15} />} disabled={!config} onClick={() => setAsk('gains')}>Apply these gains to the controller</Button>}
        {!running && exp.status !== 'DRAFT' && !exp.finalized && <Button size="sm" icon={<Stamp size={15} />} disabled={!!finalizeBlock} onClick={() => setAsk('finalize')}>Finalize results</Button>}
        {!exp.finalized && !running && <Button size="sm" variant="subtle" icon={<Trash2 size={15} />} onClick={() => setAsk('delete')}>Delete</Button>}
        <Button size="sm" variant="subtle" icon={<Download size={15} />} disabled={!pts.length} onClick={exportCsv}>Export CSV</Button>
      </div>
      {exp.status === 'DRAFT' && otherRunning && <Notice tone="warning" title="Another experiment is recording">Stop "{otherRunning.name}" before starting this one.</Notice>}
      {running && <Notice tone="info" title="Recording">{simulated ? 'Simulated run: samples from the in-browser model are stored in this browser, and only while this page is open.' : 'The gateway tags incoming telemetry with this experiment server-side while it is recording.'} {pts.length} sample{pts.length === 1 ? '' : 's'} so far.</Notice>}
      {!running && !exp.finalized && exp.status !== 'DRAFT' && finalizeBlock && <p className="ci-note">Cannot finalize: {finalizeBlock}</p>}
      {exp.finalized && <p className="ci-note">Finalized results are kept for comparison and cannot be deleted.</p>}
      {gainsCmd && <CommandTracker key={gainsCmd.id} queued={gainsCmd} what="Experiment gains" onOpenIot={onOpenIot} onDismiss={() => setGainsCmd(null)} />}

      <div>
        <div className="ui-row" style={{ marginBottom: 12 }}><h3 className="ci-chart-title" style={{ margin: 0 }}>Step-response metrics</h3><ResultBadge exp={exp} /></div>
        {!m ? <p className="ci-note">{running ? 'Metrics are computed when the run is stopped.' : exp.status === 'DRAFT' ? 'Start and stop a run to compute metrics.' : 'No metrics were stored for this run.'}</p>
          : <>
            {!exp.finalized && <p className="ci-note" style={{ marginBottom: 12 }}>Provisional: computed from the samples available when the run stopped. Finalize to lock them for comparison.</p>}
            <div className="ci-metrics">
              {METRICS.map(x => { const val = m[x.key]; return <Stat key={x.key} label={x.label} value={val === null ? '—' : fmtNumber(val, x.digits)} unit={val === null ? undefined : x.unit} hint={val === null ? nullReason(m, x.key) : undefined} /> })}
              <Stat label="Stability" value={m.stability ?? '—'} tone={m.stability === 'STABLE' ? 'ok' : m.stability === 'OSCILLATING' ? 'held' : m.stability === 'UNSTABLE' ? 'error' : undefined} hint={m.stability === null ? nullReason(m, 'stability') : 'Second-half error behaviour'} />
              <Stat label="Samples" value={fmtNumber(m.samples)} hint={m.samples < MIN_SAMPLES ? `Fewer than ${MIN_SAMPLES}` : 'Used for the metrics'} />
            </div>
          </>}
      </div>

      <div>
        <h3 className="ci-chart-title">Recorded samples</h3>
        {samples.loading && !samples.data ? <Loading label="Loading samples…" />
          : samples.error && !pts.length ? <Notice tone="error" title="Samples unavailable">{samples.error}</Notice>
          : !pts.length ? <EmptyState title={exp.status === 'DRAFT' ? 'Not recorded yet' : 'No samples recorded'} body={exp.status === 'DRAFT' ? 'Samples appear here once the experiment is recording.' : simulated ? 'This browser holds no samples for this run.' : 'The gateway tagged no telemetry with this experiment.'} />
          : <div className="ci-charts">
            {(['rpm', 'error', 'pwm'] as ChartKind[]).map(kind => <div key={kind}>
              <h4 className="ci-chart-title ui-muted">{CHART_TITLES[kind]}</h4>
              <ChartLegend items={LEGENDS[kind]} />
              <TelemetryChart data={pts} kind={kind} t0={t0} height={200} />
            </div>)}
          </div>}
      </div>
    </div>

    <Dialog open={ask === 'start'} title="Start recording?" onClose={() => !busy && setAsk(null)}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setAsk(null)}>Keep as draft</Button><Button loading={busy} icon={<Play size={15} />} onClick={() => void run('start')}>Start recording</Button></>}>
      <p>Telemetry from now on is recorded as this experiment's step response until you stop it.</p>
      <label className="ci-check"><input type="checkbox" checked={applyGains} disabled={!config} onChange={e => setApplyGains(e.target.checked)} />
        <span>Apply these gains to the controller<small>{config ? `Queues SET_CONFIG: mode PID, target ${exp.target} rpm, Kp ${exp.kp}, Ki ${exp.ki}, Kd ${exp.kd}. Manual PWM and AUTO zones stay as stored. Takes effect only when the Arduino acknowledges.` : 'Controller configuration is not loaded.'}</small></span>
      </label>
    </Dialog>
    <ConfirmDialog open={ask === 'gains'} title="Apply experiment gains?" busy={busy} confirmLabel="Queue for Arduino" onConfirm={() => void run('gains')} onClose={() => !busy && setAsk(null)}
      body={`Queues SET_CONFIG with mode PID, target ${exp.target} rpm, Kp ${exp.kp}, Ki ${exp.ki}, Kd ${exp.kd}. Manual PWM and AUTO zones stay as stored. The fan keeps its current behaviour until the Arduino acknowledges.`} />
    <ConfirmDialog open={ask === 'stop'} title="Stop recording?" busy={busy} danger confirmLabel="Stop and compute" onConfirm={() => void run('stop')} onClose={() => !busy && setAsk(null)}
      body="Recording ends now and provisional metrics are computed from the recorded samples. The controller configuration is not changed." />
    <ConfirmDialog open={ask === 'finalize'} title="Finalize results?" busy={busy} confirmLabel="Finalize" onConfirm={() => void run('finalize')} onClose={() => !busy && setAsk(null)}
      body="Finalized metrics are locked for comparison and the experiment can no longer be deleted." />
    <ConfirmDialog open={ask === 'delete'} title="Delete experiment?" busy={busy} danger confirmLabel="Delete" onConfirm={() => void run('delete')} onClose={() => !busy && setAsk(null)}
      body={`"${exp.name}" and its provisional results will be removed. This cannot be undone.`} />
  </Card>
}

const COMPARE_COLS: { key: MetricKey; label: string }[] = [
  { key: 'rise', label: 'Rise (s)' }, { key: 'overshoot', label: 'Overshoot (%)' }, { key: 'settling', label: 'Settling (s)' },
  { key: 'sse', label: 'SSE (rpm)' }, { key: 'mae', label: 'MAE (rpm)' }, { key: 'meanPwm', label: 'Mean PWM' },
]
function Comparison({ list, onOpen }: { list: Experiment[]; onOpen: (id: string) => void }) {
  const done = list.filter(e => e.metrics && e.status !== 'RUNNING' && e.status !== 'DRAFT')
  const targets = [...new Set(done.map(e => e.target))].sort((a, b) => a - b)
  const [target, setTarget] = useState('all')
  const rows = target === 'all' ? done : done.filter(e => String(e.target) === target)
  const best = useMemo(() => Object.fromEntries(COMPARE_COLS.map(c => {
    const vals = rows.map(r => r.metrics![c.key]).filter((v): v is number => v !== null)
    return [c.key, vals.length >= 2 ? Math.min(...vals) : null]
  })) as Record<MetricKey, number | null>, [rows])
  return <Card className="ci-card" title="Controller comparison" subtitle="Stopped runs grouped by controller type. The best (lowest) value per metric is highlighted; provisional rows are flagged."
    actions={targets.length > 1 ? <Field label="Target RPM">{id => <select id={id} value={target} onChange={e => setTarget(e.target.value)}><option value="all">All targets</option>{targets.map(t => <option key={t} value={String(t)}>{t} rpm only</option>)}</select>}</Field> : undefined}>
    {!done.length ? <EmptyState icon={<FlaskConical size={22} />} title="Nothing to compare yet" body="Run and stop at least one experiment; its metrics appear here grouped by P, PI and PID." />
      : <>
        {target === 'all' && targets.length > 1 && <p className="ci-note" style={{ marginBottom: 12 }}>Runs at different target RPMs are not directly comparable — filter to one target for a fair comparison.</p>}
        <div className="ui-table-wrap"><table className="ui-table">
          <thead><tr><th scope="col">Experiment</th><th scope="col">Target</th><th scope="col">Gains</th>{COMPARE_COLS.map(c => <th key={c.key} scope="col">{c.label}</th>)}<th scope="col">Stability</th><th scope="col">Samples</th></tr></thead>
          {(['P', 'PI', 'PID'] as Controller[]).map(ctrl => { const group = rows.filter(r => r.controller === ctrl); return group.length ? <tbody key={ctrl}>
            <tr className="ci-group"><th scope="rowgroup" colSpan={COMPARE_COLS.length + 5}>{ctrl} controller · {group.length} run{group.length === 1 ? '' : 's'}</th></tr>
            {group.map(e => <tr key={e.id} className={e.finalized ? undefined : 'is-provisional'}>
              <td><button type="button" className="ci-link" onClick={() => onOpen(e.id)}>{e.name}</button><small>{e.finalized ? <span className="ci-badge tone-ok">Final</span> : <span className="ci-badge tone-held">Provisional</span>}</small></td>
              <td className="ui-mono">{e.target}</td>
              <td className="ui-mono" style={{ whiteSpace: 'nowrap' }}>{e.kp} / {e.ki} / {e.kd}</td>
              {COMPARE_COLS.map(c => { const v = e.metrics![c.key]; const isBest = v !== null && best[c.key] === v; return <td key={c.key} className={`ui-mono ${isBest ? 'ci-best' : ''}`}>{v === null ? <span title={nullReason(e.metrics!, c.key)}>—</span> : fmtNumber(v, 1)}{isBest && <span className="ci-sr"> (best)</span>}</td> })}
              <td>{e.metrics!.stability ?? <span className="ui-dim" title={nullReason(e.metrics!, 'stability')}>—</span>}</td>
              <td className="ui-mono">{e.metrics!.samples}</td>
            </tr>)}
          </tbody> : null })}
        </table></div>
      </>}
  </Card>
}

export default function Analytics({ ctx }: { ctx: ConsoleContext }) {
  const config = useLiveData(fetchControllerConfig, subscribeToConfig)
  const stream = useTelemetry()
  const mountedAt = useRef(Date.now())
  const experiments = useLiveData(fetchExperiments, subscribeExperiments)
  const list = experiments.data ?? []
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = list.find(e => e.id === selectedId) ?? null

  // Simulated runs: feed every new model sample to the running experiment once, never the seeded history that
  // the model fabricates on mount, and never after Stop was pressed.
  const running = list.find(e => e.status === 'RUNNING') ?? null
  const cursor = useRef<{ id: string; ts: number } | null>(null)
  const stopping = useRef<string | null>(null)
  useEffect(() => {
    cursor.current = null
    if (!simulated || !running?.startTime) return
    let active = true
    const floor = Math.max(Date.parse(running.startTime), mountedAt.current)
    void fetchExperimentSamples(running).then(existing => { if (active) cursor.current = { id: running.id, ts: Math.max(floor, existing.at(-1)?.timestamp ?? -Infinity) } })
    return () => { active = false }
  }, [running?.id, running?.startTime]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const c = cursor.current
    if (!simulated || !running || !c || c.id !== running.id || stopping.current === running.id) return
    for (const p of stream.points) if (p.timestamp > c.ts) { recordSimulatedSample(running.id, p); c.ts = p.timestamp }
  }, [stream.points, running])

  const open = (id: string) => { setSelectedId(id); window.setTimeout(() => document.getElementById('ci-experiment-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50) }

  return <>
    <PageHeader eyebrow="Facility systems" title="PID analytics & experiments" body="Review fan telemetry and run step-response experiments to compare P, PI and PID tuning. Metrics are computed from recorded samples only."
      actions={<Chip tone={simulated ? 'demo' : 'live'}>{simulated ? 'Simulated controller' : 'Live hardware'}</Chip>} />
    <div className="ui-stack">
      {simulated && <Notice tone="info" title="Simulated data">No ESP32 or Arduino is connected. Telemetry and experiment samples come from the in-browser controller model and stay in this browser.</Notice>}
      <History config={config.data} stream={stream} />

      <div className="ui-grid side">
        <Card className="ci-card" title="Experiments" subtitle="Draft → recording → stopped (provisional) → finalized." actions={<Button variant="subtle" size="sm" icon={<RefreshCw size={15} />} onClick={() => void experiments.refresh()}>Refresh</Button>}>
          {experiments.loading && !experiments.data ? <Loading label="Loading experiments…" />
            : experiments.error && !experiments.data ? <Notice tone="error" title="Experiments unavailable" action={<Button variant="subtle" size="sm" onClick={() => void experiments.refresh()}>Retry</Button>}>{experiments.error}</Notice>
            : !list.length ? <EmptyState icon={<FlaskConical size={22} />} title="No experiments yet" body="Create a draft with the form to record your first step response." />
            : <div className="ui-table-wrap"><table className="ui-table">
              <thead><tr><th scope="col">Experiment</th><th scope="col">Type</th><th scope="col">Target</th><th scope="col">Status</th><th scope="col">Results</th></tr></thead>
              <tbody>{list.map(e => <tr key={e.id} className={e.id === selectedId ? 'is-selected' : undefined}>
                <td><button type="button" className="ci-link" aria-current={e.id === selectedId ? 'true' : undefined} onClick={() => open(e.id)}>{e.name}</button><small>{e.startTime ? `Started ${fmtDateTime(e.startTime)}` : `Created ${fmtDateTime(e.createdAt)}`}</small></td>
                <td className="ui-mono">{e.controller}<small>{e.kp} / {e.ki} / {e.kd}</small></td>
                <td className="ui-mono">{e.target}</td>
                <td><Chip tone={EXPERIMENT_TONE[e.status]} pulse={e.status === 'RUNNING'}>{EXPERIMENT_LABEL[e.status]}</Chip></td>
                <td><ResultBadge exp={e} /></td>
              </tr>)}</tbody>
            </table></div>}
          {experiments.error && experiments.data && <div style={{ marginTop: 12 }}><Notice tone="warning" title="Could not refresh experiments">{experiments.error}</Notice></div>}
        </Card>
        <CreateForm config={config.data} onCreated={() => void experiments.refresh()} />
      </div>

      <div id="ci-experiment-detail">
        {selected ? <Detail key={selected.id} exp={selected} all={list} config={config.data} onClose={() => setSelectedId(null)} onChanged={() => void experiments.refresh()} onStopping={id => { stopping.current = id }} onOpenIot={() => ctx.go('iot')} />
          : selectedId && experiments.data ? <Notice tone="info" title="Experiment no longer exists">It was deleted. <button type="button" className="ci-link" onClick={() => setSelectedId(null)}>Dismiss</button></Notice>
          : null}
      </div>

      <Comparison list={list} onOpen={open} />
    </div>
  </>
}
