// Runs every 15 min (pg_cron). Sends approved emails whose prospect-local window is open.
// Every safety rule (stop switch, caps, windows, suppression, hash match) is enforced in
// claim_next_send() inside Postgres. This function never decides eligibility itself.
import { findSent } from "../_shared/graph.ts";
import { type Claimed, deliver, stripRe } from "../_shared/send.ts";
import { authorized, json, sql, tripStop } from "../_shared/util.ts";

// One send per 15-min run: spaces emails out instead of back-to-back bursts (deliverability).
const MAX_PER_RUN = 1;

Deno.serve(async (req) => {
  if (!authorized(req, "CRON_SECRET")) return json({ error: "unauthorized" }, 401);
  const results: unknown[] = [];

  await reconcileStuck();

  for (let i = 0; i < MAX_PER_RUN; i++) {
    const [m] = await sql`select * from claim_next_send()`;
    if (!m) break;

    const r = await deliver(m as Claimed);
    if (!r.ok) return json({ error: r.error }, r.status);
    results.push({ message_id: r.message_id, to: r.to, step: r.step, dry_run: r.dry_run });
  }

  await sql`select expire_stale()`;
  return json({ sent: results });
});

/** Rows stuck in 'sending' (> 10 min) are never resent blindly: look for them in Sent Items first. */
async function reconcileStuck() {
  const rows = await sql`
    select m.id, m.subject, m.claimed_at, p.email, s.dry_run, s.dry_run_address
      from messages m join prospects p on p.id = m.prospect_id cross join settings s
     where m.status = 'sending' and m.claimed_at < now() - interval '10 minutes'`;
  for (const r of rows) {
    const to = r.dry_run ? r.dry_run_address : r.email;
    const found = await findSent(to, stripRe(r.subject), new Date(r.claimed_at).toISOString()).catch(() => null);
    if (found) {
      await sql`select mark_sent(${r.id}, ${to}, ${r.dry_run}, ${found.id}, ${found.internetMessageId}, ${found.conversationId})`;
    } else if (Date.now() - new Date(r.claimed_at).getTime() > 60 * 60_000) {
      await sql`update messages set status = 'failed', error = 'not found in Sent Items after 1 hr' where id = ${r.id}`;
      await tripStop("a send could not be confirmed; review before restarting");
    }
  }
}
