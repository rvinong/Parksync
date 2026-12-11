import { isHardwareMode, supabase } from '../lib/supabase'
import { defaultAutoZones } from '../data'
import { demo, demoOps } from './demo'
import type { ControllerConfig, DeviceStatus, GateInfo, HardwareCommand, TelemetryPoint } from '../types'

// Where IoT data comes from. 'live' = Supabase rows written by the ESP32 gateway. 'simulated' = the in-browser
// controller model, used when there is no backend or VITE_PARKSYNC_MODE is not 'hardware'. Never mixed.
export const hardwareSource: 'live' | 'simulated' = supabase && isHardwareMode ? 'live' : 'simulated'

// Device freshness is computed from the last heartbeat, never trusted from the device's own status field.
export const STALE_AFTER_MS = 15_000
export const OFFLINE_AFTER_MS = 60_000
export type Link = 'online' | 'stale' | 'offline' | 'never' | 'simulated'
export function linkState(lastSeenAt: string | null, now = Date.now()): Link {
  if (hardwareSource === 'simulated') return 'simulated'
  if (!lastSeenAt) return 'never'
  const age = now - new Date(lastSeenAt).getTime()
  return age <= STALE_AFTER_MS ? 'online' : age <= OFFLINE_AFTER_MS ? 'stale' : 'offline'
}

export const channel = (table: string, onChange: () => void) => {
  if (!supabase) return demo.subscribe(onChange)
  const client = supabase
  const ch = client.channel(`parksync-${table}-${crypto.randomUUID()}`).on('postgres_changes', { event: '*', schema: 'public', table }, onChange).subscribe()
  return () => { void client.removeChannel(ch) }
}

interface DeviceRow { device_id: DeviceStatus['deviceId']; last_seen_at: string | null; firmware_version: string | null; rssi: number | null; uptime_seconds: number | null; last_error: string | null; last_error_at: string | null; details: { gate?: GateInfo } | null }
export async function fetchDevices(): Promise<DeviceStatus[]> {
  if (hardwareSource === 'simulated' || !supabase) return [{ deviceId: 'esp32-gateway', lastSeenAt: null, firmwareVersion: null, rssi: null, uptimeSeconds: null, lastError: null, lastErrorAt: null }, { deviceId: 'arduino-uno', gate: demo.get().gate, lastSeenAt: null, firmwareVersion: null, rssi: null, uptimeSeconds: null, lastError: null, lastErrorAt: null }]
  const { data, error } = await supabase.from('device_status').select('device_id, last_seen_at, firmware_version, rssi, uptime_seconds, last_error, last_error_at, details')
  if (error) throw new Error(error.message)
  return (data as DeviceRow[]).map(d => ({ deviceId: d.device_id, gate: d.details?.gate ?? null, lastSeenAt: d.last_seen_at, firmwareVersion: d.firmware_version, rssi: d.rssi, uptimeSeconds: d.uptime_seconds, lastError: d.last_error, lastErrorAt: d.last_error_at }))
}
export const subscribeToDevices = (fn: () => void) => hardwareSource === 'live' ? channel('device_status', fn) : demo.subscribe(fn)

interface CommandRow { id: number; command_type: string; payload: Record<string, unknown>; status: HardwareCommand['status']; created_at: string; acknowledged_at: string | null; error: string | null }
export async function fetchCommands(options: { type?: string } = {}): Promise<HardwareCommand[]> {
  if (hardwareSource === 'simulated' || !supabase) return demo.get().commands.filter(c => !options.type || c.type === options.type)
  let query = supabase.from('hardware_commands').select('id, command_type, payload, status, created_at, acknowledged_at, error').order('created_at', { ascending: false }).limit(30)
  if (options.type) query = query.eq('command_type', options.type)
  const { data, error } = await query
  if (error) throw new Error(error.message)
  return (data as CommandRow[]).map(c => ({ id: c.id, type: c.command_type, payload: c.payload, status: c.status, createdAt: c.created_at, acknowledgedAt: c.acknowledged_at, error: c.error }))
}
export const subscribeToCommands = (fn: () => void) => hardwareSource === 'live' ? channel('hardware_commands', fn) : demo.subscribe(fn)

