import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// VITE_* for local .env files; NEXT_PUBLIC_* are what the Vercel Supabase integration provisions. Both are public values.
const env = import.meta.env
const url = (env.VITE_SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL) as string | undefined
const publishableKey = (env.VITE_SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY) as string | undefined

export const isSupabaseConfigured = Boolean(url && publishableKey)
export const isHardwareMode = (import.meta.env.VITE_PARKSYNC_MODE as string | undefined) === 'hardware'
export const supabase: SupabaseClient | null = isSupabaseConfigured ? createClient(url!, publishableKey!, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  realtime: { params: { eventsPerSecond: 10 } },
}) : null

export function requireSupabase(): SupabaseClient {
  if (!supabase) throw new Error('Supabase is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.')
  return supabase
}

export async function signInAdmin(email: string, password: string) {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error
  return data.session
}

export async function signOutAdmin() {
  if (supabase) await supabase.auth.signOut()
}
