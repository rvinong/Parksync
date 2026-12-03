import { useEffect, useMemo, useRef, useState } from 'react'
import type { AutoZone, ControlMode, TelemetryPoint } from '../types'
import { defaultAutoZones } from '../data'
import { SIM_SAMPLE_MS, autoTargetForTemperature, createFanModel } from '../lib/fanModel'

export { autoTargetForTemperature }

// Self-contained simulator for the public landing page demo (the console uses the shared telemetry feed instead).
export function useDemoTelemetry(mode: ControlMode, target: number, pwm: number, gains: { kp: number; ki: number; kd: number }, running = true, zones: AutoZone[] = defaultAutoZones) {
  const model = useRef(createFanModel())
  const [points, setPoints] = useState<TelemetryPoint[]>([])
  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => {
      const point = model.current.step({ mode, targetRpm: target, manualPwm: pwm, ...gains, autoZones: zones })
      setPoints(current => [...current.slice(-239), point])
    }, SIM_SAMPLE_MS)
    return () => window.clearInterval(id)
  }, [gains, mode, pwm, running, target, zones])
  const latest = useMemo(() => points[points.length - 1] ?? { timestamp: Date.now(), time: '', target, actual: 0, error: 0, pwm: 0, temperature: 29.4 }, [points, target])
  return { points, latest }
}