// Returns the queued command; callers must show it as pending until its status becomes ACKNOWLEDGED.
export async function queueCommand(type: 'GATE' | 'SET_FAN', payload: Record<string, unknown>): Promise<HardwareCommand> {
  // The simulator applies a fan on/off only when it "acknowledges", mirroring the Arduino.
  if (hardwareSource === 'simulated' || !supabase) return demoOps.queueCommand(type, payload, type === 'SET_FAN' ? () => demoOps.setFanEnabled(payload.enabled === true) : () => demoOps.applyGate(String(payload.action)))
  const { data, error } = await supabase.rpc('queue_hardware_command', { p_command_type: type, p_payload: payload })
  if (error) throw new Error(error.message)
  const c = data as CommandRow
  return { id: c.id, type: c.command_type, payload: c.payload, status: c.status, createdAt: c.created_at, acknowledgedAt: null, error: null }
}

export async function fetchControllerConfig(): Promise<ControllerConfig> {
  if (hardwareSource === 'simulated' || !supabase) return demo.get().config
  const { data, error } = await supabase.from('pid_config').select('kp, ki, kd, target_rpm, control_mode, manual_pwm, auto_thresholds, updated_at').order('updated_at', { ascending: false }).limit(1).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) return { mode: 'AUTO', targetRpm: 12000, kp: 0.0015, ki: 0.00005, kd: 0, manualPwm: 0, autoZones: defaultAutoZones, updatedAt: null }
  const zones = (data.auto_thresholds as { max_celsius: number; rpm: number }[] | null)?.map(z => ({ maxCelsius: Number(z.max_celsius), rpm: Number(z.rpm) }))
  return { mode: data.control_mode, targetRpm: data.target_rpm, kp: Number(data.kp), ki: Number(data.ki), kd: Number(data.kd), manualPwm: data.manual_pwm, autoZones: zones?.length ? zones : defaultAutoZones, updatedAt: data.updated_at }
}
export async function applyControllerConfig(config: Omit<ControllerConfig, 'updatedAt'>): Promise<HardwareCommand> {
  const zones = config.autoZones.map(z => ({ max_celsius: z.maxCelsius, rpm: z.rpm }))
  if (hardwareSource === 'simulated' || !supabase) return demoOps.queueCommand('SET_CONFIG', { mode: config.mode, target_rpm: config.targetRpm, kp: config.kp, ki: config.ki, kd: config.kd, pwm: config.manualPwm, auto_thresholds: zones }, () => demoOps.setConfig(config))
  const { data, error } = await supabase.rpc('apply_controller_config', { p_mode: config.mode, p_target_rpm: config.targetRpm, p_kp: config.kp, p_ki: config.ki, p_kd: config.kd, p_manual_pwm: config.manualPwm, p_auto_thresholds: zones })
  if (error) throw new Error(error.message)
  const c = data as CommandRow
  return { id: c.id, type: c.command_type, payload: c.payload, status: c.status, createdAt: c.created_at, acknowledgedAt: null, error: null }
}
export const subscribeToConfig = (fn: () => void) => hardwareSource === 'live' ? channel('pid_config', fn) : demo.subscribe(fn)

interface TelemetryRow { timestamp: string; temperature_celsius: number; humidity_percent?: number | null; target_rpm: number; actual_rpm: number; rpm_error: number; pwm_output: number; control_mode: TelemetryPoint['mode']; fan_status: TelemetryPoint['fanStatus'] }
export const toPoint = (r: TelemetryRow): TelemetryPoint => ({ timestamp: Date.parse(r.timestamp), time: new Date(r.timestamp).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: Number(r.target_rpm), actual: Number(r.actual_rpm), error: Number(r.rpm_error), pwm: Number(r.pwm_output), temperature: Number(r.temperature_celsius), humidity: r.humidity_percent === null || r.humidity_percent === undefined ? null : Number(r.humidity_percent), mode: r.control_mode, fanStatus: r.fan_status })
export async function fetchTelemetry(options: { limit?: number; experimentId?: string; since?: string } = {}): Promise<TelemetryPoint[]> {
  if (!supabase) return []
  // '*' so humidity_percent appears once migrated, without breaking a schema that does not have it yet.
  let query = supabase.from('telemetry').select('*').order('timestamp', { ascending: false }).limit(options.limit ?? 120)
  if (options.experimentId) query = query.eq('experiment_id', options.experimentId)
  if (options.since) query = query.gte('timestamp', options.since)
  const { data, error } = await query
  if (error) throw new Error(error.message)
  return (data as TelemetryRow[]).map(toPoint).reverse()
}
export function subscribeToTelemetry(onPoint: (point: TelemetryPoint) => void) {
  if (!supabase) return () => undefined
  const client = supabase
  const ch = client.channel(`parksync-telemetry-${crypto.randomUUID()}`).on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'telemetry' }, payload => onPoint(toPoint(payload.new as TelemetryRow))).subscribe()
  return () => { void client.removeChannel(ch) }
}
