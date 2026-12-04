-- Schedules. Run AFTER the Edge Functions are deployed and these two Vault secrets exist
-- (Christina creates them in the dashboard SQL editor; values never go in git):
--   select vault.create_secret('<CRON_SECRET value>', 'outreach_cron_secret');
--   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1', 'outreach_functions_url');
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create or replace function outreach.call_fn(p_name text) returns bigint
language sql security definer set search_path = public, extensions as $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'outreach_functions_url') || '/' || p_name,
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
                 (select decrypted_secret from vault.decrypted_secrets where name = 'outreach_cron_secret'),
                 'Content-Type', 'application/json'),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000)
$$;
revoke all on function outreach.call_fn(text) from public;

-- Idempotent: remove old copies before scheduling.
select cron.unschedule(jobname) from cron.job where jobname like 'outreach-%';
select cron.schedule('outreach-send-due',   '*/15 * * * *',        $$select outreach.call_fn('outreach-send-due')$$);
select cron.schedule('outreach-poll-inbox', '7,22,37,52 * * * *',  $$select outreach.call_fn('outreach-poll-inbox')$$);
-- 7 AM and 6 PM America/New_York across DST; the function checks the local hour and sends once per day.
select cron.schedule('outreach-daily',      '0 11,12,22,23 * * *', $$select outreach.call_fn('outreach-daily')$$);
