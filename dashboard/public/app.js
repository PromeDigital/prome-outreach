"use strict";
// Prome Outreach dashboard. No framework, no keys. All data via /api (Cloudflare Access protected).
// Everything from research is untrusted web content: every value is HTML-escaped via h``.

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
class Raw { constructor(s) { this.s = s; } }
const raw = (s) => new Raw(s);
const h = (str, ...vals) => raw(str.reduce((a, s, i) => a + s + (i < vals.length ? fmt(vals[i]) : ""), ""));
const fmt = (v) => v instanceof Raw ? v.s : Array.isArray(v) ? v.map(fmt).join("") : esc(v);
const safeUrl = (u) => /^https?:\/\//i.test(u || "") ? u : "#";
const money = (n) => n == null ? "–" : "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
const LABEL = { construction: "Construction", property_management: "Property mgmt", dental_medical: "Dental/medical", other: "Other" };
const TZ = "America/New_York";
const when = (t) => t ? new Date(t).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET" : "–";
const localWhen = (t, tz) => t ? new Date(t).toLocaleString("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit" }) : "";

let tab = "today";
const state = { selected: new Set() };

async function api(op, body, params = "") {
  const r = await fetch(`/api?op=${op}${params}`, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : { cache: "no-store" });
  if (r.status === 401) { location.reload(); throw new Error("Signing in…"); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 403 && /fresh/.test(j.error || "")) { freshLogin(); throw new Error("Sign in again to confirm"); }
  if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
  return j;
}

function freshLogin() {
  sheet(h`<h2>Confirm it's you</h2><p class="muted">This change needs a sign-in from the last 10 minutes. You'll get a new PIN by email, then come back and tap it again.</p>
    <button class="btn primary block" id="relog">Sign in again</button>`);
  $("#relog").onclick = () => { location.href = "/cdn-cgi/access/logout"; };
}

function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}
function sheet(content) {
  const s = $("#sheet"); s.innerHTML = `<div>${fmt(content)}</div>`; s.hidden = false;
  s.onclick = (e) => { if (e.target === s) closeSheet(); };
}
const closeSheet = () => { $("#sheet").hidden = true; $("#sheet").innerHTML = ""; };
async function act(fn, ok) {
  try { const r = await fn(); if (ok) toast(typeof ok === "function" ? ok(r) : ok); closeSheet(); await render(); }
  catch (e) { toast(e.message); }
}

