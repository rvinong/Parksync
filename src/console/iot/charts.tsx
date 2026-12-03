// Themed recharts building blocks for fan telemetry. Every chart: fixed-height wrapper, labelled axes with units,
// tooltips, chartTheme colours and an HTML legend (recharts legends get cramped at phone widths).
import type { ReactElement } from 'react'
import { Area, AreaChart, CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { chartTheme } from '../../ui'
import { fmtNumber } from '../../lib/format'
import type { ControlMode, TelemetryPoint } from '../../types'
import { MAX_PWM, dutyPct, fmtClock, fmtMinSec } from './util'

export type ChartKind = 'rpm' | 'error' | 'pwm' | 'temperature'
interface ChartProps { data: TelemetryPoint[]; kind: ChartKind; t0?: number; height?: number }

const C = chartTheme.colors
const axisLabel = { fill: chartTheme.axis.fill, fontSize: 11 }
const TITLES: Record<ChartKind, string> = { rpm: 'Target vs actual RPM', error: 'RPM error (target − actual)', pwm: 'PWM output', temperature: 'DS18B20 temperature' }

export function ChartLegend({ items }: { items: { label: string; color: string; dashed?: boolean }[] }) {
  return <ul className="ci-legend">{items.map(i => <li key={i.label}><i style={{ background: i.dashed ? `repeating-linear-gradient(90deg, ${i.color} 0 4px, transparent 4px 7px)` : i.color }} />{i.label}</li>)}</ul>
}
export const LEGENDS: Record<ChartKind, { label: string; color: string; dashed?: boolean }[]> = {
  rpm: [{ label: 'Target RPM', color: C.target, dashed: true }, { label: 'Actual RPM (tachometer)', color: C.actual }],
  error: [{ label: 'Error, RPM', color: C.error }],
  pwm: [{ label: `PWM (0–${MAX_PWM})`, color: C.pwm }],
  temperature: [{ label: 'Temperature, °C', color: C.temperature }],
}

function Frame({ label, height, empty, children }: { label: string; height: number; empty: boolean; children: ReactElement }) {
  if (empty) return <div className="ci-chart is-empty" style={{ height }}>No samples in this window</div>
  return <div className="ci-chart" style={{ height }} role="img" aria-label={label}><ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer></div>
}

function axes(t0: number | undefined, yLabel: string, yProps: Record<string, unknown> = {}) {
  const x = t0 === undefined
    ? <XAxis key="x" dataKey="timestamp" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={v => fmtMinSec(Number(v))} tick={chartTheme.axis} stroke={chartTheme.grid} minTickGap={36} height={38} label={{ value: 'Time (min:s)', position: 'insideBottom', offset: 0, style: axisLabel }} />
    : <XAxis key="x" dataKey={(p: TelemetryPoint) => (p.timestamp - t0) / 1000} type="number" domain={[0, 'dataMax']} tickFormatter={v => `${Math.round(Number(v))}`} tick={chartTheme.axis} stroke={chartTheme.grid} minTickGap={28} height={38} label={{ value: 'Elapsed (s)', position: 'insideBottom', offset: 0, style: axisLabel }} />
  return [
    <CartesianGrid key="g" stroke={chartTheme.grid} vertical={false} />,
    x,
    <YAxis key="y" tick={chartTheme.axis} stroke={chartTheme.grid} width={56} tickFormatter={v => fmtNumber(Number(v))} label={{ value: yLabel, angle: -90, position: 'insideLeft', offset: 8, style: { ...axisLabel, textAnchor: 'middle' } }} {...yProps} />,
  ]
}

const tooltip = (t0: number | undefined, unit: (v: number, name: string) => string) =>
  <Tooltip contentStyle={chartTheme.tooltip.contentStyle} labelStyle={chartTheme.tooltip.labelStyle} isAnimationActive={false}
    labelFormatter={l => t0 === undefined ? fmtClock(Number(l)) : `t = ${Number(l).toFixed(1)} s`}
    formatter={(v, name) => [unit(Number(v), String(name ?? '')), String(name ?? '')]} />

export function TelemetryChart({ data, kind, t0, height = 220 }: ChartProps) {
  const last = data.at(-1)
  const empty = data.length === 0
  const common = { data, margin: { top: 8, right: 12, bottom: 4, left: 0 } }
  if (kind === 'rpm') return <Frame height={height} empty={empty} label={`${TITLES.rpm}: ${data.length} samples${last ? `, latest target ${last.target} rpm, actual ${last.actual} rpm` : ''}`}>
    <LineChart {...common}>
      {axes(t0, 'RPM', { domain: [0, (max: number) => Math.max(1000, Math.ceil(max / 500) * 500)] })}
      {tooltip(t0, v => `${fmtNumber(v)} rpm`)}
      <Line type="stepAfter" dataKey="target" name="Target" stroke={C.target} strokeWidth={2} strokeDasharray="6 4" dot={false} isAnimationActive={false} />
      <Line type="monotone" dataKey="actual" name="Actual" stroke={C.actual} strokeWidth={2} dot={false} isAnimationActive={false} />
    </LineChart>
  </Frame>
  if (kind === 'error') return <Frame height={height} empty={empty} label={`${TITLES.error}: ${data.length} samples${last ? `, latest ${last.error} rpm` : ''}`}>
    <AreaChart {...common}>
      {axes(t0, 'Error (RPM)')}
      {tooltip(t0, v => `${v > 0 ? '+' : ''}${fmtNumber(v)} rpm`)}
      <ReferenceLine y={0} stroke="rgba(243, 240, 251, .35)" strokeDasharray="3 3" />
      <Area type="monotone" dataKey="error" name="Error" stroke={C.error} fill={C.error} fillOpacity={0.16} strokeWidth={1.6} dot={false} isAnimationActive={false} />
    </AreaChart>
  </Frame>
  if (kind === 'pwm') return <Frame height={height} empty={empty} label={`${TITLES.pwm}: ${data.length} samples${last ? `, latest ${last.pwm} of ${MAX_PWM} (${dutyPct(last.pwm)}% duty)` : ''}`}>
    <LineChart {...common}>
      {axes(t0, `PWM (0–${MAX_PWM})`, { domain: [0, MAX_PWM], ticks: [0, 64, 128, 191, 255] })}
      {tooltip(t0, v => `${fmtNumber(v)} / ${MAX_PWM} (${dutyPct(v)}% duty)`)}
      <Line type="monotone" dataKey="pwm" name="PWM" stroke={C.pwm} strokeWidth={2} dot={false} isAnimationActive={false} />
    </LineChart>
  </Frame>
  return <Frame height={height} empty={empty} label={`${TITLES.temperature}: ${data.length} samples${last ? `, latest ${last.temperature.toFixed(1)} °C` : ''}`}>
    <LineChart {...common}>
      {axes(t0, 'Temp (°C)', { domain: [(min: number) => Math.floor(min - 0.5), (max: number) => Math.ceil(max + 0.5)], tickFormatter: (v: number) => fmtNumber(Number(v), 1) })}
      {tooltip(t0, v => `${fmtNumber(v, 1)} °C`)}
      <Line type="monotone" dataKey="temperature" name="Temperature" stroke={C.temperature} strokeWidth={2} dot={false} isAnimationActive={false} />
    </LineChart>
  </Frame>
}

// Controller mode reported in telemetry, as a step chart (gaps where a sample carried no mode).
const MODES: ControlMode[] = ['AUTO', 'PID', 'MANUAL']
export function ModeChart({ data, height = 150 }: { data: TelemetryPoint[]; height?: number }) {
  const rows = data.map(p => ({ timestamp: p.timestamp, mode: p.mode ? MODES.indexOf(p.mode) : null }))
  const reported = rows.filter(r => r.mode !== null)
  const changes = reported.filter((r, i) => i > 0 && r.mode !== reported[i - 1].mode).length
  return <Frame height={height} empty={data.length === 0} label={`Reported controller mode over ${data.length} samples, ${changes} mode change${changes === 1 ? '' : 's'}${reported.length ? `, latest ${MODES[reported.at(-1)!.mode!]}` : ', no mode reported'}`}>
    <LineChart data={rows} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
      <CartesianGrid stroke={chartTheme.grid} vertical={false} />
      <XAxis dataKey="timestamp" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={v => fmtMinSec(Number(v))} tick={chartTheme.axis} stroke={chartTheme.grid} minTickGap={36} height={38} label={{ value: 'Time (min:s)', position: 'insideBottom', offset: 0, style: axisLabel }} />
      <YAxis type="number" domain={[-0.3, 2.3]} ticks={[0, 1, 2]} tickFormatter={v => MODES[Number(v)] ?? ''} tick={chartTheme.axis} stroke={chartTheme.grid} width={64} />
      <Tooltip contentStyle={chartTheme.tooltip.contentStyle} labelStyle={chartTheme.tooltip.labelStyle} isAnimationActive={false} labelFormatter={l => fmtClock(Number(l))} formatter={v => [v === null || v === undefined ? 'not reported' : MODES[Number(v)], 'Mode']} />
      <Line type="stepAfter" dataKey="mode" name="Mode" stroke={chartTheme.colors.actual} strokeWidth={2} dot={false} connectNulls={false} isAnimationActive={false} />
    </LineChart>
  </Frame>
}

export const CHART_TITLES = TITLES
