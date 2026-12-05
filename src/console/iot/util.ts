// Small formatting and classification helpers shared by the IoT, ventilation and analytics sections.
import type { Tone } from '../../ui'
import type { ControlMode, Experiment, HardwareCommand, TelemetryPoint } from '../../types'
import type { Link } from '../../services/hardware'
import { STALE_AFTER_MS } from '../../services/hardware'

export const MAX_PWM = 255
export const RPM_MIN = 500
export const RPM_MAX = 18000
export const GAIN_DECIMALS = 6 // firmware stores gains in millionths
export const GAIN_MAX = 100

export const dutyPct = (pwm: number) => Math.round((pwm / MAX_PWM) * 100)

export function fmtUptime(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.floor(seconds))
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60)
  if (d) return `${d} d ${h} h`
  if (h) return `${h} h ${m} min`
  if (m) return `${m} min ${s % 60} s`
  return `${s} s`
}

export function rssiQuality(rssi: number | null) {
  if (rssi === null) return null
  return rssi >= -60 ? 'strong' : rssi >= -72 ? 'fair' : 'weak'
}

export const LINK_META: Record<Link, { label: string; tone: Tone }> = {
  online: { label: 'Online', tone: 'ok' },
  stale: { label: 'Stale', tone: 'held' },
  offline: { label: 'Offline', tone: 'busy' },
  never: { label: 'Never seen', tone: 'off' },
  simulated: { label: 'Simulated', tone: 'demo' },
}

// Age of the newest telemetry sample; stale samples must not be presented as the current state.
export function sampleAge(latest: TelemetryPoint | null, now: number) {
  if (!latest) return { age: null as number | null, stale: true }
  const age = Math.max(0, now - latest.timestamp)
  return { age, stale: age > STALE_AFTER_MS }
}

export function fmtSeconds(ms: number | null) {
  if (ms === null) return '—'
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`
}

export const COMMAND_TONE: Record<HardwareCommand['status'], Tone> = { PENDING: 'sync', ACKNOWLEDGED: 'ok', FAILED: 'error', EXPIRED: 'off' }
export const COMMAND_LABEL: Record<HardwareCommand['status'], string> = { PENDING: 'Pending', ACKNOWLEDGED: 'Acknowledged', FAILED: 'Failed', EXPIRED: 'Expired' }

const TYPE_LABEL: Record<string, string> = { SET_CONFIG: 'Controller config', SET_FAN: 'Fan on/off', GATE: 'Gate', SET_MODE: 'Mode', SET_RPM: 'Target RPM', SET_PWM: 'Manual PWM', SET_GAINS: 'Gains' }
export const commandTypeLabel = (type: string) => TYPE_LABEL[type] ?? type

const num = (v: unknown) => typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null
export function payloadSummary(type: string, payload: Record<string, unknown>) {
  const p = payload ?? {}
  if (type === 'SET_FAN') return p.enabled === true ? 'Fan on' : p.enabled === false ? 'Fan off' : 'Fan (invalid payload)'
  if (type === 'GATE') return `Action ${String(p.action ?? '?')}`
  if (type === 'SET_CONFIG') {
    const parts: string[] = []
    if (p.mode) parts.push(String(p.mode))
    if (num(p.target_rpm) !== null) parts.push(`${num(p.target_rpm)} rpm`)
    if (num(p.kp) !== null) parts.push(`Kp ${num(p.kp)} · Ki ${num(p.ki) ?? '?'} · Kd ${num(p.kd) ?? '?'}`)
    if (num(p.pwm) !== null) parts.push(`PWM ${num(p.pwm)}`)
    if (Array.isArray(p.auto_thresholds)) parts.push(`${p.auto_thresholds.length} AUTO zone${p.auto_thresholds.length === 1 ? '' : 's'}`)
    return parts.join(' · ') || '—'
  }
  const entries = Object.entries(p)
  return entries.length ? entries.map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' · ') : '—'
}

export const MODE_TEXT: Record<ControlMode, string> = {
  AUTO: 'The Arduino picks the target RPM from the DHT11 temperature using the zone table, then holds it with its PID loop.',
  PID: 'The Arduino holds the fixed target RPM below with its PID loop, using the gains below.',
  MANUAL: 'The Arduino outputs the fixed PWM duty below; there is no closed-loop RPM regulation.',
}

export const EXPERIMENT_TONE: Record<Experiment['status'], Tone> = { DRAFT: 'off', RUNNING: 'live', COMPLETED: 'ok', STOPPED: 'held' }
export const EXPERIMENT_LABEL: Record<Experiment['status'], string> = { DRAFT: 'Draft', RUNNING: 'Recording', COMPLETED: 'Completed', STOPPED: 'Stopped' }

export const fmtClock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
export const fmtMinSec = (ts: number) => new Date(ts).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' })
