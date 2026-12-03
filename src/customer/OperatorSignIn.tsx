import { useState, type FormEvent } from 'react'
import { ArrowLeft, LogOut, ShieldCheck } from 'lucide-react'
import { Button, Card, Field, Notice, PageHeader } from '../ui'
import { notify } from '../ui/toast'
import { signIn, signOut } from '../services/auth'
import { DEMO_OPERATOR } from '../services/demo'
import { isSupabaseConfigured } from '../lib/supabase'
import type { Session } from '../types'
import '../styles/customer.css'

// Shown at #/console whenever there is no operator session. App swaps in the console once is_admin() says yes.
export default function OperatorSignIn({ session }: { session: Session | null }) {
  const demoMode = !isSupabaseConfigured
  const [email, setEmail] = useState(demoMode ? DEMO_OPERATOR.email : '')
  const [password, setPassword] = useState(demoMode ? DEMO_OPERATOR.password : '')
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    const v: typeof errors = {}
    if (!email.trim()) v.email = 'Enter your staff email.'
    if (!password) v.password = 'Enter your password.'
    setErrors(v); setFailure(null)
    if (Object.keys(v).length) return
    setBusy(true)
    try {
      const s = await signIn(email, password)
      // A non-operator account re-renders this page into the "no operator access" state via the session prop.
      if (s.isAdmin) notify('Signed in to the operations console', 'success')
    } catch (reason) { setFailure(reason instanceof Error ? reason.message : 'Sign-in failed.') }
    finally { setBusy(false) }
  }

  async function leave() {
    setSigningOut(true)
    try { await signOut(); notify('Signed out', 'success') }
    catch (reason) { notify(reason instanceof Error ? reason.message : 'Could not sign out.', 'error') }
    finally { setSigningOut(false) }
  }

  return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Operations console" title="Operator sign-in." body="For authorized PARKSYNC staff. Drivers can manage bookings from My reservations instead." />
    <div className="cu-auth">
      {session && !session.isAdmin
        ? <Card tone="error">
          <div className="ui-stack">
            <Notice tone="error" title="This account does not have operator access">You are signed in as {session.email}. Sign out and use an authorized staff account to open the console.</Notice>
            <div className="cu-links">
              <Button variant="ghost" icon={<LogOut size={16} />} loading={signingOut} onClick={() => void leave()}>Sign out</Button>
              <a className="ps-btn ps-btn-ghost" href="#/"><ArrowLeft size={16} /> Back to the site</a>
            </div>
          </div>
        </Card>
        : <Card title="Staff sign-in" subtitle="Operator access is verified by the server, not by this page." actions={<ShieldCheck size={20} aria-hidden="true" color="var(--violet-2)" />}>
          <form className="cu-form" onSubmit={submit} noValidate>
            {demoMode && <Notice tone="info" title="Demo credentials prefilled">Demo mode: the demo operator account is filled in for you and lives only in this browser.</Notice>}
            <Field label="Staff email" error={errors.email}>{id => <input id={id} type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} />}</Field>
            <Field label="Password" error={errors.password}>{id => <input id={id} type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />}</Field>
            {failure && <Notice tone="error" title="Sign-in failed">{failure}</Notice>}
            <Button type="submit" size="lg" loading={busy} icon={<ShieldCheck size={16} />}>Sign in to console</Button>
          </form>
        </Card>}
      <p className="cu-quiet">Not staff? <a href="#/login">Customer sign-in</a> · <a href="#/">Back to PARKSYNC</a></p>
    </div>
  </div>
}
