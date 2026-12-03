import { useMemo, useState } from 'react'
import { Download, ScrollText, Search } from 'lucide-react'
import { useLiveData } from '../../hooks/useLiveData'
import { downloadCsv } from '../../lib/csv'
import { fmtDate, fmtTimeSec } from '../../lib/format'
import { fetchLogs, subscribeToLogs } from '../../services/logs'
import type { LogEntry } from '../../types'
import { Button, Card, Chip, EmptyState, Field, Loading, Notice, PageHeader, Segmented, type Tone } from '../../ui'
import type { ConsoleContext } from '../context'
import '../../styles/console-ops.css'

const LIMIT = 500
type Severity = 'all' | LogEntry['severity']
type Category = 'all' | 'reservations' | 'hardware' | 'parking'
const SEVERITIES = [['all', 'All'], ['INFO', 'Info'], ['SUCCESS', 'Success'], ['WARNING', 'Warning'], ['ERROR', 'Error']] as const
const CATEGORIES = [['all', 'All'], ['reservations', 'Reservations'], ['hardware', 'Hardware'], ['parking', 'Parking']] as const
const SEVERITY: Record<LogEntry['severity'], Tone> = { INFO: 'demo', SUCCESS: 'ok', WARNING: 'held', ERROR: 'busy' }

function categoryOf(type: string): Category | null {
  if (type.startsWith('RESERVATION_') || type.startsWith('ACCESS_') || type.endsWith('_VERIFIED')) return 'reservations'
  if (type.startsWith('COMMAND_') || type.startsWith('HARDWARE_') || type.startsWith('FAN_')) return 'hardware'
  if (type === 'PARKING_SENSOR' || type.startsWith('SLOT_')) return 'parking'
  return null
}

export default function Logs({ ctx }: { ctx: ConsoleContext }) {
  void ctx
  const logs = useLiveData(() => fetchLogs(LIMIT), subscribeToLogs)
  const [query, setQuery] = useState('')
  const [severity, setSeverity] = useState<Severity>('all')
  const [category, setCategory] = useState<Category>('all')

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (logs.data ?? []).filter(l =>
      (severity === 'all' || l.severity === severity)
      && (category === 'all' || categoryOf(l.type) === category)
      && (!q || l.type.toLowerCase().includes(q) || l.description.toLowerCase().includes(q)))
  }, [logs.data, query, severity, category])

  const exportCsv = () => downloadCsv(`parksync-logs-${new Date().toISOString().slice(0, 10)}.csv`, rows.map(l => ({ timestamp: l.timestamp, event_type: l.type, severity: l.severity, description: l.description })))
  const total = logs.data?.length ?? 0

  return <div className="ui-stack">
    <PageHeader eyebrow="Records" title="System logs" body={`The audit trail written by database functions and the hardware gateway. Showing the latest ${LIMIT} entries, updated in real time.`}
      actions={<Button variant="subtle" size="sm" icon={<Download size={16} />} disabled={rows.length === 0} onClick={exportCsv}>Export CSV</Button>} />

    {logs.loading && !logs.data ? <Card><Loading label="Loading logs…" /></Card>
      : logs.error && !logs.data ? <Notice tone="error" title="Could not load logs" action={<Button variant="subtle" size="sm" onClick={() => void logs.refresh()}>Retry</Button>}>{logs.error}</Notice>
      : total === 0 ? <Card><EmptyState icon={<ScrollText size={20} />} title="No log entries yet" body="Bookings, check-ins, sensor changes and hardware commands are recorded here." /></Card>
      : <>
        {logs.error && <Notice tone="warning" title="Showing the last loaded entries">{logs.error}</Notice>}
        <div className="co-toolbar">
          <Field label="Search">{id => <input id={id} type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Event type or description" autoComplete="off" />}</Field>
        </div>
        <div className="ui-row" style={{ marginTop: -4 }}>
          <Segmented label="Filter by severity" options={SEVERITIES} value={severity} onChange={setSeverity} />
          <Segmented label="Filter by category" options={CATEGORIES} value={category} onChange={setCategory} />
        </div>
        <p className="co-count" role="status">{rows.length} of {total} entries</p>
        {rows.length === 0 ? <Card><EmptyState icon={<Search size={20} />} title="No entries match" body="Try a different search, severity or category." /></Card>
          : <div className="ui-table-wrap"><table className="ui-table">
            <thead><tr><th scope="col">Time</th><th scope="col">Event type</th><th scope="col">Description</th><th scope="col">Severity</th></tr></thead>
            <tbody>{rows.map(l => <tr key={l.id}>
              <td style={{ whiteSpace: 'nowrap' }}><time dateTime={l.timestamp}>{fmtTimeSec(l.timestamp)}<small>{fmtDate(l.timestamp)}</small></time></td>
              <td className="ui-mono" style={{ whiteSpace: 'nowrap' }}>{l.type}</td>
              <td style={{ minWidth: 240 }}>{l.description}</td>
              <td><Chip tone={SEVERITY[l.severity]}>{l.severity}</Chip></td>
            </tr>)}</tbody>
          </table></div>}
      </>}
  </div>
}
