import postgres from "npm:postgres@3.4.5";

// Connects as the least-privilege role `outreach_app` (outreach schema only).
// The project's service-role key is never used, so a bug here cannot touch the website's data.
// Session mode, not transaction mode. postgres.js sends Parse/Describe/Flush before every
// parameterized query and only then Bind/Execute/Sync. In transaction mode (port 6543) the pooler
// can move the client to another backend in that gap, so a query can hang or come back with
// ANOTHER query's rows (seen live: a blank Review card built from the wrong row). In session mode
// (port 5432, same host) a connection keeps one backend for its whole life.
function dbUrl() {
  const u = new URL(Deno.env.get("OUTREACH_DB_URL")!);
  if (u.port === "6543") u.port = "5432";
  return u.toString();
}
const connect = () => postgres(dbUrl(), {
  max: 2, prepare: false, idle_timeout: 20, connection: { search_path: "outreach,extensions" },
  // Fail a stuck connection attempt in 5s (default 30s) so the caller can retry instead of hanging the page.
  connect_timeout: 5,
});

// `let` so freshSql()/resetSql() can swap it: ES module imports see the new client.
export let sql = connect();
let lastUsed = Date.now();

/** Swap in a new client; the old one gets 5s to finish in-flight queries, then its sockets are destroyed. */
export function resetSql() {
  const old = sql;
  sql = connect();
  old.end({ timeout: 5 }).catch(() => {});
}

/**
 * Call at the start of each request. A suspended isolate keeps its pooled sockets, but the
 * database side may have dropped them; a query on such a socket gets no answer and no error.
 * Wall-clock time still advances while suspended, so after 15s idle start a fresh client.
 */
export function freshSql() {
  if (Date.now() - lastUsed > 15_000) resetSql();
  lastUsed = Date.now();
}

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

const CONN_ERR = /CONNECT_TIMEOUT|CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED|ECONNRESET/;

/**
 * Run a read; if it has not answered in 1.5s (normal reads take 0.2-0.5s), or its connection
 * failed, start a second attempt on a fresh client and take whichever answers first.
 * A first query after an idle spell sometimes gets no answer at all; the second answers in ~0.25s.
 * Never used for writes: those must not repeat.
 */
export function retryOnConnect<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false, hedged = false;
    const finish = (f: () => void) => { if (!done) { done = true; clearTimeout(timer); f(); } };
    const hedge = () => { if (hedged || done) return; hedged = true; resetSql(); attempt(); };
    const attempt = () => fn().then((v) => finish(() => resolve(v)), (e) => {
      const code = (e as { code?: string })?.code ?? "";
      if (!hedged && CONN_ERR.test(code)) hedge();
      else finish(() => reject(e));
    });
    const timer = setTimeout(hedge, 1_500);
    attempt();
  });
}
