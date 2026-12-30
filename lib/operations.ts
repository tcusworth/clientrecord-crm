import { env, waitUntil } from "cloudflare:workers";
import { fromEmail, resend, resendConfigured, sendingIdentity, unsubscribeOptions } from "@/lib/resend";
import { runCustomerSuccessAlerts } from "@/lib/customer-success";
import { DEFAULT_OWNER_EMAIL } from "@/lib/crm-auth";
import { syncAllAccounts } from "@/lib/integrations/sync-all";
import { mergeSequenceText, sequenceEmailHtml } from "@/lib/email-templates";
import { sendSequenceMailFromMicrosoft } from "@/lib/integrations/microsoft-send";

type Row = Record<string, unknown>;
const json = (value: unknown) => JSON.stringify(value, (key, item) => /token|secret/i.test(key) ? "[redacted]" : item).slice(0, 32000);
// The CRM owner: first CRM_ALLOWED_EMAILS address (DEFAULT_OWNER_EMAIL when unset). Also the actor for scheduled jobs.
export const ownerEmail = () => String(env.CRM_ALLOWED_EMAILS || DEFAULT_OWNER_EMAIL).split(",")[0].trim().toLowerCase();

export async function systemEvent(severity: "info"|"warning"|"error", category: string, source: string, message: string, details: unknown = {}) {
  try { await env.DB.prepare("INSERT INTO system_events(severity,category,source,message,details,created_at) VALUES (?,?,?,?,?,datetime('now'))").bind(severity,category,source,message,json(details)).run(); }
  catch (error) { console.error("system event write failed", error); }
}

export async function notify(owner: string, kind: string, title: string, body: string, entityType?: string, entityId?: unknown, actionUrl?: string) {
  const recipient = owner.includes("@") ? owner.toLowerCase() : ownerEmail();
  await env.DB.prepare("INSERT INTO notifications(owner_email,kind,title,body,entity_type,entity_id,action_url,created_at) VALUES (?,?,?,?,?,?,?,datetime('now'))")
    .bind(recipient,kind,title,body,entityType||null,entityId==null?null:String(entityId),actionUrl||null).run();
}

export async function stopSequencesForReply(contactId: number, subject = "Reply received") {
  const result = await env.DB.prepare("UPDATE automation_enrollments SET status='Replied',stopped_reason=?,replied_at=datetime('now'),completed_at=datetime('now') WHERE contact_id=? AND status='Active'").bind(subject,contactId).run();
  return Number(result.meta.changes || 0);
}

async function recordDelivery(provider:string, kind:string, status:string, recipient:string, subject:string, externalId?:unknown, error?:unknown, context:unknown={}) {
  await env.DB.prepare("INSERT INTO delivery_logs(provider,kind,status,recipient,subject,external_id,error,context,created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))")
    .bind(provider,kind,status,recipient,subject,externalId?String(externalId):null,error?String(error):"",json(context)).run();
}

// Sequences that send from the owner's Microsoft 365 mailbox: weekdays 7:00–15:59 America/Denver
// (9–6 on the US East Coast), at most this many per hourly run so the mailbox sends at a human pace.
export const MAILBOX_SENDS_PER_RUN = 15;
export function inMailboxSendWindow(at: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(at);
  const weekday = parts.find(p => p.type === "weekday")?.value || "", hour = Number(parts.find(p => p.type === "hour")?.value);
  return !["Sat", "Sun"].includes(weekday) && hour >= 7 && hour < 16;
}

