-- PARKSYNC Supabase schema. Apply with `supabase db push` or paste into the SQL editor.
create extension if not exists pgcrypto;
create extension if not exists btree_gist;

create type public.slot_occupancy_status as enum ('AVAILABLE', 'OCCUPIED', 'UNAVAILABLE');
create type public.slot_reservation_status as enum ('NONE', 'RESERVED');
create type public.sensor_status as enum ('CLEAR', 'VEHICLE_DETECTED', 'UNKNOWN');
create type public.reservation_status as enum ('PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED', 'EXPIRED');
create type public.control_mode as enum ('AUTO', 'PID', 'MANUAL');
create type public.controller_type as enum ('P', 'PI', 'PID');

create table public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admin_users enable row level security;

create or replace function public.is_admin() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admin_users where user_id = auth.uid());
$$;

create table public.parking_slots (
  id uuid primary key default gen_random_uuid(),
  slot_code text not null unique check (slot_code ~ '^A[1-9][0-9]*$'),
  occupancy_status public.slot_occupancy_status not null default 'AVAILABLE',
  reservation_status public.slot_reservation_status not null default 'NONE',
  sensor_status public.sensor_status not null default 'UNKNOWN',
  last_updated timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table public.reservations (
  id uuid primary key default gen_random_uuid(),
  reservation_code text not null unique default ('PS-' || upper(substr(encode(gen_random_bytes(5), 'hex'), 1, 5))),
  customer_name text not null check (char_length(customer_name) between 2 and 120),
  contact_number text not null check (char_length(contact_number) between 3 and 160),
  vehicle_plate text,
  parking_slot_id uuid not null references public.parking_slots(id),
  reservation_date date not null,
  start_time timestamptz not null,
  end_time timestamptz not null,
  reservation_window tstzrange generated always as (tstzrange(start_time, end_time, '[)')) stored,
  status public.reservation_status not null default 'PENDING',
  qr_token_hash text not null default encode(extensions.digest(convert_to(gen_random_uuid()::text, 'UTF8'), 'sha256'), 'hex'),
  pin_hash text not null default encode(extensions.digest(convert_to(gen_random_uuid()::text, 'UTF8'), 'sha256'), 'hex'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_time > start_time)
);

alter table public.reservations add constraint reservations_no_overlap exclude using gist (
  parking_slot_id with =, reservation_window with &&
) where (status in ('PENDING', 'CONFIRMED', 'CHECKED_IN'));
create index reservations_slot_date_idx on public.reservations(parking_slot_id, reservation_date);
create index reservations_status_idx on public.reservations(status);

create table public.pid_config (
  id uuid primary key default gen_random_uuid(),
  kp numeric(10, 4) not null check (kp >= 0 and kp <= 100),
  ki numeric(10, 4) not null check (ki >= 0 and ki <= 100),
  kd numeric(10, 4) not null check (kd >= 0 and kd <= 100),
  target_rpm integer not null check (target_rpm between 500 and 4000),
  control_mode public.control_mode not null default 'AUTO',
  manual_pwm integer not null default 0 check (manual_pwm between 0 and 255),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);

create table public.pid_experiments (
  id uuid primary key default gen_random_uuid(),
  experiment_name text not null,
  controller_type public.controller_type not null,
  kp numeric(10, 4) not null,
  ki numeric(10, 4) not null,
  kd numeric(10, 4) not null,
  target_rpm integer not null,
  start_time timestamptz,
  end_time timestamptz,
  duration_seconds numeric,
  temperature_start numeric,
  temperature_end numeric,
  disturbance_description text,
  notes text,
  status text not null default 'DRAFT' check (status in ('DRAFT', 'RUNNING', 'COMPLETED', 'STOPPED')),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id)
);

create table public.telemetry (
  id bigint generated always as identity primary key,
  experiment_id uuid references public.pid_experiments(id) on delete set null,
  timestamp timestamptz not null default now(),
  temperature_celsius numeric(8, 3) not null,
  target_rpm integer not null,
  actual_rpm integer not null,
  rpm_error integer generated always as (target_rpm - actual_rpm) stored,
  pwm_output integer not null check (pwm_output between 0 and 255),
  kp numeric(10, 4) not null,
  ki numeric(10, 4) not null,
  kd numeric(10, 4) not null,
  control_mode public.control_mode not null,
  fan_status text not null check (fan_status in ('ON', 'OFF', 'FAULT')),
  hardware_connection_status text not null check (hardware_connection_status in ('CONNECTED', 'STALE', 'DISCONNECTED'))
);
create index telemetry_timestamp_idx on public.telemetry(timestamp desc);
create index telemetry_experiment_idx on public.telemetry(experiment_id, timestamp);

create table public.hardware_commands (
  id bigint generated always as identity primary key,
  command_type text not null check (command_type in ('SET_RPM', 'SET_GAINS', 'SET_MODE', 'SET_PWM', 'GATE')),
  payload jsonb not null,
  status text not null default 'PENDING' check (status in ('PENDING', 'ACKNOWLEDGED', 'FAILED', 'EXPIRED')),
  created_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  created_by uuid references auth.users(id)
);

create table public.system_logs (
  id bigint generated always as identity primary key,
  event_type text not null,
  severity text not null check (severity in ('INFO', 'SUCCESS', 'WARNING', 'ERROR')),
  description text not null,
  metadata jsonb not null default '{}'::jsonb,
  timestamp timestamptz not null default now(),
  user_id uuid references auth.users(id)
);
create index system_logs_timestamp_idx on public.system_logs(timestamp desc);

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end; $$;
create trigger reservations_touch_updated_at before update on public.reservations for each row execute function public.touch_updated_at();

