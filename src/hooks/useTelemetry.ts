import { useEffect, useMemo, useState } from 'react'
import type { ControllerConfig, TelemetryPoint } from '../types'
import { useDemoTelemetry } from './useDemoTelemetry'
import { fetchTelemetry, hardwareSource, subscribeToTelemetry } from '../services/hardware'

// One telemetry stream for the console. Live: rows written by the ESP32 gateway. Simulated: the browser model driven
// by the stored controller config (applied only after the simulator acknowledges, like real hardware).
export function useTelemetry(config: ControllerConfig | null, running = true) {
  const simulated = hardwareSource === 'simulated'
  const demo = useDemoTelemetry(config?.mode ?? 'AUTO', config?.targetRpm ?? 2500, config?.manualPwm ?? 0, useMemo(() => ({ kp: config?.kp ?? 0.82, ki: config?.ki ?? 0.18, kd: config?.kd ?? 0.04 }), [config?.kp, config?.ki, config?.kd]), simulated && running, config?.autoZones)
  const [livePoints, setLivePoints] = useState<TelemetryPoint[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(simulated)
  useEffect(() => {
    if (simulated) return
    let active = true
    fetchTelemetry({ limit: 240 }).then(points => { if (active) { setLivePoints(points); setLoaded(true) } }).catch(reason => { if (active) { setError(reason instanceof Error ? reason.message : 'Unable to load telemetry'); setLoaded(true) } })
    const unsubscribe = subscribeToTelemetry(point => setLivePoints(current => [...current.slice(-239), point]))
    return () => { active = false; unsubscribe() }
  }, [simulated])
  const points = simulated ? demo.points : livePoints
  return { points, latest: points.at(-1) ?? null, source: hardwareSource, loaded, error }
}
