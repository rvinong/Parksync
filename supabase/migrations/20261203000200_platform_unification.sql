-- PARKSYNC platform unification.
-- Additive: no rows are deleted and no columns are dropped. Three functions are dropped and recreated because their
-- return types change (lookup_reservation, cancel_reservation); one CHECK constraint is widened (hardware command types);
-- the admin "all" policy on hardware_commands is replaced so commands can only be queued through the validating RPC.

-- ─── Schema additions ────────────────────────────────────────────────────────────────────────────────────────────

-- Operator maintenance is separate from physical occupancy, so taking a bay out of service never overwrites the sensor.
alter table public.parking_slots add column if not exists is_enabled boolean not null default true;
alter table public.parking_slots add column if not exists sensor_updated_at timestamptz;

-- Optional customer accounts: guest bookings keep user_id null and stay reachable by code + PIN.
alter table public.reservations add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table public.reservations add column if not exists checked_in_at timestamptz;
alter table public.reservations add column if not exists completed_at timestamptz;
alter table public.reservations add column if not exists cancelled_at timestamptz;
create index if not exists reservations_user_idx on public.reservations(user_id, start_time desc);

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text check (full_name is null or char_length(full_name) between 2 and 120),
  phone text check (phone is null or char_length(phone) between 3 and 40),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
drop trigger if exists profiles_touch_updated_at on public.profiles;
create trigger profiles_touch_updated_at before update on public.profiles for each row execute function public.touch_updated_at();

