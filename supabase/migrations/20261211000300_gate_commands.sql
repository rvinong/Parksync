-- PARKSYNC barrier: operator gate commands gain STOP (emergency stop), and gate commands expire after 20 seconds so a
-- delayed OPEN can never move the arm long after the operator pressed it. Replaces queue_hardware_command only;
-- every other validation is copied unchanged from 20261204000200. No table, column, policy or row changes.
-- Gate state is stored by the hardware-gateway in device_status.details (existing column); no schema change needed.

create or replace function public.queue_hardware_command(p_command_type text, p_payload jsonb) returns public.hardware_commands
language plpgsql security definer set search_path = public as $$
declare c public.hardware_commands; zones jsonb; i int; prev numeric := -1000;
begin
  perform require_admin();
  case p_command_type
    when 'SET_MODE' then
      if p_payload->>'mode' is null or p_payload->>'mode' not in ('AUTO', 'PID', 'MANUAL') then raise exception 'INVALID_PAYLOAD: mode'; end if;
    when 'SET_RPM' then
      if jsonb_typeof(p_payload->'target_rpm') <> 'number' or (p_payload->>'target_rpm')::numeric not between 500 and 18000 then raise exception 'INVALID_PAYLOAD: target_rpm'; end if;
    when 'SET_PWM' then
      if jsonb_typeof(p_payload->'pwm') <> 'number' or (p_payload->>'pwm')::numeric not between 0 and 255 then raise exception 'INVALID_PAYLOAD: pwm'; end if;
    when 'SET_GAINS' then
      if jsonb_typeof(p_payload->'kp') <> 'number' or jsonb_typeof(p_payload->'ki') <> 'number' or jsonb_typeof(p_payload->'kd') <> 'number'
        or (p_payload->>'kp')::numeric not between 0 and 100 or (p_payload->>'ki')::numeric not between 0 and 100 or (p_payload->>'kd')::numeric not between 0 and 100 then raise exception 'INVALID_PAYLOAD: gains'; end if;
    when 'SET_FAN' then
      if jsonb_typeof(p_payload->'enabled') <> 'boolean' then raise exception 'INVALID_PAYLOAD: enabled'; end if;
    when 'GATE' then
      if p_payload->>'action' is null or p_payload->>'action' not in ('OPEN', 'CLOSE', 'STOP', 'LOCK', 'UNLOCK') then raise exception 'INVALID_PAYLOAD: action'; end if;
    when 'SET_CONFIG' then
      if p_payload->>'mode' not in ('AUTO', 'PID', 'MANUAL')
        or (p_payload->>'target_rpm')::numeric not between 500 and 18000 or (p_payload->>'pwm')::numeric not between 0 and 255
        or (p_payload->>'kp')::numeric not between 0 and 100 or (p_payload->>'ki')::numeric not between 0 and 100 or (p_payload->>'kd')::numeric not between 0 and 100 then
        raise exception 'INVALID_PAYLOAD: config';
      end if;
      zones := p_payload->'auto_thresholds';
      if zones is not null then
        if jsonb_typeof(zones) <> 'array' or jsonb_array_length(zones) < 1 or jsonb_array_length(zones) > 6 then raise exception 'INVALID_PAYLOAD: auto_thresholds'; end if;
        for i in 0 .. jsonb_array_length(zones) - 1 loop
          if (zones->i->>'max_celsius')::numeric <= prev or (zones->i->>'rpm')::numeric not between 500 and 18000 then raise exception 'INVALID_PAYLOAD: auto_thresholds[%]', i; end if;
          prev := (zones->i->>'max_celsius')::numeric;
        end loop;
      end if;
    else raise exception 'INVALID_COMMAND_TYPE';
  end case;
  insert into hardware_commands(command_type, payload, created_by, expires_at)
  values (p_command_type, p_payload, auth.uid(), now() + case when p_command_type = 'GATE' then interval '20 seconds' else interval '2 minutes' end)
  returning * into c;
  perform log_event('COMMAND_QUEUED', 'INFO', format('%s queued for hardware', p_command_type), jsonb_build_object('command_id', c.id, 'payload', p_payload));
  return c;
end;
$$;
