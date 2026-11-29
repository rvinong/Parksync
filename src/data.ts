import type { Experiment, ParkingSlot, Reservation } from './types'

export const initialSlots: ParkingSlot[] = [
  { id: 'A1', label: 'SLOT A1', status: 'AVAILABLE', sensorState: 'CLEAR', zone: 'North', updatedAt: 'Just now' },
  { id: 'A2', label: 'SLOT A2', status: 'OCCUPIED', sensorState: 'VEHICLE_DETECTED', zone: 'North', updatedAt: '2 min ago' },
  { id: 'A3', label: 'SLOT A3', status: 'RESERVED', sensorState: 'CLEAR', zone: 'South', updatedAt: '5 min ago' },
  { id: 'A4', label: 'SLOT A4', status: 'AVAILABLE', sensorState: 'CLEAR', zone: 'South', updatedAt: 'Just now' },
]

export const initialReservations: Reservation[] = [
  { id: 'PS-48291', customer: 'Maya Santos', contact: 'maya.santos@email.com', plate: 'NCR 4821', slotId: 'A3', date: '2026-11-29', arrival: '14:30', duration: 2, status: 'CONFIRMED', pin: '731942', qrToken: 'PS-48291-7k3x', verified: false, createdAt: '2026-11-29 10:12' },
  { id: 'PS-48276', customer: 'Ethan Cruz', contact: 'ethan.c@email.com', plate: 'ABC 2019', slotId: 'A1', date: '2026-11-29', arrival: '13:00', duration: 1, status: 'CHECKED_IN', pin: '298410', qrToken: 'PS-48276-v2p1', verified: true, createdAt: '2026-11-29 09:48' },
  { id: 'PS-48190', customer: 'Lia Mendoza', contact: 'lia.m@email.com', slotId: 'A4', date: '2026-11-28', arrival: '17:00', duration: 3, status: 'COMPLETED', pin: '604211', qrToken: 'PS-48190-a98d', verified: true, createdAt: '2026-11-28 15:20' },
]

export const initialExperiments: Experiment[] = [
  { id: 'EXP-006', name: 'Temperature-based ventilation test', controller: 'PID', target: 2500, kp: 0.82, ki: 0.18, kd: 0.04, duration: 180, temperature: 29.4, status: 'SAVED', metrics: { rise: 7.4, overshoot: 4.8, settling: 22.1, sse: 18, mae: 42 } },
  { id: 'EXP-005', name: 'Disturbance rejection', controller: 'PID', target: 2500, kp: 0.74, ki: 0.15, kd: 0.03, duration: 120, temperature: 28.9, status: 'SAVED', metrics: { rise: 8.9, overshoot: 6.2, settling: 28.3, sse: 28, mae: 57 } },
  { id: 'EXP-004', name: 'PID controller', controller: 'PID', target: 2200, kp: 0.65, ki: 0.12, kd: 0.02, duration: 90, temperature: 27.8, status: 'SAVED', metrics: { rise: 10.2, overshoot: 8.1, settling: 31.6, sse: 46, mae: 71 } },
]
