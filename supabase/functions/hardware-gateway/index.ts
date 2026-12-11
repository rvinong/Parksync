// PARKSYNC hardware gateway. The ESP32 is the only caller: it relays Arduino telemetry and sensor readings, polls for
// operator commands, acknowledges them after the Arduino applies them, and asks whether a PIN may open the gate.
// The Arduino keeps the PID loop and gate actuation local; nothing here computes control output.
// Gate state (a timed estimate from the Uno, not a sensed position) arrives with the heartbeat and is stored in
// device_status.details.gate for the console.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-hardware-token' }
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

function sameToken(given: string | null, expected: string | undefined) {
  if (!given || !expected || given.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}
const num = (value: unknown, min: number, max: number, field: string) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`invalid_${field}`)
  return value
}
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], field: string) => {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new Error(`invalid_${field}`)
  return value as T
}
const GATE_STATES = ['UNKNOWN', 'CLOSED', 'OPENING', 'OPEN', 'CLOSING', 'FAULT'] as const
async function seen(deviceId: 'esp32-gateway' | 'arduino-uno', patch: Record<string, unknown> = {}) {
  const { error } = await supabase.from('device_status').upsert({ device_id: deviceId, last_seen_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...patch })
  if (error) throw error
}
async function log(event_type: string, severity: 'INFO' | 'SUCCESS' | 'WARNING' | 'ERROR', description: string, metadata: Record<string, unknown> = {}) {
  await supabase.from('system_logs').insert({ event_type, severity, description, metadata })
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (!sameToken(request.headers.get('x-hardware-token'), Deno.env.get('HARDWARE_INGEST_TOKEN'))) return json({ error: 'unauthorized' }, 401)
  try {
    const body = await request.json()
    const action = body.action ?? 'telemetry'
    await seen('esp32-gateway')

    switch (action) {
      case 'heartbeat': {
        await seen('esp32-gateway', { firmware_version: body.firmware_version ?? null, rssi: typeof body.rssi === 'number' ? body.rssi : null, uptime_seconds: typeof body.uptime_seconds === 'number' ? body.uptime_seconds : null })
        // The ESP32 reports when it last heard a valid UART frame from the Arduino; only a live link refreshes the Arduino.
        if (body.arduino_link === true) {
          const gate = typeof body.gate_state === 'string' ? oneOf(body.gate_state, GATE_STATES, 'gate_state') : null
          await seen('arduino-uno', { firmware_version: body.arduino_firmware ?? null, ...(gate ? { details: { gate: { state: gate, locked: body.gate_locked === true, at: new Date().toISOString() } } } : {}) })
        }
        return json({ ok: true, server_time: new Date().toISOString() })
      }
      case 'telemetry': {
        const row = {
          temperature_celsius: num(body.temperature_celsius, -40, 125, 'temperature_celsius'),
          target_rpm: num(body.target_rpm, 0, 20000, 'target_rpm'),
          actual_rpm: num(body.actual_rpm, 0, 30000, 'actual_rpm'),
          pwm_output: num(body.pwm_output, 0, 255, 'pwm_output'),
          kp: num(body.kp, 0, 100, 'kp'), ki: num(body.ki, 0, 100, 'ki'), kd: num(body.kd, 0, 100, 'kd'),
          control_mode: oneOf(body.control_mode, ['AUTO', 'PID', 'MANUAL'] as const, 'control_mode'),
          fan_status: oneOf(body.fan_status, ['ON', 'OFF', 'FAULT'] as const, 'fan_status'),
          hardware_connection_status: 'CONNECTED',
          timestamp: typeof body.timestamp === 'string' ? body.timestamp : new Date().toISOString(),
        }
        // Samples are tagged server-side with the experiment being recorded, so firmware needs no experiment state.
        const { data: running } = await supabase.from('pid_experiments').select('id').eq('status', 'RUNNING').order('start_time', { ascending: false }).limit(1).maybeSingle()
        // Humidity is optional (DHT11). If the humidity column is not migrated yet (42703), store the sample without it.
        const humidity = body.humidity_percent === undefined || body.humidity_percent === null ? null : num(body.humidity_percent, 0, 100, 'humidity_percent')
        const base = { ...row, experiment_id: running?.id ?? null }
        let { data, error } = await supabase.from('telemetry').insert(humidity === null ? base : { ...base, humidity_percent: humidity }).select('id').single()
        if (error?.code === '42703' && humidity !== null) ({ data, error } = await supabase.from('telemetry').insert(base).select('id').single())
        if (error || !data) throw error ?? new Error('telemetry_insert_failed')
        await seen('arduino-uno')
        if (row.fan_status === 'FAULT') await log('FAN_FAULT', 'ERROR', 'Arduino reported a fan fault', { telemetry_id: data.id })
        return json({ accepted: true, telemetry_id: data.id })
      }
      case 'slot_reading': {
        const readings: { slot_code: string; vehicle_detected: boolean }[] = Array.isArray(body.readings) ? body.readings : [{ slot_code: body.slot_code, vehicle_detected: body.vehicle_detected }]
        for (const reading of readings) {
          if (typeof reading.slot_code !== 'string' || typeof reading.vehicle_detected !== 'boolean') throw new Error('invalid_slot_reading')
          const { error } = await supabase.rpc('ingest_slot_reading', { p_slot_code: reading.slot_code, p_vehicle_detected: reading.vehicle_detected })
          if (error) throw error
        }
        await seen('arduino-uno')
        return json({ accepted: readings.length })
      }
      case 'poll_commands': {
        const now = new Date().toISOString()
        await supabase.from('hardware_commands').update({ status: 'EXPIRED', error: 'not_picked_up_before_expiry' }).eq('status', 'PENDING').lt('expires_at', now)
        const { data, error } = await supabase.from('hardware_commands').select('id, command_type, payload, created_at, expires_at').eq('status', 'PENDING').gte('expires_at', now).order('created_at').limit(10)
        if (error) throw error
        // age_ms lets the ESP32 refuse a gate command that waited too long, independent of its own clock.
        return json({ commands: (data ?? []).map(c => ({ ...c, age_ms: Date.now() - Date.parse(c.created_at) })) })
      }
      case 'ack_command': {
        const id = num(body.command_id, 1, Number.MAX_SAFE_INTEGER, 'command_id')
        const succeeded = body.ok === true
        const { data, error } = await supabase.from('hardware_commands')
          .update({ status: succeeded ? 'ACKNOWLEDGED' : 'FAILED', acknowledged_at: new Date().toISOString(), result: body.result ?? null, error: succeeded ? null : String(body.error ?? 'device_rejected') })
          .eq('id', id).eq('status', 'PENDING').select('id, command_type').maybeSingle()
        if (error) throw error
        if (!data) return json({ error: 'command_not_pending' }, 409)
        await seen('arduino-uno')
        await log(succeeded ? 'COMMAND_ACKNOWLEDGED' : 'COMMAND_FAILED', succeeded ? 'SUCCESS' : 'ERROR', `${data.command_type} ${succeeded ? 'applied by Arduino' : 'rejected by device'}`, { command_id: id, error: body.error ?? null })
        return json({ ok: true })
      }
      case 'verify_access': {
        const pin = typeof body.pin === 'string' && /^[0-9]{6}$/.test(body.pin) ? body.pin : null
        const { data, error } = await supabase.rpc('verify_reservation_access', { p_pin: pin })
        if (error) throw error
        return json(data)
      }
      case 'report_error': {
        const device = oneOf(body.device_id, ['esp32-gateway', 'arduino-uno'] as const, 'device_id')
        const message = String(body.error ?? 'unknown_error').slice(0, 300)
        await supabase.from('device_status').update({ last_error: message, last_error_at: new Date().toISOString() }).eq('device_id', device)
        await log('HARDWARE_ERROR', 'ERROR', `${device}: ${message}`, { device_id: device })
        return json({ ok: true })
      }
      default:
        return json({ error: 'unknown_action' }, 400)
    }
  } catch (error) {
    // Database errors are plain objects (not Error instances); report their message to the authenticated device
    // and the function log instead of a generic 'invalid_payload'.
    const message = error instanceof Error ? error.message
      : error && typeof error === 'object' && 'message' in error ? `${(error as { code?: string }).code ?? 'db'}: ${String((error as { message: unknown }).message)}`
      : 'invalid_payload'
    console.error('hardware-gateway', message)
    return json({ error: message }, 400)
  }
})
