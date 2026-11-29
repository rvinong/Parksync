import { useEffect, useState } from 'react'
import type { ParkingSlot } from '../types'
import { fetchParkingSlots, subscribeToParkingSlots } from '../lib/supabaseService'
import { isSupabaseConfigured } from '../lib/supabase'

export function useSupabaseParking(onChange: (slots: ParkingSlot[]) => void) {
  const [status, setStatus] = useState<'demo' | 'connecting' | 'connected' | 'error'>(isSupabaseConfigured ? 'connecting' : 'demo')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!isSupabaseConfigured) return
    let active = true
    fetchParkingSlots().then(slots => { if (active) { onChange(slots); setStatus('connected') } }).catch(reason => { if (active) { setError(reason instanceof Error ? reason.message : 'Unable to load Supabase parking data'); setStatus('error') } })
    const unsubscribe = subscribeToParkingSlots(slots => { if (active) onChange(slots) })
    return () => { active = false; unsubscribe() }
  }, [onChange])
  return { status, error, isConfigured: isSupabaseConfigured }
}
