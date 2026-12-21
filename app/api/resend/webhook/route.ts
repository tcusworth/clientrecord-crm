import { env } from "cloudflare:workers";
import { isOwnEmail, verifyResendWebhook } from "@/lib/resend";

type Webhook = { type?: string; created_at?: string; data?: { broadcast_id?: string; email_id?: string; to?: string[]; bounce?: { type?: string }; tags?: Record<string, string> } };

const FAILURES = ["email.bounced", "email.complained", "email.suppressed"];

function suppress(recipient: string, reason: string, occurredAt: string) {
  const email = recipient.trim().toLowerCase();
  return [
    env.DB.prepare("INSERT INTO suppressions (email,reason,source,created_at,removed_at) VALUES (?,?,'Resend',datetime('now'),NULL) ON CONFLICT(email) DO UPDATE SET reason=excluded.reason,source='Resend',created_at=datetime('now'),removed_at=NULL").bind(email,reason),
    env.DB.prepare("UPDATE contacts SET subscribed=0,suppression_reason=?,suppressed_at=datetime('now'),updated_at=datetime('now') WHERE lower(email)=?").bind(reason,email),
    env.DB.prepare("INSERT INTO consent_events (email,status,reason,source,occurred_at) VALUES (?,'Unsubscribed',?,'Resend',?)").bind(email,reason,occurredAt),
  ];
}

// Logs the failure and suppresses the recipient for every kind of email we send: campaigns, sequences and one-to-one.
// Both happen in one batch, so a retried webhook either finds the log row (already handled) or redoes everything.
async function recordFailure(event: Webhook, type: string, occurredAt: string, payload: string) {
  const reason = type.replace("email.",""), emailId = event.data?.email_id || null, bounceType = event.data?.bounce?.type;
  // Temporary bounces (full mailbox, greylisting) are logged only; the address may still work.
  const permanent = type !== "email.bounced" || !bounceType || bounceType === "Permanent", logged = permanent ? reason : "bounced (temporary)";
  for (const recipient of event.data?.to || []) {
    if (emailId && await env.DB.prepare("SELECT id FROM delivery_logs WHERE status='Failed' AND kind='webhook' AND external_id=? AND recipient=? AND error=?").bind(emailId,recipient,logged).first()) continue;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO delivery_logs(provider,kind,status,recipient,external_id,error,context,created_at) VALUES ('resend','webhook','Failed',?,?,?,?,datetime('now'))").bind(recipient,emailId,logged,payload.slice(0,32000)),
      ...(permanent ? suppress(recipient,reason,occurredAt) : []),
    ]);
  }
}

export async function POST(request: Request) {
  const payload = await request.text();
  if (!(await verifyResendWebhook(payload, request.headers))) return new Response("Invalid webhook", { status: 400 });
  const event = JSON.parse(payload) as Webhook;
  const broadcastId = event.data?.broadcast_id;
  if (!event.type?.startsWith("email.")) return Response.json({ accepted: true });
  const recipient = event.data?.to?.[0] || null, occurredAt = event.created_at || new Date().toISOString();
  const campaign = broadcastId ? await env.DB.prepare("SELECT id FROM campaigns WHERE resend_broadcast_id=?").bind(broadcastId).first<{ id: number }>() : null;
  // Ignore mail that other apps on the same Resend account sent: ours is one of our campaigns or carries our tag.
  if (!campaign && !isOwnEmail(event.data?.tags)) return Response.json({ accepted: true });
  if (FAILURES.includes(event.type)) await recordFailure(event,event.type,occurredAt,payload);
  if (!campaign) return Response.json({ accepted: true });
  const eventId = request.headers.get("svix-id") || `${event.type}:${event.data?.email_id}:${event.created_at}`;
  const inserted = await env.DB.prepare("INSERT OR IGNORE INTO campaign_events (campaign_id,provider_event_id,type,email_id,recipient,occurred_at,payload) VALUES (?,?,?,?,?,?,?)").bind(campaign.id,eventId,event.type,event.data?.email_id||null,recipient,occurredAt,payload).run();
  if (Number(inserted.meta.changes || 0) === 0) return Response.json({ accepted: true, duplicate: true });
  const columns: Record<string,string> = { "email.delivered":"delivered_count", "email.opened":"opened_count", "email.clicked":"clicked_count", "email.bounced":"bounced_count", "email.complained":"complained_count" };
  const column = columns[event.type];
  if (column) await env.DB.prepare(`UPDATE campaigns SET ${column}=${column}+1,status='Sent',sent_at=COALESCE(sent_at,?),updated_at=datetime('now') WHERE id=?`).bind(occurredAt,campaign.id).run();
  if (recipient && event.type === "email.unsubscribed") await env.DB.batch(suppress(recipient,"unsubscribed",occurredAt));
  return Response.json({ accepted: true });
}
