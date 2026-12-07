set search_path = outreach, extensions;

-- "Send now instead": claim ONE specific approved message for an immediate send, skipping only the
-- timing rules (the prospect's send window, holidays, the owner's not_before day and the follow-up gap).
-- Every other rule claim_next_send() enforces still applies here, under the same lock, so this can never
-- send something the scheduled sender would refuse for any reason other than "not yet".
-- Raises a readable error instead of returning nothing, so the dashboard can say why it refused.
create or replace function claim_message_now(p_message_id uuid)
returns table (message_id uuid, send_id uuid, step int, subject text, body text,
               to_email text, business_name text, contact_name text,
               reply_to_graph_id text, dry_run boolean, dry_run_address text)
language plpgsql as $$
declare
  s settings%rowtype;
  m record;
begin
  -- Same lock as claim_next_send(): the cron sender and this never claim at the same time.
  perform pg_advisory_xact_lock(424242);
  select * into s from settings;
  if not s.sending_enabled then
    raise exception 'sending is stopped (%): turn it on in Settings first', coalesce(s.stop_reason, 'no reason given');
  end if;

  select msg.id, msg.send_id, msg.step, msg.subject, msg.body, msg.status, msg.approved_hash,
         p.id as prospect_id, p.email, p.business_name, p.contact_name, p.stage,
         prev.status as prev_status, prev.graph_message_id as prev_graph_id
    into m
    from messages msg
    join prospects p on p.id = msg.prospect_id
    left join messages prev on prev.prospect_id = msg.prospect_id and prev.step = msg.step - 1
   where msg.id = p_message_id
   for update of msg;

  if not found then raise exception 'message not found'; end if;
  if m.status <> 'approved' then
    raise exception 'this email is % now, not approved, so it was not sent', m.status;
  end if;
  if m.approved_hash is null or m.approved_hash <> message_hash(m.subject, m.body) then
    raise exception 'this email changed after it was approved; approve it again before sending';
  end if;
  if is_suppressed(m.email) then
    raise exception 'this address is on the do-not-contact list';
  end if;

  if m.step = 0 then
    if m.stage not in ('new','approved') then
      raise exception 'this business is already at stage %, so the first email was not sent', m.stage;
    end if;
    if sent_today(true) >= s.daily_new_limit then
      raise exception 'today''s limit of % first emails is already used', s.daily_new_limit;
    end if;
  else
    if m.stage <> 'contacted' or m.prev_status is distinct from 'sent' or m.prev_graph_id is null then
      raise exception 'the earlier email in this thread has not been sent yet';
    end if;
    if exists (select 1 from inbound_events e where e.prospect_id = m.prospect_id and e.kind in ('reply','bounce')) then
      raise exception 'this business already replied or bounced, so the follow-up was not sent';
    end if;
    if sent_today(false) >= s.daily_followup_limit then
      raise exception 'today''s limit of % follow-ups is already used', s.daily_followup_limit;
    end if;
  end if;

  update messages set status = 'sending', claimed_at = now() where id = m.id;
  insert into audit_log(actor, action, detail)
    values ('owner', 'claimed', jsonb_build_object('message_id', m.id, 'step', m.step, 'via', 'send_now'));

  message_id := m.id; send_id := m.send_id; step := m.step; subject := m.subject; body := m.body;
  to_email := m.email; business_name := m.business_name; contact_name := m.contact_name;
  reply_to_graph_id := m.prev_graph_id; dry_run := s.dry_run; dry_run_address := s.dry_run_address;
  return next;
end $$;

alter function claim_message_now(uuid) set search_path = outreach, extensions;
revoke all on function claim_message_now(uuid) from public;
grant execute on function claim_message_now(uuid) to outreach_app;
