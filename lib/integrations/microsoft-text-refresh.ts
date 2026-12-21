import { env } from "cloudflare:workers";
import { graphBatch, type GraphReply } from "@/lib/microsoft";
import { needsReconnect, syncOwner, unauthorized, type IntegrationAccount } from "./accounts";
import { microsoftBody } from "./message-body";
import { microsoftAccess } from "./microsoft-sync";

// One-time repair: Microsoft emails saved before this moment hold only a 255 character preview, and sent ones list the
// mailbox owner as the recipient. Re-reads them from the mailbox and corrects the text and recipients, nothing else.
const FULL_TEXT_SINCE="2026-12-21T17:32:00.000Z";
const CHUNK=20; // Graph's limit per $batch request
const SELECT="$select=id,subject,bodyPreview,body,from,toRecipients,receivedDateTime,sentDateTime";

type Row=Record<string,unknown>;
type Saved={id:string;direction:string;externalId:string;fromEmail:string;subject:string;body:string;toEmails:string;occurredAt:string};
export type RefreshResult={total:number;found:number;missing:number;retry:number;text:number;recipients:number;applied:boolean};
const OLDER="m.provider='Microsoft' AND m.created_at<? AND a.provider='microsoft' AND json_extract(a.metadata_json,'$.emailTextRefreshedAt') IS NULL";
const addressOf=(value:unknown)=>((value as {emailAddress?:{address?:string}})?.emailAddress?.address||"").toLowerCase();
const chunks=<T,>(items:T[])=>Array.from({length:Math.ceil(items.length/CHUNK)},(_,index)=>items.slice(index*CHUNK,(index+1)*CHUNK));

/** How many of this account's emails the refresh would look at; 0 once it has finished. */
export async function olderEmailCount(accountId:number){
 return Number((await env.DB.prepare(`SELECT count(*) AS n FROM inbox_messages m JOIN integration_accounts a ON a.id=m.account_id WHERE a.id=? AND ${OLDER}`).bind(accountId,FULL_TEXT_SINCE).first<{n:number}>())?.n||0);
}

// Outlook gives a message a new id when it is moved, so one missing by id is looked up by its time, sender and subject.
const byTime=(saved:Saved)=>{const at=new Date(saved.occurredAt).getTime(),iso=(ms:number)=>new Date(ms).toISOString();return `/me/messages?${SELECT}&$top=25&$filter=${encodeURIComponent(`receivedDateTime ge ${iso(at)} and receivedDateTime lt ${iso(at+1000)}`)}`};
const sameMessage=(saved:Saved,item:Row)=>(saved.direction==="Outbound"||addressOf(item.from)===saved.fromEmail.toLowerCase())&&String(item.subject||"Email")===saved.subject;
// Not there (deleted, or an id this mailbox no longer knows) is final; throttling and server errors are worth another try.
const absent=(reply:GraphReply)=>reply.status===404||reply.status===400;

async function lookUp(list:Saved[],access:string){
 const found=new Map<string,Row>(),moved:Saved[]=[];let missing=0,retry=0;
 for(const group of chunks(list)){
  const replies=await graphBatch(group.map(saved=>`/me/messages/${encodeURIComponent(saved.externalId)}?${SELECT}`),access);
  group.forEach((saved,index)=>{const reply=replies[index];if(reply.status===200)found.set(saved.id,reply.body);else if(absent(reply))moved.push(saved);else retry++});
 }
 for(const group of chunks(moved)){
  const replies=await graphBatch(group.map(byTime),access);
  group.forEach((saved,index)=>{const reply=replies[index];if(reply.status!==200){if(absent(reply))missing++;else retry++;return}
   const matches=(reply.body.value as Row[]||[]).filter(item=>sameMessage(saved,item));if(matches.length===1)found.set(saved.id,matches[0]);else missing++});
 }
 return {found,missing,retry};
}

/** With apply=false, only reports what would change. Safe to run again: rows that are already right are left alone. */
export async function refreshOlderEmails(account:IntegrationAccount,apply:boolean):Promise<RefreshResult>{
 await syncOwner(account);
 const list=(await env.DB.prepare(`SELECT m.id,m.direction,m.external_id AS externalId,m.from_email AS fromEmail,m.subject,m.body,m.to_emails AS toEmails,m.occurred_at AS occurredAt FROM inbox_messages m JOIN integration_accounts a ON a.id=m.account_id WHERE a.id=? AND ${OLDER} ORDER BY m.occurred_at`).bind(account.id,FULL_TEXT_SINCE).all<Saved>()).results;
 const {access,refreshed}=await microsoftAccess(account);
 try{
  const {found,missing,retry}=await lookUp(list,access),updates:D1PreparedStatement[][]=[];let text=0,recipients=0;
  for(const saved of list){
   const item=found.get(saved.id);if(!item)continue;
   const body=microsoftBody(item,saved.subject),to=(item.toRecipients as unknown[]||[]).map(addressOf).filter(Boolean),toEmails=to.length?JSON.stringify(to):saved.toEmails;
   const textChanged=body!==saved.body,toChanged=toEmails!==saved.toEmails;if(!textChanged&&!toChanged)continue;
   if(textChanged)text++;if(toChanged)recipients++;
   // The deal's copy is matched on its old text too, so one that somebody has edited is kept.
   updates.push([env.DB.prepare("UPDATE inbox_messages SET body=?,to_emails=? WHERE id=?").bind(body,toEmails,saved.id),env.DB.prepare("UPDATE deal_activities SET body=? WHERE source='Microsoft' AND external_id=? AND body=?").bind(body,saved.externalId,saved.body)]);
  }
  if(apply){
   for(const group of chunks(updates))await env.DB.batch(group.flat());
   if(!retry)await env.DB.prepare("UPDATE integration_accounts SET metadata_json=json_set(metadata_json,'$.emailTextRefreshedAt',datetime('now')) WHERE id=?").bind(account.id).run();
  }
  return {total:list.length,found:found.size,missing,retry,text,recipients,applied:apply};
 }catch(error){if(refreshed&&unauthorized(error))return needsReconnect(account.id,"Microsoft rejected the refreshed access token. Reconnect your Microsoft account.");throw error}
}
