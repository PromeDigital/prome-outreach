// API for the approval dashboard. Called ONLY by the Cloudflare Pages Functions proxy, which sits behind
// Cloudflare Access (PIN login for christina@promedigital.com) and forwards:
//   Authorization: Bearer DASHBOARD_TOKEN   and   X-Auth-Age: seconds since the Access login.
// Risky actions (turning sending ON, leaving dry run, raising a limit) require a login under 10 minutes old.
import { audit, authorized, json, sql } from "../_shared/util.ts";

const FRESH_SECONDS = 600;
const STAGES = ["replied", "positive", "meeting", "proposal", "won", "lost"];
const REASONS = ["wrong_fit", "weak_evidence", "factual_error", "bad_email", "duplicate", "other"];
const TAGS = ["positive", "not_now", "opt_out", "auto_reply"];
const LIMIT_FIELDS = ["daily_new_limit", "daily_followup_limit", "research_target"] as const;

Deno.serve(async (req) => {
  if (!authorized(req, "DASHBOARD_TOKEN")) return json({ error: "unauthorized" }, 401);
  const authAge = Number(req.headers.get("x-auth-age") ?? "999999");
  const fresh = authAge <= FRESH_SECONDS;
  const url = new URL(req.url);
  const op = url.searchParams.get("op") ?? "";

  try {
    if (req.method === "GET") return json(await read(op, url));
    // deno-lint-ignore no-explicit-any
    const b: any = await req.json();
    return json(await write(op, b, fresh));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return json({ error: msg }, msg.startsWith("fresh") ? 403 : 400);
  }
});

async function read(op: string, url: URL) {
  switch (op) {
    case "today": {
      const [s] = await sql`select sending_enabled, stop_reason, dry_run, daily_new_limit, daily_followup_limit,
                                   research_target, owner_tz from settings`;
      const [c] = await sql`select sent_today(true) as new_sent, sent_today(false) as followups_sent,
        (select count(*) from prospects where stage = 'new') ::int as to_review,
        (select count(*) from inbound_events where kind = 'reply' and tag is null)::int as replies_untagged,
        (select count(*) from inbound_events where kind = 'bounce' and received_at > now() - interval '1 day')::int as bounces_24h,
        (select coalesce(sum(won_mrr),0) from prospects where stage = 'won') as mrr`;
      const [run] = await sql`select started_at, finished_at, status, qualified, candidates_screened from research_runs
                               order by started_at desc limit 1`;
      const sends = await sql`select m.id, m.step, m.status, m.sent_at, m.dry_run, p.business_name,
                                     next_send_slot(p.industry, p.timezone) as next_slot
                                from messages m join prospects p on p.id = m.prospect_id
                               where (m.status = 'approved' and m.step = 0) or (m.status = 'sent' and m.sent_at > now() - interval '1 day')
                               order by coalesce(m.sent_at, now()) desc limit 30`;
      const pending = await sql`select id, field, old_value, new_value, requested_at from limit_change_requests where status = 'pending'`;
      return { settings: s, counts: c, last_run: run ?? null, sends, pending_limits: pending, goal_mrr: 450 };
    }
    case "queue": {
      // Only as many cards as today's open send slots + 2, best score first. The rest is a ranked backlog.
      const [{ slots, backlog }] = await sql`select greatest(daily_new_limit - sent_today(true)
          - (select count(*) from messages where status = 'approved' and step = 0)::int, 0) + 2 as slots,
          (select count(*) from prospects where stage = 'new')::int as backlog from settings`;
      const limit = url.searchParams.get("all") === "1" ? 100 : slots;
      const rows = await sql`
        select p.id, p.business_name, p.website, p.contact_name, p.email, p.email_source_url, p.industry, p.track,
               p.city, p.state, p.timezone, p.score, p.audit_findings, p.recommended_service, p.est_setup_value,
               p.est_monthly_value, p.est_effort, p.verification, p.created_at,
               next_send_slot(p.industry, p.timezone) as next_slot,
               (select jsonb_agg(jsonb_build_object('id', m.id, 'step', m.step, 'subject', m.subject, 'body', m.body,
                        'status', m.status, 'edited', m.edited, 'not_before', m.not_before) order by m.step)
                  from messages m where m.prospect_id = p.id) as messages
          from prospects p where p.stage = 'new'
         order by p.score desc, p.created_at limit ${limit}`;
      return { cards: rows, backlog, shown: rows.length };
    }
    case "scheduled":
      return await sql`select m.id, m.step, m.subject, m.status, m.not_before, m.approved_at, p.id as prospect_id,
                              p.business_name, p.industry, p.timezone, next_send_slot(p.industry, p.timezone) as next_slot
                         from messages m join prospects p on p.id = m.prospect_id
                        where m.status in ('approved','sending') order by m.step, m.approved_at`;
    case "replies":
      return await sql`select e.id, e.kind, e.from_address, e.subject, e.received_at, e.tag, e.graph_message_id,
                              p.id as prospect_id, p.business_name, p.stage, p.proposal_value, p.won_setup, p.won_mrr
                         from inbound_events e join prospects p on p.id = e.prospect_id
                        order by e.received_at desc limit 100`;
    case "analytics": {
      const since = url.searchParams.get("since") ?? new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
      const [{ f }] = await sql`select funnel(${since}::date) as f`;
      return f;
    }
    default:
      throw new Error("unknown op");
  }
}

