-- The hardware-gateway Edge Function uses the service role. This project does not grant table privileges to the API
-- roles automatically (the same reason 20261203000100 had to grant SELECT on parking_slots to anon), so the gateway's
-- writes to device_status, telemetry, hardware_commands, system_logs and parking_slots were refused.
-- Grants to service_role only: it is a server-side role (never in the browser) and already bypasses RLS.
-- No table, column, row or policy changes. Re-runnable.

grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

-- Tables and sequences created later by the same owner get the same privileges.
alter default privileges in schema public grant select, insert, update, delete on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to service_role;
