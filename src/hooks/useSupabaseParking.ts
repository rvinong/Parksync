import { useEffect, useState } from 'react'
import type { ParkingSlot } from '../types'
import { fetchParkingSlots, subscribeToParkingSlots } from '../services/parking'
import { isSupabaseConfigured } from '../lib/supabase'

export type RealtimeState = 'off' | 'connecting' | 'live' | 'lost'
export type BackendStatus = 'demo' | 'connecting' | 'connected' | 'error'

// The single parking feed for the whole app (landing, portal and console read the same slots).
export function useParking() {
  const [slots, setSlots] = useState<ParkingSlot[]>([])
  const [status, setStatus] = useState<BackendStatus>(isSupabaseConfigured ? 'connecting' : 'demo')
  const [error, setError] = useState<string | null>(null)
  const [realtime, setRealtime] = useState<RealtimeState>(isSupabaseConfigured ? 'connecting' : 'off')
  const [syncedAt, setSyncedAt] = useState<Date | null>(null)
  useEffect(() => {
    let active = true
    const apply = (next: ParkingSlot[]) => { if (active) { setSlots(next); setSyncedAt(new Date()); if (isSupabaseConfigured) { setStatus('connected'); setError(null) } } }
    fetchParkingSlots().then(apply).catch(reason => { if (active) { setError(reason instanceof Error ? reason.message : 'Unable to load parking data'); setStatus('error') } })
    const unsubscribe = subscribeToParkingSlots(apply, channelStatus => { if (active) setRealtime(channelStatus === 'SUBSCRIBED' ? 'live' : ['CLOSED', 'CHANNEL_ERROR', 'TIMED_OUT', 'REFETCH_FAILED'].includes(channelStatus) ? 'lost' : 'connecting') })
    return () => { active = false; unsubscribe() }
  }, [])
  return { slots, status, error, realtime, syncedAt, isConfigured: isSupabaseConfigured }
}
