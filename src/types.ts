export type SlotStatus = 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'UNAVAILABLE'
export type ReservationStatus = 'PENDING' | 'CONFIRMED' | 'CHECKED_IN' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED'
export type ControlMode = 'AUTO' | 'PID' | 'MANUAL'

// `status` is the single derived display state (see deriveSlotStatus); the raw fields keep physical occupancy,
// reservation hold and operator maintenance separate so no page has to re-derive or conflate them.
export interface ParkingSlot {
  id: string
  label: string
  status: SlotStatus
  occupancy: 'AVAILABLE' | 'OCCUPIED' | 'UNAVAILABLE'
  reservationHold: boolean
  enabled: boolean
  sensorState: 'CLEAR' | 'VEHICLE_DETECTED' | 'UNKNOWN'
  sensorUpdatedAt: string | null
  zone: string
  updatedAtIso: string
  updatedAt: string
}

export interface Reservation {
  id: string
  code: string
  customer: string
  contact: string
  plate?: string | null
  slotId: string
  start: string
  end: string
  status: ReservationStatus
  createdAt: string
  userId?: string | null
  checkedInAt?: string | null
  completedAt?: string | null
  cancelledAt?: string | null
  // The plain PIN exists only right after booking or a reissue; the database keeps its hash only.
  access?: { pin: string }
}

export interface ReservationInput { customer: string; contact: string; plate?: string; slotId: string; start: string; end: string }

export interface TelemetryPoint {
  time: string
  timestamp: number
  target: number
  actual: number
  error: number
  pwm: number
  temperature: number
  humidity?: number | null
  mode?: ControlMode
  fanStatus?: 'ON' | 'OFF' | 'FAULT'
}

// Barrier position as the Arduino reports it: the end of a calibrated timed move, not a sensed position.
export type GateState = 'UNKNOWN' | 'CLOSED' | 'OPENING' | 'OPEN' | 'CLOSING' | 'FAULT'
export interface GateInfo { state: GateState; locked: boolean; at: string | null }
export interface DeviceStatus {
  deviceId: 'esp32-gateway' | 'arduino-uno'
  gate?: GateInfo | null
  lastSeenAt: string | null
  firmwareVersion: string | null
  rssi: number | null
  uptimeSeconds: number | null
  lastError: string | null
  lastErrorAt: string | null
}

export type CommandStatus = 'PENDING' | 'ACKNOWLEDGED' | 'FAILED' | 'EXPIRED'
export interface HardwareCommand { id: number; type: string; payload: Record<string, unknown>; status: CommandStatus; createdAt: string; acknowledgedAt: string | null; error: string | null }

export interface AutoZone { maxCelsius: number; rpm: number }
export interface ControllerConfig { mode: ControlMode; targetRpm: number; kp: number; ki: number; kd: number; manualPwm: number; autoZones: AutoZone[]; updatedAt: string | null }

export interface ExperimentMetrics { rise: number | null; overshoot: number | null; settling: number | null; sse: number | null; mae: number | null; meanPwm: number | null; stability: 'STABLE' | 'OSCILLATING' | 'UNSTABLE' | null; samples: number }
export interface Experiment {
  id: string
  name: string
  controller: 'P' | 'PI' | 'PID'
  target: number
  kp: number
  ki: number
  kd: number
  status: 'DRAFT' | 'RUNNING' | 'COMPLETED' | 'STOPPED'
  startTime: string | null
  endTime: string | null
  notes: string | null
  metrics: ExperimentMetrics | null
  finalized: boolean
  createdAt: string
}

export interface LogEntry { id: string; timestamp: string; type: string; severity: 'INFO' | 'SUCCESS' | 'WARNING' | 'ERROR'; description: string }

export interface Profile { id: string; email: string; fullName: string | null; phone: string | null }
export interface Session { userId: string; email: string; isAdmin: boolean; demo: boolean }
