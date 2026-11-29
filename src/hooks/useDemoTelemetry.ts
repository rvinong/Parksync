import { useEffect, useMemo, useRef, useState } from 'react'
import type { ControlMode, TelemetryPoint } from '../types'

export function useDemoTelemetry(mode: ControlMode, target: number, pwm: number, running = true) {
  const actualRef = useRef(2380)
  const tempRef = useRef(29.4)
  const [points, setPoints] = useState<TelemetryPoint[]>(() => {
    const now = Date.now()
    return Array.from({ length: 28 }, (_, i) => {
      const actual = Math.round(2180 + i * 7 + Math.sin(i / 2) * 42)
      return { timestamp: now - (27 - i) * 1000, time: new Date(now - (27 - i) * 1000).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: i < 10 ? 2200 : target, actual, error: (i < 10 ? 2200 : target) - actual, pwm: Math.round(160 + i * 0.7), temperature: 29.1 + Math.sin(i / 5) * 0.2 }
    })
  })

  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => {
      const desired = mode === 'MANUAL' ? Math.round(pwm * 16) : target
      const inertia = mode === 'MANUAL' ? 0.11 : 0.22
      const disturbance = Math.sin(Date.now() / 3200) * 16
      actualRef.current += (desired - actualRef.current) * inertia + disturbance * 0.04
      tempRef.current += (29.4 + Math.sin(Date.now() / 7000) * 0.7 - tempRef.current) * 0.08
      const actual = Math.max(0, Math.round(actualRef.current))
      const point: TelemetryPoint = { timestamp: Date.now(), time: new Date().toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: desired, actual, error: desired - actual, pwm: Math.round(mode === 'MANUAL' ? pwm : Math.min(255, Math.max(0, 150 + (desired - actual) * 0.035))), temperature: Number(tempRef.current.toFixed(1)) }
      setPoints(current => [...current.slice(-59), point])
    }, 700)
    return () => window.clearInterval(id)
  }, [mode, target, pwm, running])

  const latest = useMemo(() => points[points.length - 1], [points])
  return { points, latest }
}