export async function runDueAutomations(actor = "system", now = new Date()) {
  const started = await env.DB.prepare("INSERT INTO job_runs(job_type,status,started_at) VALUES ('sequences','Running',datetime('now'))").run();
  const runId = Number(started.meta.last_row_id); let processed=0, failed=0, mailboxSends=0;
  try {
    const due = await env.DB.prepare("SELECT e.id,e.sequence_id AS sequenceId,e.next_run_at AS nextRunAt,e.contact_id AS contactId,e.current_step AS currentStep,c.first_name AS firstName,c.last_name AS lastName,c.email,c.company,c.subscribed,s.send_via AS sendVia FROM automation_enrollments e JOIN contacts c ON c.id=e.contact_id JOIN automation_sequences s ON s.id=e.sequence_id WHERE e.status='Active' AND s.active=1 AND e.next_run_at<=datetime('now') ORDER BY e.next_run_at LIMIT 100").all<Row>();
    for (const row of due.results) {
      // Claim the row (push next_run_at out 15 min) so overlapping runs (cron, page load, manual) process it once; a crashed run's claim expires.
      const claim = await env.DB.prepare("UPDATE automation_enrollments SET next_run_at=datetime('now','+15 minutes') WHERE id=? AND status='Active' AND next_run_at=?").bind(row.id,row.nextRunAt).run();
      if (Number(claim.meta.changes||0) < 1) continue; // < 1, not !== 1: D1 changes may count audit-trigger writes; the id matches at most one row.
      const step = await env.DB.prepare("SELECT * FROM automation_steps WHERE sequence_id=? AND step_order=?").bind(row.sequenceId,row.currentStep).first<Row>();
      if (!step) { await env.DB.prepare("UPDATE automation_enrollments SET status='Completed',completed_at=datetime('now') WHERE id=?").bind(row.id).run(); continue; }
      const fromMailbox = row.sendVia === "microsoft" && step.action_type === "email";
      // Mailbox sends go out in working hours only, a few per run; the rest stay due for a later run.
      if (fromMailbox && (!inMailboxSendWindow(now) || mailboxSends >= MAILBOX_SENDS_PER_RUN)) { await env.DB.prepare("UPDATE automation_enrollments SET next_run_at=? WHERE id=? AND status='Active'").bind(row.nextRunAt,row.id).run(); continue; }
      try {
        if (step.action_type === "email") {
          const blocked = !row.subscribed || await env.DB.prepare("SELECT id FROM suppressions WHERE lower(email)=lower(?) AND removed_at IS NULL").bind(row.email).first();
          if (blocked) { await env.DB.prepare("UPDATE automation_enrollments SET status='Suppressed',stopped_reason='Contact is unsubscribed or suppressed',completed_at=datetime('now') WHERE id=?").bind(row.id).run(); continue; }
          if (!fromMailbox && !resendConfigured()) throw new Error("Resend is not configured");
          const identity = await sendingIdentity(), unsubscribe = await unsubscribeOptions(String(row.email));
          const merge = {firstName:String(row.firstName||"there"),company:String(row.company||"")}, subject = mergeSequenceText(String(step.subject||""),merge);
          const html = sequenceEmailHtml(String(step.body||""),{...merge,businessName:identity.businessName||identity.fromName,physicalAddress:identity.physicalAddress,unsubscribeUrl:unsubscribe.url});
          let externalId: unknown;
          if (fromMailbox) { mailboxSends++; await sendSequenceMailFromMicrosoft(ownerEmail(),{to:String(row.email),subject,html}); }
          else externalId = (await resend("/emails",{method:"POST",body:JSON.stringify({from:fromEmail(identity),to:[row.email],reply_to:identity.replyToEmail||undefined,subject,html,headers:unsubscribe.headers})}) as Row).id;
          await Promise.all([
            env.DB.prepare("INSERT INTO activities(contact_id,type,note,happened_at) VALUES (?,'Automated email',?,datetime('now'))").bind(row.contactId,`Sequence email: ${subject}`).run(),
            recordDelivery(fromMailbox?"microsoft":"resend","sequence","Sent",String(row.email),subject,externalId,"",{enrollmentId:row.id,actor}),
          ]);
        } else {
          await env.DB.prepare("INSERT INTO tasks(contact_id,title,due_date,owner,status,completed) VALUES (?,?,date('now'),?,'Open',0)").bind(row.contactId,step.task_title||"Sequence follow-up",actor).run();
          await notify(actor,"task","Sequence task created",String(step.task_title||"Sequence follow-up"),"contact",row.contactId,"/?view=today");
        }
        const nextOrder=Number(row.currentStep)+1;
        const next=await env.DB.prepare("SELECT delay_days AS delayDays FROM automation_steps WHERE sequence_id=? AND step_order=?").bind(row.sequenceId,nextOrder).first<{delayDays:number}>();
        if(next) await env.DB.prepare("UPDATE automation_enrollments SET current_step=?,next_run_at=datetime('now',?) WHERE id=?").bind(nextOrder,`+${Math.max(0,next.delayDays)} days`,row.id).run();
        else await env.DB.prepare("UPDATE automation_enrollments SET status='Completed',completed_at=datetime('now') WHERE id=?").bind(row.id).run();
        processed++;
      } catch (error) {
        failed++; const message=error instanceof Error?error.message:String(error);
        await Promise.all([env.DB.prepare("UPDATE automation_enrollments SET next_run_at=? WHERE id=? AND status='Active'").bind(row.nextRunAt,row.id).run(),recordDelivery(fromMailbox?"microsoft":"resend",String(step.action_type||"automation"),"Failed",String(row.email||""),String(step.subject||step.task_title||""),undefined,message,{enrollmentId:row.id}),systemEvent("error","automation","sequence-runner",message,{enrollmentId:row.id})]);
      }
    }
    await env.DB.prepare("UPDATE job_runs SET status=?,processed=?,failed=?,message=?,completed_at=datetime('now') WHERE id=?").bind(failed?"Completed with errors":"Completed",processed,failed,`${processed} processed`,runId).run();
  } catch(error) {
    failed++; const message=error instanceof Error?error.message:String(error); await env.DB.prepare("UPDATE job_runs SET status='Failed',failed=?,message=?,completed_at=datetime('now') WHERE id=?").bind(failed,message,runId).run(); await systemEvent("error","automation","sequence-runner",message); throw error;
  }
  return {processed,failed};
}

