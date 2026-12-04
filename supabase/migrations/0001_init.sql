-- Prome outreach: core schema
-- Lives in its own `outreach` schema inside an existing Supabase project, isolated from the site's data.
-- Only the dedicated role `outreach_app` (used by the Edge Functions) can read or write it.
-- anon/authenticated (the site's public API roles) get no access. The browser never talks to Postgres.

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists outreach;
set search_path = outreach, extensions;

-- ---------------------------------------------------------------------------
-- Settings (single row). Sending starts DISABLED and in DRY RUN.
-- ---------------------------------------------------------------------------
create table settings (
  id                    boolean primary key default true check (id),
  sending_enabled       boolean not null default false,   -- emergency stop: false = nothing sends
  stop_reason           text,
  dry_run               boolean not null default true,    -- true = every send goes to dry_run_address
  dry_run_address       text not null default 'christina@promedigital.com',
  daily_new_limit       int  not null default 5  check (daily_new_limit between 0 and 20),   -- hard ceiling 20 (main domain)
  daily_followup_limit  int  not null default 5  check (daily_followup_limit between 0 and 20),
  research_target       int  not null default 8  check (research_target between 0 and 20),
  bounce_trip_per_day   int  not null default 2,
  owner_tz              text not null default 'America/New_York',
  sender_address        text not null default 'christina@promedigital.com',
  sender_name           text not null default 'Christina Matthews',
  updated_at            timestamptz not null default now()
);
insert into settings default values;

-- Raising a limit is a request; it applies only after a fresh-login confirmation.
create table limit_change_requests (
  id            uuid primary key default gen_random_uuid(),
  field         text not null check (field in ('daily_new_limit','daily_followup_limit','research_target')),
  old_value     int  not null,
  new_value     int  not null,
  status        text not null default 'pending' check (status in ('pending','confirmed','cancelled')),
  requested_at  timestamptz not null default now(),
  confirmed_at  timestamptz
);

-- ---------------------------------------------------------------------------
-- Research runs (heartbeat + usage metrics per run)
-- ---------------------------------------------------------------------------
create table research_runs (
  id                   uuid primary key default gen_random_uuid(),
  started_at           timestamptz not null default now(),
  finished_at          timestamptz,
  status               text not null default 'running' check (status in ('running','finished','failed')),
  candidates_screened  int not null default 0,
  qualified            int not null default 0,
  searches             int not null default 0,
  pages_fetched        int not null default 0,
  model                text,
  notes                text
);

-- ---------------------------------------------------------------------------
-- Prospects
-- ---------------------------------------------------------------------------
create table prospects (
  id                  uuid primary key default gen_random_uuid(),
  run_id              uuid references research_runs(id),
  business_name       text not null,
  website             text not null,
  domain              text not null,
  contact_name        text,
  email               text not null,
  email_source_url    text not null,              -- page where the address is published
  industry            text not null check (industry in ('construction','property_management','dental_medical','other')),
  track               text not null check (track in ('website','software')),
  city                text,
  state               text not null,
  country             text not null default 'US' check (country = 'US'),
  timezone            text not null,              -- IANA, e.g. America/Chicago
  score               int  not null check (score between 0 and 10),
  audit_findings      jsonb not null,             -- [{finding, evidence_quote, source_url}]
  recommended_service text not null,
  est_setup_value     numeric(10,2),
  est_monthly_value   numeric(10,2),
  est_effort          text,
  stage               text not null default 'new' check (stage in
                        ('new','rejected','approved','contacted','replied','positive','meeting','proposal',
                         'won','lost','opted_out','bounced','expired')),
  reject_reason       text check (reject_reason in ('wrong_fit','weak_evidence','factual_error','bad_email','duplicate','other')),
  proposal_value      numeric(10,2),
  won_setup           numeric(10,2),
  won_mrr             numeric(10,2),
  won_at              timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index prospects_domain_uq on prospects (lower(domain));
create unique index prospects_email_uq  on prospects (lower(email));
create index prospects_stage_idx on prospects (stage);

-- ---------------------------------------------------------------------------
-- Messages: step 0 = first email, 1 and 2 = follow-ups (threaded replies)
-- ---------------------------------------------------------------------------
create table messages (
  id                   uuid primary key default gen_random_uuid(),
  prospect_id          uuid not null references prospects(id) on delete cascade,
  step                 int  not null check (step between 0 and 2),
  subject              text not null,
  body                 text not null,             -- footer (address, opt-out) is appended at send time only
  status               text not null default 'draft' check (status in
                         ('draft','approved','sending','sent','failed','cancelled','expired')),
  edited               boolean not null default false,
  approved_hash        text,
  approved_at          timestamptz,
  not_before           date,                      -- owner override for delivery day
  scheduled_for        timestamptz,               -- computed next slot (display only)
  send_id              uuid not null default gen_random_uuid(),
  claimed_at           timestamptz,
  graph_message_id     text,
  internet_message_id  text,
  conversation_id      text,
  sent_at              timestamptz,
  sent_to              text,                      -- actual recipient (dry-run address during dry run)
  dry_run              boolean,
  error                text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (prospect_id, step),
  unique (send_id)
);
create index messages_status_idx on messages (status);

create or replace function message_hash(p_subject text, p_body text)
returns text language sql immutable as $$
  select encode(extensions.digest(coalesce(p_subject,'') || E'\n\x1e\n' || coalesce(p_body,''), 'sha256'), 'hex')
$$;

-- Any edit to approved text returns it to draft. Approval itself must go through approve_message().
create or replace function messages_guard() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  if (new.subject is distinct from old.subject) or (new.body is distinct from old.body) then
    if old.status not in ('draft','approved') then
      raise exception 'message % is % and can no longer be edited', old.id, old.status;
    end if;
    new.edited := true;
    new.status := 'draft';
    new.approved_hash := null;
    new.approved_at := null;
  end if;
  if new.status = 'approved' and old.status <> 'approved'
     and (new.approved_hash is null or new.approved_hash <> message_hash(new.subject, new.body)) then
    raise exception 'approval requires a matching hash (use approve_message)';
  end if;
  return new;
end $$;
create trigger messages_guard before update on messages
  for each row execute function messages_guard();

create or replace function approve_message(p_id uuid) returns void language plpgsql as $$
begin
  update messages
     set status = 'approved',
         approved_hash = message_hash(subject, body),
         approved_at = now()
   where id = p_id and status = 'draft';
  if not found then raise exception 'message % is not a draft', p_id; end if;
  update prospects set stage = 'approved', updated_at = now()
   where id = (select prospect_id from messages where id = p_id) and stage = 'new';
end $$;

-- ---------------------------------------------------------------------------
-- Suppression list (permanent)
-- ---------------------------------------------------------------------------
create table suppressions (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('email','domain')),
  value       text not null,
  reason      text not null check (reason in ('opt_out','bounce','complaint','manual')),
  created_at  timestamptz not null default now()
);
create unique index suppressions_uq on suppressions (kind, lower(value));

create or replace function is_suppressed(p_email text) returns boolean language sql stable as $$
  select exists (select 1 from suppressions
                  where (kind = 'email'  and lower(value) = lower(p_email))
                     or (kind = 'domain' and lower(value) = lower(split_part(p_email, '@', 2))))
$$;

-- ---------------------------------------------------------------------------
-- Inbound events (headers only; bodies are never read or stored)
-- ---------------------------------------------------------------------------
create table inbound_events (
  id                uuid primary key default gen_random_uuid(),
  graph_message_id  text not null unique,
  prospect_id       uuid references prospects(id),
  kind              text not null check (kind in ('reply','auto_reply','bounce')),
  from_address      text,
  subject           text,
  conversation_id   text,
  received_at       timestamptz not null,
  tag               text check (tag in ('positive','not_now','opt_out','auto_reply')),
  tagged_at         timestamptz,
  created_at        timestamptz not null default now()
);

-- Poller state (Graph delta links)
create table sync_state (
  key    text primary key,
  value  text not null,
  updated_at timestamptz not null default now()
);

-- Weekly Claude usage % entered by the owner
create table usage_checkins (
  id          uuid primary key default gen_random_uuid(),
  weekly_pct  int not null check (weekly_pct between 0 and 100),
  note        text,
  created_at  timestamptz not null default now()
);

-- Audit log of everything that matters (sends, trips, limit changes, stops)
create table audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor       text not null,   -- 'system', 'owner', 'research'
  action      text not null,
  detail      jsonb
);

