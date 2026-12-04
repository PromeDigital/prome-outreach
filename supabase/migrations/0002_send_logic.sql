set search_path = outreach, extensions;

-- Send windows, caps and the atomic claim used by the send-due function.

create table if not exists us_holidays (day date primary key, name text not null);
insert into us_holidays values
  ('2026-12-25','Christmas Day'),
  ('2027-01-01','New Year''s Day'), ('2027-01-18','MLK Day'), ('2027-02-15','Presidents Day'),
  ('2027-05-31','Memorial Day'), ('2027-06-18','Juneteenth (observed)'), ('2027-07-05','Independence Day (observed)'),
  ('2027-09-06','Labor Day'), ('2027-10-11','Columbus Day'), ('2027-11-11','Veterans Day'),
  ('2027-11-25','Thanksgiving'), ('2027-12-24','Christmas (observed)'), ('2027-12-31','New Year''s Day (observed)')
on conflict do nothing;
alter table us_holidays enable row level security;
grant select on us_holidays to outreach_app;

-- Is the prospect's local time inside its industry window right now?
create or replace function in_send_window(p_industry text, p_tz text, p_at timestamptz default now())
returns boolean language plpgsql stable as $$
declare
  lt   timestamp := p_at at time zone p_tz;
  dow  int := extract(isodow from lt);   -- 1 = Mon
  tm   time := lt::time;
  dom  int := extract(day from lt);
begin
  if exists (select 1 from us_holidays where day = lt::date) then return false; end if;
  case p_industry
    when 'construction' then
      return dow between 2 and 4 and tm >= '06:30' and tm < '08:00';
    when 'property_management' then
      return dow between 2 and 4 and dom > 5 and tm >= '09:30' and tm < '11:30';
    when 'dental_medical' then
      return dow between 1 and 4 and ((tm >= '07:30' and tm < '08:30') or (tm >= '12:00' and tm < '13:00'));
    else
      return dow between 2 and 4 and tm >= '09:00' and tm < '11:00';
  end case;
end $$;

-- Weekdays (Mon-Fri, excluding holidays) strictly after d1 up to and including d2.
create or replace function business_days_between(d1 date, d2 date) returns int language sql stable as $$
  select count(*)::int from generate_series(d1 + 1, d2, interval '1 day') g(d)
   where extract(isodow from g.d) < 6
     and not exists (select 1 from us_holidays h where h.day = g.d::date)
$$;

create or replace function owner_today() returns date language sql stable as $$
  select (now() at time zone (select owner_tz from settings))::date
$$;

create or replace function sent_today(p_first boolean) returns int language sql stable as $$
  select count(*)::int from messages
   where status in ('sending','sent')
     and (case when p_first then step = 0 else step > 0 end)
     and coalesce(sent_at, claimed_at) is not null
     and (coalesce(sent_at, claimed_at) at time zone (select owner_tz from settings))::date = owner_today()
$$;

-- Atomically claim ONE message that may be sent right now, or return nothing.
-- Every safety rule is enforced here, inside the database, under a lock.
create or replace function claim_next_send()
returns table (message_id uuid, send_id uuid, step int, subject text, body text,
               to_email text, business_name text, contact_name text,
               reply_to_graph_id text, dry_run boolean, dry_run_address text)
language plpgsql as $$
declare
  s settings%rowtype;
  m record;
