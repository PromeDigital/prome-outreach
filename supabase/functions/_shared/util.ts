import postgres from "npm:postgres@3.4.5";

// Connects as the least-privilege role `outreach_app` (outreach schema only).
// The project's service-role key is never used, so a bug here cannot touch the website's data.
export const sql = postgres(Deno.env.get("OUTREACH_DB_URL")!, {
  max: 2, prepare: false, idle_timeout: 20, connection: { search_path: "outreach,extensions" },
  // Fail a stuck connection attempt in 5s (default 30s) so the caller can retry instead of hanging the page.
  connect_timeout: 5,
});

/** Constant-time bearer check against a named secret. */
export function authorized(req: Request, secretName: string): boolean {
  const expected = Deno.env.get(secretName);
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!expected || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export async function audit(actor: string, action: string, detail: Record<string, unknown> = {}) {
  await sql`insert into audit_log (actor, action, detail) values (${actor}, ${action}, ${sql.json(detail as postgres.JSONValue)})`;
}

export async function tripStop(reason: string) {
  await sql`select trip_stop(${reason})`;
}

// Sign-off lines a draft may end with. The footer adds "Best," and the full name, so these are
// stripped to avoid "Christina" appearing twice.
const SIGNOFF = /^(best|best regards|kind regards|regards|thanks|thank you|cheers|sincerely|warmly|christina|christina matthews)[,.!]?$/i;

/** Footer appended at send time only. The mailing address lives ONLY in the CAN_SPAM_ADDRESS secret. */
export function withFooter(body: string): string {
  const address = (Deno.env.get("CAN_SPAM_ADDRESS") ?? "").trim();
  if (!address) throw new Error("CAN_SPAM_ADDRESS secret is not set");
  const lines = body.trim().split("\n");
  while (lines.length && (SIGNOFF.test(lines[lines.length - 1].trim()) || !lines[lines.length - 1].trim())) lines.pop();
  // Full https:// URL so it is a clickable link in every mail app (the email is plain text).
  return `${lines.join("\n")}

Best,
Christina Matthews
Founder, Prome Digital Solutions
Your Operations, Digitally Engineered
christina@promedigital.com | (301) 418-5850
https://promedigital.com
${address}

This is a commercial message from Prome Digital Solutions. Reply "unsubscribe" and I won't contact you again.`;
}

export const FREE_MAIL = new Set([
  "gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "aol.com", "icloud.com", "live.com", "msn.com",
  "comcast.net", "att.net", "sbcglobal.net", "verizon.net", "me.com", "protonmail.com", "ymail.com",
]);

/** Run a read once more if the database connection itself failed (not for writes: those must not repeat). */
export async function retryOnConnect<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    const code = (e as { code?: string })?.code ?? "";
    if (!/CONNECT_TIMEOUT|CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED|ECONNRESET/.test(code)) throw e;
    return await fn();
  }
}