insert into public.parking_slots(slot_code, occupancy_status, reservation_status, sensor_status)
values ('A1', 'AVAILABLE', 'NONE', 'CLEAR'), ('A2', 'OCCUPIED', 'NONE', 'VEHICLE_DETECTED'), ('A3', 'AVAILABLE', 'RESERVED', 'CLEAR'), ('A4', 'AVAILABLE', 'NONE', 'CLEAR')
on conflict (slot_code) do nothing;

create or replace function public.create_reservation(
  p_customer_name text, p_contact_number text, p_vehicle_plate text, p_parking_slot_code text,
  p_reservation_date date, p_start_time timestamptz, p_end_time timestamptz, p_pin text, p_qr_token text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare result public.reservations;
begin
  if not exists (select 1 from parking_slots where slot_code = p_parking_slot_code and occupancy_status = 'AVAILABLE' and reservation_status = 'NONE') then
    raise exception 'PARKING_SLOT_UNAVAILABLE';
  end if;
  insert into reservations(customer_name, contact_number, vehicle_plate, parking_slot_id, reservation_date, start_time, end_time, status)
  values (p_customer_name, p_contact_number, nullif(p_vehicle_plate, ''), (select id from parking_slots where slot_code = p_parking_slot_code), p_reservation_date, p_start_time, p_end_time, 'CONFIRMED', encode(extensions.digest(convert_to(p_qr_token, 'UTF8'), 'sha256'), 'hex'), encode(extensions.digest(convert_to(p_pin, 'UTF8'), 'sha256'), 'hex')) returning * into result;
  update parking_slots set reservation_status = 'RESERVED', last_updated = now() where id = result.parking_slot_id;
  insert into system_logs(event_type, severity, description, metadata) values ('RESERVATION_CREATED', 'SUCCESS', 'Reservation created', jsonb_build_object('reservation_id', result.id, 'reservation_code', result.reservation_code));
  return jsonb_build_object('reservation', jsonb_build_object('id', result.id, 'reservation_code', result.reservation_code, 'customer_name', result.customer_name, 'contact_number', result.contact_number, 'vehicle_plate', result.vehicle_plate, 'parking_slot_id', result.parking_slot_id, 'reservation_date', result.reservation_date, 'start_time', result.start_time, 'end_time', result.end_time, 'status', result.status, 'created_at', result.created_at, 'updated_at', result.updated_at), 'pin', p_pin, 'qr_token', p_qr_token);
exception when exclusion_violation then raise exception 'RESERVATION_CONFLICT';
end;
$$;

create or replace function public.lookup_reservation(p_reservation_code text, p_pin text)
returns table (id uuid, reservation_code text, customer_name text, parking_slot_id uuid, reservation_date date, start_time timestamptz, end_time timestamptz, status public.reservation_status, created_at timestamptz)
language sql security definer set search_path = public as $$
  select r.id, r.reservation_code, r.customer_name, r.parking_slot_id, r.reservation_date, r.start_time, r.end_time, r.status, r.created_at
  from reservations r where r.reservation_code = p_reservation_code and r.pin_hash = encode(extensions.digest(convert_to(p_pin, 'UTF8'), 'sha256'), 'hex') and r.status not in ('CANCELLED', 'EXPIRED');
$$;

create or replace function public.cancel_reservation(p_reservation_code text, p_pin text) returns void language plpgsql security definer set search_path = public as $$
begin
  update reservations set status = 'CANCELLED' where reservation_code = p_reservation_code and pin_hash = encode(extensions.digest(convert_to(p_pin, 'UTF8'), 'sha256'), 'hex') and status in ('PENDING', 'CONFIRMED');
  update parking_slots s set reservation_status = 'NONE', last_updated = now() where s.id = (select parking_slot_id from reservations where reservation_code = p_reservation_code) and not exists (select 1 from reservations r where r.parking_slot_id = s.id and r.status in ('PENDING', 'CONFIRMED', 'CHECKED_IN'));
end;
$$;

alter table public.parking_slots enable row level security;
alter table public.reservations enable row level security;
alter table public.pid_config enable row level security;
alter table public.pid_experiments enable row level security;
alter table public.telemetry enable row level security;
alter table public.hardware_commands enable row level security;
alter table public.system_logs enable row level security;

create policy "public can view slot availability" on public.parking_slots for select using (true);
create policy "admins can manage slots" on public.parking_slots for all using (public.is_admin()) with check (public.is_admin());
create policy "admins can view reservations" on public.reservations for select using (public.is_admin());
create policy "admins can manage reservations" on public.reservations for update using (public.is_admin()) with check (public.is_admin());
create policy "admins can manage pid config" on public.pid_config for all using (public.is_admin()) with check (public.is_admin());
create policy "admins can manage experiments" on public.pid_experiments for all using (public.is_admin()) with check (public.is_admin());
create policy "admins can view telemetry" on public.telemetry for select using (public.is_admin());
create policy "admins can manage commands" on public.hardware_commands for all using (public.is_admin()) with check (public.is_admin());
create policy "admins can view logs" on public.system_logs for select using (public.is_admin());

alter publication supabase_realtime add table public.parking_slots;
alter publication supabase_realtime add table public.reservations;
alter publication supabase_realtime add table public.telemetry;
alter publication supabase_realtime add table public.pid_config;