// ---------- Views ----------
const views = {
  async today() {
    const d = await api("today");
    const s = d.settings, c = d.counts, run = d.last_run;
    badge("badgeReview", c.to_review); badge("badgeReplies", c.replies_untagged);
    const mrrPct = Math.min(100, Math.round(100 * Number(c.mrr) / d.goal_mrr));
    const runLine = !run ? "No research runs yet" : run.status === "running"
      ? `Running since ${when(run.started_at)}` : `${run.qualified ?? 0} qualified of ${run.candidates_screened ?? 0} screened · ${when(run.started_at)}`;
    return h`
      <div class="card status">
        <span class="dot ${s.sending_enabled ? "on" : "off"}"></span>
        <div style="flex:1"><b>Sending ${s.sending_enabled ? "on" : "stopped"}</b>${s.dry_run ? raw(' <span class="pill orange">Dry run</span>') : ""}
          <div class="muted small">${s.stop_reason || (s.dry_run ? "All emails go to you only" : "Approved emails send in each prospect's window")}</div></div>
      </div>
      ${d.pending_limits.length ? h`<div class="card"><b>Limit change waiting for your confirmation</b>
        ${d.pending_limits.map((p) => h`<div class="row"><span>${p.field.replaceAll("_", " ")}: ${p.old_value} → ${p.new_value}</span>
          <span><button class="btn green" data-confirm="${p.id}">Confirm</button> <button class="btn" data-cancel="${p.id}">Cancel</button></span></div>`)}</div>` : ""}
      <div class="grid">
        <div class="card" data-go="review"><div class="muted">To review</div><div class="big">${c.to_review}</div></div>
        <div class="card"><div class="muted">Sent today</div><div class="big">${c.new_sent}<span class="muted" style="font-size:17px"> / ${s.daily_new_limit}</span></div></div>
        <div class="card" data-go="replies"><div class="muted">New replies</div><div class="big">${c.replies_untagged}</div></div>
        <div class="card"><div class="muted">Bounces 24h</div><div class="big">${c.bounces_24h}</div></div>
      </div>
      <div class="card"><div class="row" style="border:0;padding:0"><b>MRR</b><span>${money(c.mrr)} of ${money(d.goal_mrr)}</span></div>
        <div class="bar"><i style="width:${mrrPct}%"></i></div></div>
      <div class="section">Last research run</div><div class="card muted">${runLine}</div>
      <div class="section">Sending today</div>
      <div class="card">${d.sends.length ? d.sends.map((m) => h`<div class="row"><span>${m.business_name}${m.step ? ` · follow-up ${m.step}` : ""}</span>
          <span class="muted small">${m.status === "sent" ? `Sent ${when(m.sent_at)}${m.dry_run ? " (dry)" : ""}` : `Next window ${when(m.next_slot)}`}</span></div>`)
        : raw('<div class="muted">Nothing approved yet.</div>')}</div>
      <button class="btn stop block" id="stopBtn" ${s.sending_enabled ? "" : "disabled"}>Emergency stop: halt all sending</button>
      <p class="muted small" style="text-align:center">Takes effect immediately. No email sends until you turn sending back on in Settings.</p>`;
  },

  async review() {
    const q = await api("queue", null, state.showAll ? "&all=1" : "");
    cache.queue = q;
    if (!q.cards.length) return raw(`<div class="empty">Nothing to review.<br><span class="small">${q.backlog ? "" : "New drafts arrive overnight."}</span></div>`);
    return h`
      <p class="muted small">Showing ${q.shown} of ${q.backlog}, best first. ${q.shown < q.backlog && !state.showAll ? raw('<button class="btn ghost" id="showAll">Show all</button>') : ""}</p>
      ${q.cards.map(card)}
      <div class="sticky-actions" id="batchBar" ${state.selected.size ? "" : "hidden"}><button class="btn primary block" id="batchApprove">
        Approve selected (${state.selected.size})</button></div>`;
  },

  async scheduled() {
    const rows = await api("scheduled");
    if (!rows.length) return raw('<div class="empty">Nothing scheduled.</div>');
    // One row per business: the first email's window, with its follow-ups folded into a single line.
    const groups = [];
    for (const m of rows) {
      let g = groups.find((x) => x.id === m.prospect_id);
      if (!g) groups.push(g = { id: m.prospect_id, name: m.business_name, first: null, fups: [] });
      if (m.step === 0) g.first = m; else g.fups.push(m);
    }
    const fupLine = (n) => n ? `+${n} follow-up${n > 1 ? "s" : ""}, only if no reply` : "";
    return h`<div class="card">${groups.map((g) => {
      const f = g.first;
      const sub = f
        ? (f.status === "sending" ? "Sending now" : `${when(f.next_slot)} · ${localWhen(f.next_slot, f.timezone)} local`)
        : `Follow-up ${g.fups.map((m) => m.step).join(", ")} · 4+ business days after the last email`;
      return h`<div class="row"><div><b>${g.name}</b>
        <div class="muted small">${sub}${f?.not_before ? ` · not before ${f.not_before}` : ""}</div>
        ${f && g.fups.length ? h`<div class="muted small">${fupLine(g.fups.length)}</div>` : ""}</div>
        ${f && f.status === "approved" ? h`<span><button class="btn" data-day="${g.id}">Day</button>
          <button class="btn" data-unschedule="${g.id}">Undo</button></span>` : ""}</div>`;
    })}</div>
      <p class="muted small">Follow-ups go out 4+ business days after the previous email, only if there's no reply.</p>`;
  },

  async replies() {
    const rows = await api("replies");
    if (!rows.length) return raw('<div class="empty">No replies yet.</div>');
    return h`${rows.map((e) => h`<div class="card">
      <div class="row" style="border:0;padding:0"><b>${e.business_name}</b><span class="pill ${e.kind === "bounce" ? "red" : e.tag === "positive" ? "green" : ""}">${e.tag || e.kind.replace("_", " ")}</span></div>
      <div class="muted small">${e.from_address} · ${when(e.received_at)}</div>
      <div style="margin-top:6px">${e.subject}</div>
      <div class="muted small" style="margin-top:6px">Read the full reply in Outlook. Stage: ${e.stage}</div>
      ${e.kind === "reply" ? h`<div class="btns">
        ${["positive", "not_now", "opt_out"].map((t) => h`<button class="btn ${e.tag === t ? "primary" : ""}" data-tag="${t}" data-event="${e.id}">${t === "not_now" ? "Not now" : t === "opt_out" ? "Opt out" : "Positive"}</button>`)}</div>
        <div class="btns"><button class="btn" data-stage="${e.prospect_id}">Update pipeline</button></div>` : ""}
    </div>`)}`;
  },

  async analytics() {
    const since = state.since || new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    const f = await api("analytics", null, `&since=${since}`);
    const steps = [["Screened", f.screened], ["Qualified", f.qualified], ["Approved", f.approved], ["Sent", f.sent],
      ["Replied", f.replied], ["Positive", f.positive], ["Meetings", f.meetings], ["Proposals", f.proposals], ["Won", f.won]];
    const top = Math.max(1, ...steps.map((s) => s[1]));
    const pct = (a, b) => b ? Math.round(100 * a / b) + "%" : "–";
    return h`
      <div class="card"><label>Since<input type="date" id="since" value="${since}"></label></div>
      <div class="grid">
        <div class="card"><div class="muted">MRR</div><div class="big">${money(f.mrr)}</div><div class="muted small">Goal $450 → $2,500</div></div>
        <div class="card"><div class="muted">Setup revenue</div><div class="big">${money(f.revenue_setup)}</div></div>
        <div class="card"><div class="muted">Approval rate</div><div class="big">${pct(f.approved, f.qualified)}</div><div class="muted small">${f.edited} edited</div></div>
        <div class="card"><div class="muted">Reply rate</div><div class="big">${pct(f.replied, f.sent)}</div><div class="muted small">${f.bounced} bounced</div></div>
      </div>
      <div class="section">Funnel</div>
      <div class="card funnel">${steps.map(([k, v]) => h`<div class="row" style="display:block"><div style="display:flex;justify-content:space-between"><span>${k}</span><span>${v}</span></div>
        <div class="bar"><i style="width:${Math.round(100 * v / top)}%"></i></div></div>`)}</div>
      <div class="section">By industry</div>
      <div class="card">${Object.entries(f.by_industry).map(([k, v]) => h`<div class="row"><span>${LABEL[k] || k}</span>
        <span class="muted small">${v.qualified} qualified · ${v.approved} approved · ${v.positive} positive</span></div>`)}</div>
      <div class="section">Why drafts were rejected</div>
      <div class="card">${Object.keys(f.reject_reasons).length ? Object.entries(f.reject_reasons).map(([k, v]) => h`<div class="row"><span>${k.replaceAll("_", " ")}</span><span>${v}</span></div>`) : raw('<span class="muted">None</span>')}</div>
      <div class="section">Research runs</div>
      <div class="card">${f.runs.slice(0, 10).map((r) => h`<div class="row"><span>${when(r.started)}</span>
        <span class="muted small">${r.status} · ${r.qualified ?? 0}/${r.screened ?? 0} · ${r.minutes} min</span></div>`)}</div>
      <div class="section">Claude usage</div>
      <div class="card"><p class="muted small">Weekly usage % from claude.ai Settings → Usage. Keep research under about 25% so you have room for dev work.</p>
        ${f.usage_checkins.slice(0, 5).map((u) => h`<div class="row"><span>${when(u.at)}</span><span>${u.pct}%</span></div>`)}
        <div class="btns"><input type="number" id="usagePct" min="0" max="100" placeholder="Weekly %" style="margin:0"><button class="btn primary" id="usageSave">Log</button></div></div>`;
  },

  async settings() {
    const d = await api("today"); const s = d.settings;
    const lim = (f, label) => h`<div class="row"><span>${label}</span><span style="display:flex;gap:6px;align-items:center">
      <input type="number" min="0" max="20" value="${s[f]}" data-limit="${f}" style="width:70px;margin:0"><button class="btn" data-setlimit="${f}">Set</button></span></div>`;
    return h`
      <div class="section">Sending</div>
      <div class="card">
        <div class="row"><span>Sending</span>${s.sending_enabled ? raw('<button class="btn red" id="stopBtn">Stop</button>') : raw('<button class="btn green" id="startBtn">Turn on</button>')}</div>
        <div class="row"><span>Dry run<div class="muted small">Every email goes to you instead of the prospect</div></span>
          ${s.dry_run ? raw('<button class="btn" id="dryOff">Go live</button>') : raw('<button class="btn" id="dryOn">Back to dry run</button>')}</div>
      </div>
      <div class="section">Daily limits (max 20)</div>
      <div class="card">${lim("daily_new_limit", "New emails / day")}${lim("daily_followup_limit", "Follow-ups / day")}${lim("research_target", "Research target / night")}</div>
      <p class="muted small">Lowering applies now. Raising waits for your confirmation with a fresh sign-in. Microsoft 365 is also capped at 40/hour and 150/day as a backstop.</p>
      <button class="btn block" id="closeSettings">Done</button>`;
  },
};

