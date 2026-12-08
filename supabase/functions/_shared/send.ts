// The one send path. Used by the scheduled sender (outreach-send-due) and by the dashboard's
// "send now" op, so both deliver, record and fail in exactly the same way.
// `m` is a row already claimed (status = 'sending') by claim_next_send() or claim_message_now().
import { findSent, GraphError, replyTo, sendMail } from "./graph.ts";
import { audit, sql, tripStop, withFooter } from "./util.ts";

export type Claimed = {
  message_id: string; send_id: string; step: number; subject: string; body: string; to_email: string;
  reply_to_graph_id: string | null; dry_run: boolean; dry_run_address: string;
};
export type Delivered =
  | { ok: true; message_id: string; to: string; step: number; dry_run: boolean }
  | { ok: false; status: number; error: string };

const stripRe = (s: string) => s.replace(/^(re:\s*)+/i, "");

// The Prome OS Build landing page link that step 0 carries. Matched only when nothing else (a path,
// query or fragment) follows it, so a link that already has a query string is left alone.
const BUILD_LINK = /https:\/\/(?:www\.)?promedigital\.com\/prome-os-build\/?(?![\w\-\/?#=&%])/g;

/**
 * Link-click counting: append ?r=<token> to the landing-page link. Plain text stays plain text: same
 * domain, no redirect, no pixel. The token is random (see 0006_link_clicks.sql), never the address or
 * name. The page's JavaScript reports it to outreach-click; link scanners don't run JavaScript.
 */
export function tagBuildLink(text: string, token: string | null | undefined): { text: string; tagged: boolean } {
  if (!token || !/^[A-Za-z0-9_-]{12}$/.test(token)) return { text, tagged: false };
  let tagged = false;
  const out = text.replace(BUILD_LINK, (link) => { tagged = true; return `${link}?r=${token}`; });
  return { text: out, tagged };
}

/** Never block or fail a send over click counting: any error here just sends the link untagged. */
async function tagForClicks(messageId: string, text: string): Promise<string> {
  try {
    const [row] = await sql`select click_token from messages where id = ${messageId}`;
    const r = tagBuildLink(text, row?.click_token);
    if (r.tagged) await sql`update messages set click_tracked = true where id = ${messageId}`;
    return r.text;
  } catch (e) {
    console.error("click tag skipped:", e instanceof Error ? e.message : String(e));
    return text;
  }
}

export async function deliver(m: Claimed): Promise<Delivered> {
  const to: string = m.dry_run ? m.dry_run_address : m.to_email;
  const subject: string = m.dry_run ? `[DRY RUN for ${m.to_email}] ${m.subject}` : m.subject;
  let text: string;
  try {
    text = withFooter(m.body);
  } catch (e) {
    await sql`select mark_send_failed(${m.message_id}, ${String(e)})`;
    return { ok: false, status: 500, error: String(e) };
  }
  text = await tagForClicks(m.message_id, text);

  const startedIso = new Date(Date.now() - 60_000).toISOString();
  try {
    if (m.step > 0 && m.reply_to_graph_id) await replyTo(m.reply_to_graph_id, to, text);
    else await sendMail(to, subject, text, m.send_id);
  } catch (e) {
    if (e instanceof GraphError) {
      // Microsoft answered with an error: nothing was sent. Fail it and trip the stop.
      await sql`select mark_send_failed(${m.message_id}, ${e.message})`;
      return { ok: false, status: 502, error: e.message };
    }
    // Network failure: outcome unknown. Leave as 'sending'; reconcileStuck() checks Sent Items.
    await audit("system", "send_outcome_unknown", { message_id: m.message_id, error: String(e) });
    await tripStop("send outcome unknown; check Sent Items");
    return { ok: false, status: 502, error: "outcome unknown: check Sent Items before trying again" };
  }

  // sendMail returns 202 with no id: find the sent copy to store thread ids for follow-ups/replies.
  await new Promise((r) => setTimeout(r, 4000));
  const sent = await findSent(to, m.step > 0 ? stripRe(m.subject) : subject, startedIso).catch(() => null);
  await sql`select mark_sent(${m.message_id}, ${to}, ${m.dry_run}, ${sent?.id ?? null},
                             ${sent?.internetMessageId ?? null}, ${sent?.conversationId ?? null})`;
  return { ok: true, message_id: m.message_id, to, step: m.step, dry_run: m.dry_run };
}

export { stripRe };
