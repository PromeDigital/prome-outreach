// Runs every 15 min (pg_cron). Sends approved emails whose prospect-local window is open.
// Every safety rule (stop switch, caps, windows, suppression, hash match) is enforced in
// claim_next_send() inside Postgres. This function never decides eligibility itself.
import { findSent, GraphError, replyTo, sendMail } from "../_shared/graph.ts";
import { audit, authorized, json, sql, tripStop, withFooter } from "../_shared/util.ts";

// One send per 15-min run: spaces emails out instead of back-to-back bursts (deliverability).
const MAX_PER_RUN = 1;
const stripRe = (s: string) => s.replace(/^(re:\s*)+/i, "");

Deno.serve(async (req) => {
  if (!authorized(req, "CRON_SECRET")) return json({ error: "unauthorized" }, 401);
  const results: unknown[] = [];

  await reconcileStuck();

  for (let i = 0; i < MAX_PER_RUN; i++) {
    const [m] = await sql`select * from claim_next_send()`;
    if (!m) break;

    const to: string = m.dry_run ? m.dry_run_address : m.to_email;
    const subject: string = m.dry_run ? `[DRY RUN for ${m.to_email}] ${m.subject}` : m.subject;
    let text: string;
    try {
      text = withFooter(m.body);
    } catch (e) {
      await sql`select mark_send_failed(${m.message_id}, ${String(e)})`;
      return json({ error: String(e) }, 500);
    }

    const startedIso = new Date(Date.now() - 60_000).toISOString();
    try {
      if (m.step > 0 && m.reply_to_graph_id) await replyTo(m.reply_to_graph_id, to, text);
      else await sendMail(to, subject, text, m.send_id);
    } catch (e) {
      if (e instanceof GraphError) {
        // Microsoft answered with an error: nothing was sent. Fail it and trip the stop.
        await sql`select mark_send_failed(${m.message_id}, ${e.message})`;
        return json({ error: e.message }, 502);
      }
      // Network failure: outcome unknown. Leave as 'sending'; reconcileStuck() checks Sent Items.
      await audit("system", "send_outcome_unknown", { message_id: m.message_id, error: String(e) });
      await tripStop("send outcome unknown; check Sent Items");
      return json({ error: "outcome unknown" }, 502);
    }

    // sendMail returns 202 with no id: find the sent copy to store thread ids for follow-ups/replies.
    await new Promise((r) => setTimeout(r, 4000));
    const sent = await findSent(to, m.step > 0 ? stripRe(m.subject) : subject, startedIso).catch(() => null);
    await sql`select mark_sent(${m.message_id}, ${to}, ${m.dry_run}, ${sent?.id ?? null},
                               ${sent?.internetMessageId ?? null}, ${sent?.conversationId ?? null})`;
    results.push({ message_id: m.message_id, to, step: m.step, dry_run: m.dry_run });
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