function card(p) {
  const first = (p.messages || []).find((m) => m.step === 0) || {};
  const fus = (p.messages || []).filter((m) => m.step > 0);
  const v = p.verification || {};
  const quotesOk = Object.values(v.quotes_found || {});
  return h`<div class="card">
    <div class="row" style="border:0;padding:0;align-items:flex-start">
      <div><p class="biz">${p.business_name}</p>
        <div class="muted small">${p.contact_name ? `${p.contact_name} · ` : ""}${p.city ? `${p.city}, ` : ""}${p.state}</div></div>
      <span class="pill ${p.score >= 9 ? "green" : ""}">${p.score}/10</span></div>
    <div class="meta"><span class="pill">${LABEL[p.industry]}</span><span class="pill">${p.track === "software" ? "Software" : "Website"}</span>
      ${v.email_on_page ? raw('<span class="pill green">Email verified</span>') : ""}
      ${quotesOk.length ? h`<span class="pill ${quotesOk.every(Boolean) ? "green" : "orange"}">Evidence ${quotesOk.filter(Boolean).length}/${quotesOk.length} found</span>` : ""}</div>
    ${(p.audit_findings || []).map((f) => h`<div class="finding"><div>${f.finding}</div><div class="quote">${f.evidence_quote}</div>
      <a class="small" href="${safeUrl(f.source_url)}" target="_blank" rel="noopener noreferrer">Source</a></div>`)}
    <div class="row"><span class="muted">Service</span><span style="text-align:right">${p.recommended_service}</span></div>
    <div class="row"><span class="muted">Est. value</span><span>${money(p.est_setup_value)} setup · ${money(p.est_monthly_value)}/mo</span></div>
    <div class="row"><span class="muted">Effort</span><span>${p.est_effort || "–"}</span></div>
    <div class="row"><span class="muted">Sends to</span><span class="small" style="text-align:right">${p.email}<br><a href="${safeUrl(p.email_source_url)}" target="_blank" rel="noopener noreferrer">where it's published</a></span></div>
    <div class="row"><span class="muted">Window</span><span class="small">${when(p.next_slot)} · ${localWhen(p.next_slot, p.timezone)} local</span></div>
    <div class="email"><div class="subj">${first.subject}</div>${first.body}</div>
    ${fus.length ? h`<details><summary>Follow-ups (${fus.length})</summary>${fus.map((m) => h`<div class="email"><div class="subj">Follow-up ${m.step}</div>${m.body}</div>`)}</details>` : ""}
    <div class="btns">
      <button class="btn" data-reject="${p.id}">Reject</button>
      <button class="btn" data-edit="${p.id}">Edit</button>
      <button class="btn green" data-approve="${p.id}">Approve</button></div>
    <label class="check" style="margin-top:10px"><input type="checkbox" data-select="${p.id}" ${state.selected.has(p.id) ? "checked" : ""}> Select for batch approval</label>
  </div>`;
}

