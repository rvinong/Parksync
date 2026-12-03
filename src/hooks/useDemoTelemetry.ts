import { useEffect, useMemo, useRef, useState } from 'react'
import type { AutoZone, ControlMode, TelemetryPoint } from '../types'
import { defaultAutoZones } from '../data'

const MIN_RPM = 500
const MAX_RPM = 4000
const MAX_PWM = 255
const SAMPLE_MS = 250

function clamp(value: number, min: number, max: number) { return Math.min(max, Math.max(min, value)) }
// Same rule the Arduino applies in AUTO: the first zone whose upper bound exceeds the temperature sets the target.
export function autoTargetForTemperature(temperature: number, zones: AutoZone[] = defaultAutoZones) { return (zones.find(z => temperature < z.maxCelsius) ?? zones[zones.length - 1]).rpm }

export function useDemoTelemetry(mode: ControlMode, target: number, pwm: number, gains: { kp: number; ki: number; kd: number }, running = true, zones: AutoZone[] = defaultAutoZones) {
  const actualRef = useRef(2380)
  const pwmRef = useRef(150)
  const integralRef = useRef(0)
  const previousErrorRef = useRef(0)
  const temperatureRef = useRef(29.4)
  const [points, setPoints] = useState<TelemetryPoint[]>(() => {
    const now = Date.now()
    return Array.from({ length: 28 }, (_, i) => { const actual = Math.round(2180 + i * 7 + Math.sin(i / 2) * 42); const setpoint = i < 10 ? 2200 : target; return { timestamp: now - (27 - i) * 1000, time: new Date(now - (27 - i) * 1000).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: setpoint, actual, error: setpoint - actual, pwm: Math.round(160 + i * 0.7), temperature: 29.1 + Math.sin(i / 5) * 0.2 } })
  })
  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => {
      const dt = SAMPLE_MS / 1000
      temperatureRef.current += (29.4 + Math.sin(Date.now() / 7000) * 0.7 - temperatureRef.current) * 0.08
      const temperature = Number(temperatureRef.current.toFixed(1))
      const autoTarget = autoTargetForTemperature(temperature, zones)
      const setpoint = mode === 'AUTO' ? autoTarget : mode === 'PID' ? clamp(target, MIN_RPM, MAX_RPM) : Math.round(clamp(pwm, 0, MAX_PWM) / MAX_PWM * MAX_RPM)
      const error = setpoint - actualRef.current
      if (mode === 'MANUAL') { integralRef.current = 0; previousErrorRef.current = error; pwmRef.current = clamp(pwm, 0, MAX_PWM) } else { integralRef.current = clamp(integralRef.current + error * dt, -4500, 4500); const derivative = (error - previousErrorRef.current) / dt; const correction = gains.kp * error + gains.ki * integralRef.current + gains.kd * derivative; pwmRef.current = clamp(pwmRef.current + correction * 0.035, 0, MAX_PWM); previousErrorRef.current = error }
      const rpmFromPwm = pwmRef.current / MAX_PWM * MAX_RPM
      actualRef.current += (rpmFromPwm - actualRef.current) * (mode === 'MANUAL' ? 0.16 : 0.22) + Math.sin(Date.now() / 3200) * 0.56
      const actual = Math.round(clamp(actualRef.current, 0, MAX_RPM))
      setPoints(current => [...current.slice(-239), { timestamp: Date.now(), time: new Date().toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: setpoint, actual, error: Math.round(setpoint - actual), pwm: Math.round(pwmRef.current), temperature, mode, fanStatus: 'ON' }])
    }, SAMPLE_MS)
    return () => window.clearInterval(id)
  }, [gains, mode, pwm, running, target, zones])
  const latest = useMemo(() => points[points.length - 1], [points])
  return { points, latest }
}
