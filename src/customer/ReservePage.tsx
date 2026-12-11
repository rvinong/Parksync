import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, ArrowRight, CalendarCheck, Check, ParkingSquare } from 'lucide-react'
import { Button, Card, Chip, EmptyState, Field, Notice, PageHeader, Segmented, type Tone } from '../ui'
import { notify } from '../ui/toast'
import { navigate } from '../hooks/useRoute'
import { createReservation } from '../services/reservations'
import { fetchProfile } from '../services/auth'
import { STATUS } from '../Landing'
import { fmtDate, fmtDuration, fmtTime } from '../lib/format'
import type { ParkingSlot, Reservation, Session } from '../types'
import { AccessCodes, Facts, fmtWindow } from './AccessCodes'
import '../styles/customer.css'

const STEPS = ['Space', 'Time', 'Details', 'Review'] as const
type Hours = '1' | '2' | '4' | '8'
const DURATIONS: readonly (readonly [Hours, string])[] = [['1', '1 h'], ['2', '2 h'], ['4', '4 h'], ['8', '8 h']]
const GRACE_MS = 15 * 60e3
const MAX_AHEAD_MS = 7 * 86400e3 // matches create_reservation
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const pad = (n: number) => String(n).padStart(2, '0')
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
// Default arrival: now, so the PIN works at the entrance straight away. The keypad accepts it from 15 minutes before the
// chosen time, so a later default would refuse a driver who books on the spot.
function defaultArrival() {
  const d = new Date()
  return { date: localDate(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` }
}

export default function ReservePage({ slots, ready, session, preselect }: { slots: ParkingSlot[]; ready: boolean; session: Session | null; preselect: string | null }) {
  const [step, setStep] = useState(0)
  const [slotId, setSlotId] = useState<string | null>(null)
  const [lost, setLost] = useState<string | null>(null)
  const [{ date, time }, setArrival] = useState(defaultArrival)
  const [hours, setHours] = useState<Hours>('2')
  const [timeError, setTimeError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [plate, setPlate] = useState('')
  const [detailErrors, setDetailErrors] = useState<{ name?: string; email?: string; plate?: string }>({})
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Reservation | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const preselectApplied = useRef(false)

  // Availability is hidden while the feed is not current, exactly like the live parking page.
  const shown = ready ? slots : []
  const slot = slotId ? slots.find(s => s.id === slotId) ?? null : null
  const start = date && time ? new Date(`${date}T${time}`) : null
  const end = start ? new Date(start.getTime() + Number(hours) * 3600e3) : null

  // Honour ?slot= once, as soon as live slots are known.
  useEffect(() => {
    if (preselectApplied.current || !preselect || !ready || slots.length === 0) return
    preselectApplied.current = true
    const match = slots.find(s => s.id.toLowerCase() === preselect.toLowerCase())
    if (match?.status === 'AVAILABLE') setSlotId(match.id)
    else setLost(match ? match.id : preselect)
  }, [preselect, ready, slots])

  // Slots update in realtime: if the chosen space stops being bookable, send the driver back to step 1.
  useEffect(() => {
    if (!slotId || result || submitting || !ready || slots.length === 0) return
    const current = slots.find(s => s.id === slotId)
    if (current?.status === 'AVAILABLE') return
    setSlotId(null); setStep(0); setLost(slotId)
    notify(`Space ${slotId} is no longer available. Choose another space.`, 'warning')
  }, [slots, slotId, result, submitting, ready])

  // Prefill details from the account profile; never overwrite what the driver already typed.
  useEffect(() => {
    if (!session) return
    let active = true
    setEmail(v => v || session.email)
    fetchProfile(session).then(p => { if (active && p.fullName) setName(v => v || p.fullName!) }).catch(() => { /* prefill is a convenience only */ })
    return () => { active = false }
  }, [session?.userId, session?.email])

  const goTo = (next: number) => { setStep(next); setError(null); requestAnimationFrame(() => headingRef.current?.focus()) }

  function validateTime() {
    if (!start || Number.isNaN(start.getTime()) || !end) return 'Choose an arrival date and time.'
    if (start.getTime() < Date.now() - GRACE_MS) return 'Choose an arrival time that has not already passed.'
    if (start.getTime() > Date.now() + MAX_AHEAD_MS) return 'Bookings can start at most 7 days ahead.'
    if (end.getTime() - start.getTime() > 24 * 3600e3) return 'Bookings can last at most 24 hours.'
    return null
  }
  function validateDetails() {
    const errors: typeof detailErrors = {}
    const n = name.trim(), e = email.trim(), p = plate.trim()
    if (n.length < 2 || n.length > 120) errors.name = 'Enter your full name (2–120 characters).'
    if (!EMAIL.test(e)) errors.email = 'Enter a valid email address.'
    if (p.length > 16) errors.plate = 'Plates are at most 16 characters.'
    setDetailErrors(errors)
    return Object.keys(errors).length === 0
  }

  function next(e: FormEvent) {
    e.preventDefault()
    if (!ready) return
    if (step === 0) { if (slot?.status === 'AVAILABLE') { setLost(null); goTo(1) } return }
    if (step === 1) { const err = validateTime(); setTimeError(err); if (!err) goTo(2); return }
    if (step === 2) { if (validateDetails()) goTo(3); return }
    void confirm()
  }

  async function confirm() {
    if (!slot || !start || !end) return
    const err = validateTime()
    if (err) { setTimeError(err); goTo(1); return }
    setSubmitting(true); setError(null)
    try {
      const reservation = await createReservation({ customer: name.trim(), contact: email.trim(), plate: plate.trim() || undefined, slotId: slot.id, start: start.toISOString(), end: end.toISOString() }, session?.userId ?? null)
      setResult(reservation)
      notify(`Reservation ${reservation.code} confirmed`, 'success')
      window.scrollTo(0, 0)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'We could not create the reservation.')
    } finally {
      setSubmitting(false)
    }
  }

  function bookAnother() {
    setResult(null); setSlotId(null); setStep(0); setLost(null); setError(null); setArrival(defaultArrival()); setPlate('')
    if (preselect) navigate('/reserve', { replace: true })
    window.scrollTo(0, 0)
  }

  if (result) return <Confirmation reservation={result} session={session} onAnother={bookAnother} />

  const windowLabel = start && end && !Number.isNaN(start.getTime()) ? `${fmtDate(start.toISOString())} · ${fmtWindow(start.toISOString(), end.toISOString())}` : '—'

  return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Reserve" title="Book a parking space" body="Four short steps. You receive a six-digit PIN for the entrance when you confirm." />

    {!ready && <div className="cu-gap"><Notice tone="offline" title="Booking is paused">The parking feed is connecting or offline, so availability is hidden rather than shown out of date. Booking resumes automatically once the feed is live again.</Notice></div>}

    <nav aria-label="Booking progress">
      <ol className="cu-stepper">
        {STEPS.map((label, i) => <li key={label}>
          <button type="button" className={`cu-step ${i < step ? 'is-done' : ''}`} aria-current={i === step ? 'step' : undefined} disabled={i >= step || submitting} onClick={() => goTo(i)}>
            <b aria-hidden="true">{i < step ? <Check size={14} /> : i + 1}</b><span><span className="ps-sr">Step {i + 1}: </span>{label}</span>
          </button>
        </li>)}
      </ol>
    </nav>

    <form onSubmit={next} noValidate>
      <Card>
        <h2 ref={headingRef} tabIndex={-1} className="ps-sr">Step {step + 1} of 4: {STEPS[step]}</h2>

        {step === 0 && <div className="ui-stack">
          <div><p className="ps-kicker">Step 1 · Space</p><h3 className="cu-step-title">Choose an available space</h3></div>
          {lost && <Notice tone="warning" title={`Space ${lost} is not available`}>It was taken, reserved or placed out of service. Choose another available space.</Notice>}
          {!ready ? <EmptyState icon={<ParkingSquare size={22} />} title="Availability hidden" body="Spaces appear here as soon as the parking feed is live." />
            : shown.length === 0 ? <EmptyState icon={<ParkingSquare size={22} />} title="No spaces listed" body="The parking service returned no spaces." />
            : <div className="cu-slots" role="group" aria-label="Parking spaces">
              {shown.map(s => {
                const meta = STATUS[s.status]
                const selectable = s.status === 'AVAILABLE'
                return <button key={s.id} type="button" className={`cu-slot tone-${meta.tone}`} aria-pressed={slotId === s.id} disabled={!selectable} onClick={() => { setSlotId(s.id); setLost(null) }} aria-label={`Space ${s.id}, ${meta.label}${selectable ? '' : ', not bookable'}`}>
                  <strong>{s.id}</strong>
                  <Chip tone={meta.tone as Tone}>{meta.label}</Chip>
                  <small>{s.zone} row · updated {s.updatedAt}</small>
                </button>
              })}
            </div>}
          {ready && shown.length > 0 && !shown.some(s => s.status === 'AVAILABLE') && <Notice tone="info" title="Every space is taken right now">Spaces free up in real time — this list updates on its own.</Notice>}
        </div>}

        {step === 1 && <div className="ui-stack">
          <div><p className="ps-kicker">Step 2 · Time · Space {slotId}</p><h3 className="cu-step-title">When will you arrive?</h3></div>
          <div className="ui-form-grid">
            <Field label="Date">{id => <input id={id} type="date" required value={date} min={localDate(new Date())} max={localDate(new Date(Date.now() + MAX_AHEAD_MS))} onChange={e => { setArrival(a => ({ ...a, date: e.target.value })); setTimeError(null) }} />}</Field>
            <Field label="Arrival time" hint="A 15-minute grace period applies after this time.">{id => <input id={id} type="time" required step={300} value={time} onChange={e => { setArrival(a => ({ ...a, time: e.target.value })); setTimeError(null) }} />}</Field>
          </div>
          <div className="ui-field">
            <span className="cu-label" aria-hidden="true">Duration</span>
            <Segmented label="Duration" options={DURATIONS} value={hours} onChange={v => { setHours(v); setTimeError(null) }} />
          </div>
          {timeError ? <Notice tone="error">{timeError}</Notice> : <Notice tone="info" title="Your window">{windowLabel}</Notice>}
        </div>}

        {step === 2 && <div className="ui-stack">
          <div><p className="ps-kicker">Step 3 · Details</p><h3 className="cu-step-title">Who is parking?</h3></div>
          {!session && <p className="cu-quiet">Booking as a guest. <a href="#/login?next=/reserve">Sign in</a> to keep your bookings on an account.</p>}
          <div className="ui-form-grid">
            <Field label="Full name" error={detailErrors.name}>{id => <input id={id} autoComplete="name" required maxLength={120} value={name} onChange={e => setName(e.target.value)} />}</Field>
            <Field label="Email" error={detailErrors.email}>{id => <input id={id} type="email" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} />}</Field>
            <Field label="Vehicle plate" optional error={detailErrors.plate} hint="Saved with your booking.">{id => <input id={id} autoCapitalize="characters" maxLength={16} value={plate} onChange={e => setPlate(e.target.value.toUpperCase())} />}</Field>
          </div>
        </div>}

        {step === 3 && slot && <div className="ui-stack">
          <div><p className="ps-kicker">Step 4 · Review</p><h3 className="cu-step-title">Check and confirm</h3></div>
          <Facts items={[
            ['Space', slot.id, true],
            ['Date', start ? fmtDate(start.toISOString()) : '—'],
            ['Time', start && end ? fmtWindow(start.toISOString(), end.toISOString()) : '—', true],
            ['Duration', start && end ? fmtDuration(start.toISOString(), end.toISOString()) : '—', true],
            ['Name', name.trim()],
            ['Email', email.trim()],
            ['Plate', plate.trim() || '—', true],
          ]} />
          <Notice tone="info" title="A reservation holds the space">It does not mark the space occupied — the bay sensor reports occupancy only when a vehicle is actually there. You can cancel before arrival.</Notice>
          {error && <Notice tone="error" title="Booking not completed">{error}</Notice>}
        </div>}

        <div className="cu-step-foot">
          {step > 0 ? <Button type="button" variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => goTo(step - 1)} disabled={submitting}>Back</Button> : <span className="ui-spacer" />}
          {step < 3
            ? <Button type="submit" disabled={!ready || (step === 0 && slot?.status !== 'AVAILABLE')}>Continue <ArrowRight size={16} /></Button>
            : <Button type="submit" icon={<CalendarCheck size={16} />} loading={submitting} disabled={!ready || !slot}>Confirm reservation</Button>}
        </div>
      </Card>
    </form>
  </div>
}

function Confirmation({ reservation: r, session, onAnother }: { reservation: Reservation; session: Session | null; onAnother: () => void }) {
  return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Reservation confirmed" title={<>Space {r.slotId} is yours.</>} body={`${fmtDate(r.start)} · ${fmtWindow(r.start, r.end)}`} />
    <div className="ui-stack">
      <Card title="Your entry PIN" subtitle={`Enter it on the keypad, then press #. It works from ${fmtTime(new Date(Date.parse(r.start) - GRACE_MS).toISOString())} until ${fmtTime(r.end)}.`} tone="ok">
        {r.access ? <AccessCodes code={r.code} access={r.access} slotId={r.slotId} /> : <Notice tone="warning">The PIN was not returned. Find this booking under My reservations.</Notice>}
        <div className="cu-gap-top"><Notice tone="warning" title="Save these now">The PIN is shown only once: PARKSYNC stores an encrypted (hashed) version only, so it cannot be displayed again.{session ? ' You can issue new codes from My reservations if you lose them.' : ' Keep the reservation code and PIN — you need both to find or cancel this booking as a guest.'}</Notice></div>
      </Card>
      <Card title="Booking details">
        <Facts items={[
          ['Reservation code', r.code, true],
          ['Space', r.slotId, true],
          ['Date', fmtDate(r.start)],
          ['Time', fmtWindow(r.start, r.end), true],
          ['Duration', fmtDuration(r.start, r.end), true],
          ['Plate', r.plate || '—', true],
        ]} />
        <div className="cu-gap-top"><Notice tone="info">The reservation holds the space for you; it does not mark it occupied. Occupancy comes from the bay sensor when you arrive. A 15-minute grace period applies after your arrival time.</Notice></div>
      </Card>
      <div className="cu-links">
        {session ? <a className="ps-btn ps-btn-primary" href="#/reservations">My reservations <ArrowRight size={16} /></a> : <a className="ps-btn ps-btn-primary" href="#/reservations">Find or cancel a booking <ArrowRight size={16} /></a>}
        <Button variant="ghost" onClick={onAnother}>Book another space</Button>
      </div>
    </div>
  </div>
}
