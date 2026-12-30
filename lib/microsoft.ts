import { env } from "cloudflare:workers";

const tenant = () => String(env.MS_TENANT_ID || "common");
export const microsoftConfigured = () => Boolean(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.CRM_TOKEN_ENCRYPTION_KEY);
// Mail.Send lets sequences send from the connected mailbox. Accounts connected before it was added keep the
// read-only scopes until their owner reconnects, so a refresh asks only for what was granted.
const READ_SCOPES = "offline_access User.Read Mail.Read Calendars.Read";
export const MICROSOFT_SCOPES = `${READ_SCOPES} Mail.Send`;
export const canSendMail = (grantedScopes: string) => /(^|[\s/])mail\.send(\s|$)/i.test(String(grantedScopes || ""));
export const microsoftRedirect = (origin: string) => `${origin}/api/microsoft/callback`;

function bytes(value: string) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
function encoded(value: Uint8Array) { let raw = ""; value.forEach(v => raw += String.fromCharCode(v)); return btoa(raw); }
async function cryptoKey() { return crypto.subtle.importKey("raw", bytes(String(env.CRM_TOKEN_ENCRYPTION_KEY)), "AES-GCM", false, ["encrypt", "decrypt"]); }
export async function encryptToken(value: string) { const iv = crypto.getRandomValues(new Uint8Array(12)); const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cryptoKey(), new TextEncoder().encode(value))); return `${encoded(iv)}.${encoded(ciphertext)}`; }
export async function decryptToken(value: string) { const [iv, ciphertext] = value.split("."); const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv) }, await cryptoKey(), bytes(ciphertext)); return new TextDecoder().decode(plain); }

export function authorizeUrl(origin: string, state: string) {
  const url = new URL(`https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/authorize`);
  url.searchParams.set("client_id", String(env.MS_CLIENT_ID)); url.searchParams.set("response_type", "code"); url.searchParams.set("redirect_uri", microsoftRedirect(origin));
  url.searchParams.set("response_mode", "query"); url.searchParams.set("scope", MICROSOFT_SCOPES); url.searchParams.set("state", state); return url.toString();
}

export async function exchangeCode(origin: string, code: string) {
  const body = new URLSearchParams({ client_id: String(env.MS_CLIENT_ID), client_secret: String(env.MS_CLIENT_SECRET), grant_type: "authorization_code", code, redirect_uri: microsoftRedirect(origin), scope: MICROSOFT_SCOPES });
  const response = await fetch(`https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  const data = await response.json() as Record<string, unknown>; if (!response.ok) throw new Error(String(data.error_description || "Microsoft authorization failed.")); return data;
}

export async function refreshMicrosoft(refreshToken: string, grantedScopes = "") {
  const body = new URLSearchParams({ client_id: String(env.MS_CLIENT_ID), client_secret: String(env.MS_CLIENT_SECRET), grant_type: "refresh_token", refresh_token: refreshToken, scope: canSendMail(grantedScopes) ? MICROSOFT_SCOPES : READ_SCOPES });
  const response = await fetch(`https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  const data = await response.json() as Record<string, unknown>; if (!response.ok) throw Object.assign(new Error(String(data.error_description || "Microsoft token refresh failed.")), { code: String(data.error || ""), status: response.status }); return data;
}

export const GRAPH = "https://graph.microsoft.com/v1.0";
// immutableIds: message ids that stay the same when Outlook moves the message to another folder.
const prefer = (immutableIds: boolean) => `outlook.timezone="UTC", outlook.body-content-type="text"${immutableIds ? ', IdType="ImmutableId"' : ""}`;
export async function graph(path: string, token: string, immutableIds = false) { const response = await fetch(`${GRAPH}${path}`, { headers: { authorization: `Bearer ${token}`, Prefer: prefer(immutableIds) } }); const data = await response.json() as Record<string, unknown>; if (!response.ok) throw Object.assign(new Error(String((data.error as { message?: string } | undefined)?.message || "Microsoft Graph request failed.")), { status: response.status }); return data; }
export type GraphReply = { status: number; body: Record<string, unknown> };
/** Up to 20 GETs in one request; replies come back in the order asked. An expired token throws like graph(). */
export async function graphBatch(paths: string[], token: string, immutableIds = false): Promise<GraphReply[]> {
  const requests = paths.map((url, id) => ({ id: String(id), method: "GET", url, headers: { Prefer: prefer(immutableIds) } }));
  const response = await fetch(`${GRAPH}/$batch`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ requests }) });
  const data = await response.json() as { responses?: Array<{ id: string; status: number; body?: Record<string, unknown> }>; error?: { message?: string } };
  if (!response.ok) throw Object.assign(new Error(data.error?.message || "Microsoft Graph request failed."), { status: response.status });
  const byId = new Map((data.responses || []).map(reply => [reply.id, reply]));
  return requests.map(({ id }) => {
    const reply = byId.get(id), status = reply?.status ?? 503;
    if (status === 401) throw Object.assign(new Error("Microsoft rejected the access token."), { status });
    return { status, body: reply?.body || {} };
  });
}

/** Sends one HTML email from the signed-in mailbox (POST /me/sendMail; Graph answers 202 with no body). The copy is kept in Sent Items. */
export async function sendMicrosoftMail(token: string, message: { to: string; subject: string; html: string }) {
  const response = await fetch(`${GRAPH}/me/sendMail`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ message: { subject: message.subject, body: { contentType: "HTML", content: message.html }, toRecipients: [{ emailAddress: { address: message.to } }] }, saveToSentItems: true }) });
  if (response.ok) return;
  let detail = "";
  try { detail = String(((await response.json()) as { error?: { message?: string } }).error?.message || ""); } catch { /* empty body */ }
  throw Object.assign(new Error(detail || `Microsoft could not send the email (HTTP ${response.status}).`), { status: response.status });
}
