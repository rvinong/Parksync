-- The "public can view slot availability" RLS policy never took effect because the API roles had no
-- table privilege (PostgREST returned 42501). Slot rows hold no personal data; RLS still governs access.
grant select on public.parking_slots to anon, authenticated;
