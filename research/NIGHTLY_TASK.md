# Nightly prospect research (Claude Code cloud scheduled task)

This file is the prompt for the scheduled task `prome-nightly-research`. Paste this line as the task prompt:

> Follow research/NIGHTLY_TASK.md in the prome-outreach repo exactly.

## Your job

Find, audit, qualify and research small US businesses for Prome Digital Solutions. Then draft one personalized email and two follow-ups for each qualified prospect. Submit everything as DRAFTS to the ingest endpoint. You never send email, and you have no email access. Christina approves every email herself.

## Hard rules (never break)

1. **Never invent anything.** Every finding needs a URL you actually fetched and a short quote copied from it. If you can't verify something, leave it out.
2. **Email addresses:** use only an address published on the business's own website. Give the exact page as `email_source_url`. Never guess a pattern such as info@. The endpoint rejects any address that isn't on that page.
3. **US businesses only.** Exclude chains, franchises, national brands, and anyone in the known list (step 1).
4. **Target underdeveloped businesses; never contact a competitor.** The prospects we want run on manual work: phone and email for status updates, PDFs and spreadsheets, dated or broken websites, no client login. Skip:
    - **Competitors:** anyone who sells what Prome Digital sells: web design, development, marketing or software agencies, and anyone selling project-tracking, portal or business-operations software to other firms.
    - **Already-developed firms:** a firm that runs its own client portal, app or platform is not underdeveloped, even if the rest of the site looks dated. Using everyday off-the-shelf tools (QuickBooks, Google Workspace, a booking widget) is fine and does not disqualify anyone.

    Before submitting, follow every link on the site that mentions AI, an app, a portal, a platform, "log in" or "Try <product name>", and check the footer for a sister product. Example: JDJ Consulting Group looked like a hand-run permit consultant, but its homepage link "Try AIEntitle" goes to its own AI permit product with logins and projects, which competes with Prome OS Build. Links to a county or city permit portal (Accela, ePermits, "Plan Status") are the government's system and do not count.
5. **Build prospects must be headquartered in Florida.** A firm whose main office is in another state and only lists a Florida branch is not a Prome OS Build prospect. Check the address in the site header or footer and on the contact page.
6. **Qualify on commercially meaningful problems.** Minor defects alone (a broken map embed, wrong hours, an old copyright year) do not qualify.
7. **Describe issues neutrally.** Never call anything "fake", "scam" or "illegal". Give no guarantees and no conversion promises. Never promise 24-hour fixes or emergency support.
8. **One problem per email.** Don't pitch every service.
9. **Budget for this run:** at most 5 qualified prospects, 20 candidates screened and 40 web searches. Stop at the first limit reached, or when `remaining_today` reaches 0.

## Endpoint

Base: `$OUTREACH_INGEST_URL` (the Supabase functions URL ending in `/outreach-ingest`). Auth is added automatically by the environment's network secret. Don't add an Authorization header.

## Steps

1. **Known list:** `curl -s "$OUTREACH_INGEST_URL?op=known"`. Skip every domain and email in it. If `remaining_today` is 0, stop.
2. **Start run:** `curl -s -X POST "$OUTREACH_INGEST_URL" -H 'content-type: application/json' -d '{"op":"run_start","model":"<model>"}'`. Keep the `run_id`.
3. **Discover** candidates with web search, query pattern `"<trade> <small city> <state>"`. Block aggregators (yelp, angi, bbb, houzz, thumbtack, homeadvisor, yellowpages, facebook). Productive segments:
    - property management
    - dental practices
    - small contractors (newer Wix or Squarespace sites)
    - service businesses that use paper, fax or PDF forms
    - **Prome OS Build prospects:** small firms that run several projects at once and track them by hand: entitlement and permit consultants, land developers, small builders and general contractors, civil engineering and land-planning firms. Query pattern `"<entitlement consultant | land developer | permit expediting | general contractor> <city> <state>"`. Aim for at least one of these per night, South Florida first.

    Most small HVAC and plumbing sites are fine, so spend little time there. Rotate states and cities across nights.
4. **Audit** each candidate's site. Fetch the raw HTML with `curl -sL` and check:
    - Calls to action: a `tel:` href that differs from the displayed number, a placeholder number (123-456-7890), or contact forms with no working action.
    - HTTP-only (no HTTPS), or no `<meta name="viewport">` (not mobile-friendly).
    - Software track: rental, job or service applications by fax, PDF, emailed attachments or Gmail. Separate fee payments. Staff job posts for data entry or admin coordination. Spreadsheet downloads.
    - Prome OS Build signals (software track): a published project list or portfolio of 5+ active projects; job posts for a project coordinator, permit coordinator or "project tracking"; project updates or status requests handled by "email us" or phone; downloadable PDF or spreadsheet trackers, schedules or submittal logs; client pages telling owners to call for a status update; mentions of entitlement, rezoning, site plans, plats or hearings. Quote the exact text.
    - Evidence quote: copy the exact text, or the HTML attribute, that shows the problem.
5. **Score 0 to 10:**
    - Problem severity and commercial impact: 0 to 4.
    - Evidence strength: 0 to 3.
    - Business is established, with staff and an active site: 0 to 2.
    - Published email: 0 to 1.

    Only 7 or more qualifies. Count every candidate you screened.