// deno-lint-ignore no-explicit-any
async function write(op: string, b: any, fresh: boolean) {
  const needFresh = () => { if (!fresh) throw new Error("fresh login required (sign in again)"); };
  switch (op) {
    case "stop":
      await sql`update settings set sending_enabled = false, stop_reason = 'stopped from dashboard', updated_at = now()`;
      await audit("owner", "emergency_stop");
      return { ok: true };
    case "start":
      needFresh();
      await sql`update settings set sending_enabled = true, stop_reason = null, updated_at = now()`;
      await audit("owner", "sending_started");
      return { ok: true };
    case "dry_run": {
      if (b.enabled === false) needFresh();
      await sql`update settings set dry_run = ${b.enabled !== false}, updated_at = now()`;
      await audit("owner", "dry_run", { enabled: b.enabled !== false });
      return { ok: true };
    }
    case "approve": {
      const ids: string[] = Array.isArray(b.prospect_ids) ? b.prospect_ids : [b.prospect_id];
      let n = 0;
      for (const id of ids) n += (await sql`select approve_prospect(${id}) as n`)[0].n;
      return { ok: true, messages_approved: n };
    }
    case "reject":
      if (!REASONS.includes(b.reason)) throw new Error("bad reason");
      await sql`select reject_prospect(${b.prospect_id}, ${b.reason})`;
      return { ok: true };
    case "edit":
      // Trigger resets an approved message to draft if its text changes.
      await sql`update messages set subject = ${String(b.subject).slice(0, 90)}, body = ${String(b.body).slice(0, 1400)}
                 where id = ${b.message_id}`;
      return { ok: true };
    case "set_day":
      await sql`update messages set not_before = ${b.date ?? null} where prospect_id = ${b.prospect_id} and step = 0`;
      return { ok: true };
    case "unschedule":
      await sql`update messages set status = 'draft', approved_hash = null, approved_at = null
                 where prospect_id = ${b.prospect_id} and status = 'approved'`;
      await sql`update prospects set stage = 'new' where id = ${b.prospect_id} and stage = 'approved'`;
      return { ok: true };
    case "tag":
      if (!TAGS.includes(b.tag)) throw new Error("bad tag");
      await sql`select tag_reply(${b.event_id}, ${b.tag})`;
      return { ok: true };
    case "stage": {
      if (!STAGES.includes(b.stage)) throw new Error("bad stage");
      await sql`update prospects set stage = ${b.stage},
                  proposal_value = coalesce(${b.proposal_value ?? null}, proposal_value),
                  won_setup = coalesce(${b.won_setup ?? null}, won_setup),
                  won_mrr = coalesce(${b.won_mrr ?? null}, won_mrr),
                  won_at = case when ${b.stage} = 'won' then now() else won_at end, updated_at = now()
                 where id = ${b.prospect_id}`;
      await audit("owner", "stage", { prospect_id: b.prospect_id, stage: b.stage });
      return { ok: true };
    }
    case "usage":
      await sql`insert into usage_checkins (weekly_pct, note) values (${Math.round(b.weekly_pct)}, ${b.note ?? null})`;
      return { ok: true };
    case "limit": {
      const field = b.field as typeof LIMIT_FIELDS[number];
      if (!LIMIT_FIELDS.includes(field)) throw new Error("bad field");
      const value = Math.floor(Number(b.value));
      if (!(value >= 0 && value <= 20)) throw new Error("limit must be 0-20 (hard ceiling)");
      const [s] = await sql`select ${sql(field)} as v from settings`;
      if (value <= s.v) {
        await sql`update settings set ${sql(field)} = ${value}, updated_at = now()`;
        await audit("owner", "limit_lowered", { field, from: s.v, to: value });
        return { ok: true, applied: true };
      }
      const [r] = await sql`insert into limit_change_requests (field, old_value, new_value) values (${field}, ${s.v}, ${value}) returning id`;
      return { ok: true, applied: false, pending_id: r.id, note: "confirm with a fresh login to apply" };
    }
    case "limit_confirm": {
      needFresh();
      const [r] = await sql`update limit_change_requests set status = 'confirmed', confirmed_at = now()
                             where id = ${b.id} and status = 'pending' returning field, new_value`;
      if (!r) throw new Error("no pending request");
      await sql`update settings set ${sql(r.field)} = ${r.new_value}, updated_at = now()`;
      await audit("owner", "limit_raised", { field: r.field, to: r.new_value });
      return { ok: true };
    }
    case "limit_cancel":
      await sql`update limit_change_requests set status = 'cancelled' where id = ${b.id} and status = 'pending'`;
      return { ok: true };
    default:
      throw new Error("unknown op");
  }
}
