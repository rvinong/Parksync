import { supabase } from './supabase'
import type { ParkingSlot, Reservation, TelemetryPoint } from '../types'

export interface ParkingSlotRow {
  id: string
  slot_code: string
  occupancy_status: 'AVAILABLE' | 'OCCUPIED' | 'UNAVAILABLE'
  reservation_status: 'NONE' | 'RESERVED'
  sensor_status: 'CLEAR' | 'VEHICLE_DETECTED' | 'UNKNOWN'
  last_updated: string
}

export interface ReservationRow {
  id: string
  reservation_code: string
  customer_name: string
  contact_number: string
  vehicle_plate: string | null
  parking_slot_id: string
  reservation_date: string
  start_time: string
  end_time: string
  status: Reservation['status']
  qr_token: string
  created_at: string
  updated_at: string
}

export interface TelemetryInsert {
  experiment_id?: string | null
  timestamp?: string
  temperature_celsius: number
  target_rpm: number
  actual_rpm: number
  rpm_error: number
  pwm_output: number
  kp: number
  ki: number
  kd: number
  control_mode: 'AUTO' | 'PID' | 'MANUAL'
  fan_status: 'ON' | 'OFF' | 'FAULT'
  hardware_connection_status: 'CONNECTED' | 'STALE' | 'DISCONNECTED'
}

export function mapSlotRow(row: ParkingSlotRow): ParkingSlot {
  const status = row.occupancy_status === 'OCCUPIED' ? 'OCCUPIED' : row.occupancy_status === 'UNAVAILABLE' ? 'UNAVAILABLE' : row.reservation_status === 'RESERVED' ? 'RESERVED' : 'AVAILABLE'
  return { id: row.slot_code, label: `SLOT ${row.slot_code}`, status, sensorState: row.sensor_status === 'VEHICLE_DETECTED' ? 'VEHICLE_DETECTED' : 'CLEAR', zone: row.slot_code === 'A1' || row.slot_code === 'A2' ? 'North' : 'South', updatedAt: new Date(row.last_updated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
}

export async function fetchParkingSlots(): Promise<ParkingSlot[]> {
  if (!supabase) return []
  const { data, error } = await supabase.from('parking_slots').select('*').order('slot_code')
  if (error) throw error
  return (data as ParkingSlotRow[]).map(mapSlotRow)
}

export function subscribeToParkingSlots(onChange: (slots: ParkingSlot[]) => void) {
  if (!supabase) return () => undefined
  const client = supabase
  const channel = client.channel('parksync-parking-slots').on('postgres_changes', { event: '*', schema: 'public', table: 'parking_slots' }, async () => {
    try { onChange(await fetchParkingSlots()) } catch { /* keep the last known state until the next event */ }
  }).subscribe()
  return () => { void client.removeChannel(channel) }
}

export async function createReservation(input: { customerName: string; contactNumber: string; vehiclePlate?: string; parkingSlotCode: string; reservationDate: string; startTime: string; endTime: string }) {
  if (!supabase) throw new Error('Supabase is not configured.')
  const pin = String(Math.floor(100000 + Math.random() * 899999))
  const qrToken = crypto.randomUUID()
  const { data, error } = await supabase.rpc('create_reservation', {
    p_customer_name: input.customerName,
    p_contact_number: input.contactNumber,
    p_vehicle_plate: input.vehiclePlate || null,
    p_parking_slot_code: input.parkingSlotCode,
    p_reservation_date: input.reservationDate,
    p_start_time: input.startTime,
    p_end_time: input.endTime,
    p_pin: pin,
    p_qr_token: qrToken,
  })
  if (error) throw error
  return { ...(data as { reservation: ReservationRow }), pin, qrToken }
}

export async function lookupReservation(reservationCode: string, pin: string) {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { data, error } = await supabase.rpc('lookup_reservation', { p_reservation_code: reservationCode, p_pin: pin })
  if (error) throw error
  return data as ReservationRow | null
}

export async function cancelReservation(reservationCode: string, pin: string) {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { error } = await supabase.rpc('cancel_reservation', { p_reservation_code: reservationCode, p_pin: pin })
  if (error) throw error
}

export async function savePidConfig(input: { kp: number; ki: number; kd: number; targetRpm: number; controlMode: 'AUTO' | 'PID' | 'MANUAL'; manualPwm: number }) {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { data, error } = await supabase.from('pid_config').insert({ kp: input.kp, ki: input.ki, kd: input.kd, target_rpm: input.targetRpm, control_mode: input.controlMode, manual_pwm: input.manualPwm }).select().single()
  if (error) throw error
  return data
}

export async function queuePidConfig(input: { kp: number; ki: number; kd: number; targetRpm: number; controlMode: 'AUTO' | 'PID' | 'MANUAL'; manualPwm: number }) {
  if (!supabase) throw new Error('Supabase is not configured.')
  const payload = { kp: input.kp, ki: input.ki, kd: input.kd, target_rpm: input.targetRpm, control_mode: input.controlMode, manual_pwm: input.manualPwm }
  const { data: config, error: configError } = await supabase.from('pid_config').insert(payload).select().single()
  if (configError) throw configError
  const { data: command, error: commandError } = await supabase.from('hardware_commands').insert({ command_type: 'SET_GAINS', payload, status: 'PENDING' }).select().single()
  if (commandError) throw commandError
  return { config, command }
}

export async function recordTelemetryBatch(points: TelemetryInsert[]) {
  if (!supabase || points.length === 0) return
  const { error } = await supabase.from('telemetry').insert(points)
  if (error) throw error
}

export function subscribeToTelemetry(onPoint: (point: TelemetryPoint) => void) {
  if (!supabase) return () => undefined
  const client = supabase
  const channel = client.channel('parksync-telemetry').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'telemetry' }, payload => {
    const row = payload.new as Record<string, unknown>
    onPoint({ timestamp: Date.parse(String(row.timestamp)), time: new Date(String(row.timestamp)).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: Number(row.target_rpm), actual: Number(row.actual_rpm), error: Number(row.rpm_error), pwm: Number(row.pwm_output), temperature: Number(row.temperature_celsius) })
  }).subscribe()
  return () => { void client.removeChannel(channel) }
}
