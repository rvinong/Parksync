import type { TelemetryPoint } from '../types'

// Visual downsampling only: keeps each bucket's min and max of `key` (so spikes survive) when a window has more
// points than a chart can usefully draw. Stored and recorded data stay full resolution.
export function downsample<K extends keyof TelemetryPoint>(points: TelemetryPoint[], key: K, maxPoints: number): TelemetryPoint[] {
  if (points.length <= maxPoints) return points
  const buckets = Math.max(1, Math.floor(maxPoints / 2))
  const size = points.length / buckets
  const out: TelemetryPoint[] = []
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * size), to = Math.min(points.length, Math.floor((b + 1) * size))
    let lo = from, hi = from
    for (let i = from + 1; i < to; i++) {
      if ((points[i][key] as number) < (points[lo][key] as number)) lo = i
      if ((points[i][key] as number) > (points[hi][key] as number)) hi = i
    }
    if (lo === hi) out.push(points[lo]); else out.push(points[Math.min(lo, hi)], points[Math.max(lo, hi)])
  }
  const last = points[points.length - 1]
  if (out[out.length - 1] !== last) out.push(last)
  return out
}
