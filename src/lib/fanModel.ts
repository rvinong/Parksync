// In-browser stand-in for the Arduino fan loop, used only when no hardware is connected (always labelled simulated).
// It runs the same decision chain as the firmware — AUTO zone target / PID setpoint / MANUAL PWM — so operators can see
// how setpoint and gain changes play out. On real hardware the Arduino computes PID; this code never feeds it.
import { defaultAutoZones } from '../data'
import type { AutoZone, ControlMode, TelemetryPoint } from '../types'

export const SIM_SAMPLE_MS = 250
const MIN_RPM = 500, MAX_RPM = 4000, MAX_PWM = 255
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

// Same rule the Arduino applies in AUTO: the first zone whose upper bound exceeds the temperature sets the target.
export function autoTargetForTemperature(temperature: number, zones: AutoZone[] = defaultAutoZones) {
  return (zones.find(z => temperature < z.maxCelsius) ?? zones[zones.length - 1]).rpm
}

export interface FanInputs { mode: ControlMode; targetRpm: number; manualPwm: number; kp: number; ki: number; kd: number; autoZones?: AutoZone[]; fanEnabled?: boolean }

export function createFanModel(start = { actual: 2380, pwm: 150, temperature: 29.4 }) {
  let actual = start.actual, pwm = start.pwm, temperature = start.temperature, integral = 0, previousError = 0
  return {
    step(input: FanInputs, now = Date.now(), dt = SIM_SAMPLE_MS / 1000): TelemetryPoint {
      temperature += (29.4 + Math.sin(now / 7000) * 0.7 - temperature) * 0.08
      const temp = Number(temperature.toFixed(1))
      const enabled = input.fanEnabled !== false
      const setpoint = input.mode === 'AUTO' ? autoTargetForTemperature(temp, input.autoZones?.length ? input.autoZones : defaultAutoZones)
        : input.mode === 'PID' ? clamp(input.targetRpm, MIN_RPM, MAX_RPM)
        : Math.round(clamp(input.manualPwm, 0, MAX_PWM) / MAX_PWM * MAX_RPM)
      const error = setpoint - actual
      if (!enabled) { integral = 0; previousError = error; pwm = 0 }
      else if (input.mode === 'MANUAL') { integral = 0; previousError = error; pwm = clamp(input.manualPwm, 0, MAX_PWM) }
      else {
        // Incremental PID with integral clamp (anti-windup), as on the controller.
        integral = clamp(integral + error * dt, -4500, 4500)
        const derivative = (error - previousError) / dt
        pwm = clamp(pwm + (input.kp * error + input.ki * integral + input.kd * derivative) * 0.035, 0, MAX_PWM)
        previousError = error
      }
      // First-order fan inertia plus small tachometer noise.
      actual += (pwm / MAX_PWM * MAX_RPM - actual) * (input.mode === 'MANUAL' ? 0.16 : 0.22) + Math.sin(now / 3200) * 0.56 + (Math.random() - 0.5) * 6
      const rpm = Math.round(clamp(actual, 0, MAX_RPM))
      return { timestamp: now, time: new Date(now).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' }), target: enabled ? setpoint : 0, actual: rpm, error: Math.round((enabled ? setpoint : 0) - rpm), pwm: Math.round(pwm), temperature: temp, mode: input.mode, fanStatus: enabled ? 'ON' : 'OFF' }
    },
  }
}
