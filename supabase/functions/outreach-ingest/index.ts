// Called ONLY by the nightly Claude research task (bearer INGEST_TOKEN, stored as a network secret there).
// It can create runs and DRAFT prospects/messages. It cannot approve, send, or change settings.
import { authorized, json, sql } from "../_shared/util.ts";

const INDUSTRIES = ["construction", "property_management", "dental_medical", "other"];
const TRACKS = ["website", "software"];

Deno.serve(async (req) => {
  if (!authorized(req, "INGEST_TOKEN")) return json({ error: "unauthorized" }, 401);
  const url = new URL(req.url);

  if (req.method === "GET" && url.searchParams.get("op") === "known") {
    // For dedupe: domains/emails already researched, contacted or suppressed. Nothing else is exposed.
    const p = await sql`select lower(domain) d, lower(email) e from prospects`;
    const s = await sql`select kind, lower(value) v from suppressions`;
    const [st] = await sql`select research_target from settings`;
    const [{ today }] = await sql`select count(*)::int as today from prospects
                                   where (created_at at time zone (select owner_tz from settings))::date = owner_today()`;
    return json({
      domains: [...p.map((r) => r.d), ...s.filter((r) => r.kind === "domain").map((r) => r.v)],
      emails: [...p.map((r) => r.e), ...s.filter((r) => r.kind === "email").map((r) => r.v)],
      research_target: st.research_target, drafted_today: today,
      remaining_today: Math.max(0, st.research_target - today),
    });
  }

  if (req.method !== "POST") return json({ error: "method" }, 405);
  // deno-lint-ignore no-explicit-any
  const b: any = await req.json().catch(() => null);
  if (!b?.op) return json({ error: "missing op" }, 400);

  if (b.op === "run_start") {
    const [r] = await sql`insert into research_runs (model, notes) values (${b.model ?? null}, ${b.notes ?? null}) returning id`;
    return json({ run_id: r.id });
  }

  if (b.op === "run_finish") {
    await sql`update research_runs set finished_at = now(), status = ${b.status === "failed" ? "failed" : "finished"},
                candidates_screened = ${int(b.candidates_screened)}, qualified = ${int(b.qualified)},
                searches = ${int(b.searches)}, pages_fetched = ${int(b.pages_fetched)}, notes = ${String(b.notes ?? "").slice(0, 2000)}
              where id = ${b.run_id}`;
    return json({ ok: true });
  }

  if (b.op === "prospect") {
    const errors = await validate(b.prospect);
    if (errors.length) return json({ ok: false, errors }, 422);
    const p = b.prospect;
    const [st] = await sql`select research_target from settings`;
    const [{ today }] = await sql`select count(*)::int as today from prospects
                                   where (created_at at time zone (select owner_tz from settings))::date = owner_today()`;
    if (today >= st.research_target) return json({ ok: false, errors: ["research target for today reached"] }, 409);
    const [dupe] = await sql`select 1 from prospects where lower(domain) = ${p.domain.toLowerCase()} or lower(email) = ${p.email.toLowerCase()}
                              union all select 1 from suppressions where (kind = 'email' and lower(value) = ${p.email.toLowerCase()})
                                 or (kind = 'domain' and lower(value) = ${p.domain.toLowerCase()})`;
    if (dupe) return json({ ok: false, errors: ["duplicate or suppressed"] }, 409);

    // Bounces are the biggest reputation risk: refuse addresses whose domain cannot receive mail.
    if (!(await hasMx(p.email.split("@")[1]))) {
      return json({ ok: false, errors: [`email domain of ${p.email} has no mail server (MX record)`] }, 422);
    }

    const verification = await verify(p);
    if (!verification.email_on_page) {
      return json({ ok: false, errors: [`email ${p.email} not found on ${p.email_source_url}`] }, 422);
    }

    const id = await sql.begin(async (tx) => {
      const [row] = await tx`
        insert into prospects (run_id, business_name, website, domain, contact_name, email, email_source_url, industry, track,
                               city, state, timezone, score, audit_findings, recommended_service, est_setup_value,
                               est_monthly_value, est_effort, verification)
        values (${b.run_id ?? null}, ${p.business_name}, ${p.website}, ${p.domain.toLowerCase()}, ${p.contact_name ?? null},
                ${p.email.toLowerCase()}, ${p.email_source_url}, ${p.industry}, ${p.track}, ${p.city ?? null}, ${p.state},
                ${p.timezone}, ${p.score}, ${tx.json(p.audit_findings)}, ${p.recommended_service},
                ${p.est_setup_value ?? null}, ${p.est_monthly_value ?? null}, ${p.est_effort ?? null}, ${tx.json(verification)})
        returning id`;
      for (const m of p.messages) {
        await tx`insert into messages (prospect_id, step, subject, body) values (${row.id}, ${m.step}, ${m.subject.trim()}, ${m.body.trim()})`;
      }
      return row.id;
    });
    return json({ ok: true, prospect_id: id, verification });
  }

  return json({ error: "unknown op" }, 400);
});