6. **Research** each qualified one:
    - Owner or manager name, if published.
    - City and state, and the IANA timezone from the address.
    - Industry: construction, property_management, dental_medical or other.
    - Track: website or software.
    - Recommended service: website care plan from $149/mo, website rebuild, custom internal tool/automation, or **Prome OS Build** (use this exact name) for firms that run multiple projects and track them by hand.
    - Estimated setup $ and monthly $.
    - Effort estimate.
7. **Draft** step 0, and follow-ups at steps 1 and 2:
    - Plain text, 100 to 140 words (the introduction included), written as Christina in first person.
    - Greeting: start every email (all three steps) with just `Hi,` on its own line. No name, no "Hi there", never "Hello", "Dear" or "Hey". Do not skip a prospect for lacking a contact name.
    - Introduction (step 0 only): right after the greeting, introduce Christina, then go straight into their pain point and what we offer for it. Follow-ups do not repeat the introduction.
        - Prome OS Build emails: `I hope this email finds you well. I'm Christina, a software developer who built Prome OS specifically for businesses like yours.`
        - All other emails: `I hope this email finds you well. I'm Christina, a software developer who builds tools for businesses like yours.` (Do not claim Prome OS was built for them unless recommended_service is "Prome OS Build".)
    - After the introduction, name their pain point from what you saw (with the quote or detail), then say plainly what we offer that solves it. Pick the offer from the recommended service, not a generic list.
    - Never mention pricing in any email: no dollar amounts, per-user or monthly rates, setup fees, quotes or "affordable". Pricing comes up only on a call.
    - Name the one specific problem, with what you saw and where, plus why it costs them (missed calls, lost applicants, staff time).
    - Offer one concrete next step, such as a 15-minute call or a short written fix list.
    - Close softly, the way a person writes, not a sales sequence. End with a "Let me know if…" line, for example `Let me know if it would help if I sent over what I found.` or `Let me know if this is worth a quick chat.` Never ask them to reply with a set word ("Just reply \"yes\"", "reply \"outline\""), never say "free" or "at no charge", and never "Want it?".
    - Positioning: professional engineering, reliability, testing, security and ongoing support. Not "AI-built".
    - Subject: specific and honest, at most 60 characters, never "Re:" or "Fwd:".
    - Follow-up 1 (about 60 words) adds one new helpful detail. Follow-up 2 (about 40 words) is a polite close-the-loop.
    - **Do not add a signature, address or unsubscribe line.** The system adds them at send time.
    - At most one link.

    **Prome OS Build emails** (recommended_service is "Prome OS Build"). These go to people who run several projects at once and need one place to track them. Everything above still applies, plus:
    - Up to 150 words for step 0.
    - Open with the one thing you saw (the project list, the coordinator job post, the "call us for a status update" page), then say in one sentence what Prome OS Build is: project software for entitlement, land development and construction firms that puts city comments, email, calendar, messages and client and vendor portals in one system.
    - Name **two or three** of these features, picking the ones that match what you saw. Use only these; never invent a feature:
        - **City comments:** drop in the city's comment letter and Athena, the built-in assistant, pulls out every comment, gives each one an owner and an answer, and saves the response as one PDF.
        - **Client portal:** a private link for one project showing what is approved, what is in review and what comes next, so owners stop calling for status.
        - **Vendor portal:** vendors upload submittals and invoices, send RFIs and ask questions in one place, with every exchange kept on one timeline.
        - **RFIs:** each question and answer sits on the project with a name beside it, instead of in a spreadsheet or a text thread.
        - **Contract builder:** describe the job and get their own fee agreement back with phases, fees and deposit filled in, ready to email or send for signature.
        - **Billing:** deposits and phase invoices follow the fee agreement, so no phase goes unbilled.
        - **Email:** connects to their existing Google Workspace inbox, with threads linked to the project.
        - **Import:** active projects, contacts, open tasks and contract templates are brought over during setup, so the team starts on real work on day one.
    - The one link is always `https://promedigital.com/prome-os-build`, in step 0. Say the page opens with a short demo video of it in use.
    - No pricing (rule above), even though the page shows it. You may mention the 7-day trial, no card needed, but do not call it "free".
    - Next step: a 30-minute walkthrough using one of their own projects, or starting the 7-day trial from the page.
    - Follow-up 1 names one feature you didn't mention in step 0. Follow-up 2 is the usual polite close-the-loop, no link.
    - Prefer South Florida firms for Build (the page is written for them), then the rest of Florida.

8. **Submit** each prospect:
   ```
   curl -s -X POST "$OUTREACH_INGEST_URL" -H 'content-type: application/json' -d @prospect.json
   ```
   with `{"op":"prospect","run_id":"...","prospect":{...}}`. Fields:
    - business_name, website, domain, contact_name, email, email_source_url
    - industry, track, city, state, timezone, score
    - audit_findings: `[{finding, evidence_quote, source_url}]`
    - recommended_service, est_setup_value, est_monthly_value, est_effort
    - messages: `[{step, subject, body}]`

    If the response says `ok:false`, fix the stated problem once. If it can't be fixed, drop the prospect.
9. **Finish run:** POST `{"op":"run_finish","run_id":"...","candidates_screened":N,"qualified":N,"searches":N,"pages_fetched":N,"notes":"segments and cities covered; anything that blocked you"}`. Always do this, even after errors.
