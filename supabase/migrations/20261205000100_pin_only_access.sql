-- Entry is by six-digit PIN only. Replaces the three reservation functions that took a second credential.
-- No table, column or row is removed: reservations.qr_token_hash stays (unused, filled by its column default).
-- Apply this before deploying the matching website and gateway.

drop function if exists public.create_reservation(text, text, text, text, date, timestamptz, timestamptz, text, text);
create or replace function public.create_reservation(
  p_customer_name text, p_contact_number text, p_vehicle_plate text, p_parking_slot_code text,
  p_reservation_date date, p_start_time timestamptz, p_end_time timestamptz, p_pin text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare slot public.parking_slots; result public.reservations;
begin
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then raise exception 'INVALID_PIN'; end if;
  if p_start_time is null or p_end_time is null or p_end_time <= p_start_time or p_end_time - p_start_time > interval '24 hours' then raise exception 'INVALID_WINDOW'; end if;
  if p_start_time < now() - interval '15 minutes' then raise exception 'START_IN_PAST'; end if;
  select * into slot from parking_slots where slot_code = p_parking_slot_code for update;
  if not found or not slot.is_enabled or slot.occupancy_status <> 'AVAILABLE' or slot.reservation_status <> 'NONE' then raise exception 'PARKING_SLOT_UNAVAILABLE'; end if;
  if exists (select 1 from reservations where pin_hash = sha256_hex(p_pin) and status in ('PENDING', 'CONFIRMED', 'CHECKED_IN')) then raise exception 'PIN_COLLISION'; end if;
  insert into reservations(customer_name, contact_number, vehicle_plate, parking_slot_id, reservation_date, start_time, end_time, status, pin_hash, user_id)
  values (p_customer_name, p_contact_number, nullif(btrim(p_vehicle_plate), ''), slot.id, p_reservation_date, p_start_time, p_end_time, 'CONFIRMED', sha256_hex(p_pin), auth.uid())
  returning * into result;
  update parking_slots set reservation_status = 'RESERVED', last_updated = now() where id = slot.id;
  perform log_event('RESERVATION_CREATED', 'SUCCESS', format('Reservation %s created for slot %s', result.reservation_code, slot.slot_code), jsonb_build_object('reservation_id', result.id, 'reservation_code', result.reservation_code, 'slot_code', slot.slot_code));
  return jsonb_build_object(
    'reservation', jsonb_build_object('id', result.id, 'reservation_code', result.reservation_code, 'customer_name', result.customer_name, 'contact_number', result.contact_number, 'vehicle_plate', result.vehicle_plate, 'slot_code', slot.slot_code, 'reservation_date', result.reservation_date, 'start_time', result.start_time, 'end_time', result.end_time, 'status', result.status, 'user_id', result.user_id, 'created_at', result.created_at),
    'pin', p_pin);
exception when exclusion_violation then raise exception 'RESERVATION_CONFLICT';
end;
$$;
revoke execute on function public.create_reservation(text, text, text, text, date, timestamptz, timestamptz, text) from public;
grant execute on function public.create_reservation(text, text, text, text, date, timestamptz, timestamptz, text) to anon, authenticated;

drop function if exists public.reissue_reservation_access(uuid, text, text);
create or replace function public.reissue_reservation_access(p_reservation_id uuid, p_pin text) returns boolean language plpgsql security definer set search_path = public as $$
declare r public.reservations;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then raise exception 'INVALID_PIN'; end if;
  if exists (select 1 from reservations where pin_hash = sha256_hex(p_pin) and status in ('PENDING', 'CONFIRMED', 'CHECKED_IN') and id <> p_reservation_id) then raise exception 'PIN_COLLISION'; end if;
  update reservations set pin_hash = sha256_hex(p_pin)
  where id = p_reservation_id and user_id = auth.uid() and status in ('PENDING', 'CONFIRMED')
  returning * into r;
  if not found then return false; end if;
  perform log_event('ACCESS_CODES_REISSUED', 'INFO', format('Entry PIN reissued for %s', r.reservation_code), jsonb_build_object('reservation_id', r.id));
  return true;
end;
$$;
revoke execute on function public.reissue_reservation_access(uuid, text) from public;
grant execute on function public.reissue_reservation_access(uuid, text) to authenticated;

drop function if exists public.verify_reservation_access(text, text);
create or replace function public.verify_reservation_access(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.reservations; s public.parking_slots;
begin
  if p_pin is null then return jsonb_build_object('granted', false, 'reason', 'NO_CREDENTIAL'); end if;
  select * into r from reservations
  where pin_hash = sha256_hex(p_pin)
    and status = 'CONFIRMED' and now() between start_time - interval '15 minutes' and end_time
  order by start_time limit 1 for update;
  if not found then
    insert into system_logs(event_type, severity, description, metadata) values ('ACCESS_DENIED', 'WARNING', 'PIN rejected at entrance', jsonb_build_object('method', 'PIN'));
    return jsonb_build_object('granted', false, 'reason', 'NO_VALID_RESERVATION');
  end if;
  update reservations set status = 'CHECKED_IN', checked_in_at = now() where id = r.id;
  select * into s from parking_slots where id = r.parking_slot_id;
  insert into system_logs(event_type, severity, description, metadata) values ('PIN_VERIFIED', 'SUCCESS',
    format('PIN verified at entrance · %s · slot %s', r.reservation_code, s.slot_code), jsonb_build_object('reservation_id', r.id, 'reservation_code', r.reservation_code, 'slot_code', s.slot_code, 'method', 'PIN'));
  return jsonb_build_object('granted', true, 'reservation_code', r.reservation_code, 'slot_code', s.slot_code);
end;
$$;
revoke execute on function public.verify_reservation_access(text) from public, anon, authenticated;
grant execute on function public.verify_reservation_access(text) to service_role;
