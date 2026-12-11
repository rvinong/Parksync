-- PARKSYNC Phase 1, step 2. Apply ONLY after the website that calls create_reservation without p_pin is live.
-- Removes the two signatures that accept a PIN chosen by the browser; create_reservation(8 args) is the one that
-- answered PIN_COLLISION and let anyone discover valid PINs. No table, column or row is changed.

drop function if exists public.create_reservation(text, text, text, text, date, timestamptz, timestamptz, text);
drop function if exists public.reissue_reservation_access(uuid, text);