export async function runStagnationAlerts() {
  const settings=await env.DB.prepare("SELECT stagnation_days AS days FROM operation_settings WHERE id=1").first<{days:number}>(); const days=Math.max(1,Number(settings?.days||14));
  const rows=(await env.DB.prepare("SELECT id,name,company,owner,stage,COALESCE(NULLIF(stage_entered_at,''),updated_at,created_at) AS enteredAt FROM deals WHERE status='Open' AND julianday('now')-julianday(COALESCE(NULLIF(stage_entered_at,''),updated_at,created_at))>=?").bind(days).all<Row>()).results;
  let created=0;
  for(const row of rows){ const exists=await env.DB.prepare("SELECT id FROM notifications WHERE kind='deal_stagnation' AND entity_id=? AND created_at>=datetime('now','-1 day')").bind(String(row.id)).first(); if(exists)continue; await notify(String(row.owner||ownerEmail()),"deal_stagnation",`${row.name} is stalled`,`${row.company||"Deal"} has been in ${row.stage} for at least ${days} days.`,"deal",row.id,"/?view=deals"); created++; }
  return created;
}

export async function runInboxSlaAlerts() {
  // An email answered later in its conversation (from Outlook, Gmail or the shared inbox) is done; nobody needs reminding.
  await env.DB.prepare("UPDATE inbox_messages SET status='Resolved',first_response_at=COALESCE(first_response_at,(SELECT min(r.occurred_at) FROM inbox_messages r WHERE r.thread_key=inbox_messages.thread_key AND r.direction='Outbound' AND r.occurred_at>inbox_messages.occurred_at)),updated_at=datetime('now') WHERE direction='Inbound' AND status NOT IN ('Resolved') AND thread_key IS NOT NULL AND EXISTS (SELECT 1 FROM inbox_messages r WHERE r.thread_key=inbox_messages.thread_key AND r.direction='Outbound' AND r.occurred_at>inbox_messages.occurred_at)").run();
  const overdue=(await env.DB.prepare("SELECT m.id,m.owner,m.subject FROM inbox_messages m WHERE m.direction='Inbound' AND m.status NOT IN ('Resolved') AND m.response_due_at IS NOT NULL AND datetime(m.response_due_at)<datetime('now')").all<Row>()).results;let created=0;
  for(const message of overdue){
    await env.DB.prepare("UPDATE inbox_messages SET status='Overdue',updated_at=datetime('now') WHERE id=? AND status<>'Overdue'").bind(message.id).run();
    // One notice per email, ever. Older notices were keyed by day (inbox:<id>:<date>), so match those too.
    const key=`inbox:${message.id}`,exists=await env.DB.prepare("SELECT id FROM notifications WHERE kind='inbox_sla' AND (entity_id=? OR entity_id LIKE ?) LIMIT 1").bind(key,`${key}:%`).first();
    if(exists)continue;
    await notify(String(message.owner||ownerEmail()),"inbox_sla",`Response overdue: ${String(message.subject||"customer email")}`,"An inbound customer email has passed its response target.","inbox",key,"/?view=inbox");created++;
  }
  return created;
}

