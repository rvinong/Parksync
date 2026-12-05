import type { AutoZone, Reservation } from './types'

// Demo-mode seed only. Never shown while a Supabase project is configured.
export interface DemoSlotRow { code: string; occupancy: 'AVAILABLE' | 'OCCUPIED' | 'UNAVAILABLE'; hold: boolean; enabled: boolean; sensor: 'CLEAR' | 'VEHICLE_DETECTED' | 'UNKNOWN'; updated: string }
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()

export const demoSlots = (): DemoSlotRow[] => [
  { code: 'A1', occupancy: 'AVAILABLE', hold: false, enabled: true, sensor: 'CLEAR', updated: minutesAgo(1) },
  { code: 'A2', occupancy: 'OCCUPIED', hold: false, enabled: true, sensor: 'VEHICLE_DETECTED', updated: minutesAgo(2) },
  { code: 'A3', occupancy: 'AVAILABLE', hold: true, enabled: true, sensor: 'CLEAR', updated: minutesAgo(5) },
  { code: 'A4', occupancy: 'AVAILABLE', hold: false, enabled: true, sensor: 'CLEAR', updated: minutesAgo(1) },
]

export const demoReservations = (): Reservation[] => [
  { id: 'demo-48291', code: 'PS-48291', customer: 'Maya Santos', contact: 'maya.santos@email.com', plate: 'NCR 4821', slotId: 'A3', start: hoursFromNow(1.5), end: hoursFromNow(3.5), status: 'CONFIRMED', createdAt: minutesAgo(140), userId: null, access: { pin: '731942', qrToken: 'demo-qr-48291-7k3x-000000' } },
  { id: 'demo-48276', code: 'PS-48276', customer: 'Ethan Cruz', contact: 'ethan.c@email.com', plate: 'ABC 2019', slotId: 'A2', start: minutesAgo(70), end: hoursFromNow(1), status: 'CHECKED_IN', createdAt: minutesAgo(190), checkedInAt: minutesAgo(62), userId: null },
  { id: 'demo-48190', code: 'PS-48190', customer: 'Lia Mendoza', contact: 'lia.m@email.com', slotId: 'A4', start: minutesAgo(1500), end: minutesAgo(1320), status: 'COMPLETED', createdAt: minutesAgo(1700), completedAt: minutesAgo(1320), userId: null },
]

export const defaultAutoZones: AutoZone[] = [
  { maxCelsius: 28, rpm: 8000 },
  { maxCelsius: 32, rpm: 10000 },
  { maxCelsius: 35, rpm: 12000 },
  { maxCelsius: 125, rpm: 14000 },
]
