export type SlotStatus = 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'UNAVAILABLE'
export type ReservationStatus = 'PENDING' | 'CONFIRMED' | 'CHECKED_IN' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED'
export type ControlMode = 'AUTO' | 'PID' | 'MANUAL'

export interface ParkingSlot {
  id: string
  label: string
  status: SlotStatus
  sensorState: 'CLEAR' | 'VEHICLE_DETECTED'
  zone: string
  updatedAt: string
}

export interface Reservation {
  id: string
  customer: string
  contact: string
  plate?: string
  slotId: string
  date: string
  arrival: string
  duration: number
  status: ReservationStatus
  pin: string
  qrToken: string
  verified: boolean
  createdAt: string
}

export interface TelemetryPoint {
  time: string
  timestamp: number
  target: number
  actual: number
  error: number
  pwm: number
  temperature: number
}

export interface Experiment {
  id: string
  name: string
  controller: 'P' | 'PI' | 'PID'
  target: number
  kp: number
  ki: number
  kd: number
  duration: number
  temperature: number
  status: 'SAVED' | 'RUNNING'
  metrics: { rise: number; overshoot: number; settling: number; sse: number; mae: number }
}