// ---------- Rendering & events ----------
function badge(id, n) { const b = $("#" + id); b.textContent = n; b.hidden = !n; }
const TITLES = { today: "Today", review: "Review", scheduled: "Scheduled", replies: "Replies", analytics: "Analytics", settings: "Settings" };
let cache = {};

async function render() {
  $("#title").textContent = TITLES[tab];
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  try {
    const html = await views[tab]();
    $("#view").innerHTML = fmt(html);
  } catch (e) {
    $("#view").innerHTML = fmt(h`<div class="empty">${e.message}<br><button class="btn" id="retry" style="margin-top:12px">Retry</button></div>`);
  }
}

document.addEventListener("click", async (e) => {
  const t = e.target.closest("button, [data-go]");
  if (!t) return;
  const d = t.dataset;
  if (d.tab) { tab = d.tab; state.selected.clear(); return render(); }
  if (d.go) { tab = d.go; return render(); }
  if (t.id === "settingsBtn") { tab = "settings"; return render(); }
  if (t.id === "closeSettings") { tab = "today"; return render(); }
  if (t.id === "retry") return render();
  if (t.id === "showAll") { state.showAll = true; return render(); }

  if (t.id === "stopBtn") return act(() => api("stop", {}), "Sending stopped");
  if (t.id === "startBtn") return confirmSheet("Turn sending on?", "Approved emails will start going out in each prospect's window.", "Turn on", () => api("start", {}), "Sending on");
  if (t.id === "dryOff") return confirmSheet("Go live?", "Approved emails will go to prospects, not to you. Only do this after the dry run looks right.", "Go live", () => api("dry_run", { enabled: false }), "Live sending enabled");
  if (t.id === "dryOn") return act(() => api("dry_run", { enabled: true }), "Dry run on");
  if (d.setlimit) {
    const v = $(`[data-limit="${d.setlimit}"]`).value;
    return act(() => api("limit", { field: d.setlimit, value: Number(v) }), (r) => r.applied ? "Limit updated" : "Raise requested. Confirm it on Today.");
  }
  if (d.confirm) return act(() => api("limit_confirm", { id: d.confirm }), "Limit raised");
  if (d.cancel) return act(() => api("limit_cancel", { id: d.cancel }), "Cancelled");

  if (d.approve) return act(() => api("approve", { prospect_id: d.approve }), "Approved and scheduled");
  if (t.id === "batchApprove") {
    const ids = [...state.selected];
    return confirmSheet(`Approve ${ids.length}?`, "Each first email and its follow-ups will be scheduled.", "Approve all",
      async () => { const r = await api("approve", { prospect_ids: ids }); state.selected.clear(); return r; }, `Approved ${ids.length}`);
  }
  if (d.reject) return rejectSheet(d.reject);
  if (d.edit) return editSheet(d.edit);
  if (d.unschedule) return act(() => api("unschedule", { prospect_id: d.unschedule }), "Moved back to Review");
  if (d.day) return daySheet(d.day);
  if (d.tag === "opt_out") return confirmSheet("Opt out?", "This address is suppressed permanently and never contacted again.", "Opt out", () => api("tag", { event_id: d.event, tag: "opt_out" }), "Opted out");
  if (d.tag) return act(() => api("tag", { event_id: d.event, tag: d.tag }), d.tag === "opt_out" ? "Opted out. Never contacted again." : "Tagged");
  if (d.stage) return stageSheet(d.stage);
  if (t.id === "usageSave") return act(() => api("usage", { weekly_pct: Number($("#usagePct").value) }), "Logged");
  if (d.save) return saveEdits(d.save);
  if (d.doReject) return act(() => api("reject", { prospect_id: d.doReject, reason: d.reason }), "Rejected");
  if (t.id === "sheetCancel") return closeSheet();
});

