import { useEffect, useState } from 'react'

// App-wide notifications. Tone carries meaning: success only after the backend confirmed the action.
export interface Toast { id: number; message: string; tone: 'success' | 'info' | 'warning' | 'error' }
let toasts: Toast[] = []
const listeners = new Set<(t: Toast[]) => void>()
const emit = () => listeners.forEach(fn => fn(toasts))
export function notify(message: string, tone: Toast['tone'] = 'info') {
  const toast = { id: Date.now() + Math.random(), message, tone }
  toasts = [...toasts.slice(-3), toast]; emit()
  window.setTimeout(() => { toasts = toasts.filter(t => t.id !== toast.id); emit() }, tone === 'error' ? 7000 : 4200)
}
export function useToasts() {
  const [list, setList] = useState(toasts)
  useEffect(() => { listeners.add(setList); return () => { listeners.delete(setList) } }, [])
  return list
}
