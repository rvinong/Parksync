// In-browser stand-in for the Arduino fan loop, used only when no hardware is connected (always labelled simulated).
// It uses the same controller shape and gain units as the firmware (PWM percent, feed-forward + PID) so setpoint and
// gain changes behave comparably. It is not a model of the real fan; on hardware the Arduino computes everything.
import { defaultAutoZones } from '../data'
import type { AutoZone, ControlMode, TelemetryPoint } from '../types'

export const SIM_SAMPLE_MS = 250
const MIN_RPM = 500, MAX_RPM = 18000, FF_RPM_AT_FULL = 16000, SIM_RPM_AT_FULL = 15600
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

// Same rule the Arduino applies in AUTO: the first zone whose upper bound exceeds the temperature sets the target.
export function autoTargetForTemperature(temperature: number, zones: AutoZone[] = defaultAutoZones) {
  return (zones.find(z => temperature < z.maxCelsius) ?? zones[zones.length - 1]).rpm
}

export interface FanInputs { mode: ControlMode; targetRpm: number; manualPwm: number; kp: number; ki: number; kd: number; autoZones?: AutoZone[]; fanEnabled?: boolean }

export function createFanModel(start = { actual: 11000, temperature: 29.4 }) {
  let actual = start.actual, temperature = start.temperature, integral = 0, previous = start.actual
  return {
    step(input: FanInputs, now = Date.now(), dt = SIM_SAMPLE_MS / 1000): TelemetryPoint {
      temperature += (29.4 + Math.sin(now / 7000) * 0.7 - temperature) * 0.08
      const temp = Number(temperature.toFixed(1))
      const enabled = input.fanEnabled !== false
      // As on the Uno: no setpoint in MANUAL or with the fan off.
      const target = !enabled || input.mode === 'MANUAL' ? 0
        : input.mode === 'AUTO' ? autoTargetForTemperature(temp, input.autoZones?.length ? input.autoZones : defaultAutoZones)
        : clamp(input.targetRpm, MIN_RPM, MAX_RPM)
      let percent: number
      if (!enabled) { percent = 0; integral = 0 }
      else if (input.mode === 'MANUAL') { percent = input.manualPwm / 2.55; integral = 0 }
      else {
        const error = target - actual
        const base = target * 100 / FF_RPM_AT_FULL + input.kp * error - input.kd * (actual - previous) / dt
        if (!((base + integral >= 100 && error > 0) || (base + integral <= 0 && error < 0))) integral = clamp(integral + input.ki * error * dt, -100, 100)
        percent = base + integral
      }
      percent = clamp(percent, 0, 100)
      previous = actual
      // First-order fan inertia plus tachometer noise.
      actual = clamp(actual + (percent / 100 * SIM_RPM_AT_FULL - actual) * 0.28 + (Math.random() - 0.5) * 120, 0, 30000)
      const rpm = Math.round(actual)
      return { timestamp: now, time: new Date(now).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target, actual: rpm, error: target - rpm, pwm: Math.round(percent * 2.55), temperature: temp, humidity: null, mode: input.mode, fanStatus: enabled && percent > 0 ? 'ON' : 'OFF' }
    },
  }
}