// Single source of truth for backups/exports, ordered so every table follows the tables its foreign keys reference (insert order; delete in reverse).
// Excluded on purpose: credentials and secrets (api_keys, integration_accounts, webhook_endpoints and their webhook_deliveries), transient state (oauth_states, rate_limits, action_undo_log),
// and operational logs/catalog (backup_snapshots, job_runs, system_events, delivery_logs). customer_portal_access is kept (token hashes only) because it references contacts/companies and would otherwise block their restore.
export const backupTables=["contacts","companies","sales_pipelines","deals","customer_success_plans","account_stakeholders","account_signals","qualification_alerts","activities","tasks","lead_intakes","inbox_messages","deal_stage_history","deal_tasks","deal_activities","deal_relationship_health_scores","deal_recommendations","deal_notes","deal_stakeholders","deal_line_items","deal_insights","deal_reviews","client_documents","document_versions","deal_meetings","deal_meeting_attendees","meetily_webhook_events","ai_runs","ai_artifacts","deal_proposals","proposal_acceptances","proposal_share_events","quickbooks_invoices","campaigns","campaign_events","segments","suppressions","consent_events","lead_sources","automation_sequences","automation_steps","automation_enrollments","custom_field_definitions","custom_field_values","team_members","audit_logs","sync_records","brand_settings","operation_settings","ai_settings","ai_prompt_versions","ai_artifact_sources","ai_feedback_events","ai_record_fields","service_cases","case_notes","communication_review_items","competitors","custom_object_types","custom_object_fields","custom_object_layouts","custom_object_records","custom_relationship_types","custom_relationships","custom_rollup_definitions","customer_portal_access","deal_competitors","field_captures","import_batches","import_changes","knowledge_articles","notifications","partner_companies","partner_contacts","partner_referrals","partner_payouts"] as const;

async function checksum(value:string){const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));return Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,"0")).join("");}

export async function createBackup(createdBy:string, reason="scheduled") {
  if(!env.BUCKET) throw new Error("Backup object storage is not configured.");
  const id=crypto.randomUUID(), data:Record<string,unknown>={version:1,createdAt:new Date().toISOString(),reason,tables:{}}; let rowCount=0;
  for(const table of backupTables){const rows=(await env.DB.prepare(`SELECT * FROM ${table}`).all()).results;(data.tables as Record<string,unknown>)[table]=rows;rowCount+=rows.length;}
  const payload=JSON.stringify(data), hash=await checksum(payload), objectKey=`crm-backups/${new Date().toISOString().slice(0,10)}/${id}.json`;
  await env.BUCKET.put(objectKey,payload,{httpMetadata:{contentType:"application/json"},customMetadata:{checksum:hash,rowCount:String(rowCount),reason}});
  await env.DB.prepare("INSERT INTO backup_snapshots(id,object_key,status,row_count,checksum,created_by,created_at) VALUES (?,?, 'Completed',?,?,?,datetime('now'))").bind(id,objectKey,rowCount,hash,createdBy).run();
  return {id,objectKey,rowCount,checksum:hash};
}

