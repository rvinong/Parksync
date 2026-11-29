import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-hardware-token' }
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const required = ['temperature_celsius', 'target_rpm', 'actual_rpm', 'pwm_output', 'kp', 'ki', 'kd', 'control_mode', 'fan_status', 'hardware_connection_status'] as const

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (request.headers.get('x-hardware-token') !== Deno.env.get('HARDWARE_INGEST_TOKEN')) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { ...cors, 'Content-Type': 'application/json' } })
  try {
    const body = await request.json()
    if (body.action === 'poll_commands') {
      const { data, error } = await supabase.from('hardware_commands').select('*').eq('status', 'PENDING').order('created_at').limit(10)
      if (error) throw error
      return new Response(JSON.stringify({ commands: data }), { headers: { ...cors, 'Content-Type': 'application/json' } })
    }
    for (const field of required) if (body[field] === undefined) throw new Error(`missing_${field}`)
    const { data, error } = await supabase.from('telemetry').insert({ experiment_id: body.experiment_id ?? null, timestamp: body.timestamp ?? new Date().toISOString(), ...Object.fromEntries(required.map(field => [field, body[field]])) }).select().single()
    if (error) throw error
    return new Response(JSON.stringify({ accepted: true, telemetry_id: data.id }), { headers: { ...cors, 'Content-Type': 'application/json' } })
  } catch (error) {
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid_payload' }), { status: 400, headers: { ...cors, 'Content-Type': 'application/json' } })
  }
})