-- Trip the emergency stop (used by automatic safety checks).
create or replace function trip_stop(p_reason text) returns void language plpgsql as $$
begin
  update settings set sending_enabled = false, stop_reason = p_reason, updated_at = now();
  insert into audit_log(actor, action, detail) values ('system', 'stop_tripped', jsonb_build_object('reason', p_reason));
end $$;

-- ---------------------------------------------------------------------------
-- Lock everything down: RLS on, no policies => anon/authenticated get nothing.
-- ---------------------------------------------------------------------------
alter table settings              enable row level security;
alter table limit_change_requests enable row level security;
alter table research_runs         enable row level security;
alter table prospects             enable row level security;
alter table messages              enable row level security;
alter table suppressions          enable row level security;
alter table inbound_events        enable row level security;
alter table sync_state            enable row level security;
alter table usage_checkins        enable row level security;
alter table audit_log             enable row level security;

-- Dedicated least-privilege role. Its password is set by hand at setup (never in git).
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'outreach_app') then
    create role outreach_app login noinherit;
  end if;
end $$;
revoke all on schema outreach from public;
grant usage on schema outreach to outreach_app;
grant usage on schema extensions to outreach_app;
grant select, insert, update, delete on all tables in schema outreach to outreach_app;
grant usage on all sequences in schema outreach to outreach_app;
alter role outreach_app set search_path = outreach, extensions;
