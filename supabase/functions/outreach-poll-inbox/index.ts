// Runs every 15 min. Reads message HEADERS only (sender, subject, time, conversation) from Inbox and Junk.
// Anything not from a prospect or a bounce is ignored and nothing about it is stored.
import { delta, InboxItem, MAILBOX } from "../_shared/graph.ts";
import { audit, authorized, FREE_MAIL, json, sql, tripStop } from "../_shared/util.ts";

const BOUNCE_FROM = /^(postmaster|mailer-daemon|microsoftexchange[0-9a-f]*)@/i;
const BOUNCE_SUBJ = /^(undeliverable|delivery has failed|delivery status notification|mail delivery failed|returned mail)/i;
const AUTO_SUBJ = /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|auto:|away:)/i;

Deno.serve(async (req) => {
  if (!authorized(req, "CRON_SECRET")) return json({ error: "unauthorized" }, 401);
  const handled: unknown[] = [];

  for (const folder of ["Inbox", "JunkEmail"] as const) {
    const key = `delta:${folder}`;
    const [st] = await sql`select value from sync_state where key = ${key}`;
    const [{ since }] = await sql`select coalesce(min(sent_at), now()) - interval '1 day' as since from messages where status = 'sent'`;
    const { items, deltaLink } = await delta(folder, st?.value ?? null, new Date(since).toISOString());
    for (const it of items) {
      if (it["@removed"]) continue;
      const r = await handle(it);
      if (r) handled.push(r);
    }
    await sql`insert into sync_state (key, value) values (${key}, ${deltaLink})
              on conflict (key) do update set value = excluded.value, updated_at = now()`;
  }

  // Bounce safety trip
  const [{ n, limit }] = await sql`
    select count(*)::int as n, (select bounce_trip_per_day from settings) as limit
      from inbound_events where kind = 'bounce'
       and (received_at at time zone (select owner_tz from settings))::date = owner_today()`;
  if (n >= limit) await tripStop(`${n} bounces today`);

  return json({ handled });
});

async function handle(it: InboxItem) {
  const from = it.from?.emailAddress?.address?.toLowerCase() ?? "";
  const subject = it.subject ?? "";
  if (!from || from === MAILBOX.toLowerCase()) return null; // our own dry-run copies

  const [dup] = await sql`select 1 from inbound_events where graph_message_id = ${it.id}`;
  if (dup) return null;

  const isBounce = BOUNCE_FROM.test(from) || BOUNCE_SUBJ.test(subject);
  let prospect: { id: string; email: string; stage: string } | undefined;

  // 1) same conversation as one of our sent messages (works for replies and most bounces)
  if (it.conversationId) {
    [prospect] = await sql`select p.id, p.email, p.stage from messages m join prospects p on p.id = m.prospect_id
                            where m.conversation_id = ${it.conversationId} limit 1`;
  }
  // 2) sender address, then sender's business domain (a colleague answering)
  if (!prospect && !isBounce) {
    [prospect] = await sql`select id, email, stage from prospects where lower(email) = ${from}
                           and stage not in ('new','approved','rejected','expired') limit 1`;
    const dom = from.split("@")[1];
    if (!prospect && dom && !FREE_MAIL.has(dom)) {
      [prospect] = await sql`select id, email, stage from prospects where lower(domain) = ${dom}
                             and stage not in ('new','approved','rejected','expired') limit 1`;
    }
  }
  // 3) bounce whose subject quotes ours
  if (!prospect && isBounce) {
    const quoted = subject.replace(BOUNCE_SUBJ, "").replace(/^[:\s]+/, "").trim();
    if (quoted) {
      [prospect] = await sql`select p.id, p.email, p.stage from messages m join prospects p on p.id = m.prospect_id
                              where m.status = 'sent' and m.dry_run = false and position(m.subject in ${quoted}) > 0
                              order by m.sent_at desc limit 1`;
    }
  }
  if (!prospect) return null; // not outreach-related: ignored, nothing stored

  const kind = isBounce ? "bounce" : AUTO_SUBJ.test(subject) ? "auto_reply" : "reply";
  await sql`insert into inbound_events (graph_message_id, prospect_id, kind, from_address, subject, conversation_id, received_at, tag)
            values (${it.id}, ${prospect.id}, ${kind}, ${from}, ${subject.slice(0, 300)}, ${it.conversationId},
                    ${it.receivedDateTime}, ${kind === "auto_reply" ? "auto_reply" : null})`;

  if (kind === "bounce") {
    await sql`update messages set status = 'cancelled' where prospect_id = ${prospect.id} and status in ('draft','approved')`;
    await sql`update prospects set stage = 'bounced', updated_at = now() where id = ${prospect.id}`;
    await sql`insert into suppressions (kind, value, reason) values ('email', ${prospect.email}, 'bounce') on conflict do nothing`;
  } else if (kind === "auto_reply") {
    await sql`update messages set not_before = greatest(coalesce(not_before, current_date), current_date + 7)
               where prospect_id = ${prospect.id} and step > 0 and status in ('draft','approved')`;
  } else {
    // Any human reply stops all follow-ups. Christina classifies it (positive / not now / opt-out) on the dashboard.
    await sql`update messages set status = 'cancelled' where prospect_id = ${prospect.id} and status in ('draft','approved')`;
    await sql`update prospects set stage = 'replied', updated_at = now()
               where id = ${prospect.id} and stage in ('contacted','approved','new')`;
  }
  await audit("system", `inbound_${kind}`, { prospect_id: prospect.id });
  return { prospect_id: prospect.id, kind };
}
