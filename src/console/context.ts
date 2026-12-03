import type { Feed } from '../Landing'
import type { BackendStatus } from '../hooks/useSupabaseParking'
import type { ParkingSlot, Session } from '../types'

// Everything a console section receives. Sections load their own domain data through src/services/* + useLiveData.
export interface ConsoleContext {
  slots: ParkingSlot[]
  parkingReady: boolean
  feed: Feed
  backendStatus: BackendStatus
  session: Session
  go: (section: ConsoleSection) => void
}

export type ConsoleSection = 'overview' | 'parking' | 'reservations' | 'access' | 'iot' | 'ventilation' | 'analytics' | 'logs' | 'settings'
export const CONSOLE_SECTIONS: { id: ConsoleSection; label: string; group: 'Operations' | 'Facility systems' | 'Records' }[] = [
  { id: 'overview', label: 'Overview', group: 'Operations' },
  { id: 'parking', label: 'Parking', group: 'Operations' },
  { id: 'reservations', label: 'Reservations', group: 'Operations' },
  { id: 'access', label: 'Entrance & access', group: 'Operations' },
  { id: 'iot', label: 'IoT monitoring', group: 'Facility systems' },
  { id: 'ventilation', label: 'Ventilation & PID', group: 'Facility systems' },
  { id: 'analytics', label: 'Analytics & experiments', group: 'Facility systems' },
  { id: 'logs', label: 'System logs', group: 'Records' },
  { id: 'settings', label: 'Settings', group: 'Records' },
]
