# PARKSYNC

PARKSYNC is a responsive React/Vite smart parking portal and operator console. The UI runs in Demo Mode without hardware and can switch to Supabase-backed parking, authentication, telemetry, and reservation operations through environment configuration.

## Run locally

```bash
npm install
npm run dev
```

Copy `.env.example` to `.env.local` only when connecting a Supabase project. Without those variables, the app stays in Demo Mode and uses the local simulator.

## Included in this demo

- Customer landing page, live parking availability, reservation flow, QR/PIN confirmation, lookup, and cancellation.
- Separate admin console with overview, parking management, reservations, gate control, PID fan control, temperature monitoring, experiments, logs, and settings.
- Demo telemetry engine with target/actual RPM response, inertia, disturbance, temperature drift, RPM error, PWM output, and live Recharts graphs.
- Distinct reservation state and physical occupancy state for every slot.
- CSV export for experiment records.

## Supabase setup

1. Create a Supabase project.
2. Apply `supabase/migrations/20261129000100_parksync_initial.sql` with the Supabase CLI (`supabase db push`) or the SQL editor.
3. Create an administrator in Supabase Auth, then insert that user’s UUID into `public.admin_users`.
4. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env.local`.
5. Deploy `supabase/functions/hardware-gateway` and set the function secret `HARDWARE_INGEST_TOKEN`.
6. Set `VITE_PARKSYNC_MODE=hardware` only after the ESP32 gateway is sending real telemetry. Hardware mode never falls back to simulated readings.

## Environment variables

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
VITE_PARKSYNC_MODE=demo
```

The browser only receives the public anon key. The service-role key and hardware ingest token belong in Supabase Edge Function secrets, never in frontend code.

## Supabase migration included

- Relational parking slots, reservations, PID config, PID experiments, telemetry, hardware commands, admin users, and system logs.
- Foreign keys, indexes, timestamps, validation constraints, and a GiST exclusion constraint preventing overlapping active reservations.
- RLS policies that expose slot availability publicly while restricting admin data and controls to users listed in `admin_users`.
- Secure RPC functions for reservation creation, reservation lookup by code + PIN, and cancellation by code + PIN.
- Supabase Realtime publication for parking slots, reservations, telemetry, and PID configuration.
- `hardware-gateway` Edge Function for token-protected telemetry ingestion and command polling. PID computation remains local to the Arduino.

## Hardware still required

The production ESP32/Arduino firmware, physical gate, tachometer, DS18B20, and parking sensors still need to be connected and validated. The backend boundary is ready: Arduino owns the local PID loop, ESP32 owns Wi-Fi/UART relay, the Edge Function ingests telemetry, and the dashboard consumes Supabase Realtime updates.
