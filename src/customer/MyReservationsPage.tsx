import { useMemo, useState, type FormEvent } from 'react'
import { CalendarClock, CalendarX, KeyRound, LogIn, Search, UserPlus } from 'lucide-react'
import { Button, Card, ConfirmDialog, Dialog, EmptyState, Field, Loading, Notice, PageHeader, ReservationBadge, Segmented } from '../ui'
import { notify } from '../ui/toast'
import { useLiveData, useNow } from '../hooks/useLiveData'
import { cancelMyReservation, cancelWithCode, fetchReservations, lookupReservation, reissueAccess, subscribeToReservations } from '../services/reservations'
import { isSupabaseConfigured } from '../lib/supabase'
import { fmtDateTime, reservationPhase } from '../lib/format'
import type { Reservation, Session } from '../types'
import { AccessCodes, Facts, reservationFacts } from './AccessCodes'
import '../styles/customer.css'

type Phase = 'upcoming' | 'active' | 'completed' | 'cancelled'
const TABS: [Phase, string][] = [['upcoming', 'Upcoming'], ['active', 'Active'], ['completed', 'Completed'], ['cancelled', 'Cancelled']]
const EMPTY: Record<Phase, { title: string; body: string }> = {
  upcoming: { title: 'No upcoming reservations', body: 'Bookings you make while signed in appear here.' },
  active: { title: 'Nothing active right now', body: 'A booking shows here once its time window starts or you check in.' },
  completed: { title: 'No completed stays yet', body: 'Finished bookings are kept here for your records.' },
  cancelled: { title: 'No cancelled bookings', body: 'Cancelled and expired bookings appear here.' },
}
const changeable = (r: Reservation) => r.status === 'PENDING' || r.status === 'CONFIRMED'

export default function MyReservationsPage({ session, sessionLoading }: { session: Session | null; sessionLoading: boolean }) {
  return <div className="ui-page is-narrow">
    <PageHeader eyebrow="My reservations" title="Your bookings." body="Manage bookings on your account, or find any booking with its reservation code and PIN." />
    <div className="ui-stack">
      {sessionLoading ? <Loading label="Checking your session…" />
        : session ? <AccountReservations session={session} />
        : <Card title="Sign in to see your bookings" subtitle="Bookings made while signed in are listed here, with access codes you can reissue at any time.">
          <div className="cu-links">
            <a className="ps-btn ps-btn-primary" href="#/login?next=/reservations"><LogIn size={16} /> Sign in</a>
            <a className="ps-btn ps-btn-ghost" href="#/login?mode=signup&next=/reservations"><UserPlus size={16} /> Create account</a>
          </div>
        </Card>}
      <LookupCard />
    </div>
  </div>
}

