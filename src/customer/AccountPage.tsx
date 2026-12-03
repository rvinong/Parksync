import { useEffect, useState, type FormEvent } from 'react'
import { ArrowRight, LayoutDashboard, LogIn, LogOut, Save, UserPlus } from 'lucide-react'
import { Button, Card, Chip, Field, Loading, Notice, PageHeader, Stat } from '../ui'
import { notify } from '../ui/toast'
import { navigate } from '../hooks/useRoute'
import { useLiveData, useNow } from '../hooks/useLiveData'
import { fetchProfile, signOut, updateProfile } from '../services/auth'
import { fetchReservations, subscribeToReservations } from '../services/reservations'
import { reservationPhase } from '../lib/format'
import type { Session } from '../types'
import '../styles/customer.css'

export default function AccountPage({ session, sessionLoading }: { session: Session | null; sessionLoading: boolean }) {
  if (sessionLoading) return <div className="ui-page is-narrow"><PageHeader eyebrow="Account" title="Your account." /><Loading label="Checking your session…" /></div>
  if (!session) return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Account" title="Your account." body="Sign in to manage your profile and see your bookings." />
    <Card title="You are not signed in">
      <div className="cu-links">
        <a className="ps-btn ps-btn-primary" href="#/login?next=/account"><LogIn size={16} /> Sign in</a>
        <a className="ps-btn ps-btn-ghost" href="#/login?mode=signup&next=/account"><UserPlus size={16} /> Create account</a>
      </div>
    </Card>
  </div>
  return <SignedInAccount session={session} />
}

function SignedInAccount({ session }: { session: Session }) {
  const [signingOut, setSigningOut] = useState(false)
  async function leave() {
    setSigningOut(true)
    try { await signOut(); notify('Signed out', 'success'); navigate('/') }
    catch (reason) { notify(reason instanceof Error ? reason.message : 'Could not sign out.', 'error'); setSigningOut(false) }
  }
  return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Account" title="Your account." body={session.email}
      actions={<Button variant="ghost" icon={<LogOut size={16} />} loading={signingOut} onClick={() => void leave()}>Sign out</Button>} />
    <div className="ui-stack">
      {session.demo && <Notice tone="info" title="Demo account">This account is stored in this browser only. Clearing site data removes it.</Notice>}
      <BookingSummary session={session} />
      <ProfileForm session={session} />
      {session.isAdmin && <Card title="Operator access" subtitle="This account can open the operations console." actions={<Chip tone="demo">Operator</Chip>}>
        <a className="ps-btn ps-btn-ghost" href="#/console"><LayoutDashboard size={16} /> Open console</a>
      </Card>}
    </div>
  </div>
}

function BookingSummary({ session }: { session: Session }) {
  const { data, error, loading, refresh } = useLiveData(() => fetchReservations({ userId: session.userId }), subscribeToReservations, [session.userId])
  const now = useNow(30_000)
  const count = (phase: 'upcoming' | 'active') => data ? data.filter(r => reservationPhase(r, now) === phase).length : null
  return <Card title="Bookings" actions={<a className="ps-link" href="#/reservations">My reservations <ArrowRight size={14} /></a>}>
    {loading && !data ? <Loading label="Loading your bookings…" />
      : error && !data ? <Notice tone="error" title="Could not load your bookings" action={<Button size="sm" variant="ghost" onClick={() => void refresh()}>Retry</Button>}>{error}</Notice>
      : <div className="ui-grid cols-2"><Stat label="Upcoming" value={count('upcoming') ?? '—'} tone="ok" /><Stat label="Active" value={count('active') ?? '—'} tone="demo" /></div>}
  </Card>
}

function ProfileForm({ session }: { session: Session }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fullName, setFullName] = useState('')
  const [phone, setPhone] = useState('')
  const [errors, setErrors] = useState<{ fullName?: string; phone?: string }>({})
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setStatus('loading')
    fetchProfile(session)
      .then(p => { if (!active) return; setFullName(p.fullName ?? ''); setPhone(p.phone ?? ''); setStatus('ready') })
      .catch(reason => { if (!active) return; setLoadError(reason instanceof Error ? reason.message : 'Could not load your profile.'); setStatus('error') })
    return () => { active = false }
    // Reload only when the account changes, not on every session object refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.userId, attempt])

  async function save(e: FormEvent) {
    e.preventDefault()
    const n = fullName.trim(), p = phone.trim()
    const next: typeof errors = {}
    if (n && (n.length < 2 || n.length > 120)) next.fullName = 'Use 2–120 characters, or leave it empty.'
    if (p && (p.length < 3 || p.length > 40)) next.phone = 'Use 3–40 characters, or leave it empty.'
    setErrors(next); setSaveError(null)
    if (Object.keys(next).length) return
    setSaving(true)
    try { await updateProfile(session, { fullName: n || null, phone: p || null }); notify('Profile saved', 'success') }
    catch (reason) { setSaveError(reason instanceof Error ? reason.message : 'Could not save your profile.') }
    finally { setSaving(false) }
  }

  return <Card title="Profile" subtitle="Used to prefill your booking details.">
    {status === 'loading' ? <Loading label="Loading your profile…" />
      : status === 'error' ? <Notice tone="error" title="Could not load your profile" action={<Button size="sm" variant="ghost" onClick={() => setAttempt(a => a + 1)}>Retry</Button>}>{loadError}</Notice>
      : <form className="ui-stack" onSubmit={save} noValidate>
        <div className="ui-form-grid">
          <Field label="Email" hint="Your sign-in email cannot be changed here.">{id => <input id={id} type="email" value={session.email} readOnly aria-readonly="true" />}</Field>
          <Field label="Full name" optional error={errors.fullName}>{id => <input id={id} autoComplete="name" maxLength={120} value={fullName} onChange={e => setFullName(e.target.value)} />}</Field>
          <Field label="Phone" optional error={errors.phone}>{id => <input id={id} type="tel" autoComplete="tel" maxLength={40} value={phone} onChange={e => setPhone(e.target.value)} />}</Field>
        </div>
        {saveError && <Notice tone="error" title="Profile not saved">{saveError}</Notice>}
        <div><Button type="submit" icon={<Save size={16} />} loading={saving}>Save profile</Button></div>
      </form>}
  </Card>
}
