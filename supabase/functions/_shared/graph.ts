// Microsoft Graph client: app-only (client credentials) with a certificate assertion.
// Permissions are granted ONLY through Exchange RBAC for Applications, scoped to one mailbox:
//   Application Mail.Send + Application Mail.ReadBasic. No message bodies are ever read.
import { importPKCS8, SignJWT } from "npm:jose@5.9.6";

const TENANT_ID = Deno.env.get("MS_TENANT_ID")!;
const CLIENT_ID = Deno.env.get("MS_CLIENT_ID")!;
const CERT_KEY_PEM = Deno.env.get("MS_CERT_PRIVATE_KEY")!; // PKCS#8 PEM
const CERT_THUMBPRINT = Deno.env.get("MS_CERT_THUMBPRINT_B64URL")!; // base64url SHA-1 thumbprint (x5t)
export const MAILBOX = Deno.env.get("MS_MAILBOX") ?? "christina@promedigital.com";

const GRAPH = "https://graph.microsoft.com/v1.0";
let cached: { token: string; exp: number } | null = null;

export class GraphError extends Error {
  constructor(public status: number, public body: string) {
    super(`Graph ${status}: ${body.slice(0, 300)}`);
  }
}

async function getToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp - 120 > now) return cached.token;
  const tokenUrl = `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`;
  const key = await importPKCS8(CERT_KEY_PEM.replace(/\\n/g, "\n"), "RS256");
  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT", x5t: CERT_THUMBPRINT })
    .setIssuer(CLIENT_ID).setSubject(CLIENT_ID).setAudience(tokenUrl)
    .setJti(crypto.randomUUID()).setNotBefore(now - 30).setIssuedAt(now).setExpirationTime(now + 300)
    .sign(key);
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      scope: "https://graph.microsoft.com/.default",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
    }),
  });
  if (!res.ok) throw new GraphError(res.status, await res.text());
  const j = await res.json();
  cached = { token: j.access_token, exp: now + Number(j.expires_in ?? 3600) };
  return cached.token;
}

export async function graph(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getToken();
  const res = await fetch(path.startsWith("http") ? path : `${GRAPH}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new GraphError(res.status, await res.text());
  return res;
}

const mb = () => `/users/${encodeURIComponent(MAILBOX)}`;

/** New email. Plain text only: no tracking, no attachments. */
export async function sendMail(to: string, subject: string, text: string, sendId: string) {
  await graph(`${mb()}/sendMail`, {
    method: "POST",
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "Text", content: text },
        toRecipients: [{ emailAddress: { address: to } }],
        internetMessageHeaders: [{ name: "X-Prome-Send-Id", value: sendId }],
      },
      saveToSentItems: true,
    }),
  });
}

/** Threaded follow-up: reply to our previous sent message, addressed explicitly to the prospect. */
export async function replyTo(previousGraphId: string, to: string, text: string) {
  await graph(`${mb()}/messages/${encodeURIComponent(previousGraphId)}/reply`, {
    method: "POST",
    body: JSON.stringify({
      message: { toRecipients: [{ emailAddress: { address: to } }] },
      comment: text,
    }),
  });
}

export type SentItem = {
  id: string; subject: string; sentDateTime: string; conversationId: string;
  internetMessageId: string; toRecipients: { emailAddress: { address: string } }[];
};

/** Locate a message we just sent (sendMail returns no id). Matches recipient + subject, newest first. */
export async function findSent(to: string, subjectContains: string, sinceIso: string): Promise<SentItem | null> {
  const q = new URLSearchParams({
    $select: "id,subject,sentDateTime,conversationId,internetMessageId,toRecipients",
    $orderby: "sentDateTime desc",
    $top: "25",
  });
  const res = await graph(`${mb()}/mailFolders/SentItems/messages?${q}`);
  const items: SentItem[] = (await res.json()).value ?? [];
  const toL = to.toLowerCase();
  return items.find((m) =>
    m.sentDateTime >= sinceIso &&
    m.subject?.includes(subjectContains) &&
    m.toRecipients?.some((r) => r.emailAddress.address.toLowerCase() === toL)
  ) ?? null;
}

export type InboxItem = {
  id: string; subject: string | null; receivedDateTime: string; conversationId: string;
  from?: { emailAddress: { address: string; name?: string } };
  "@removed"?: unknown;
};

/** Header-level delta sync of a folder. Returns items and the next deltaLink. */
export async function delta(folder: "Inbox" | "JunkEmail", deltaLink: string | null, sinceIso: string) {
  let url = deltaLink ?? `${GRAPH}${mb()}/mailFolders/${folder}/messages/delta?` + new URLSearchParams({
    $select: "id,subject,receivedDateTime,conversationId,from",
    $filter: `receivedDateTime ge ${sinceIso}`,
  });
  const items: InboxItem[] = [];
  for (let page = 0; page < 20; page++) {
    const j = await (await graph(url, { headers: { Prefer: "odata.maxpagesize=50" } })).json();
    items.push(...(j.value ?? []));
    if (j["@odata.nextLink"]) { url = j["@odata.nextLink"]; continue; }
    return { items, deltaLink: j["@odata.deltaLink"] as string };
  }
  return { items, deltaLink: url }; // resume next run
}
