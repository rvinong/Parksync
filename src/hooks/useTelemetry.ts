import { useEffect, useState } from 'react'
import { hardwareSource } from '../services/hardware'
import { telemetryFeed } from '../lib/telemetryFeed'

// Subscribes a component to the shared telemetry feed at a controlled frame rate. Samples keep arriving at full rate in
// the feed; this only limits how often React re-renders (default ~3 frames/s), so a 4 Hz stream cannot drive re-renders.
// The Arduino loop is unaffected either way — this is display only.
export function useTelemetry({ running = true, frameMs = 333 }: { running?: boolean; frameMs?: number } = {}) {
  const [snap, setSnap] = useState(telemetryFeed.snapshot)
  useEffect(() => {
    if (!running) return
    let timer = 0, last = 0
    const flush = () => { timer = 0; last = performance.now(); setSnap(telemetryFeed.snapshot()) }
    const unsubscribe = telemetryFeed.subscribe(() => {
      if (timer) return
      timer = window.setTimeout(flush, Math.max(0, frameMs - (performance.now() - last)))
    })
    flush()
    return () => { unsubscribe(); window.clearTimeout(timer) }
  }, [running, frameMs])
  return { points: snap.points, latest: snap.points.at(-1) ?? null, version: snap.version, source: hardwareSource, loaded: snap.loaded, error: snap.error }
}
