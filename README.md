# PARKSYNC

IoT smart-parking platform: public site, customer portal (live parking, reservations with PIN access, optional accounts) and an operator console (parking, reservations, entrance, IoT monitoring, ventilation/PID control, analytics). React + Vite + TypeScript on Supabase (PostgreSQL, Auth, Realtime, Edge Functions), with an ESP32 gateway and an Arduino Uno controller.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # type-check + production build
npm test           # controller-metrics unit tests
```

Without Supabase variables the app runs in **Demo mode**: a local backend in your browser (labelled everywhere), a demo operator account (`operator@parksync.demo` / `demo-operator`) and a simulated controller. Nothing in demo mode is presented as live.

## Routes

| Route | Page |
| --- | --- |
| `#/` | Landing page |
| `#/live` | Live parking (map, search, filters, slot details) |
| `#/reserve?slot=A1` | Reservation journey → six-digit PIN |
| `#/reservations` | My reservations (account) and code + PIN lookup (guests) |
| `#/account`, `#/login` | Customer account, sign in / create account |
| `#/console/<section>` | Operator console (admins only): overview, parking, reservations, access, iot, ventilation, analytics, logs, settings |

## Environment

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key   # browser-safe key only
VITE_PARKSYNC_MODE=demo                              # 'hardware' = show only real ESP32/Arduino data
```

The service-role key and the hardware token never go in the frontend; they are Edge Function secrets.

## Supabase setup

1. Apply the migrations **in order** (SQL editor, or `supabase db push` with the CLI):
   1. `supabase/migrations/20261129000100_parksync_initial.sql` (skip if already applied)
   2. `supabase/migrations/20261203000100_public_slot_read_grant.sql`
   3. `supabase/migrations/20261203000200_platform_unification.sql`
   4. `supabase/migrations/20261204000100_telemetry_humidity.sql` (DHT11 humidity)
   5. `supabase/migrations/20261204000200_fan_rpm_range_and_gain_precision.sql` (500–18000 rpm, gains to 6 decimals)
   6. `supabase/migrations/20261205000100_pin_only_access.sql` (entry by PIN only)
   7. `supabase/migrations/20261211000100_phase1_reservation_security.sql` (server-generated PIN, expiry, booking limits, keypad lockout)
   8. `supabase/migrations/20261211000200_phase1_drop_client_pin.sql` — **only after** the website from the same commit is live
   9. `supabase/migrations/20261211000300_gate_commands.sql` (barrier STOP command; gate commands expire after 20 s)
   10. `supabase/migrations/20261211000400_service_role_grants.sql` (table access for the hardware gateway role)
   11. `supabase/migrations/20261211000500_admin_delete_reservation.sql` (operators can delete reservations)

   The third migration is additive (no rows or columns removed). It fixes `create_reservation` (its INSERT had 10 values for 8 columns, so every booking failed), adds grants (the anon role could not read `parking_slots`), customer ownership of reservations, profiles, device heartbeats, command acknowledgement/expiry, experiment results, and validated admin RPCs. It recreates `lookup_reservation` and `cancel_reservation` (new return types) and replaces the admin "all" policy on `hardware_commands` so commands can only be created through `queue_hardware_command`.
2. Create an operator in **Authentication → Users**, then make them an admin:
   ```sql
   insert into public.admin_users (user_id) values ('<auth user uuid>');
   ```
3. Customers sign up from `#/login`. If email confirmation is enabled in Auth settings they must confirm before signing in.
4. Deploy the gateway and set its secrets:
   ```bash
   supabase functions deploy hardware-gateway --no-verify-jwt
   supabase secrets set HARDWARE_INGEST_TOKEN=<long random string>
   ```
5. Set `VITE_PARKSYNC_MODE=hardware` once the ESP32 is posting real data.

## Security model

- Row Level Security on every table. Anonymous visitors can read slot availability only.
- Customers read only their own reservations (`user_id = auth.uid()`). The database generates each six-digit PIN and stores only an HMAC-SHA256 of it, keyed by a pepper in the `private` schema, which the API cannot reach.
- Booking limits: start at most 7 days ahead, 2 active bookings per email or account, 3 new bookings per client IP per hour.
- Bookings end on their own: a no-show becomes EXPIRED and a check-in COMPLETED when the window ends (pg_cron every minute, and on every booking and PIN check).
- The entrance keypad locks for up to 10 minutes after 5 wrong PINs in 10 minutes.
- Guests reach a booking with code + PIN via `lookup_reservation` / `cancel_reservation`.
- Operator actions (`admin_set_reservation_status`, `admin_set_slot_enabled`, `queue_hardware_command`, `apply_controller_config`) check `is_admin()` server-side, validate input ranges, and write `system_logs`. Hiding buttons is not the security boundary.
- Gateway-only functions (`ingest_slot_reading`, `verify_reservation_access`) are executable by the service role only.

## Hardware architecture

- **Arduino Uno** — four IR parking sensors, DHT11 temperature/humidity, fan PWM and tachometer, buzzer, SG90 360° barrier servo (timed moves, no limit switches), and the **PID loop (runs locally, keeps running offline)**.
- **ESP32** — Wi-Fi gateway: UART link to the Arduino, HTTPS to the `hardware-gateway` Edge Function, 4×4 keypad (backend PIN check → barrier opens; local mode changes).
- **Supabase** — storage, realtime, auth, audit log. The website never talks to the Arduino directly.

### Gateway protocol (ESP32 → `POST /functions/v1/hardware-gateway`, header `x-hardware-token`)

| `action` | Body | Effect |
| --- | --- | --- |
| `heartbeat` | `firmware_version`, `rssi`, `uptime_seconds`, `arduino_link` (bool), `arduino_firmware`, `gate_state`, `gate_locked` | Refreshes device `last_seen_at`; the Arduino (and `details.gate`) only when its UART link is alive. Sent at once when the gate state changes |
| `telemetry` (default) | `temperature_celsius`, `humidity_percent` (optional), `target_rpm`, `actual_rpm`, `pwm_output`, `kp`, `ki`, `kd`, `control_mode`, `fan_status` | Range-validated insert; tagged with the running experiment server-side |
| `slot_reading` | `slot_code`, `vehicle_detected` or `readings: [...]` | Updates physical occupancy (never the reservation hold) |
| `poll_commands` | — | Returns pending commands with `age_ms`; expires overdue ones (gate commands after 20 s, others after 2 min) |
| `ack_command` | `command_id`, `ok`, `result`, `error` | Marks a command ACKNOWLEDGED / FAILED — the UI only shows a change as applied after this |
| `verify_access` | `pin` | Checks a CONFIRMED reservation within its window (from 15 min before start), checks it in, logs, returns `{ granted, slot_code }` or `{ granted: false, reason: 'LOCKED', retry_after_s }`; on `granted` the ESP32 has the Arduino open the barrier |
| `report_error` | `device_id`, `error` | Records a device fault |

Command types: `SET_CONFIG` (mode, target_rpm, kp, ki, kd, pwm, auto_thresholds), `SET_FAN` (enabled), `GATE` (OPEN/CLOSE/STOP/LOCK/UNLOCK; admin only), plus legacy `SET_RPM`, `SET_GAINS`, `SET_MODE`, `SET_PWM`.

Device status in the console is derived from heartbeat age (online ≤ 15 s, stale ≤ 60 s, then offline) — never from a device's self-reported status.

**Firmware** lives in [`firmware/`](firmware/README.md) (wiring, setup order, UART protocol, bench checklist). It compiles for both boards but has not yet been verified on the physical hardware.