function AccountReservations({ session }: { session: Session }) {
  const { data, error, loading, refresh } = useLiveData(() => fetchReservations({ userId: session.userId }), subscribeToReservations, [session.userId])
  const now = useNow(30_000)
  const [tab, setTab] = useState<Phase>('upcoming')
  const [details, setDetails] = useState<Reservation | null>(null)
  const [toReissue, setToReissue] = useState<Reservation | null>(null)
  const [toCancel, setToCancel] = useState<Reservation | null>(null)
  const [issued, setIssued] = useState<{ reservation: Reservation; access: { pin: string; qrToken: string } } | null>(null)
  const [busy, setBusy] = useState(false)

  const groups = useMemo(() => {
    const g: Record<Phase, Reservation[]> = { upcoming: [], active: [], completed: [], cancelled: [] }
    for (const r of data ?? []) g[reservationPhase(r, now)].push(r)
    // Upcoming and active read soonest first; history reads newest first (service order).
    g.upcoming.sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    g.active.sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    return g
  }, [data, now])
  const list = groups[tab]
  const options = TABS.map(([v, label]) => [v, data ? `${label} · ${groups[v].length}` : label] as const)

  async function reissue() {
    if (!toReissue) return
    setBusy(true)
    try {
      const access = await reissueAccess(toReissue.id, session.userId)
      setIssued({ reservation: toReissue, access }); setToReissue(null)
      notify('New access codes issued. Previous codes no longer work.', 'success')
    } catch (reason) { notify(reason instanceof Error ? reason.message : 'Could not issue new access codes.', 'error') }
    finally { setBusy(false) }
  }
  async function cancel() {
    if (!toCancel) return
    setBusy(true)
    try {
      const ok = await cancelMyReservation(toCancel.id, session.userId)
      if (!ok) throw new Error('This booking can no longer be cancelled.')
      notify(`Reservation ${toCancel.code} cancelled`, 'success'); setToCancel(null); setDetails(null)
      void refresh()
    } catch (reason) { notify(reason instanceof Error ? reason.message : 'Could not cancel the booking.', 'error') }
    finally { setBusy(false) }
  }

  return <Card title="On your account" subtitle={`Signed in as ${session.email}`}>
    <div className="ui-stack">
      <Segmented label="Reservation status" options={options} value={tab} onChange={setTab} />
      {loading && !data ? <Loading label="Loading your reservations…" />
        : error && !data ? <Notice tone="error" title="Could not load your reservations" action={<Button size="sm" variant="ghost" onClick={() => void refresh()}>Retry</Button>}>{error}</Notice>
        : <>
          {error && <Notice tone="warning" title="Showing the last loaded list" action={<Button size="sm" variant="ghost" onClick={() => void refresh()}>Retry</Button>}>{error}</Notice>}
          {list.length === 0
            ? <EmptyState icon={<CalendarClock size={22} />} title={EMPTY[tab].title} body={EMPTY[tab].body} action={tab === 'upcoming' ? <a className="ps-btn ps-btn-primary ps-btn-sm" href="#/reserve">Reserve a space</a> : undefined} />
            : <div className="cu-res-list" role="list">{list.map(r => <article key={r.id} className="cu-res" role="listitem" aria-label={`Reservation ${r.code}`}>
              <div className="cu-res-head"><h3>{r.code}</h3><ReservationBadge status={r.status} /></div>
              <Facts items={reservationFacts(r).filter(([label]) => label !== 'Code')} />
              <div className="cu-res-actions">
                <Button size="sm" variant="subtle" onClick={() => setDetails(r)}>Details</Button>
                {changeable(r) && <Button size="sm" variant="subtle" icon={<KeyRound size={14} />} onClick={() => setToReissue(r)}>Show access codes</Button>}
                {changeable(r) && <Button size="sm" variant="subtle" icon={<CalendarX size={14} />} onClick={() => setToCancel(r)}>Cancel reservation</Button>}
              </div>
            </article>)}</div>}
        </>}
    </div>

    <Dialog open={!!details} title={details ? `Reservation ${details.code}` : 'Reservation'} onClose={() => setDetails(null)}>
      {details && <div className="ui-stack">
        <div><ReservationBadge status={details.status} /></div>
        <Facts items={reservationFacts(details, { showContact: true })} />
        <dl className="cu-timeline" aria-label="Timeline">
          <div><dt>Created</dt><dd>{fmtDateTime(details.createdAt)}</dd></div>
          <div><dt>Checked in</dt><dd>{fmtDateTime(details.checkedInAt)}</dd></div>
          <div><dt>Completed</dt><dd>{fmtDateTime(details.completedAt)}</dd></div>
          <div><dt>Cancelled</dt><dd>{fmtDateTime(details.cancelledAt)}</dd></div>
        </dl>
      </div>}
    </Dialog>

    <ConfirmDialog open={!!toReissue} title="Issue new access codes?" confirmLabel="Issue new codes" busy={busy} onClose={() => !busy && setToReissue(null)} onConfirm={() => void reissue()}
      body={<>For security only encrypted copies of your codes are stored, so they cannot be shown again. PARKSYNC will issue a new QR code and PIN for {toReissue?.code}; the previous codes stop working immediately.</>} />

    <ConfirmDialog open={!!toCancel} danger title="Cancel this reservation?" confirmLabel="Cancel reservation" busy={busy} onClose={() => !busy && setToCancel(null)} onConfirm={() => void cancel()}
      body={<>Reservation {toCancel?.code} for space {toCancel?.slotId} will be cancelled and the space released for other drivers. This cannot be undone.</>} />

    <Dialog open={!!issued} title="Your new access codes" onClose={() => setIssued(null)} footer={<Button onClick={() => setIssued(null)}>Done</Button>}>
      {issued && <div className="ui-stack">
        <AccessCodes code={issued.reservation.code} access={issued.access} slotId={issued.reservation.slotId} />
        <Notice tone="warning" title="Save these now">They are shown only once. Previous codes for this booking no longer work.</Notice>
      </div>}
    </Dialog>
  </Card>
}

