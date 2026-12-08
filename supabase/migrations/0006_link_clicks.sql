set search_path = outreach, extensions;

-- Link-click counting (instead of open tracking, which needs HTML and a pixel and hurts deliverability).
--
-- How it works:
--  * Every message gets a short random click_token. It is NOT derived from the email, name or business.
--  * At send time, _shared/send.ts appends ?r=<token> to the one https://promedigital.com/prome-os-build
--    link in the plain-text email. Same domain, no redirect, no pixel, no HTML.
--  * The page's own JavaScript sends the token to the public outreach-click function, which calls
--    record_click(). Link scanners (Microsoft Safe Links etc.) fetch the page without running JavaScript,
--    so they never fire it.
--  * click_tracked records that the email really went out with a tagged link, so the click rate is
--    clicks / tracked sends and is not diluted by emails sent before this existed.
--
-- Apply through the SQL editor or execute_sql, NOT `supabase db push` (shared migration history).

-- 12 url-safe characters = 72 random bits.
create or replace function new_click_token() returns text language sql volatile as $$
  select translate(encode(extensions.gen_random_bytes(9), 'base64'), '+/', '-_')
$$;

-- A volatile default on ADD COLUMN fills every existing row with its own value (one table rewrite),
-- without firing the messages_guard trigger, so updated_at and approval state are untouched.
alter table messages
  add column if not exists click_token     text default new_click_token(),
  add column if not exists click_tracked   boolean not null default false,
  add column if not exists clicked_at      timestamptz,   -- first counted click
  add column if not exists last_clicked_at timestamptz,
  add column if not exists click_count     int not null default 0;
alter table messages alter column click_token set not null;
create unique index if not exists messages_click_token_uq on messages (click_token);

-- Called only by the outreach-click function. Returns true when a click was counted.
-- Ignored: unknown or malformed tokens, unsent messages, anything within 60 seconds of the send
-- (delivery-time scanners), and repeats within 30 minutes of the last counted click (reloads).
create or replace function record_click(p_token text) returns boolean language plpgsql as $$
declare n int;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{12}$' then return false; end if;
  update messages
     set click_count     = click_count + 1,
         clicked_at      = coalesce(clicked_at, now()),
         last_clicked_at = now()
   where click_token = p_token
     and status = 'sent'
     and sent_at < now() - interval '60 seconds'
     and (last_clicked_at is null or last_clicked_at < now() - interval '30 minutes');
  get diagnostics n = row_count;
  return n > 0;
end $$;

-- funnel(): same as 0003, plus 'click_tracked' (real first emails that carried a tagged link) and
-- 'clicked' (how many of those were clicked). Dry runs are excluded, like 'sent'.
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
    'click_tracked', (select count(*) from messages m join p on p.id = m.prospect_id
                       where m.step = 0 and m.status = 'sent' and not m.dry_run and m.click_tracked),
    'clicked',       (select count(*) from messages m join p on p.id = m.prospect_id
                       where m.step = 0 and m.status = 'sent' and not m.dry_run and m.click_tracked and m.clicked_at is not null),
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

-- Same lock-down as every other outreach function: pinned search_path, only outreach_app may execute.
do $$ declare f text; begin
  foreach f in array array['new_click_token()', 'record_click(text)', 'funnel(date)'] loop
    execute format('alter function %s set search_path = outreach, extensions', f);
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to outreach_app', f);
  end loop;
end $$;