begin
  perform pg_advisory_xact_lock(424242);
  select * into s from settings;
  if not s.sending_enabled then return; end if;

  select msg.id, msg.send_id, msg.step, msg.subject, msg.body,
         p.email, p.business_name, p.contact_name,
         prev.graph_message_id as prev_graph_id
    into m
    from messages msg
    join prospects p on p.id = msg.prospect_id
    left join messages prev on prev.prospect_id = msg.prospect_id and prev.step = msg.step - 1
   where msg.status = 'approved'
     and msg.approved_hash = message_hash(msg.subject, msg.body)
     and (msg.not_before is null or msg.not_before <= owner_today())
     and not is_suppressed(p.email)
     and in_send_window(p.industry, p.timezone)
     and (
           -- first email: prospect untouched, under today's cap
           (msg.step = 0 and p.stage in ('new','approved')
              and sent_today(true) < s.daily_new_limit)
        or -- follow-up: previous step sent, no response, 4+ business days, under cap
           (msg.step > 0 and p.stage = 'contacted'
              and prev.status = 'sent' and prev.graph_message_id is not null
              and business_days_between((prev.sent_at at time zone p.timezone)::date,
                                        (now() at time zone p.timezone)::date) >= 4
              and not exists (select 1 from inbound_events e
                               where e.prospect_id = p.id and e.kind in ('reply','bounce'))
              and sent_today(false) < s.daily_followup_limit)
         )
   order by msg.step desc, p.score desc, msg.approved_at
   limit 1
   for update of msg skip locked;

  if not found then return; end if;

  update messages set status = 'sending', claimed_at = now() where id = m.id;
  insert into audit_log(actor, action, detail)
    values ('system', 'claimed', jsonb_build_object('message_id', m.id, 'step', m.step));

  message_id := m.id; send_id := m.send_id; step := m.step; subject := m.subject; body := m.body;
  to_email := m.email; business_name := m.business_name; contact_name := m.contact_name;
  reply_to_graph_id := m.prev_graph_id; dry_run := s.dry_run; dry_run_address := s.dry_run_address;
  return next;
end $$;

-- Record a successful send.
create or replace function mark_sent(p_message_id uuid, p_sent_to text, p_dry_run boolean,
                                     p_graph_id text, p_internet_id text, p_conversation_id text)
returns void language plpgsql as $$
begin
  update messages set status = 'sent', sent_at = now(), sent_to = p_sent_to, dry_run = p_dry_run,
         graph_message_id = p_graph_id, internet_message_id = p_internet_id,
         conversation_id = p_conversation_id, error = null
   where id = p_message_id and status = 'sending';
  if not p_dry_run then
    update prospects set stage = 'contacted', updated_at = now()
     where id = (select prospect_id from messages where id = p_message_id) and stage in ('new','approved');
  end if;
  insert into audit_log(actor, action, detail)
    values ('system', 'sent', jsonb_build_object('message_id', p_message_id, 'to', p_sent_to, 'dry_run', p_dry_run));
end $$;

-- A send failed in a way where we KNOW nothing went out (e.g. auth error before the call).
create or replace function mark_send_failed(p_message_id uuid, p_error text) returns void language plpgsql as $$
begin
  update messages set status = 'failed', error = p_error where id = p_message_id and status = 'sending';
  perform trip_stop('send error: ' || left(p_error, 200));
end $$;

-- Approved first emails that sat unsent for 10+ business days expire (research goes stale).
create or replace function expire_stale() returns int language plpgsql as $$
declare n int;
begin
  update messages msg set status = 'expired'
    from prospects p
   where p.id = msg.prospect_id and msg.status in ('draft','approved') and msg.step = 0
     and business_days_between((msg.created_at at time zone p.timezone)::date, owner_today()) >= 10;
  get diagnostics n = row_count;
  update messages f set status = 'expired'
   where f.step > 0 and f.status in ('draft','approved')
     and exists (select 1 from messages z where z.prospect_id = f.prospect_id and z.step = 0 and z.status = 'expired');
  update prospects p set stage = 'expired', updated_at = now()
   where p.stage in ('new','approved')
     and exists (select 1 from messages z where z.prospect_id = p.id and z.step = 0 and z.status = 'expired');
  return n;
end $$;

-- Pin search_path on every outreach function; only outreach_app may execute them.
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'outreach' loop
    execute format('alter function %s set search_path = outreach, extensions', f.sig);
    execute format('revoke all on function %s from public', f.sig);
    execute format('grant execute on function %s to outreach_app', f.sig);
  end loop;
end $$;

-- RLS stays ON for every outreach table; only outreach_app gets a policy (site roles get none).
do $$ declare t record; begin
  for t in select tablename from pg_tables where schemaname = 'outreach' loop
    execute format('drop policy if exists outreach_app_all on outreach.%I', t.tablename);
    execute format('create policy outreach_app_all on outreach.%I to outreach_app using (true) with check (true)', t.tablename);
  end loop;
end $$;
