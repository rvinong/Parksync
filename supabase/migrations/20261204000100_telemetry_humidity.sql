-- DHT11 humidity alongside temperature. Additive and nullable: existing rows and older firmware keep working.
alter table public.telemetry add column if not exists humidity_percent numeric(5, 2) check (humidity_percent is null or humidity_percent between 0 and 100);
