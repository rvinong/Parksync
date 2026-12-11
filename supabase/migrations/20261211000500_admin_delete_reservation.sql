-- PARKSYNC: operators can permanently delete a reservation. Adds one admin-only function; changes no table, column,
-- policy or row by itself. Deleting an active booking frees its bay and its PIN stops working. The audit log keeps a
-- record (reservation code, slot, status and who deleted it).

create or replace function public.admin_delete_reservation(p_reservation_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare r public.reservations;
begin
  perform require_admin();
  delete from reservations where id = p_reservation_id returning * into r;
  if not found then return false; end if;
  perform release_slot_if_free(r.parking_slot_id);
  perform log_event('RESERVATION_DELETED', 'WARNING', format('Operator deleted reservation %s (%s)', r.reservation_code, r.status),
    jsonb_build_object('reservation_id', r.id, 'reservation_code', r.reservation_code, 'status', r.status));
  return true;
end;
$$;
revoke execute on function public.admin_delete_reservation(uuid) from public, anon;
grant execute on function public.admin_delete_reservation(uuid) to authenticated;
