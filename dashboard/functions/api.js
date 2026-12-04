// Cloudflare Pages Function: /api?op=...
// The whole site sits behind Cloudflare Access. This proxy re-verifies the Access JWT (defense in depth),
// checks the email, then forwards to the Supabase outreach-dashboard function with a server-side token.
// The browser never sees DASHBOARD_TOKEN or any Supabase key.
//
// Pages env vars (Settings > Variables, mark as Secret where noted):
//   ACCESS_TEAM_DOMAIN  e.g. https://promedigital.cloudflareaccess.com
//   ACCESS_AUD          Application Audience (AUD) tag of the Access app
//   ALLOWED_EMAIL       christina@promedigital.com
//   SUPABASE_FN_URL     https://<ref>.supabase.co/functions/v1/outreach-dashboard
//   DASHBOARD_TOKEN     (Secret) same value as the Supabase secret

let certCache = { at: 0, keys: [] };

async function accessKeys(team) {
  if (Date.now() - certCache.at < 3600_000 && certCache.keys.length) return certCache.keys;
  const r = await fetch(`${team}/cdn-cgi/access/certs`);
  const { keys } = await r.json();
  certCache = { at: Date.now(), keys };
  return keys;
}

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

async function verifyAccess(token, env) {
  const [h, p, sig] = (token || "").split(".");
  if (!sig) throw new Error("no token");
  const header = JSON.parse(new TextDecoder().decode(b64url(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64url(p)));
  const jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid);
  if (!jwk || header.alg !== "RS256") throw new Error("unknown key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!ok) throw new Error("bad signature");
  if (payload.exp < now) throw new Error("expired");
  if (!aud.includes(env.ACCESS_AUD)) throw new Error("bad audience");
  if (payload.iss !== env.ACCESS_TEAM_DOMAIN) throw new Error("bad issuer");
  if ((payload.email || "").toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase()) throw new Error("wrong user");
  return { email: payload.email, age: now - payload.iat };
}

export async function onRequest({ request, env }) {
  let who;
  try {
    who = await verifyAccess(request.headers.get("Cf-Access-Jwt-Assertion"), env);
  } catch (e) {
    return Response.json({ error: "not signed in" }, { status: 401 });
  }
  if (!["GET", "POST"].includes(request.method)) return new Response(null, { status: 405 });
  // Block cross-site POSTs (CSRF): only same-origin requests from the app may write.
  if (request.method === "POST" && request.headers.get("Origin") !== new URL(request.url).origin) {
    return Response.json({ error: "bad origin" }, { status: 403 });
  }
  const url = new URL(request.url);
  const upstream = await fetch(`${env.SUPABASE_FN_URL}${url.search}`, {
    method: request.method,
    headers: {
      Authorization: `Bearer ${env.DASHBOARD_TOKEN}`,
      "X-Auth-Age": String(who.age),
      "Content-Type": "application/json",
    },
    body: request.method === "POST" ? await request.text() : undefined,
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
