import { useMemo, useRef, useState } from 'react'
import { CalendarClock, Download, Search, Trash2, X } from 'lucide-react'
import { useLiveData } from '../../hooks/useLiveData'
import { downloadCsv } from '../../lib/csv'
import { fmtDateTime, fmtDuration, RESERVATION_STATUS } from '../../lib/format'
import { deleteReservation, fetchReservations, friendlyError, setReservationStatus, subscribeToReservations } from '../../services/reservations'
import type { Reservation, ReservationStatus } from '../../types'
import { Button, Card, ConfirmDialog, EmptyState, Field, Loading, Notice, PageHeader, ReservationBadge, Segmented } from '../../ui'
import { notify } from '../../ui/toast'
import type { ConsoleContext } from '../context'
import '../../styles/console-ops.css'

type Filter = 'all' | 'CONFIRMED' | 'CHECKED_IN' | 'COMPLETED' | 'CLOSED'
const FILTERS = [['all', 'All'], ['CONFIRMED', 'Confirmed'], ['CHECKED_IN', 'Checked in'], ['COMPLETED', 'Completed'], ['CLOSED', 'Cancelled / expired']] as const
const matchesFilter = (r: Reservation, f: Filter) => f === 'all' || (f === 'CLOSED' ? r.status === 'CANCELLED' || r.status === 'EXPIRED' : r.status === f)

// Mirrors admin_set_reservation_status: only these transitions are accepted by the database.
type Action = { status: ReservationStatus; label: string; variant: 'primary' | 'ghost' | 'danger'; confirm?: { title: string; body: string } }
function actionsFor(r: Reservation): Action[] {
  const cancel: Action = { status: 'CANCELLED', label: 'Cancel', variant: 'danger', confirm: { title: `Cancel ${r.code}?`, body: `The reservation for ${r.customer} on slot ${r.slotId} is cancelled and the space's hold is released. This cannot be undone.` } }
  if (r.status === 'PENDING' || r.status === 'CONFIRMED') return [
    { status: 'CHECKED_IN', label: 'Check in', variant: 'primary' },
    cancel,
    { status: 'EXPIRED', label: 'Mark expired (no-show)', variant: 'ghost', confirm: { title: `Mark ${r.code} as expired?`, body: `Use this when ${r.customer} did not arrive. The reservation closes as a no-show and slot ${r.slotId} is released. This cannot be undone.` } },
  ]
  if (r.status === 'CHECKED_IN') return [{ status: 'COMPLETED', label: 'Complete', variant: 'primary' }, cancel]
  return []
}
const DONE: Partial<Record<ReservationStatus, string>> = { CHECKED_IN: 'checked in', COMPLETED: 'completed', CANCELLED: 'cancelled', EXPIRED: 'marked expired' }

