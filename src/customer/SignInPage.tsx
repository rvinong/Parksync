import { useState, type FormEvent } from 'react'
import { ArrowRight, CalendarClock, LayoutDashboard, LogIn, UserCircle, UserPlus } from 'lucide-react'
import { Button, Card, Field, Notice, PageHeader, Segmented } from '../ui'
import { notify } from '../ui/toast'
import { navigate } from '../hooks/useRoute'
import { signIn, signUp } from '../services/auth'
import { isSupabaseConfigured } from '../lib/supabase'
import type { Session } from '../types'
import '../styles/customer.css'

type Mode = 'signin' | 'signup'
const MODES: readonly (readonly [Mode, string])[] = [['signin', 'Sign in'], ['signup', 'Create account']]
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// Only in-app paths: never follow an absolute or protocol-relative URL from the query string.
const safeNext = (next: string | null) => next && next.startsWith('/') && !next.startsWith('//') ? next : null

export default function SignInPage({ session, next, mode }: { session: Session | null; next: string | null; mode: Mode }) {
  const target = safeNext(next)
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [errors, setErrors] = useState<{ fullName?: string; email?: string; password?: string }>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [confirmSent, setConfirmSent] = useState<string | null>(null)

  const switchMode = (m: Mode) => {
    setErrors({}); setFailure(null)
    const q = new URLSearchParams()
    if (m === 'signup') q.set('mode', 'signup')
    if (target) q.set('next', target)
    const qs = q.toString()
    navigate(`/login${qs ? `?${qs}` : ''}`, { replace: true })
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const v: typeof errors = {}
    if (mode === 'signup' && fullName.trim().length < 2) v.fullName = 'Enter your full name.'
    if (!EMAIL.test(email.trim())) v.email = 'Enter a valid email address.'
    if (mode === 'signup' ? password.length < 8 : !password) v.password = mode === 'signup' ? 'Use at least 8 characters.' : 'Enter your password.'
    setErrors(v); setFailure(null); setConfirmSent(null)
    if (Object.keys(v).length) return
    setBusy(true)
    try {
      if (mode === 'signin') {
        await signIn(email, password)
        notify('Signed in', 'success')
        navigate(target ?? '/reservations')
      } else {
        const res = await signUp(email, password, fullName)
        if (res.needsConfirmation) { setConfirmSent(email.trim()); setPassword('') }
        else { notify('Account created', 'success'); navigate(target ?? '/reservations') }
      }
    } catch (reason) { setFailure(reason instanceof Error ? reason.message : 'Something went wrong.') }
    finally { setBusy(false) }
  }

  if (session) return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Account" title="You're signed in." body={<>Signed in as <strong>{session.email}</strong>.</>} />
    <Card title="Where to next?">
      <div className="cu-links">
        <a className="ps-btn ps-btn-primary" href="#/reservations"><CalendarClock size={16} /> My reservations</a>
        <a className="ps-btn ps-btn-ghost" href="#/account"><UserCircle size={16} /> Account</a>
        {session.isAdmin && <a className="ps-btn ps-btn-ghost" href="#/console"><LayoutDashboard size={16} /> Console</a>}
      </div>
    </Card>
  </div>

  const signup = mode === 'signup'
  return <div className="ui-page is-narrow">
    <PageHeader eyebrow={signup ? 'Create account' : 'Sign in'} title={signup ? 'Create your account.' : 'Welcome back.'}
      body={signup ? 'Keep your bookings in one place and reissue access codes whenever you need them.' : 'Sign in to see your bookings and manage your account.'} />
    <div className="cu-auth">
      <Segmented label="Choose sign in or create account" options={MODES} value={mode} onChange={switchMode} />
      <Card>
        <form className="cu-form" onSubmit={submit} noValidate>
          {signup && <Field label="Full name" error={errors.fullName}>{id => <input id={id} autoComplete="name" maxLength={120} required value={fullName} onChange={e => setFullName(e.target.value)} />}</Field>}
          <Field label="Email" error={errors.email}>{id => <input id={id} type="email" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} />}</Field>
          <Field label="Password" error={errors.password} hint={signup ? 'At least 8 characters.' : undefined}>{id => <input id={id} type="password" autoComplete={signup ? 'new-password' : 'current-password'} required minLength={signup ? 8 : undefined} value={password} onChange={e => setPassword(e.target.value)} />}</Field>
          {failure && <Notice tone="error" title={signup ? 'Account not created' : 'Sign-in failed'}>{failure}</Notice>}
          {confirmSent && <Notice tone="success" title="Check your email">We sent a confirmation link to {confirmSent}. Confirm your address, then sign in.</Notice>}
          <Button type="submit" size="lg" loading={busy} icon={signup ? <UserPlus size={16} /> : <LogIn size={16} />}>{signup ? 'Create account' : 'Sign in'}</Button>
        </form>
      </Card>
      {!isSupabaseConfigured && <p className="cu-quiet">Demo mode: accounts you create here live only in this browser.</p>}
      <p className="cu-quiet">Booking without an account? <a href="#/reserve">Reserve as a guest</a>. Staff: <a href="#/console">operator console <ArrowRight size={12} aria-hidden="true" /></a></p>
    </div>
  </div>
}