create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
declare name text := btrim(coalesce(new.raw_user_meta_data->>'full_name', ''));
begin
  insert into public.profiles(id, full_name) values (new.id, case when char_length(name) between 2 and 120 then name end) on conflict (id) do nothing;
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- Heartbeats written by the hardware gateway. Online/stale/offline is derived from last_seen_at age, never self-reported.
create table if not exists public.device_status (
  device_id text primary key check (device_id in ('esp32-gateway', 'arduino-uno')),
  last_seen_at timestamptz,
  firmware_version text,
  rssi integer,
  uptime_seconds bigint,
  last_error text,
  last_error_at timestamptz,
  details jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into public.device_status(device_id) values ('esp32-gateway'), ('arduino-uno') on conflict (device_id) do nothing;

-- Controller configuration: AUTO-mode temperature zones travel with the rest of the config.
alter table public.pid_config add column if not exists auto_thresholds jsonb;

-- Experiment results. Rows stay provisional until finalized_at is set.
alter table public.pid_experiments add column if not exists rise_time_s numeric;
alter table public.pid_experiments add column if not exists overshoot_pct numeric;
alter table public.pid_experiments add column if not exists settling_time_s numeric;
alter table public.pid_experiments add column if not exists steady_state_error_rpm numeric;
alter table public.pid_experiments add column if not exists mae_rpm numeric;
alter table public.pid_experiments add column if not exists mean_pwm numeric;
alter table public.pid_experiments add column if not exists sample_count integer;
alter table public.pid_experiments add column if not exists stability text check (stability is null or stability in ('STABLE', 'OSCILLATING', 'UNSTABLE'));
alter table public.pid_experiments add column if not exists finalized_at timestamptz;

-- Command lifecycle: commands expire if the gateway never picks them up, and carry the device's ack result.
alter table public.hardware_commands add column if not exists expires_at timestamptz not null default now() + interval '2 minutes';
alter table public.hardware_commands add column if not exists result jsonb;
alter table public.hardware_commands add column if not exists error text;
alter table public.hardware_commands drop constraint if exists hardware_commands_command_type_check;
alter table public.hardware_commands add constraint hardware_commands_command_type_check
  check (command_type in ('SET_RPM', 'SET_GAINS', 'SET_MODE', 'SET_PWM', 'GATE', 'SET_CONFIG', 'SET_FAN'));
create index if not exists hardware_commands_pending_idx on public.hardware_commands(status, created_at);

-- ─── Helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

create or replace function public.sha256_hex(value text) returns text language sql immutable set search_path = public as $$
  select encode(extensions.digest(convert_to(value, 'UTF8'), 'sha256'), 'hex');
$$;

create or replace function public.log_event(p_type text, p_severity text, p_description text, p_metadata jsonb default '{}'::jsonb)
returns void language sql security definer set search_path = public as $$
  insert into system_logs(event_type, severity, description, metadata, user_id) values (p_type, p_severity, p_description, coalesce(p_metadata, '{}'::jsonb), auth.uid());
$$;

-- Clears the slot's reservation flag once no active reservation remains on it.
create or replace function public.release_slot_if_free(p_slot_id uuid) returns void language sql security definer set search_path = public as $$
  update parking_slots s set reservation_status = 'NONE', last_updated = now()
  where s.id = p_slot_id and s.reservation_status = 'RESERVED'
    and not exists (select 1 from reservations r where r.parking_slot_id = s.id and r.status in ('PENDING', 'CONFIRMED', 'CHECKED_IN'));
$$;

-- ─── Customer reservation RPCs ───────────────────────────────────────────────────────────────────────────────────

-- Fixes the original INSERT (10 values for 8 columns), locks the slot row so concurrent bookings serialize,
-- validates the window, rejects PIN reuse among active bookings (the gate keypad verifies by PIN alone),
-- and links the booking to the signed-in customer when there is one.
create or replace function public.create_reservation(
  p_customer_name text, p_contact_number text, p_vehicle_plate text, p_parking_slot_code text,
  p_reservation_date date, p_start_time timestamptz, p_end_time timestamptz, p_pin text, p_qr_token text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare slot public.parking_slots; result public.reservations;
begin
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then raise exception 'INVALID_PIN'; end if;
  if char_length(coalesce(p_qr_token, '')) < 16 then raise exception 'INVALID_QR_TOKEN'; end if;
  if p_start_time is null or p_end_time is null or p_end_time <= p_start_time or p_end_time - p_start_time > interval '24 hours' then raise exception 'INVALID_WINDOW'; end if;
  if p_start_time < now() - interval '15 minutes' then raise exception 'START_IN_PAST'; end if;
  select * into slot from parking_slots where slot_code = p_parking_slot_code for update;
  if not found or not slot.is_enabled or slot.occupancy_status <> 'AVAILABLE' or slot.reservation_status <> 'NONE' then raise exception 'PARKING_SLOT_UNAVAILABLE'; end if;
  if exists (select 1 from reservations where pin_hash = sha256_hex(p_pin) and status in ('PENDING', 'CONFIRMED', 'CHECKED_IN')) then raise exception 'PIN_COLLISION'; end if;
  insert into reservations(customer_name, contact_number, vehicle_plate, parking_slot_id, reservation_date, start_time, end_time, status, qr_token_hash, pin_hash, user_id)
  values (p_customer_name, p_contact_number, nullif(btrim(p_vehicle_plate), ''), slot.id, p_reservation_date, p_start_time, p_end_time, 'CONFIRMED', sha256_hex(p_qr_token), sha256_hex(p_pin), auth.uid())
  returning * into result;
  update parking_slots set reservation_status = 'RESERVED', last_updated = now() where id = slot.id;
  perform log_event('RESERVATION_CREATED', 'SUCCESS', format('Reservation %s created for slot %s', result.reservation_code, slot.slot_code), jsonb_build_object('reservation_id', result.id, 'reservation_code', result.reservation_code, 'slot_code', slot.slot_code));
  return jsonb_build_object(
    'reservation', jsonb_build_object('id', result.id, 'reservation_code', result.reservation_code, 'customer_name', result.customer_name, 'contact_number', result.contact_number, 'vehicle_plate', result.vehicle_plate, 'slot_code', slot.slot_code, 'reservation_date', result.reservation_date, 'start_time', result.start_time, 'end_time', result.end_time, 'status', result.status, 'user_id', result.user_id, 'created_at', result.created_at),
    'pin', p_pin, 'qr_token', p_qr_token);
exception when exclusion_violation then raise exception 'RESERVATION_CONFLICT';
end;
$$;

drop function if exists public.lookup_reservation(text, text);
create function public.lookup_reservation(p_reservation_code text, p_pin text)
returns table (id uuid, reservation_code text, customer_name text, vehicle_plate text, slot_code text, start_time timestamptz, end_time timestamptz, status public.reservation_status, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select r.id, r.reservation_code, r.customer_name, r.vehicle_plate, s.slot_code, r.start_time, r.end_time, r.status, r.created_at
  from reservations r join parking_slots s on s.id = r.parking_slot_id
  where upper(r.reservation_code) = upper(btrim(p_reservation_code)) and r.pin_hash = sha256_hex(btrim(p_pin));
$$;

drop function if exists public.cancel_reservation(text, text);
create function public.cancel_reservation(p_reservation_code text, p_pin text) returns boolean language plpgsql security definer set search_path = public as $$
declare r public.reservations;
begin
  update reservations set status = 'CANCELLED', cancelled_at = now()
  where upper(reservation_code) = upper(btrim(p_reservation_code)) and pin_hash = sha256_hex(btrim(p_pin)) and status in ('PENDING', 'CONFIRMED')
  returning * into r;
  if not found then return false; end if;
  perform release_slot_if_free(r.parking_slot_id);
  perform log_event('RESERVATION_CANCELLED', 'INFO', format('Reservation %s cancelled by customer', r.reservation_code), jsonb_build_object('reservation_id', r.id));
  return true;
end;
$$;

create or replace function public.cancel_my_reservation(p_reservation_id uuid) returns boolean language plpgsql security definer set search_path = public as $$
declare r public.reservations;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  update reservations set status = 'CANCELLED', cancelled_at = now()
  where id = p_reservation_id and user_id = auth.uid() and status in ('PENDING', 'CONFIRMED')
  returning * into r;
  if not found then return false; end if;
  perform release_slot_if_free(r.parking_slot_id);
  perform log_event('RESERVATION_CANCELLED', 'INFO', format('Reservation %s cancelled by account holder', r.reservation_code), jsonb_build_object('reservation_id', r.id));
  return true;
end;
$$;

-- Only hashes are stored, so a signed-in owner gets fresh access codes instead of the originals; old ones stop working.
create or replace function public.reissue_reservation_access(p_reservation_id uuid, p_pin text, p_qr_token text) returns boolean language plpgsql security definer set search_path = public as $$
declare r public.reservations;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if p_pin is null or p_pin !~ '^[0-9]{6}$' or char_length(coalesce(p_qr_token, '')) < 16 then raise exception 'INVALID_ACCESS_CODES'; end if;
  if exists (select 1 from reservations where pin_hash = sha256_hex(p_pin) and status in ('PENDING', 'CONFIRMED', 'CHECKED_IN') and id <> p_reservation_id) then raise exception 'PIN_COLLISION'; end if;
  update reservations set pin_hash = sha256_hex(p_pin), qr_token_hash = sha256_hex(p_qr_token)
  where id = p_reservation_id and user_id = auth.uid() and status in ('PENDING', 'CONFIRMED')
  returning * into r;
  if not found then return false; end if;
  perform log_event('ACCESS_CODES_REISSUED', 'INFO', format('Access codes reissued for %s', r.reservation_code), jsonb_build_object('reservation_id', r.id));
  return true;
end;
$$;

-- ─── Operator RPCs (authorization enforced here, not by hidden buttons) ─────────────────────────────────────────

create or replace function public.require_admin() returns void language plpgsql stable security definer set search_path = public as $$
begin if not is_admin() then raise exception 'NOT_AUTHORIZED' using errcode = '42501'; end if; end;
$$;

create or replace function public.admin_set_reservation_status(p_reservation_id uuid, p_status public.reservation_status) returns public.reservations
language plpgsql security definer set search_path = public as $$
declare current_row public.reservations; r public.reservations;
begin
  perform require_admin();
  select * into current_row from reservations where id = p_reservation_id for update;
  if not found then raise exception 'RESERVATION_NOT_FOUND'; end if;
  if not ((current_row.status in ('PENDING', 'CONFIRMED') and p_status in ('CHECKED_IN', 'CANCELLED', 'EXPIRED'))
       or (current_row.status = 'CHECKED_IN' and p_status in ('COMPLETED', 'CANCELLED'))) then
    raise exception 'INVALID_TRANSITION: % -> %', current_row.status, p_status;
  end if;
  update reservations set status = p_status,
    checked_in_at = case when p_status = 'CHECKED_IN' then now() else checked_in_at end,
    completed_at = case when p_status = 'COMPLETED' then now() else completed_at end,
    cancelled_at = case when p_status = 'CANCELLED' then now() else cancelled_at end
  where id = p_reservation_id returning * into r;
  if p_status in ('COMPLETED', 'CANCELLED', 'EXPIRED') then perform release_slot_if_free(r.parking_slot_id); end if;
  perform log_event('RESERVATION_' || p_status::text, case when p_status = 'CANCELLED' then 'WARNING' else 'INFO' end,
    format('Operator set %s to %s', r.reservation_code, p_status), jsonb_build_object('reservation_id', r.id, 'from', current_row.status, 'to', p_status));
  return r;
end;
$$;

create or replace function public.admin_set_slot_enabled(p_slot_code text, p_enabled boolean) returns public.parking_slots
language plpgsql security definer set search_path = public as $$
declare s public.parking_slots;
begin
  perform require_admin();
  update parking_slots set is_enabled = p_enabled, last_updated = now() where slot_code = p_slot_code returning * into s;
  if not found then raise exception 'SLOT_NOT_FOUND'; end if;
  perform log_event(case when p_enabled then 'SLOT_ENABLED' else 'SLOT_MAINTENANCE' end, case when p_enabled then 'INFO' else 'WARNING' end,
    format('Slot %s %s', s.slot_code, case when p_enabled then 're-enabled' else 'placed in maintenance' end), jsonb_build_object('slot_code', s.slot_code));
  return s;
end;
$$;

-- The only way to put a command in front of the hardware: admin-checked, range-validated, logged.
create or replace function public.queue_hardware_command(p_command_type text, p_payload jsonb) returns public.hardware_commands
language plpgsql security definer set search_path = public as $$
declare c public.hardware_commands; zones jsonb; i int; prev numeric := -1000;
begin
  perform require_admin();
  case p_command_type
    when 'SET_MODE' then
      if p_payload->>'mode' is null or p_payload->>'mode' not in ('AUTO', 'PID', 'MANUAL') then raise exception 'INVALID_PAYLOAD: mode'; end if;
    when 'SET_RPM' then
      if jsonb_typeof(p_payload->'target_rpm') <> 'number' or (p_payload->>'target_rpm')::numeric not between 500 and 4000 then raise exception 'INVALID_PAYLOAD: target_rpm'; end if;
    when 'SET_PWM' then
      if jsonb_typeof(p_payload->'pwm') <> 'number' or (p_payload->>'pwm')::numeric not between 0 and 255 then raise exception 'INVALID_PAYLOAD: pwm'; end if;
    when 'SET_GAINS' then
      if jsonb_typeof(p_payload->'kp') <> 'number' or jsonb_typeof(p_payload->'ki') <> 'number' or jsonb_typeof(p_payload->'kd') <> 'number'
        or (p_payload->>'kp')::numeric not between 0 and 100 or (p_payload->>'ki')::numeric not between 0 and 100 or (p_payload->>'kd')::numeric not between 0 and 100 then raise exception 'INVALID_PAYLOAD: gains'; end if;
    when 'SET_FAN' then
      if jsonb_typeof(p_payload->'enabled') <> 'boolean' then raise exception 'INVALID_PAYLOAD: enabled'; end if;
    when 'GATE' then
      if p_payload->>'action' is null or p_payload->>'action' not in ('OPEN', 'CLOSE', 'LOCK', 'UNLOCK') then raise exception 'INVALID_PAYLOAD: action'; end if;
    when 'SET_CONFIG' then
      if p_payload->>'mode' not in ('AUTO', 'PID', 'MANUAL')
        or (p_payload->>'target_rpm')::numeric not between 500 and 4000 or (p_payload->>'pwm')::numeric not between 0 and 255
        or (p_payload->>'kp')::numeric not between 0 and 100 or (p_payload->>'ki')::numeric not between 0 and 100 or (p_payload->>'kd')::numeric not between 0 and 100 then
        raise exception 'INVALID_PAYLOAD: config';
      end if;
      zones := p_payload->'auto_thresholds';
      if zones is not null then
        if jsonb_typeof(zones) <> 'array' or jsonb_array_length(zones) < 1 or jsonb_array_length(zones) > 6 then raise exception 'INVALID_PAYLOAD: auto_thresholds'; end if;
        for i in 0 .. jsonb_array_length(zones) - 1 loop
          if (zones->i->>'max_celsius')::numeric <= prev or (zones->i->>'rpm')::numeric not between 500 and 4000 then raise exception 'INVALID_PAYLOAD: auto_thresholds[%]', i; end if;
          prev := (zones->i->>'max_celsius')::numeric;
        end loop;
      end if;
    else raise exception 'INVALID_COMMAND_TYPE';
  end case;
  insert into hardware_commands(command_type, payload, created_by) values (p_command_type, p_payload, auth.uid()) returning * into c;
  perform log_event('COMMAND_QUEUED', 'INFO', format('%s queued for hardware', p_command_type), jsonb_build_object('command_id', c.id, 'payload', p_payload));
  return c;
end;
$$;

-- Stores the desired controller config and queues it as one atomic SET_CONFIG command for the Arduino.
-- The Arduino keeps computing PID locally; this only changes its setpoint, gains, mode and zones.
create or replace function public.apply_controller_config(p_mode public.control_mode, p_target_rpm integer, p_kp numeric, p_ki numeric, p_kd numeric, p_manual_pwm integer, p_auto_thresholds jsonb default null)
returns public.hardware_commands language plpgsql security definer set search_path = public as $$
declare c public.hardware_commands;
begin
  perform require_admin();
  c := queue_hardware_command('SET_CONFIG', jsonb_strip_nulls(jsonb_build_object('mode', p_mode, 'target_rpm', p_target_rpm, 'kp', p_kp, 'ki', p_ki, 'kd', p_kd, 'pwm', p_manual_pwm, 'auto_thresholds', p_auto_thresholds)));
  insert into pid_config(kp, ki, kd, target_rpm, control_mode, manual_pwm, auto_thresholds, updated_by) values (p_kp, p_ki, p_kd, p_target_rpm, p_mode, p_manual_pwm, p_auto_thresholds, auth.uid());
  return c;
end;
$$;

-- ─── Gateway-only RPCs (service role via the hardware-gateway Edge Function) ────────────────────────────────────

create or replace function public.ingest_slot_reading(p_slot_code text, p_vehicle_detected boolean) returns public.parking_slots
language plpgsql security definer set search_path = public as $$
declare before_row public.parking_slots; s public.parking_slots;
begin
  select * into before_row from parking_slots where slot_code = p_slot_code for update;
  if not found then raise exception 'SLOT_NOT_FOUND'; end if;
  update parking_slots set
    sensor_status = case when p_vehicle_detected then 'VEHICLE_DETECTED' else 'CLEAR' end::public.sensor_status,
    occupancy_status = case when p_vehicle_detected then 'OCCUPIED' else 'AVAILABLE' end::public.slot_occupancy_status,
    sensor_updated_at = now(),
    last_updated = case when before_row.sensor_status is distinct from (case when p_vehicle_detected then 'VEHICLE_DETECTED' else 'CLEAR' end)::public.sensor_status then now() else last_updated end
  where id = before_row.id returning * into s;
  if before_row.sensor_status is distinct from s.sensor_status then
    insert into system_logs(event_type, severity, description, metadata) values ('PARKING_SENSOR', 'INFO',
      format('Slot %s: %s', s.slot_code, case when p_vehicle_detected then 'vehicle detected' else 'vehicle left' end), jsonb_build_object('slot_code', s.slot_code, 'vehicle_detected', p_vehicle_detected));
  end if;
  return s;
end;
$$;

create or replace function public.verify_reservation_access(p_qr_token text default null, p_pin text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.reservations; s public.parking_slots; method text := case when p_qr_token is not null then 'QR' else 'PIN' end;
begin
  if p_qr_token is null and p_pin is null then return jsonb_build_object('granted', false, 'reason', 'NO_CREDENTIAL'); end if;
  select * into r from reservations
  where (case when p_qr_token is not null then qr_token_hash = sha256_hex(p_qr_token) else pin_hash = sha256_hex(p_pin) end)
    and status = 'CONFIRMED' and now() between start_time - interval '15 minutes' and end_time
  order by start_time limit 1 for update;
  if not found then
    insert into system_logs(event_type, severity, description, metadata) values ('ACCESS_DENIED', 'WARNING', format('%s rejected at entrance', method), jsonb_build_object('method', method));
    return jsonb_build_object('granted', false, 'reason', 'NO_VALID_RESERVATION');
  end if;
  update reservations set status = 'CHECKED_IN', checked_in_at = now() where id = r.id;
  select * into s from parking_slots where id = r.parking_slot_id;
  insert into system_logs(event_type, severity, description, metadata) values (method || '_VERIFIED', 'SUCCESS',
    format('%s verified at entrance · %s · slot %s', method, r.reservation_code, s.slot_code), jsonb_build_object('reservation_id', r.id, 'reservation_code', r.reservation_code, 'slot_code', s.slot_code, 'method', method));
  return jsonb_build_object('granted', true, 'reservation_code', r.reservation_code, 'slot_code', s.slot_code);
end;
$$;

-- ─── Row Level Security ──────────────────────────────────────────────────────────────────────────────────────────

alter table public.profiles enable row level security;
alter table public.device_status enable row level security;

drop policy if exists "users read own profile" on public.profiles;
drop policy if exists "users insert own profile" on public.profiles;
drop policy if exists "users update own profile" on public.profiles;
drop policy if exists "admins read profiles" on public.profiles;
create policy "users read own profile" on public.profiles for select using (id = auth.uid());
create policy "users insert own profile" on public.profiles for insert with check (id = auth.uid());
create policy "users update own profile" on public.profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy "admins read profiles" on public.profiles for select using (public.is_admin());

drop policy if exists "customers view own reservations" on public.reservations;
create policy "customers view own reservations" on public.reservations for select using (user_id is not null and user_id = auth.uid());

drop policy if exists "admins view device status" on public.device_status;
create policy "admins view device status" on public.device_status for select using (public.is_admin());

-- Commands can be read by admins but only created through queue_hardware_command / apply_controller_config.
drop policy if exists "admins can manage commands" on public.hardware_commands;
drop policy if exists "admins view commands" on public.hardware_commands;
create policy "admins view commands" on public.hardware_commands for select using (public.is_admin());

-- Direct reservation updates go through admin_set_reservation_status so slot flags and the audit log stay consistent.
drop policy if exists "admins can manage reservations" on public.reservations;

-- ─── Privileges (RLS above decides which rows; these decide which tables and columns) ──────────────────────────

grant usage on schema public to anon, authenticated;
grant select on public.parking_slots to anon, authenticated;
-- PIN and QR hashes are never readable from the API.
grant select (id, reservation_code, customer_name, contact_number, vehicle_plate, parking_slot_id, reservation_date, start_time, end_time, status, created_at, updated_at, user_id, checked_in_at, completed_at, cancelled_at)
  on public.reservations to authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select on public.device_status, public.telemetry, public.hardware_commands, public.system_logs, public.pid_config to authenticated;
grant select, insert, update, delete on public.pid_experiments to authenticated;

revoke execute on function public.create_reservation(text, text, text, text, date, timestamptz, timestamptz, text, text) from public;
revoke execute on function public.lookup_reservation(text, text) from public;
revoke execute on function public.cancel_reservation(text, text) from public;
grant execute on function public.create_reservation(text, text, text, text, date, timestamptz, timestamptz, text, text) to anon, authenticated;
grant execute on function public.lookup_reservation(text, text) to anon, authenticated;
grant execute on function public.cancel_reservation(text, text) to anon, authenticated;

revoke execute on function public.cancel_my_reservation(uuid) from public;
revoke execute on function public.reissue_reservation_access(uuid, text, text) from public;
revoke execute on function public.admin_set_reservation_status(uuid, public.reservation_status) from public;
revoke execute on function public.admin_set_slot_enabled(text, boolean) from public;
revoke execute on function public.queue_hardware_command(text, jsonb) from public;
revoke execute on function public.apply_controller_config(public.control_mode, integer, numeric, numeric, numeric, integer, jsonb) from public;
grant execute on function public.cancel_my_reservation(uuid) to authenticated;
grant execute on function public.reissue_reservation_access(uuid, text, text) to authenticated;
grant execute on function public.admin_set_reservation_status(uuid, public.reservation_status) to authenticated;
grant execute on function public.admin_set_slot_enabled(text, boolean) to authenticated;
grant execute on function public.queue_hardware_command(text, jsonb) to authenticated;
grant execute on function public.apply_controller_config(public.control_mode, integer, numeric, numeric, numeric, integer, jsonb) to authenticated;
grant execute on function public.is_admin() to anon, authenticated;

-- Internal helpers and gateway functions are not callable from the browser.
revoke execute on function public.log_event(text, text, text, jsonb) from public, anon, authenticated;
revoke execute on function public.release_slot_if_free(uuid) from public, anon, authenticated;
revoke execute on function public.require_admin() from public, anon;
revoke execute on function public.ingest_slot_reading(text, boolean) from public, anon, authenticated;
revoke execute on function public.verify_reservation_access(text, text) from public, anon, authenticated;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
grant execute on function public.ingest_slot_reading(text, boolean) to service_role;
grant execute on function public.verify_reservation_access(text, text) to service_role;

-- ─── Realtime ────────────────────────────────────────────────────────────────────────────────────────────────────

do $$
declare t text;
begin
  foreach t in array array['device_status', 'hardware_commands', 'system_logs', 'pid_experiments'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end;
$$;
