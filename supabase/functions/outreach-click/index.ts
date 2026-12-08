// Public, unauthenticated: counts a click on the Prome OS Build link in an outreach email.
// Deploy with --no-verify-jwt (the page's JavaScript has no Supabase token to send).
//
// Who calls it: ONLY the JavaScript on https://promedigital.com/prome-os-build, via navigator.sendBeacon,
// when the page was opened with ?r=<token>. The email link itself points at the page, never here, so
// link scanners that prefetch the email's links (Microsoft Safe Links etc.) never reach this function.
//
// Body: {"r":"<12-char token>"} (sent as text/plain so the browser needs no CORS preflight).
// Always answers 204 with no body, whatever happens, so it tells a caller nothing.
// Clicks within 60s of the send and repeats within 30 min are ignored in record_click() (0006_link_clicks.sql).
import { freshSql, sql } from "../_shared/util.ts";

const ORIGINS = (Deno.env.get("CLICK_ORIGINS") ?? "https://promedigital.com,https://www.promedigital.com")
  .split(",").map((s) => s.trim()).filter(Boolean);
const TOKEN = /^[A-Za-z0-9_-]{12}$/;

// Per-caller rate limit, in memory only (the address is never stored or logged). Each isolate keeps
// its own counts, so this caps bursts rather than being exact; record_click() is the real dedupe.
const LIMIT = 10, WINDOW_MS = 60_000;
const hits = new Map<string, { n: number; start: number }>();
function limited(key: string): boolean {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const h = hits.get(key);
  if (!h || now - h.start > WINDOW_MS) { hits.set(key, { n: 1, start: now }); return false; }
  h.n++;
  return h.n > LIMIT;
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const allowed = ORIGINS.includes(origin);
  const headers: Record<string, string> = allowed
    ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type", "Access-Control-Max-Age": "86400" }
    : { "Vary": "Origin" };
  const done = () => new Response(null, { status: 204, headers });

  // OPTIONS, other methods and other origins: nothing recorded.
  if (req.method !== "POST" || !allowed) return done();
  try {
    const caller = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
    if (limited(caller)) return done();
    const raw = (await req.text()).slice(0, 200);
    let token = "";
    try { token = String(JSON.parse(raw)?.r ?? ""); } catch { token = raw.trim(); }
    if (!TOKEN.test(token)) return done();
    freshSql();
    await sql`select record_click(${token})`;
  } catch (e) {
    console.error("click not recorded:", e instanceof Error ? e.message : String(e));
  }
  return done();
});
