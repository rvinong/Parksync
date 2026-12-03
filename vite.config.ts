import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// NEXT_PUBLIC_ lets the build read the browser-safe vars the Vercel Supabase integration creates.
// Never give a secret (service role, JWT secret) either prefix: everything with these prefixes ships to the browser.
export default defineConfig({ plugins: [react()], envPrefix: ['VITE_', 'NEXT_PUBLIC_'] })
