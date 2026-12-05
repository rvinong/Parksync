// Step-response metrics for a recorded fan-control run. Pure so it can be unit-tested and shared by every view.
export interface Sample { timestamp: number; target: number; actual: number; pwm: number }
export interface StepMetrics { rise: number | null; overshoot: number | null; settling: number | null; sse: number | null; mae: number | null; meanPwm: number | null; stability: 'STABLE' | 'OSCILLATING' | 'UNSTABLE' | null; samples: number }

const SETTLE_BAND = 0.05 // ±5% of target
const MIN_SAMPLES = 10

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d

export function computeStepMetrics(samples: Sample[], settleBand = SETTLE_BAND): StepMetrics {
  const n = samples.length
  if (n < MIN_SAMPLES) return { rise: null, overshoot: null, settling: null, sse: null, mae: null, meanPwm: n ? round(mean(samples.map(s => s.pwm))) : null, stability: null, samples: n }
  const t0 = samples[0].timestamp
  const target = samples[n - 1].target
  const initial = samples[0].actual
  const step = target - initial
  const seconds = (s: Sample) => (s.timestamp - t0) / 1000
  const errors = samples.map(s => s.target - s.actual)

  // 10–90% rise time of the step; undefined when there is no meaningful step.
  let rise: number | null = null
  if (Math.abs(step) > target * 0.02) {
    const at = (fraction: number) => samples.find(s => step > 0 ? s.actual >= initial + step * fraction : s.actual <= initial + step * fraction)
    const t10 = at(0.1), t90 = at(0.9)
    if (t10 && t90) rise = round(seconds(t90) - seconds(t10))
  }
  const peak = step >= 0 ? Math.max(...samples.map(s => s.actual)) : Math.min(...samples.map(s => s.actual))
  const overshoot = target > 0 ? round(Math.max(0, step >= 0 ? peak - target : target - peak) / target * 100) : null

  // Settling: time after which every sample stays inside the band. Null if the run ends outside it.
  const band = target * settleBand
  let lastOutside = -1
  errors.forEach((e, i) => { if (Math.abs(e) > band) lastOutside = i })
  // It must then hold inside the band for at least 2 s (or 10% of the run) to count as settled.
  const settledAt = lastOutside < 0 ? 0 : lastOutside === n - 1 ? null : seconds(samples[lastOutside + 1])
  const duration = seconds(samples[n - 1])
  const settling = settledAt !== null && duration - settledAt >= Math.max(2, duration * 0.1) ? round(settledAt) : null

  const tail = errors.slice(Math.floor(n * 0.8))
  const sse = round(Math.abs(mean(tail)))
  const mae = round(mean(errors.map(Math.abs)))

  // Stability heuristics on the second half: sustained sign flips = oscillation; growing error = unstable.
  // Signs of out-of-band excursions only: a crossing sample sits near zero, so comparing neighbours would miss it.
  const excursions = errors.slice(Math.floor(n / 2)).filter(e => Math.abs(e) > band).map(Math.sign)
  const flips = excursions.slice(1).filter((s, i) => s !== excursions[i]).length
  const q = Math.max(1, Math.floor(n / 4))
  const early = mean(errors.slice(0, q).map(Math.abs)), late = mean(errors.slice(-q).map(Math.abs))
  const stability = late > early * 1.5 && late > target * 0.1 ? 'UNSTABLE' : flips >= 6 ? 'OSCILLATING' : 'STABLE'

  return { rise, overshoot, settling, sse, mae, meanPwm: round(mean(samples.map(s => s.pwm))), stability, samples: n }
}
