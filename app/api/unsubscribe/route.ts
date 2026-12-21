import { env } from "cloudflare:workers";
import { sha256 } from "@/lib/crm-auth";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { verifyUnsubscribeToken } from "@/lib/resend";

function email(value:unknown){return typeof value==="string"?value.trim().toLowerCase():"";}

// Mail clients without one-click support open the List-Unsubscribe URL in a browser: send them to the confirmation page.
// Never unsubscribe on GET, because link scanners fetch every URL in a message.
export function GET(request:Request){const url=new URL(request.url);return Response.redirect(`${url.origin}/unsubscribe${url.search}`,302);}

// Two callers: the /unsubscribe page posts JSON; mail providers post the RFC 8058 one-click form with the signed address in the query string.
export async function POST(request:Request){
 const params=new URL(request.url).searchParams,body=(params.has("token")?{email:params.get("email"),token:params.get("token")}:await request.json().catch(()=>({}))) as Record<string,unknown>,address=email(body.email),wellFormed=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address);
 if(!wellFormed||!await verifyUnsubscribeToken(address,typeof body.token==="string"?body.token.trim():"")){
  const limited=await rateLimit(request,"unsubscribe",10);if(limited)return limited;
  return wellFormed?Response.json({error:"This unsubscribe link is invalid. Use the unsubscribe link in the email you received."},{status:403}):Response.json({error:"Enter a valid email address."},{status:400});
 }
 // Valid links are limited per address, not per IP: one-click requests for many recipients share a mail provider's IPs.
 const repeat=await rateLimitKey(`unsubscribe-address:${await sha256(address)}`,10);if(repeat.limited)return Response.json({error:"Too many requests. Please wait a minute and try again."},{status:429,headers:{"retry-after":String(repeat.retryAfter)}});
 await env.DB.batch([
  env.DB.prepare("INSERT INTO suppressions (email,reason,source,created_at,removed_at) VALUES (?,'Recipient unsubscribe','Public page',datetime('now'),NULL) ON CONFLICT(email) DO UPDATE SET reason='Recipient unsubscribe',source='Public page',created_at=datetime('now'),removed_at=NULL").bind(address),
  env.DB.prepare("UPDATE contacts SET subscribed=0,suppression_reason='Recipient unsubscribe',suppressed_at=datetime('now'),resend_synced_at=NULL,updated_at=datetime('now') WHERE email=?").bind(address),
  env.DB.prepare("INSERT INTO consent_events (email,status,reason,source,occurred_at) VALUES (?,'Unsubscribed','Recipient unsubscribe','Public page',datetime('now'))").bind(address)
 ]);
 return Response.json({ok:true});
}
