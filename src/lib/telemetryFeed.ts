// Telemetry ingestion, separate from rendering. One feed for the whole console: a single Realtime channel (live) or a
// single simulator (no hardware), started on the first subscriber and stopped with the last. Samples land in a bounded
// buffer at full resolution with their own timestamps; React reads throttled snapshots (see useTelemetry).
import { demo } from '../services/demo'
import { fetchTelemetry, hardwareSource, subscribeToTelemetry } from '../services/hardware'
import { SIM_SAMPLE_MS, createFanModel } from './fanModel'
import type { TelemetryPoint } from '../types'

export const FEED_CAPACITY = 2400 // 10 min at 4 Hz
export interface FeedSnapshot { points: TelemetryPoint[]; version: number; loaded: boolean; error: string | null }

let snapshot: FeedSnapshot = { points: [], version: 0, loaded: hardwareSource === 'simulated', error: null }
const listeners = new Set<() => void>()
let stop: (() => void) | null = null
const model = createFanModel()

function publish(next: Partial<FeedSnapshot>) {
  snapshot = { ...snapshot, ...next, version: snapshot.version + 1 }
  listeners.forEach(fn => fn())
}
function append(incoming: TelemetryPoint[]) {
  if (!incoming.length) return
  const last = snapshot.points.at(-1)?.timestamp ?? -Infinity
  const fresh = incoming.filter(p => p.timestamp > last)
  // Out-of-order rows (e.g. initial fetch racing Realtime) are merged by timestamp instead of dropped.
  const merged = fresh.length === incoming.length ? [...snapshot.points, ...fresh]
    : [...new Map([...snapshot.points, ...incoming].map(p => [p.timestamp, p])).values()].sort((a, b) => a.timestamp - b.timestamp)
  publish({ points: merged.length > FEED_CAPACITY ? merged.slice(-FEED_CAPACITY) : merged })
}

function start(): () => void {
  if (hardwareSource === 'simulated') {
    // The simulator reads the *applied* config (the demo store only changes it after the simulated acknowledgement).
    const id = window.setInterval(() => {
      const { config, fanEnabled } = demo.get()
      append([model.step({ ...config, fanEnabled })])
    }, SIM_SAMPLE_MS)
    return () => window.clearInterval(id)
  }
  let active = true
  fetchTelemetry({ limit: 240 })
    .then(points => { if (active) { append(points); publish({ loaded: true, error: null }) } })
    .catch(reason => { if (active) publish({ loaded: true, error: reason instanceof Error ? reason.message : 'Unable to load telemetry' }) })
  const unsubscribe = subscribeToTelemetry(point => append([point]))
  return () => { active = false; unsubscribe() }
}

export const telemetryFeed = {
  snapshot: () => snapshot,
  subscribe(fn: () => void) {
    listeners.add(fn)
    if (!stop) stop = start()
    return () => {
      listeners.delete(fn)
      // Deferred so a section switch (unmount then mount) keeps one continuous stream instead of restarting it.
      window.setTimeout(() => { if (!listeners.size && stop) { stop(); stop = null } }, 1000)
    }
  },
}

export { downsample } from './downsample'