document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.select) {
    t.checked ? state.selected.add(t.dataset.select) : state.selected.delete(t.dataset.select);
    const b = $("#batchApprove"); if (b) { $("#batchBar").hidden = !state.selected.size; b.textContent = `Approve selected (${state.selected.size})`; }
  }
  if (t.id === "since") { state.since = t.value; render(); }
});

function confirmSheet(title, text, label, fn, ok) {
  sheet(h`<h2>${title}</h2><p class="muted">${text}</p><div class="btns"><button class="btn" id="sheetCancel">Cancel</button><button class="btn primary" id="sheetOk">${label}</button></div>`);
  $("#sheetOk").onclick = () => act(fn, ok);
}

function rejectSheet(id) {
  const reasons = { wrong_fit: "Wrong fit", weak_evidence: "Weak evidence", factual_error: "Factual error", bad_email: "Bad email/contact", duplicate: "Duplicate", other: "Other" };
  sheet(h`<h2>Why reject?</h2><p class="muted small">This trains future research.</p>
    ${Object.entries(reasons).map(([k, v]) => h`<button class="btn block" style="margin-top:8px" data-do-reject="${id}" data-reason="${k}">${v}</button>`)}
    <button class="btn ghost block" id="sheetCancel">Cancel</button>`);
}

function findProspect(id) { return (cache.queue?.cards || []).find((c) => c.id === id); }

