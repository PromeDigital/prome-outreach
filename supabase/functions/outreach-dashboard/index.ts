// API for the approval UI. Two callers are accepted:
//  1. PromeOS (promedig.promedigital.com): the signed-in user's Supabase session token. Only OWNER_EMAIL passes.
//     Freshness = time since the last real sign-in (JWT `amr` timestamp, which survives token refreshes).
//  2. The standalone Cloudflare dashboard proxy: Bearer DASHBOARD_TOKEN + X-Auth-Age (optional fallback).
// Risky actions (turning sending ON, leaving dry run, raising a limit, sending an email now) need a sign-in
// under 10 minutes old.
import { type Claimed, deliver } from "../_shared/send.ts";
import { audit, authorized, freshSql, json, retryOnConnect, sql } from "../_shared/util.ts";

const FRESH_SECONDS = 600;
const STAGES = ["replied", "positive", "meeting", "proposal", "won", "lost"];
const REASONS = ["wrong_fit", "weak_evidence", "factual_error", "bad_email", "duplicate", "other"];
const TAGS = ["positive", "not_now", "opt_out", "auto_reply"];
const LIMIT_FIELDS = ["daily_new_limit", "daily_followup_limit", "research_target"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER = (Deno.env.get("OWNER_EMAIL") ?? "").toLowerCase();
const ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "https://promedig.promedigital.com").split(",").map((s) => s.trim());

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  return ORIGINS.includes(o)
    ? { "Access-Control-Allow-Origin": o, "Vary": "Origin", "Access-Control-Allow-Headers": "authorization, apikey, content-type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "600" }
    : {};
}

/** Returns seconds since the owner's last real sign-in, or null if the caller isn't the owner. */
async function ownerAuthAge(req: Request): Promise<number | null> {
  if (authorized(req, "DASHBOARD_TOKEN")) return Number(req.headers.get("x-auth-age") ?? "999999");
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!OWNER || token.split(".").length !== 3) return null;
  // Supabase Auth validates the token (signature, expiry, revocation) and returns the user.
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? "" },
  });
  if (!r.ok) return null;
  const user = await r.json();
  if ((user.email ?? "").toLowerCase() !== OWNER || !user.email_confirmed_at) return null;
  const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const claims = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")));
  const signedInAt = Math.max(0, ...((claims.amr ?? []) as { timestamp?: number }[]).map((a) => a.timestamp ?? 0));
  return signedInAt ? Math.floor(Date.now() / 1000) - signedInAt : 999999;
}

Deno.serve(async (req) => {
  const h = cors(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  const withCors = (res: Response) => { for (const [k, v] of Object.entries(h)) res.headers.set(k, v); return res; };
  const age = await ownerAuthAge(req);
  if (age === null) return withCors(json({ error: "unauthorized" }, 401));
  const fresh = age <= FRESH_SECONDS;
  const url = new URL(req.url);
  const op = url.searchParams.get("op") ?? "";
  freshSql();

  try {
    if (req.method === "GET") return withCors(json(await retryOnConnect(() => read(op, url))));
    // deno-lint-ignore no-explicit-any
    const b: any = await req.json();
    return withCors(json(await write(op, b, fresh)));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return withCors(json({ error: msg }, msg.startsWith("fresh") ? 403 : 400));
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
      // Inlined as a checked integer, not a $1 parameter: with prepare:false every parameterized query
      // first does a describe round trip (Parse/Describe/Flush), and through the transaction pooler that
      // round trip sometimes never answers. Seen live: the backend sat "active / ClientRead" on this query.
      const limit = Math.max(0, Math.min(100, Math.trunc(Number(url.searchParams.get("all") === "1" ? 100 : slots)) || 0));
      const rows = await sql`
        select p.id, p.business_name, p.website, p.contact_name, p.email, p.email_source_url, p.industry, p.track,
               p.city, p.state, p.timezone, p.score, p.audit_findings, p.recommended_service, p.est_setup_value,
               p.est_monthly_value, p.est_effort, p.verification, p.created_at,
               next_send_slot(p.industry, p.timezone) as next_slot,
               (select jsonb_agg(jsonb_build_object('id', m.id, 'step', m.step, 'subject', m.subject, 'body', m.body,
                        'status', m.status, 'edited', m.edited, 'not_before', m.not_before) order by m.step)
                  from messages m where m.prospect_id = p.id) as messages
          from prospects p where p.stage = 'new'
         order by p.score desc, p.created_at limit ${sql.unsafe(String(limit))}`;
      return { cards: rows, backlog, shown: rows.length };
    }
    case "scheduled":
      // Approved/sending emails, plus draft follow-ups of already-contacted prospects (they still need approval).
      return await sql`select m.id, m.step, m.subject, m.body, m.status, m.not_before, m.approved_at, p.id as prospect_id,
                              p.business_name, p.contact_name, p.email, p.city, p.state, p.industry, p.timezone,
                              p.website, p.email_source_url, p.audit_findings,
                              next_send_slot(p.industry, p.timezone) as next_slot
                         from messages m join prospects p on p.id = m.prospect_id
                        where m.status in ('approved','sending')
                           or (m.status = 'draft' and m.step > 0 and p.stage = 'contacted')
                        order by m.step, m.approved_at`;
    case "research":
      return await sql`select id, started_at, finished_at, status, candidates_screened, qualified, searches, pages_fetched,
                              model, notes from research_runs order by started_at desc limit 30`;
    case "sent":
      return await sql`select m.id, m.step, m.subject, m.body, m.sent_at, m.dry_run, m.click_tracked, m.clicked_at,
                              m.last_clicked_at, m.click_count, p.id as prospect_id, p.business_name,
                              p.contact_name, p.email, p.city, p.state, p.industry, p.stage,
                              p.website, p.email_source_url, p.audit_findings
                         from messages m join prospects p on p.id = m.prospect_id
                        where m.status = 'sent' order by m.sent_at desc limit 100`;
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
    case "send_now": {
      // Skip the wait for ONE approved, scheduled email. Eligibility is decided in Postgres by
      // claim_message_now(): approved + hash still matches + sending on + not suppressed + under today's cap
      // (+ follow-up thread rules). Only the timing rules are skipped. Then the scheduled sender's own send
      // path delivers it, so dry run, the footer, failure handling and mark_sent behave identically.
      needFresh();
      const id = String(b.message_id ?? "");
      if (!UUID.test(id)) throw new Error("bad message id");
      await audit("owner", "send_now", { message_id: id });
      const [m] = await sql`select * from claim_message_now(${id})`;
      if (!m) throw new Error("nothing was claimed, so nothing was sent");
      const r = await deliver(m as Claimed);
      if (!r.ok) throw new Error(`send failed: ${r.error}`);
      return { ok: true, sent: { message_id: r.message_id, to: r.to, step: r.step, dry_run: r.dry_run } };
    }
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