/** MX lookup. false only on a definite answer: domain does not exist, or has no / a null MX.
 *  Any other lookup failure lets the prospect through (fail open) so a DNS hiccup never blocks research. */
async function hasMx(domain: string): Promise<boolean> {
  try {
    const mx = await Deno.resolveDns(domain, "MX");
    return mx.some((r) => r.exchange && r.exchange !== ".");
  } catch (e) {
    const name = (e as Error)?.name ?? "";
    if (name === "NotFound") return false; // NXDOMAIN or no MX records
    return true;
  }
}

const int = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));

// deno-lint-ignore no-explicit-any
async function validate(p: any): Promise<string[]> {
  const e: string[] = [];
  if (!p) return ["missing prospect"];
  for (const k of ["business_name", "website", "domain", "email", "email_source_url", "industry", "track", "state", "timezone", "recommended_service"]) {
    if (!p[k] || typeof p[k] !== "string") e.push(`${k} required`);
  }
  if (e.length) return e;
  if (!INDUSTRIES.includes(p.industry)) e.push(`industry must be one of ${INDUSTRIES.join(", ")}`);
  if (!TRACKS.includes(p.track)) e.push("track must be website or software");
  if (p.country && p.country !== "US") e.push("US prospects only");
  try { new Intl.DateTimeFormat("en-US", { timeZone: p.timezone }); } catch { e.push("timezone must be IANA, e.g. America/Chicago"); }
  if (!(Number.isInteger(p.score) && p.score >= 7 && p.score <= 10)) e.push("score must be an integer 7-10 (only qualified prospects)");
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(p.email)) e.push("invalid email");
  // http is allowed: outdated http-only sites are the target market. verify() still fetches the page and requires the email on it.
  if (!/^https?:\/\//.test(p.email_source_url)) e.push("email_source_url must be an http(s) URL");
  if (!Array.isArray(p.audit_findings) || p.audit_findings.length === 0) e.push("audit_findings required");
  else for (const [i, f] of p.audit_findings.entries()) {
    if (!f?.finding) e.push(`finding ${i}: text required`);
    if (!/^https?:\/\//.test(f?.source_url ?? "")) e.push(`finding ${i}: source_url required`);
    if ((f?.evidence_quote ?? "").length < 8) e.push(`finding ${i}: evidence_quote required`);
  }
  if (!Array.isArray(p.messages) || !p.messages.some((m: { step: number }) => m.step === 0)) e.push("messages with step 0 required");
  else for (const m of p.messages) {
    if (![0, 1, 2].includes(m.step)) e.push("message step must be 0, 1 or 2");
    if (!m.subject || m.subject.length > 90) e.push(`step ${m.step}: subject 1-90 chars`);
    if (m.step === 0 && /^\s*(re|fwd?|fw)\s*:/i.test(m.subject ?? "")) e.push("first-email subject may not fake Re:/Fwd:");
    if (!m.body || m.body.length > 1400) e.push(`step ${m.step}: body 1-1400 chars`);
    if (/unsubscribe|\[mailing address\]/i.test(m.body ?? "")) e.push(`step ${m.step}: do not include the footer; it is added at send time`);
    if (((m.body ?? "").match(/https?:\/\//g) ?? []).length > 1) e.push(`step ${m.step}: at most 1 link`);
  }
  return e;
}

/** Server-side checks so research can't invent contacts: the email must appear on the cited page. */
// deno-lint-ignore no-explicit-any
async function verify(p: any) {
  const text = async (u: string) => {
    try {
      const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(10_000), headers: { "user-agent": "Mozilla/5.0 (outreach-verifier)" } });
      return (await r.text()).slice(0, 2_000_000);
    } catch { return ""; }
  };
  const norm = (s: string) => s.replace(/&amp;/g, "&").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").toLowerCase();
  const emailPage = await text(p.email_source_url);
  const email_on_page = emailPage.toLowerCase().includes(p.email.toLowerCase());
  const quotes: Record<string, boolean> = {};
  const pages = new Map<string, string>();
  for (const f of p.audit_findings.slice(0, 6)) {
    if (!pages.has(f.source_url)) pages.set(f.source_url, norm(await text(f.source_url)));
    quotes[f.finding.slice(0, 60)] = pages.get(f.source_url)!.includes(norm(f.evidence_quote).slice(0, 80));
  }
  return { email_on_page, quotes_found: quotes, checked_at: new Date().toISOString() };
}