function editSheet(id) {
  const p = findProspect(id); if (!p) return toast("Reload and try again");
  sheet(h`<h2>Edit emails</h2><p class="muted small">Edits move the email back to draft. Approve again after saving.</p>
    ${p.messages.map((m) => h`<label>${m.step === 0 ? "First email" : `Follow-up ${m.step}`} · subject
      <input type="text" maxlength="90" data-subj="${m.id}" value="${m.subject}"></label>
      <textarea maxlength="1400" data-body="${m.id}">${m.body}</textarea>`)}
    <div class="btns"><button class="btn" id="sheetCancel">Cancel</button><button class="btn primary" data-save="${id}">Save</button></div>`);
}

async function saveEdits(id) {
  const p = findProspect(id);
  try {
    for (const m of p.messages) {
      const subject = $(`[data-subj="${m.id}"]`).value, body = $(`[data-body="${m.id}"]`).value;
      if (subject !== m.subject || body !== m.body) await api("edit", { message_id: m.id, subject, body });
    }
    toast("Saved"); closeSheet(); render();
  } catch (e) { toast(e.message); }
}

function daySheet(id) {
  sheet(h`<h2>Send no earlier than</h2><input type="date" id="dayPick"><p class="muted small">It still waits for that prospect's industry window.</p>
    <div class="btns"><button class="btn" id="sheetCancel">Cancel</button><button class="btn primary" id="dayOk">Set</button></div>`);
  $("#dayOk").onclick = () => act(() => api("set_day", { prospect_id: id, date: $("#dayPick").value || null }), "Updated");
}

function stageSheet(id) {
  sheet(h`<h2>Update pipeline</h2>
    <label>Stage<select id="stg">${["replied", "positive", "meeting", "proposal", "won", "lost"].map((s) => h`<option>${s}</option>`)}</select></label>
    <label>Proposal value ($)<input type="number" id="pv"></label>
    <label>Won: setup fee ($)<input type="number" id="ws"></label>
    <label>Won: monthly ($/mo)<input type="number" id="wm"></label>
    <div class="btns"><button class="btn" id="sheetCancel">Cancel</button><button class="btn primary" id="stgOk">Save</button></div>`);
  const n = (sel) => $(sel).value === "" ? null : Number($(sel).value);
  $("#stgOk").onclick = () => act(() => api("stage", { prospect_id: id, stage: $("#stg").value, proposal_value: n("#pv"), won_setup: n("#ws"), won_mrr: n("#wm") }), "Pipeline updated");
}

document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
render();
