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

