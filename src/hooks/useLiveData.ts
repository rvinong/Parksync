import { useCallback, useEffect, useRef, useState } from 'react'

// Loads data, then reloads whenever `subscribe` signals a change. Overlapping reloads resolve newest-wins.
export function useLiveData<T>(load: () => Promise<T>, subscribe: (onChange: () => void) => () => void, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const ticket = useRef(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const refresh = useCallback(async () => {
    const mine = ++ticket.current
    try { const next = await load(); if (mine === ticket.current) { setData(next); setError(null) } }
    catch (reason) { if (mine === ticket.current) setError(reason instanceof Error ? reason.message : 'Unable to load data') }
    finally { if (mine === ticket.current) setLoading(false) }
  }, deps)
  useEffect(() => { setLoading(true); void refresh(); const unsubscribe = subscribe(() => void refresh()); return unsubscribe }, [refresh])
  return { data, error, loading, refresh }
}

// Re-renders on an interval so age-based states (online → stale → offline) update without new data arriving.
export function useNow(intervalMs = 5000) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), intervalMs); return () => window.clearInterval(id) }, [intervalMs])
  return now
}
