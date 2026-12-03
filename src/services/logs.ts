import { supabase } from '../lib/supabase'
import { demo } from './demo'
import { channel } from './hardware'
import type { LogEntry } from '../types'

// The audit trail. Rows are written server-side by RPCs and the hardware gateway; the browser only reads them.
interface LogRow { id: number; timestamp: string; event_type: string; severity: LogEntry['severity']; description: string }
export async function fetchLogs(limit = 200): Promise<LogEntry[]> {
  if (!supabase) return demo.get().logs.slice(0, limit)
  const { data, error } = await supabase.from('system_logs').select('id, timestamp, event_type, severity, description').order('timestamp', { ascending: false }).limit(limit)
  if (error) throw new Error(error.message)
  return (data as LogRow[]).map(l => ({ id: String(l.id), timestamp: l.timestamp, type: l.event_type, severity: l.severity, description: l.description }))
}
export const subscribeToLogs = (fn: () => void) => channel('system_logs', fn)