function LookupCard() {
  const [code, setCode] = useState('')
  const [pin, setPin] = useState('')
  const [errors, setErrors] = useState<{ code?: string; pin?: string }>({})
  const [searching, setSearching] = useState(false)
  const [notFound, setNotFound] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [found, setFound] = useState<{ reservation: Reservation; code: string; pin: string } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  async function search(e: FormEvent) {
    e.preventDefault()
    const c = code.trim().toUpperCase(), p = pin.trim()
    const next: typeof errors = {}
    if (c.length < 3) next.code = 'Enter your reservation code, e.g. PS-12345.'
    if (!/^\d{6}$/.test(p)) next.pin = 'The PIN has six digits.'
    setErrors(next)
    if (Object.keys(next).length) return
    setSearching(true); setNotFound(false); setFailure(null); setFound(null)
    try {
      const r = await lookupReservation(c, p)
      if (r) setFound({ reservation: r, code: c, pin: p }); else setNotFound(true)
    } catch (reason) { setFailure(reason instanceof Error ? reason.message : 'The lookup failed.') }
    finally { setSearching(false) }
  }

  async function cancel() {
    if (!found) return
    setCancelling(true)
    try {
      const ok = await cancelWithCode(found.code, found.pin)
      if (!ok) throw new Error('This booking can no longer be cancelled.')
      notify(`Reservation ${found.reservation.code} cancelled`, 'success')
      setConfirming(false)
      const fresh = await lookupReservation(found.code, found.pin).catch(() => null)
      setFound(fresh ? { ...found, reservation: fresh } : { ...found, reservation: { ...found.reservation, status: 'CANCELLED' } })
    } catch (reason) { notify(reason instanceof Error ? reason.message : 'Could not cancel the booking.', 'error') }
    finally { setCancelling(false) }
  }

  const r = found?.reservation
  return <Card title="Find a booking with code + PIN" subtitle="Works for guest bookings and account bookings alike.">
    <form className="ui-stack" onSubmit={search} noValidate>
      <div className="ui-form-grid">
        <Field label="Reservation code" error={errors.code}>{id => <input id={id} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="PS-12345" value={code} onChange={e => setCode(e.target.value.toUpperCase())} />}</Field>
        <Field label="PIN" error={errors.pin}>{id => <input id={id} inputMode="numeric" autoComplete="off" maxLength={6} placeholder="6 digits" value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} />}</Field>
      </div>
      {!isSupabaseConfigured && <p className="cu-quiet">Demo mode: try booking <span className="ui-mono">PS-48291</span> with PIN <span className="ui-mono">731942</span>.</p>}
      <div><Button type="submit" variant="ghost" icon={<Search size={16} />} loading={searching}>Find booking</Button></div>
    </form>

    {(notFound || failure || r) && <div className="cu-gap-top ui-stack" aria-live="polite">
      {notFound && <Notice tone="warning" title="No booking found">No booking matches that code and PIN. Check both and try again.</Notice>}
      {failure && <Notice tone="error" title="Lookup failed">{failure}</Notice>}
      {r && <article className="cu-res" aria-label={`Reservation ${r.code}`}>
        <div className="cu-res-head"><h3>{r.code}</h3><ReservationBadge status={r.status} /></div>
        <Facts items={reservationFacts(r, { showContact: true }).filter(([label]) => label !== 'Code')} />
        <Notice tone="info">The QR code cannot be shown here: only hashed versions of your access codes are stored. Use the codes you saved when booking.</Notice>
        {changeable(r) && <div className="cu-res-actions"><Button size="sm" variant="subtle" icon={<CalendarX size={14} />} onClick={() => setConfirming(true)}>Cancel reservation</Button></div>}
      </article>}
    </div>}

    <ConfirmDialog open={confirming} danger title="Cancel this reservation?" confirmLabel="Cancel reservation" busy={cancelling} onClose={() => !cancelling && setConfirming(false)} onConfirm={() => void cancel()}
      body={<>Reservation {r?.code} for space {r?.slotId} will be cancelled and the space released. This cannot be undone.</>} />
  </Card>
}