export default function Reservations({ ctx }: { ctx: ConsoleContext }) {
  void ctx
  const list = useLiveData(() => fetchReservations({ all: true }), subscribeToReservations)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<Action | null>(null)
  const [busy, setBusy] = useState<ReservationStatus | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<Reservation | null>(null)
  const [removing, setRemoving] = useState(false)
  const detailRef = useRef<HTMLDivElement>(null)

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (list.data ?? [])
      .filter(r => matchesFilter(r, filter))
      .filter(r => !q || [r.code, r.customer, r.contact, r.plate ?? '', r.slotId].some(v => v.toLowerCase().includes(q)))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  }, [list.data, query, filter])
  const selected = list.data?.find(r => r.id === selectedId) ?? null

  const select = (id: string) => {
    setSelectedId(id); setActionError(null)
    if (window.matchMedia('(max-width: 1100px)').matches) window.requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }

  const run = async (action: Action) => {
    if (!selected) return
    setBusy(action.status); setActionError(null)
    try {
      await setReservationStatus(selected.id, action.status)
      notify(`Reservation ${selected.code} ${DONE[action.status] ?? 'updated'}.`, 'success')
      setConfirming(null)
      void list.refresh()
    } catch (reason) {
      const message = friendlyError(reason)
      setActionError(message); setConfirming(null)
      notify(`Could not update ${selected.code}: ${message}`, 'error')
    } finally { setBusy(null) }
  }

  const remove = async () => {
    if (!deleting) return
    setRemoving(true); setActionError(null)
    try {
      await deleteReservation(deleting.id)
      notify(`Reservation ${deleting.code} deleted.`, 'success')
      setDeleting(null); setSelectedId(null)
      void list.refresh()
    } catch (reason) {
      const message = friendlyError(reason)
      setActionError(message); setDeleting(null)
      notify(`Could not delete ${deleting.code}: ${message}`, 'error')
    } finally { setRemoving(false) }
  }

  const exportCsv = () => downloadCsv(`parksync-reservations-${new Date().toISOString().slice(0, 10)}.csv`, rows.map(r => ({
    code: r.code, status: r.status, customer: r.customer, contact: r.contact, plate: r.plate ?? '', slot: r.slotId, start: r.start, end: r.end,
    created_at: r.createdAt, checked_in_at: r.checkedInAt ?? '', completed_at: r.completedAt ?? '', cancelled_at: r.cancelledAt ?? '', booking: r.userId ? 'account' : 'guest',
  })))

  const all = list.data ?? []
  return <div className="ui-stack">
    <PageHeader eyebrow="Operations" title="Reservations" body="Every booking, newest first. Status changes go through the database's validated transition rules and are written to the audit log."
      actions={<Button variant="subtle" size="sm" icon={<Download size={16} />} disabled={rows.length === 0} onClick={exportCsv}>Export CSV</Button>} />

    {list.loading && !list.data ? <Card><Loading label="Loading reservations…" /></Card>
      : list.error && !list.data ? <Notice tone="error" title="Could not load reservations" action={<Button variant="subtle" size="sm" onClick={() => void list.refresh()}>Retry</Button>}>{list.error}</Notice>
      : all.length === 0 ? <Card><EmptyState icon={<CalendarClock size={20} />} title="No reservations yet" body="Bookings made on the public site appear here in real time." /></Card>
      : <>
        {list.error && <Notice tone="warning" title="Showing the last loaded reservations">{list.error}</Notice>}
        <div className="co-toolbar">
          <Field label="Search">{id => <input id={id} type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Code, customer, email, plate or slot" autoComplete="off" />}</Field>
          <Segmented label="Filter by status" options={FILTERS} value={filter} onChange={setFilter} />
        </div>
        <div className="co-split">
          <div className="ui-stack" style={{ gap: 8 }}>
            <p className="co-count" role="status">{rows.length} of {all.length} reservations</p>
            {rows.length === 0 ? <Card><EmptyState icon={<Search size={20} />} title="No reservations match" body="Try a different search or status filter." /></Card>
              : <div className="ui-table-wrap"><table className="ui-table">
                <thead><tr><th scope="col">Code</th><th scope="col">Customer</th><th scope="col">Slot</th><th scope="col">Window</th><th scope="col">Plate</th><th scope="col">Status</th></tr></thead>
                <tbody>{rows.map(r => <tr key={r.id} className={`co-clickable ${r.id === selectedId ? 'is-selected' : ''}`} aria-current={r.id === selectedId ? 'true' : undefined} onClick={() => select(r.id)}>
                  <td><button type="button" className="co-linkbtn" onClick={e => { e.stopPropagation(); select(r.id) }} aria-label={`Show details for ${r.code}`}>{r.code}</button></td>
                  <td>{r.customer}<small>{r.contact || '—'}</small></td>
                  <td className="ui-mono">{r.slotId}</td>
                  <td>{fmtDateTime(r.start)}<small>{fmtDuration(r.start, r.end)}</small></td>
                  <td className="ui-mono">{r.plate || '—'}</td>
                  <td><ReservationBadge status={r.status} /></td>
                </tr>)}</tbody>
              </table></div>}
          </div>

          <div ref={detailRef}>
            {!selected ? <Card><EmptyState title="Select a reservation" body="Choose a row to see every field and the actions its status allows." /></Card>
              : <Card title={<span className="ui-mono">{selected.code}</span>} subtitle={RESERVATION_STATUS[selected.status].label}
                actions={<button type="button" className="ui-icon-btn" aria-label="Close details" onClick={() => setSelectedId(null)}><X size={16} /></button>}>
                <div className="ui-stack">
                  <dl className="co-dl">
                    <div><dt>Status</dt><dd><ReservationBadge status={selected.status} /></dd></div>
                    <div><dt>Customer</dt><dd>{selected.customer}</dd></div>
                    <div><dt>Contact</dt><dd>{selected.contact || '—'}</dd></div>
                    <div><dt>Plate</dt><dd className="ui-mono">{selected.plate || '—'}</dd></div>
                    <div><dt>Slot</dt><dd className="ui-mono">{selected.slotId}</dd></div>
                    <div><dt>Start</dt><dd>{fmtDateTime(selected.start)}</dd></div>
                    <div><dt>End</dt><dd>{fmtDateTime(selected.end)}</dd></div>
                    <div><dt>Duration</dt><dd>{fmtDuration(selected.start, selected.end)}</dd></div>
                    <div><dt>Created</dt><dd>{fmtDateTime(selected.createdAt)}</dd></div>
                    <div><dt>Checked in</dt><dd>{fmtDateTime(selected.checkedInAt)}</dd></div>
                    <div><dt>Completed</dt><dd>{fmtDateTime(selected.completedAt)}</dd></div>
                    <div><dt>Cancelled</dt><dd>{fmtDateTime(selected.cancelledAt)}</dd></div>
                    <div><dt>Booking</dt><dd>{selected.userId ? <>Linked account <span className="co-code ui-dim" title={selected.userId}>{selected.userId.slice(0, 8)}…</span></> : 'Guest (code + PIN)'}</dd></div>
                  </dl>
                  {actionError && <Notice tone="error" title="Action failed">{actionError}</Notice>}
                  {actionsFor(selected).length > 0
                    ? <div className="ui-row">{actionsFor(selected).map(a => <Button key={a.status} size="sm" variant={a.variant} loading={busy === a.status} disabled={busy !== null && busy !== a.status}
                      onClick={() => a.confirm ? setConfirming(a) : void run(a)}>{a.label}</Button>)}</div>
                    : <p className="ui-muted" style={{ fontSize: 13 }}>This reservation is closed; no further status changes are possible.</p>}
                  <div className="ui-row"><Button size="sm" variant="subtle" icon={<Trash2 size={14} />} disabled={busy !== null} onClick={() => setDeleting(selected)}>Delete reservation</Button></div>
                </div>
              </Card>}
          </div>
        </div>
      </>}

    <ConfirmDialog open={confirming !== null} danger busy={busy !== null} title={confirming?.confirm?.title ?? ''} body={confirming?.confirm?.body ?? ''}
      confirmLabel={confirming?.label ?? 'Confirm'} onConfirm={() => { if (confirming) void run(confirming) }} onClose={() => { if (busy === null) setConfirming(null) }} />
    <ConfirmDialog open={deleting !== null} danger busy={removing} title={`Delete ${deleting?.code ?? ''}?`}
      body={deleting ? `The reservation for ${deleting.customer} on slot ${deleting.slotId} is removed permanently, its PIN stops working and the space's hold is released. This cannot be undone.` : ''}
      confirmLabel="Delete" onConfirm={() => void remove()} onClose={() => { if (!removing) setDeleting(null) }} />
  </div>
}
