import { supabase } from '../lib/supabase'
import { demo, demoOps } from './demo'
import type { DemoSlotRow } from '../data'
import type { ParkingSlot, SlotStatus } from '../types'

interface SlotRow { slot_code: string; occupancy_status: ParkingSlot['occupancy']; reservation_status: 'NONE' | 'RESERVED'; sensor_status: ParkingSlot['sensorState']; is_enabled?: boolean; sensor_updated_at?: string | null; last_updated: string }

// The one place a slot's display state is derived. Maintenance and sensor faults win, then physical occupancy,
// then a reservation hold — so a reserved bay with a car in it reads Occupied, and a hold never fakes a car.
export function deriveSlotStatus(occupancy: ParkingSlot['occupancy'], hold: boolean, enabled: boolean): SlotStatus {
  if (!enabled || occupancy === 'UNAVAILABLE') return 'UNAVAILABLE'
  if (occupancy === 'OCCUPIED') return 'OCCUPIED'
  return hold ? 'RESERVED' : 'AVAILABLE'
}

const toSlot = (code: string, occupancy: ParkingSlot['occupancy'], hold: boolean, enabled: boolean, sensor: ParkingSlot['sensorState'], sensorUpdatedAt: string | null, updated: string): ParkingSlot => ({
  id: code, label: `SLOT ${code}`, status: deriveSlotStatus(occupancy, hold, enabled), occupancy, reservationHold: hold, enabled, sensorState: sensor, sensorUpdatedAt,
  // Matches the facility layout used across the app: A1–A2 North row, A3–A4 South row.
  zone: Number(code.replace(/\D/g, '')) <= 2 ? 'North' : 'South',
  updatedAtIso: updated, updatedAt: new Date(updated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
})
export const mapSlotRow = (r: SlotRow) => toSlot(r.slot_code, r.occupancy_status, r.reservation_status === 'RESERVED', r.is_enabled ?? true, r.sensor_status, r.sensor_updated_at ?? null, r.last_updated)
const mapDemoSlot = (r: DemoSlotRow) => toSlot(r.code, r.occupancy, r.hold, r.enabled, r.sensor, null, r.updated)

export async function fetchParkingSlots(): Promise<ParkingSlot[]> {
  if (!supabase) return demo.get().slots.map(mapDemoSlot)
  const { data, error } = await supabase.from('parking_slots').select('slot_code, occupancy_status, reservation_status, sensor_status, is_enabled, sensor_updated_at, last_updated').order('slot_code')
  if (error) throw error
  return (data as SlotRow[]).map(mapSlotRow)
}

export function subscribeToParkingSlots(onChange: (slots: ParkingSlot[]) => void, onStatus?: (status: string) => void) {
  if (!supabase) return demo.subscribe(() => onChange(demo.get().slots.map(mapDemoSlot)))
  const client = supabase
  let latest = 0
  const channel = client.channel('parksync-parking-slots').on('postgres_changes', { event: '*', schema: 'public', table: 'parking_slots' }, async () => {
    const ticket = ++latest
    try { const slots = await fetchParkingSlots(); if (ticket === latest) onChange(slots) } catch { onStatus?.('REFETCH_FAILED') /* keep the last known state, but flag it as not current */ }
  }).subscribe(status => onStatus?.(status))
  return () => { void client.removeChannel(channel) }
}

export async function setSlotEnabled(code: string, enabled: boolean) {
  if (!supabase) return demoOps.setSlotEnabled(code, enabled)
  const { error } = await supabase.rpc('admin_set_slot_enabled', { p_slot_code: code, p_enabled: enabled })
  if (error) throw error
}
