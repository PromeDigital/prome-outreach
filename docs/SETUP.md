# Prome Outreach: setup (your manual steps)

About 75 minutes total, in this order. Nothing sends to a prospect until step 9. Secrets go only into the places named here: never into git, chat, or the website.

Supabase project: **promeos-stack** (`chdgrgnkiselfzffrkcx`). Everything lives in its own `outreach` schema and can't touch PromeOS tables.

---

## 1/9: Certificate (5 min, on your Mac)

```bash
mkdir -p ~/prome-outreach-cert && cd ~/prome-outreach-cert
openssl req -x509 -newkey rsa:2048 -nodes -days 730 -subj "/CN=prome-outreach" -keyout key.pem -out cert.crt
# x5t thumbprint (needed in step 4):
openssl x509 -in cert.crt -outform der | openssl dgst -sha1 -binary | openssl base64 | tr '+/' '-_' | tr -d '='
```

- `key.pem` is the private key. Keep it out of iCloud or shared folders. Delete it after step 4.
- Set a calendar reminder for 23 months from now to rotate the certificate.

## 2/9: Entra app (10 min, entra.microsoft.com)

1. App registrations → New registration → name `Prome Outreach`, single tenant, no redirect URI.
2. Certificates & secrets → Certificates → upload `cert.crt`. **Do not** create a client secret.
3. API permissions → **remove** the default `User.Read`. Add **nothing**. Mailbox access comes only from step 3.
4. Copy the **Application (client) ID** and the **Directory (tenant) ID**.
5. Enterprise applications → Prome Outreach → copy its **Object ID** (this one, not the app registration's).

Kill switch: Enterprise applications → Prome Outreach → Properties → "Enabled for users to sign in?" = **No** stops all access instantly.

## 3/9: Limit the app to your mailbox only (10 min, PowerShell)

```powershell
Install-Module ExchangeOnlineManagement -Scope CurrentUser   # first time only
Connect-ExchangeOnline -UserPrincipalName christina@promedigital.com

$appId = "<Application (client) ID>"
$objId = "<Enterprise app Object ID>"
New-ServicePrincipal -AppId $appId -ObjectId $objId -DisplayName "Prome Outreach"
New-ManagementScope -Name "Prome Outreach mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'christina@promedigital.com'"
New-ManagementRoleAssignment -App $appId -Role "Application Mail.Send"      -CustomResourceScope "Prome Outreach mailbox"
New-ManagementRoleAssignment -App $appId -Role "Application Mail.ReadBasic" -CustomResourceScope "Prome Outreach mailbox"

# Verify: christina@ = InScope True; any other mailbox = InScope False
Test-ServicePrincipalAuthorization -Identity $appId -Resource christina@promedigital.com
```

- `Mail.ReadBasic` reads sender, subject, and date. It never reads message bodies.
- Permission changes can take up to 2 hours to take effect.

## 4/9: Supabase database + secrets (15 min)

1. Supabase dashboard → promeos-stack → SQL editor: paste and run `supabase/migrations/0001` → `0002` → `0003`, in order. Skip `0004` for now.
   **Do not** use `supabase db push` from this repo: it would write to the shared migration history and break PromeOS's auto-deploy (`db push` in its GitHub Action).
2. SQL editor: set the app role's password. Generate it with `openssl rand -hex 24`.
   ```sql
   alter role outreach_app password '<generated>';
   ```
3. Edge Functions → Secrets: add each of these.

| Name | Value |
|---|---|
| MS_TENANT_ID | Directory (tenant) ID |
| MS_CLIENT_ID | Application (client) ID |
| MS_CERT_PRIVATE_KEY | full contents of key.pem |
| MS_CERT_THUMBPRINT_B64URL | output of the step 1 thumbprint command |
| MS_MAILBOX | christina@promedigital.com |
| OUTREACH_DB_URL | `postgresql://outreach_app.chdgrgnkiselfzffrkcx:<password>@<pooler-host>:6543/postgres` (Connect → Transaction pooler) |
| CRON_SECRET | `openssl rand -hex 32` |
| INGEST_TOKEN | `openssl rand -hex 32` |
| DASHBOARD_TOKEN | `openssl rand -hex 32` |
| CAN_SPAM_ADDRESS | your mailing address, on one line. **Only here.** |
| OWNER_EMAIL | the email you sign in to PromeOS with (only this account can use Outreach) |
| ALLOWED_ORIGINS | https://promedig.promedigital.com |
| DASHBOARD_URL | https://promedig.promedigital.com/outreach |

`DASHBOARD_TOKEN` is only for the optional standalone site in step 6B. Keep `CRON_SECRET` and `INGEST_TOKEN` in your password manager. They're needed again in steps 5–7.

## 5/9: Deploy functions + schedules (10 min, terminal in the repo)

```bash
npx supabase login
npx supabase link --project-ref chdgrgnkiselfzffrkcx
for f in outreach-send-due outreach-poll-inbox outreach-ingest outreach-daily outreach-click; do
  npx supabase functions deploy $f --no-verify-jwt   # cron/public: each function checks its own token
done
npx supabase functions deploy outreach-dashboard     # keeps the gateway JWT check (verify_jwt = true, as live)
```

Then, in the SQL editor:

```sql
select vault.create_secret('<CRON_SECRET>', 'outreach_cron_secret');
select vault.create_secret('https://chdgrgnkiselfzffrkcx.supabase.co/functions/v1', 'outreach_functions_url');
```

Then run `supabase/migrations/0004_cron.sql`.

## 6/9: Approval screen on your iPhone

**6A: PromeOS (default, 2 min).** After the PromeOS pull request is merged, open promedig.promedigital.com/outreach on your iPhone → Share → **Add to Home Screen**. Nothing else to set up.

**6B: standalone site (only if you don't use PromeOS for this; 15 min, Cloudflare)**

1. Terminal: `cd dashboard && npx wrangler pages deploy public --project-name prome-outreach`
2. Pages → prome-outreach → Custom domains → add `approve.promedigital.com`.
3. Zero Trust → Settings → Authentication → enable **One-time PIN**.
4. Zero Trust → Access → Applications → Add → Self-hosted:
   - Domain: `approve.promedigital.com`. Session: 7 days.
   - Policy: Allow, Include **Emails** = christina@promedigital.com. Nobody else.
   - Copy the **Application Audience (AUD) tag**.
5. Pages → Settings → Variables (Production):
   - `ACCESS_TEAM_DOMAIN` = `https://<team>.cloudflareaccess.com`
   - `ACCESS_AUD`
   - `ALLOWED_EMAIL` = christina@promedigital.com
   - `SUPABASE_FN_URL` = `https://chdgrgnkiselfzffrkcx.supabase.co/functions/v1/outreach-dashboard`
   - `DASHBOARD_TOKEN`, marked as Secret
   
   Then redeploy.
6. iPhone Safari → open approve.promedigital.com → enter the PIN from email → Share → **Add to Home Screen**.

## 7/9: Nightly research task (10 min, claude.ai/code)

1. Environments → New → `prome-research`:
   - Network: **Full**, so it can fetch business websites.
   - Env var: `OUTREACH_INGEST_URL=https://chdgrgnkiselfzffrkcx.supabase.co/functions/v1/outreach-ingest`
   - Network secret for host `chdgrgnkiselfzffrkcx.supabase.co`: header `Authorization: Bearer <INGEST_TOKEN>`.
   - No connectors.
2. Scheduled tasks → New:
   - repo `PromeDigital/prome-outreach`, environment `prome-research`, model Sonnet
   - schedule weekdays **2:07 AM ET**
   - prompt: `Follow research/NIGHTLY_TASK.md in the prome-outreach repo exactly.`
3. Click **Run now** once. Check the dashboard Review tab the next morning.
4. Claude Settings → Usage: confirm **extra usage is off**.

What the task can reach: create draft prospects, and nothing else. It can't approve, send, or read your mail.

## 8/9: Microsoft 365 backstop (5 min, security.microsoft.com)

Policies → Anti-spam → Create outbound policy `Prome Outreach cap`:
- applies to christina@promedigital.com
- external recipients per hour **40**, daily recipients **150**
- action: **Restrict the user from sending mail until the following day**

This is far above the app's own 5–20/day limits. It only exists in case of a bug.

## 9/9: Dry run → live

- **Days 1–2 (dry run).** Dashboard → Settings → **Turn on**. Dry run stays on, so every approved email goes to *you* with "[DRY RUN for …]" in the subject. Approve 3–5 per day. Check:
  - the wording
  - the footer (address + opt-out line)
  - the send times
  - the 7 AM and 6 PM emails
- **Day 3 (go live).** Settings → **Go live**. You'll be asked to sign in again. From then on, approved emails go to prospects: at most 5 new per day, only in each prospect's industry window.
- **Emergency stop.** The red button on Today. It works instantly. Sending also stops by itself on 2 bounces in a day, or on any send error it can't confirm.

## Weekly (2 min)
- Analytics → Claude usage: log the weekly % from claude.ai. Keep research under about 25%.
- Raise limits only via Settings. Every raise needs a fresh sign-in, and the hard cap is 20.

## Link-click counting (migration 0006, function outreach-click)

Open tracking is deliberately not used (it needs HTML and a pixel, hurts deliverability, and miscounts).
Instead the one link in the first email, `https://promedigital.com/prome-os-build`, gets `?r=<token>`
appended at send time. The token is random per message, never the address or name. The page's own
JavaScript sends it to `outreach-click` (public, `--no-verify-jwt`, CORS only for promedigital.com,
always 204) and then removes `r` from the address bar. Link scanners don't run JavaScript, so they
can't fake clicks; clicks within 60 s of the send and repeats within 30 min are ignored.

- Apply `0006_link_clicks.sql` in the SQL editor (not `db push`) BEFORE deploying the functions.
- Deploy `outreach-click`, `outreach-send-due` and `outreach-dashboard` (both import `_shared/send.ts`).
- Optional secret `CLICK_ORIGINS` (default `https://promedigital.com,https://www.promedigital.com`).
- If the column is missing or anything about tagging fails, the email is sent with the plain link.

