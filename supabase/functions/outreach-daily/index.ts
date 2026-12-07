// Cron calls this at 11,12,22,23 UTC; it acts only when it is 7 AM or 6 PM in the owner's timezone
// (handles daylight saving) and only once per day per email. Emails go to Christina's own mailbox.
import { MAILBOX, sendMail } from "../_shared/graph.ts";
import { authorized, json, sql } from "../_shared/util.ts";

const DASH = Deno.env.get("DASHBOARD_URL") ?? "https://approve.promedigital.com";

Deno.serve(async (req) => {
  if (!authorized(req, "CRON_SECRET")) return json({ error: "unauthorized" }, 401);
  const [{ hour, today }] = await sql`select extract(hour from now() at time zone owner_tz)::int as hour,
                                             owner_today()::text as today from settings`;
  const kind = hour === 7 ? "morning" : hour === 18 ? "evening" : null;
  if (!kind) return json({ skipped: true, hour });
  const key = `daily:${kind}:${today}`;
  const [done] = await sql`select 1 from sync_state where key = ${key}`;
  if (done) return json({ skipped: "already sent" });

  const text = kind === "morning" ? await morning() : await evening();
  await sendMail(MAILBOX, text.subject, text.body, crypto.randomUUID());
  await sql`insert into sync_state (key, value) values (${key}, 'sent')`;
  return json({ sent: kind });
});

async function lastRun() {
  const [r] = await sql`select status, started_at, finished_at, qualified, candidates_screened, searches, notes
                          from research_runs where started_at > now() - interval '20 hours' order by started_at desc limit 1`;
  return r;
}

async function morning() {
  const r = await lastRun();
  const [c] = await sql`select (select count(*) from prospects where stage = 'new')::int as ready,
                               (select count(*) from inbound_events where kind = 'reply' and tag is null)::int as replies,
                               (select sending_enabled from settings) as on, (select dry_run from settings) as dry`;
  // The research routine runs weekdays only (2:07 AM owner time), so Sat/Sun mornings expect no run.
  const [{ dow }] = await sql`select extract(isodow from now() at time zone owner_tz)::int as dow from settings`;
  const weekend = dow >= 6;
  const research = !r
    ? weekend
      ? "No research is scheduled on weekends. Next run: Monday 2:07 AM."
      : "⚠ No research run last night. Check the scheduled task (usage limit, GitHub connection, or a skipped run)."
    : r.status !== "finished"
    ? `⚠ Research run ${r.status}. Started ${r.started_at.toISOString()}.`
    : `Research: ${r.qualified} qualified from ${r.candidates_screened} screened.`;
  return {
    subject: `Outreach: ${c.ready} ready to review${c.replies ? `, ${c.replies} replies` : ""}`,
    body: `${research}

Ready to review: ${c.ready}
Replies to tag: ${c.replies}
Sending: ${c.on ? "ON" : "STOPPED"}${c.dry ? " (dry run)" : ""}

Open: ${DASH}`,
  };
}

async function evening() {
  const [s] = await sql`select sent_today(true) as new_sent, sent_today(false) as fu_sent, daily_new_limit, sending_enabled,
                               stop_reason, dry_run from settings`;
  const [d] = await sql`select
      (select count(*) from inbound_events where kind = 'reply' and received_at::date = current_date)::int as replies,
      (select count(*) from inbound_events where tag = 'positive' and tagged_at::date = current_date)::int as positive,
      (select count(*) from inbound_events where kind = 'bounce' and received_at::date = current_date)::int as bounces,
      (select count(*) from inbound_events where tag = 'opt_out' and tagged_at::date = current_date)::int as optouts,
      (select count(*) from prospects where stage = 'new')::int as awaiting,
      (select count(*) from messages where status = 'approved' and step = 0)::int as queued,
      (select coalesce(sum(won_mrr),0) from prospects where stage = 'won') as mrr,
      (select count(*) from messages where status = 'failed' and updated_at::date = current_date)::int as errors`;
  const [w] = await sql`select funnel((current_date - 7)) as f`;
  const f = w.f;
  const approvalRate = f.qualified ? Math.round(100 * f.approved / f.qualified) : 0;
  return {
    subject: `Outreach report: ${s.new_sent}/${s.daily_new_limit} sent, ${d.replies} replies, ${d.bounces} bounces`,
    body: `Today
- New emails sent: ${s.new_sent} of ${s.daily_new_limit}${s.dry_run ? " (DRY RUN, to you)" : ""}
- Follow-ups sent: ${s.fu_sent}
- Replies: ${d.replies} (positive tagged: ${d.positive})
- Bounces: ${d.bounces}   Opt-outs: ${d.optouts}
- Errors: ${d.errors}
- Sending: ${s.sending_enabled ? "ON" : `STOPPED${s.stop_reason ? ` (${s.stop_reason})` : ""}`}

Queue
- Approved, waiting for a window: ${d.queued}
- Awaiting your review: ${d.awaiting}

Last 7 days
- Screened ${f.screened}, qualified ${f.qualified}, approved ${f.approved} (${approvalRate}%), sent ${f.sent}
- Replies ${f.replied}, positive ${f.positive}, meetings ${f.meetings}, won ${f.won}
- MRR: $${d.mrr} of $450 goal

Dashboard: ${DASH}`,
  };
}
