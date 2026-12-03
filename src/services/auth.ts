import { supabase } from '../lib/supabase'
import { demo, demoOps } from './demo'
import type { Profile, Session } from '../types'

// Operator access is decided by public.is_admin() on the server; the flag here only picks which UI to show.
async function toSession(userId: string, email: string): Promise<Session> {
  const { data, error } = await supabase!.rpc('is_admin')
  return { userId, email, isAdmin: !error && data === true, demo: false }
}
function demoSession(): Session | null {
  const s = demo.get(); const account = s.accounts.find(a => a.id === s.sessionUserId)
  return account ? { userId: account.id, email: account.email, isAdmin: account.isAdmin, demo: true } : null
}

export async function getSession(): Promise<Session | null> {
  if (!supabase) return demoSession()
  const { data } = await supabase.auth.getSession()
  return data.session ? toSession(data.session.user.id, data.session.user.email ?? '') : null
}
export function onSessionChange(fn: (session: Session | null) => void) {
  if (!supabase) return demo.subscribe(() => fn(demoSession()))
  const { data } = supabase.auth.onAuthStateChange((_event, session) => { void (session ? toSession(session.user.id, session.user.email ?? '').then(fn) : Promise.resolve(fn(null))) })
  return () => data.subscription.unsubscribe()
}

export async function signIn(email: string, password: string): Promise<Session> {
  if (!supabase) { demoOps.signIn(email, password); return demoSession()! }
  const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
  if (error) throw new Error(error.message)
  return toSession(data.user.id, data.user.email ?? '')
}
export async function signUp(email: string, password: string, fullName: string): Promise<{ session: Session | null; needsConfirmation: boolean }> {
  if (!supabase) { demoOps.signUp(email, password, fullName); return { session: demoSession(), needsConfirmation: false } }
  const { data, error } = await supabase.auth.signUp({ email: email.trim(), password, options: { data: { full_name: fullName.trim() } } })
  if (error) throw new Error(error.message)
  return { session: data.session ? await toSession(data.session.user.id, data.session.user.email ?? '') : null, needsConfirmation: !data.session }
}
export async function signOut() { if (!supabase) return demoOps.signOut(); await supabase.auth.signOut() }

export async function fetchProfile(session: Session): Promise<Profile> {
  if (!supabase) { const a = demo.get().accounts.find(x => x.id === session.userId); return { id: session.userId, email: session.email, fullName: a?.fullName ?? null, phone: a?.phone ?? null } }
  const { data, error } = await supabase.from('profiles').select('full_name, phone').eq('id', session.userId).maybeSingle()
  if (error) throw new Error(error.message)
  return { id: session.userId, email: session.email, fullName: data?.full_name ?? null, phone: data?.phone ?? null }
}
export async function updateProfile(session: Session, patch: { fullName: string | null; phone: string | null }) {
  if (!supabase) return demoOps.updateProfile(session.userId, patch)
  const { error } = await supabase.from('profiles').upsert({ id: session.userId, full_name: patch.fullName, phone: patch.phone })
  if (error) throw new Error(error.message.includes('check') ? 'Name must be 2–120 characters and phone 3–40 characters.' : error.message)
}
