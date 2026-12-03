import { useEffect, useState } from 'react'
import { getSession, onSessionChange } from '../services/auth'
import type { Session } from '../types'

export function useSession() {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    getSession().then(s => { if (active) { setSession(s); setLoading(false) } }).catch(() => { if (active) setLoading(false) })
    const unsubscribe = onSessionChange(s => { if (active) { setSession(s); setLoading(false) } })
    return () => { active = false; unsubscribe() }
  }, [])
  return { session, loading }
}
