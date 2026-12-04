set search_path = outreach, extensions;

-- Automatic checks the ingest endpoint ran on each prospect (email found on page, quotes found on pages).
alter table prospects add column if not exists verification jsonb not null default '{}'::jsonb;

-- Next time (UTC) this prospect's window opens, looking up to 14 days ahead. Display only.
create or replace function next_send_slot(p_industry text, p_tz text, p_from timestamptz default now())
returns timestamptz language sql stable as $$
  select g from generate_series(date_trunc('minute', p_from), p_from + interval '14 days', interval '15 minutes') g
   where in_send_window(p_industry, p_tz, g) order by g limit 1
$$;

-- Approve every draft message of one prospect (first email + follow-ups) in one step.
create or replace function approve_prospect(p_prospect uuid) returns int language plpgsql as $$
declare r record; n int := 0;
begin
  for r in select id from messages where prospect_id = p_prospect and status = 'draft' order by step loop
    perform approve_message(r.id); n := n + 1;
  end loop;
  insert into audit_log(actor, action, detail) values ('owner', 'approved', jsonb_build_object('prospect_id', p_prospect, 'messages', n));
  return n;
end $$;

create or replace function reject_prospect(p_prospect uuid, p_reason text) returns void language plpgsql as $$
begin
  update messages set status = 'cancelled' where prospect_id = p_prospect and status in ('draft','approved');
  update prospects set stage = 'rejected', reject_reason = p_reason, updated_at = now() where id = p_prospect;
  insert into audit_log(actor, action, detail) values ('owner', 'rejected', jsonb_build_object('prospect_id', p_prospect, 'reason', p_reason));
end $$;

-- Owner classifies a reply. Opt-out suppresses permanently (CAN-SPAM).
create or replace function tag_reply(p_event uuid, p_tag text) returns void language plpgsql as $$
declare pid uuid; em text;
begin
  update inbound_events set tag = p_tag, tagged_at = now() where id = p_event returning prospect_id into pid;
  if pid is null then raise exception 'unknown event'; end if;
  select email into em from prospects where id = pid;
  update messages set status = 'cancelled' where prospect_id = pid and status in ('draft','approved');
  if p_tag = 'opt_out' then
    insert into suppressions(kind, value, reason) values ('email', em, 'opt_out') on conflict do nothing;
    update prospects set stage = 'opted_out', updated_at = now() where id = pid;
  elsif p_tag = 'positive' then
    update prospects set stage = 'positive', updated_at = now() where id = pid and stage in ('replied','contacted');
  end if;
  insert into audit_log(actor, action, detail) values ('owner', 'tagged_reply', jsonb_build_object('event', p_event, 'tag', p_tag));
end $$;

-- Funnel numbers for Analytics (since a given date).
create or replace function funnel(p_since date) returns jsonb language sql stable as $$
  with p as (select * from prospects where created_at >= p_since),
       r as (select * from research_runs where started_at >= p_since)
  select jsonb_build_object(
    'screened',      (select coalesce(sum(candidates_screened),0) from r),
    'qualified',     (select count(*) from p),
    'approved',      (select count(*) from p where stage not in ('new','rejected','expired')),
    'rejected',      (select count(*) from p where stage = 'rejected'),
    'edited',        (select count(distinct prospect_id) from messages m join p on p.id = m.prospect_id where m.edited),
    'sent',          (select count(*) from messages m join p on p.id = m.prospect_id where m.step = 0 and m.status = 'sent' and not m.dry_run),
    'bounced',       (select count(*) from p where stage = 'bounced'),
    'replied',       (select count(distinct e.prospect_id) from inbound_events e join p on p.id = e.prospect_id where e.kind = 'reply'),
    'positive',      (select count(*) from p where stage in ('positive','meeting','proposal','won')),
    'meetings',      (select count(*) from p where stage in ('meeting','proposal','won')),
    'proposals',     (select count(*) from p where stage in ('proposal','won')),
    'won',           (select count(*) from p where stage = 'won'),
    'revenue_setup', (select coalesce(sum(won_setup),0) from prospects where stage = 'won'),
    'mrr',           (select coalesce(sum(won_mrr),0) from prospects where stage = 'won'),
    'reject_reasons',(select coalesce(jsonb_object_agg(reject_reason, c), '{}'::jsonb)
                        from (select reject_reason, count(*) c from p where reject_reason is not null group by 1) x),
    'by_industry',   (select coalesce(jsonb_object_agg(industry, c), '{}'::jsonb)
                        from (select industry, jsonb_build_object('qualified', count(*),
                               'approved', count(*) filter (where stage not in ('new','rejected','expired')),
                               'positive', count(*) filter (where stage in ('positive','meeting','proposal','won'))) c
                                from p group by 1) y),
    'runs',          (select coalesce(jsonb_agg(jsonb_build_object('started', started_at, 'minutes',
                               round(extract(epoch from (coalesce(finished_at, now()) - started_at))/60),
                               'status', status, 'screened', candidates_screened, 'qualified', qualified,
                               'searches', searches) order by started_at desc), '[]'::jsonb) from r),
    'usage_checkins',(select coalesce(jsonb_agg(jsonb_build_object('at', created_at, 'pct', weekly_pct) order by created_at desc), '[]'::jsonb)
                        from usage_checkins where created_at >= p_since)
  )
$$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'outreach' loop
    execute format('alter function %s set search_path = outreach, extensions', f.sig);
    execute format('revoke all on function %s from public', f.sig);
    execute format('grant execute on function %s to outreach_app', f.sig);
  end loop;
end $$;
