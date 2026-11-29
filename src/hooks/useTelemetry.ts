import { useEffect, useMemo, useState } from 'react'
import type { ControlMode, TelemetryPoint } from '../types'
import { useDemoTelemetry } from './useDemoTelemetry'
import { isHardwareMode, isSupabaseConfigured } from '../lib/supabase'
import { subscribeToTelemetry } from '../lib/supabaseService'

const fallback: TelemetryPoint = { timestamp: Date.now(), time: '—', target: 0, actual: 0, error: 0, pwm: 0, temperature: 0 }

export function useTelemetry(mode: ControlMode, target: number, pwm: number, gains: { kp: number; ki: number; kd: number }, running: boolean) {
  const demo = useDemoTelemetry(mode, target, pwm, gains, running && !isHardwareMode)
  const [hardwarePoints, setHardwarePoints] = useState<TelemetryPoint[]>([])
  useEffect(() => {
    if (!isSupabaseConfigured || !isHardwareMode) return
    const unsubscribe = subscribeToTelemetry(point => setHardwarePoints(current => [...current.slice(-59), point]))
    return unsubscribe
  }, [])
  const points = isHardwareMode && isSupabaseConfigured ? hardwarePoints : demo.points
  return { points, latest: useMemo(() => points[points.length - 1] ?? fallback, [points]), isHardware: isHardwareMode && isSupabaseConfigured }
}
