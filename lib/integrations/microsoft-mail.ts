import { env } from "cloudflare:workers";
import { graph, graphBatch, GRAPH } from "@/lib/microsoft";

type Row=Record<string,unknown>;
const PAGE=250,MAX_PAGES=20;
export const MAX_NEW=120; // new emails handled per sync; the next sync carries on with the rest

/** Every message since `since`, newest first, without its text. Ids are Outlook's immutable ones, which survive a move to another folder. */
export async function recentMail(access:string,since:string){
 const items:Row[]=[];
 let path=`/me/messages?$top=${PAGE}&$select=id,conversationId,subject,bodyPreview,from,toRecipients,receivedDateTime,sentDateTime,isDraft,hasAttachments&$filter=receivedDateTime ge ${since}&$orderby=receivedDateTime desc`;
 for(let page=0;path&&page<MAX_PAGES;page++){
  const reply=await graph(path,access,true),next=String(reply["@odata.nextLink"]||"");
  items.push(...(reply.value as Row[]||[]));path=next.startsWith(GRAPH)?next.slice(GRAPH.length):"";
 }
 return items;
}

/** The text of the given messages by id. Ones Microsoft could not return right now are left out, so the next sync tries them again. */
export async function mailBodies(ids:string[],access:string){
 const bodies=new Map<string,unknown>();
 for(let at=0;at<ids.length;at+=20){
  const group=ids.slice(at,at+20),replies=await graphBatch(group.map(id=>`/me/messages/${encodeURIComponent(id)}?$select=body`),access,true);
  replies.forEach((reply,index)=>{if(reply.status===200)bodies.set(group[index],reply.body.body)});
 }
 return bodies;
}

// Emails saved before immutable ids were used are recognised by time, sender and subject instead.
const second=(value:unknown)=>{const at=Date.parse(String(value));return Number.isFinite(at)?Math.floor(at/1000):String(value)};
const text=(value:unknown)=>String(value??"").trim().slice(0,500);
export const mailKey=(occurred:unknown,address:unknown,subject:unknown,contactId:unknown="")=>JSON.stringify([second(occurred),text(address).toLowerCase(),text(subject),String(contactId??"")]);

/** What is already in the CRM from `since` on: logged emails and unknown-contact reviews, by id and by key. */
export async function knownMail(since:string){
 const [records,saved,reviews]=await Promise.all([
  env.DB.prepare("SELECT external_id AS id FROM sync_records WHERE provider='microsoft' AND item_type='email' AND datetime(occurred_at)>=datetime(?,'-1 day')").bind(since).all<Row>(),
  env.DB.prepare("SELECT occurred_at AS occurred,from_email AS address,subject,contact_id AS contactId FROM inbox_messages WHERE provider='Microsoft' AND datetime(occurred_at)>=datetime(?,'-1 day')").bind(since).all<Row>(),
  env.DB.prepare("SELECT source_id AS id,sender_email AS address,subject,json_extract(evidence_json,'$.occurredAt') AS occurred FROM communication_review_items WHERE source='Microsoft' AND kind='Unknown contact' AND datetime(json_extract(evidence_json,'$.occurredAt'))>=datetime(?,'-1 day')").bind(since).all<Row>(),
 ]);
 return {
  logged:new Set([...records.results.map(row=>String(row.id)),...saved.results.map(row=>mailKey(row.occurred,row.address,row.subject,row.contactId))]),
  reviewed:new Set(reviews.results.flatMap(row=>[String(row.id),mailKey(row.occurred,row.address,row.subject)])),
 };
}