export async function restoreBackup(id:string, actor:string) {
  if(!env.BUCKET) throw new Error("Backup object storage is not configured.");
  const snapshot=await env.DB.prepare("SELECT object_key AS objectKey FROM backup_snapshots WHERE id=? AND status='Completed'").bind(id).first<{objectKey:string}>(); if(!snapshot)throw new Error("Backup snapshot was not found.");
  await createBackup(actor,"pre-restore"); const object=await env.BUCKET.get(snapshot.objectKey); if(!object)throw new Error("Backup object is unavailable.");
  const data=await object.json() as {tables:Record<string,Row[]>};
  const present=backupTables.filter(table=>Array.isArray(data.tables[table])); // tables added after this snapshot was taken are left untouched
  for(const table of [...present].reverse()) await env.DB.prepare(`DELETE FROM ${table}`).run();
  for(const table of present){const rows=data.tables[table]||[];if(!rows.length)continue;const columns=Object.keys(rows[0]);for(let i=0;i<rows.length;i+=50){const statements=rows.slice(i,i+50).map(row=>env.DB.prepare(`INSERT INTO ${table} (${columns.map(c=>`\`${c}\``).join(",")}) VALUES (${columns.map(()=>"?").join(",")})`).bind(...columns.map(c=>row[c] as string|number|null)));await env.DB.batch(statements);}}
  await env.DB.prepare("UPDATE backup_snapshots SET restored_at=datetime('now') WHERE id=?").bind(id).run();
  return {restored:true};
}

export async function applyRetention() {
  const s=await env.DB.prepare("SELECT * FROM operation_settings WHERE id=1").first<Row>(); const days=(key:string,fallback:number)=>Math.max(1,Number(s?.[key]||fallback));
  const ai=await env.DB.prepare("SELECT result_retention_days AS days FROM ai_settings WHERE id=1").first<{days:number}>(),aiRetention=Math.max(30,Number(ai?.days||730)),aiCutoff=`-${aiRetention} days`;
  const results=await env.DB.batch([
    env.DB.prepare("DELETE FROM audit_logs WHERE created_at<datetime('now',?)").bind(`-${days("audit_retention_days",730)} days`),
    env.DB.prepare("DELETE FROM system_events WHERE created_at<datetime('now',?)").bind(`-${days("event_retention_days",90)} days`),
    env.DB.prepare("DELETE FROM delivery_logs WHERE created_at<datetime('now',?)").bind(`-${days("delivery_retention_days",180)} days`),
    env.DB.prepare("DELETE FROM sync_records WHERE created_at<datetime('now',?)").bind(`-${days("sync_retention_days",365)} days`),
    env.DB.prepare("DELETE FROM webhook_deliveries WHERE created_at<datetime('now',?)").bind(`-${days("delivery_retention_days",180)} days`),
    env.DB.prepare("DELETE FROM ai_feedback_events WHERE artifact_id IN (SELECT id FROM ai_artifacts WHERE generated_at<datetime('now',?))").bind(aiCutoff),
    env.DB.prepare("DELETE FROM ai_artifact_sources WHERE artifact_id IN (SELECT id FROM ai_artifacts WHERE generated_at<datetime('now',?))").bind(aiCutoff),
    env.DB.prepare("DELETE FROM ai_artifacts WHERE generated_at<datetime('now',?)").bind(aiCutoff),
    env.DB.prepare("DELETE FROM ai_runs WHERE started_at<datetime('now',?)").bind(aiCutoff),
  ]); return results.reduce((sum,r)=>sum+Number(r.meta.changes||0),0);
}

export async function databaseHealth() {
  const started=Date.now(); const integrity=await env.DB.prepare("PRAGMA quick_check").first<Record<string,string>>(); const foreign=(await env.DB.prepare("PRAGMA foreign_key_check").all()).results; const tables=await env.DB.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").first<{count:number}>();
  return {status:Object.values(integrity||{}).includes("ok")&&!foreign.length?"Healthy":"Attention",integrity:Object.values(integrity||{})[0]||"unknown",foreignKeyIssues:foreign.length,tables:Number(tables?.count||0),latencyMs:Date.now()-started,checkedAt:new Date().toISOString()};
}

// Page loads must not wait on provider calls: mail sync is handed to the Worker's waitUntil. `defer` overrides that; false (cron) or no
// waitUntil (node tests) awaits it inline. Sync failures are logged, never thrown.
export type Defer = ((work: Promise<unknown>) => void) | false;
export async function runDailyMaintenance(actor="system", defer?: Defer) {
  const started=await env.DB.prepare("INSERT INTO job_runs(job_type,status,started_at) VALUES ('daily-maintenance','Running',datetime('now'))").run();const id=Number(started.meta.last_row_id);
  try { const sequences=await runDueAutomations(actor);const mailSync=syncAllAccounts().catch(error=>systemEvent("warning","integration","mail-sync",`Mail sync failed during daily maintenance: ${error instanceof Error?error.message:String(error)}`)),later=defer===false?undefined:defer||(typeof waitUntil==="function"?waitUntil:undefined);if(later)later(mailSync);else await mailSync; const stagnation=await runStagnationAlerts(),inbox=await runInboxSlaAlerts(),customerSuccess=await runCustomerSuccessAlerts(),purged=await applyRetention(),backup=await createBackup(actor,"daily"); const alerts=stagnation+inbox+customerSuccess,processed=sequences.processed+alerts+purged; await env.DB.prepare("UPDATE job_runs SET status='Completed',processed=?,failed=?,message=?,completed_at=datetime('now') WHERE id=?").bind(processed,sequences.failed,`Backup ${backup.id}; ${alerts} alerts; ${purged} records purged`,id).run(); return {sequences,alerts,purged,backup}; }
  catch(error){const message=error instanceof Error?error.message:String(error);await env.DB.prepare("UPDATE job_runs SET status='Failed',failed=1,message=?,completed_at=datetime('now') WHERE id=?").bind(message,id).run();await systemEvent("error","job","daily-maintenance",message);throw error;}
}

export async function maybeRunDailyMaintenance(actor:string, defer?: Defer) {
  const running=await env.DB.prepare("SELECT id FROM job_runs WHERE job_type='daily-maintenance' AND status='Running' AND started_at>=datetime('now','-15 minutes') LIMIT 1").first();if(running)return false;
  const latest=await env.DB.prepare("SELECT completed_at AS completedAt FROM job_runs WHERE job_type='daily-maintenance' AND status='Completed' ORDER BY completed_at DESC LIMIT 1").first<{completedAt:string}>();
  if(latest?.completedAt && Date.now()-new Date(latest.completedAt).getTime()<20*3600000)return false;
  try { await runDailyMaintenance(actor,defer); return true; }
  catch { return false; }
}
