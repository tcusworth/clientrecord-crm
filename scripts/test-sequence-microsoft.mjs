// Sequences set to send from the owner's Microsoft 365 mailbox: send through Graph (never Resend), only in
// working hours and at a capped pace, need the Mail.Send grant, skip paused sequences, and merge {{company}} and links.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestContext } from "./test-helpers.mjs";

const { sqlite, load } = createTestContext({ RESEND_API_KEY: "re_test", RESEND_FROM_EMAIL: "Acme <hello@acme.test>", CRM_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"), APP_URL: "https://crm.example.com", MS_CLIENT_ID: "id", MS_CLIENT_SECRET: "secret" });
const { runDueAutomations, inMailboxSendWindow, MAILBOX_SENDS_PER_RUN } = load("lib/operations.ts");
const { sequenceEmailHtml, mergeSequenceText } = load("lib/email-templates.ts");
const { encryptToken, canSendMail } = load("lib/microsoft.ts");
const route = load("app/api/advanced/route.ts");
const due = "2000-01-01 00:00:00", one = (sql, ...args) => ({ ...sqlite.prepare(sql).get(...args) });
const tuesdayMorning = new Date("2027-01-05T16:00:00Z"); // 9:00 in Denver
const saturdayMorning = new Date("2027-01-09T16:00:00Z");
const tuesdayNight = new Date("2027-01-06T04:00:00Z"); // 21:00 Tuesday in Denver

// 1. Merge fields and links.
assert.equal(mergeSequenceText("{{company}}'s APC, {{first_name}}", { firstName: "Ana", company: "Braskem" }), "Braskem's APC, Ana");
assert.equal(mergeSequenceText("at {{company}}", { firstName: "Ana", company: " " }), "at your company");
const html = sequenceEmailHtml("Hi {{first_name}} at {{company}},\nRead [the guide](https://csi.test/guide?a=1&b=2).\nOr https://csi.test/x.\n<b>no</b> [bad](javascript:alert(1))", { firstName: "<Ana>", company: "A&B", businessName: "CSI", physicalAddress: "1 Main St", unsubscribeUrl: "https://crm.example.com/u" });
assert.match(html, /Hi &lt;Ana&gt; at A&amp;B,<br>/);
assert.match(html, /<a href="https:\/\/csi\.test\/guide\?a=1&amp;b=2">the guide<\/a>\./);
assert.match(html, /Or <a href="https:\/\/csi\.test\/x">https:\/\/csi\.test\/x<\/a>\./);
assert.match(html, /&lt;b&gt;no&lt;\/b&gt; \[bad\]\(javascript:alert\(1\)\)/, "only http(s) links become anchors");
assert.ok(canSendMail("openid Mail.Read Mail.Send User.Read") && canSendMail("https://graph.microsoft.com/Mail.Send") && !canSendMail("Mail.Read Mail.ReadWrite"));
assert.ok(inMailboxSendWindow(tuesdayMorning) && !inMailboxSendWindow(saturdayMorning) && !inMailboxSendWindow(tuesdayNight));
console.log("PASS: sequence merge fields, links and send window");

// Fixtures: a Microsoft-mailbox sequence, a Resend sequence, the owner's mailbox, and contacts.
sqlite.exec(`INSERT INTO brand_settings(id,business_name,physical_address,updated_at) VALUES (1,'CSI','1 Main St','now') ON CONFLICT(id) DO UPDATE SET business_name=excluded.business_name,physical_address=excluded.physical_address;
INSERT INTO automation_sequences(id,name,send_via,created_at,updated_at) VALUES (1,'Buyers','microsoft','now','now'),(2,'Newsletter','resend','now','now');
INSERT INTO automation_steps(sequence_id,step_order,delay_days,action_type,subject,body) VALUES (1,0,0,'email','{{company}} and APC','Hi {{first_name}}, [book](https://book.test/x)'),(1,1,3,'email','Second','Again'),(2,0,0,'email','News','Hi');`);
for (let id = 1; id <= 25; id++) sqlite.prepare("INSERT INTO contacts(id,first_name,last_name,email,company,subscribed,tags,created_at) VALUES (?,?,'Test',?,?,1,?,'2026-01-01')").run(id, `P${id}`, `p${id}@plant.test`, id === 1 ? "Braskem" : "", id <= 20 ? JSON.stringify(["csi-w2"]) : "[]");
const addAccount = async (scopes) => sqlite.prepare("INSERT INTO integration_accounts(provider,user_email,account_email,access_token,refresh_token,expires_at,scopes,status,created_at,updated_at) VALUES ('microsoft','owner@example.com','trevor@csi.test',?,?,'2099-01-01T00:00:00Z',?,'connected','now','now') ON CONFLICT(provider,user_email) DO UPDATE SET scopes=excluded.scopes").run(await encryptToken("access-1"), await encryptToken("refresh-1"), scopes);
const enroll = (id, sequenceId, contactId) => sqlite.prepare("INSERT INTO automation_enrollments(id,sequence_id,contact_id,next_run_at,enrolled_at) VALUES (?,?,?,?,'now')").run(id, sequenceId, contactId, due);

const graphSends = [], resendSends = [], realFetch = globalThis.fetch, realError = console.error;
globalThis.fetch = async (url, init) => {
  if (url === "https://graph.microsoft.com/v1.0/me/sendMail") { assert.equal(init.headers.authorization, "Bearer access-1"); graphSends.push(JSON.parse(init.body)); return new Response(null, { status: 202 }); }
  if (url === "https://api.resend.com/emails") { resendSends.push(JSON.parse(init.body)); return Response.json({ id: `email-${resendSends.length}` }); }
  throw new Error(`unexpected fetch ${url}`);
};
try {
  console.error = () => {};
  // 2. Without the Mail.Send grant nothing is sent and the step stays due.
  await addAccount("offline_access User.Read Mail.Read Calendars.Read");
  enroll(1, 1, 1);
  assert.deepEqual(await runDueAutomations("owner@example.com", tuesdayMorning), { processed: 0, failed: 1 });
  assert.deepEqual(one("SELECT status,current_step,next_run_at FROM automation_enrollments WHERE id=1"), { status: "Active", current_step: 0, next_run_at: due });
  assert.match(one("SELECT error FROM delivery_logs WHERE provider='microsoft' AND status='Failed'").error, /allow sending/);
  assert.equal(graphSends.length + resendSends.length, 0);

  // 3. Outside working hours nothing is sent and nothing fails.
  await addAccount("offline_access User.Read Mail.Read Calendars.Read Mail.Send");
  assert.deepEqual(await runDueAutomations("owner@example.com", saturdayMorning), { processed: 0, failed: 0 });
  assert.equal(one("SELECT next_run_at FROM automation_enrollments WHERE id=1").next_run_at, due);

  // 4. In working hours it sends from the mailbox, merged, and moves to the next step.
  assert.deepEqual(await runDueAutomations("owner@example.com", tuesdayMorning), { processed: 1, failed: 0 });
  assert.equal(graphSends.length, 1); assert.equal(resendSends.length, 0);
  const [{ message, saveToSentItems }] = graphSends;
  assert.equal(message.subject, "Braskem and APC"); assert.equal(saveToSentItems, true);
  assert.deepEqual(message.toRecipients, [{ emailAddress: { address: "p1@plant.test" } }]);
  assert.match(message.body.content, /Hi P1, <a href="https:\/\/book\.test\/x">book<\/a>/);
  assert.match(message.body.content, /Unsubscribe/);
  assert.equal(one("SELECT current_step FROM automation_enrollments WHERE id=1").current_step, 1);
  assert.equal(one("SELECT count(*) AS n FROM delivery_logs WHERE provider='microsoft' AND status='Sent'").n, 1);
  console.log("PASS: mailbox sequences need Mail.Send, wait for working hours, and send through Graph");

  // 5. A paused sequence sends nothing; Resend sequences are unaffected by the window.
  sqlite.prepare("UPDATE automation_enrollments SET next_run_at=? WHERE id=1").run(due);
  enroll(2, 2, 21);
  sqlite.exec("UPDATE automation_sequences SET active=0 WHERE id=1");
  assert.deepEqual(await runDueAutomations("owner@example.com", saturdayMorning), { processed: 1, failed: 0 });
  assert.equal(graphSends.length, 1); assert.equal(resendSends.length, 1);
  assert.equal(one("SELECT current_step FROM automation_enrollments WHERE id=1").current_step, 1, "paused enrollment untouched");
  sqlite.exec("UPDATE automation_sequences SET active=1 WHERE id=1");
  console.log("PASS: paused sequences don't send; Resend sequences keep their timing");

  // 6. Enroll by tag skips the unsubscribed, the suppressed and the already active; then sends are capped per run.
  const headers = { "content-type": "application/json", "oai-authenticated-user-id": "user-owner", "oai-authenticated-user-email": "owner@example.com" };
  sqlite.exec("UPDATE contacts SET subscribed=0 WHERE id=2; INSERT INTO suppressions(email,reason,created_at) VALUES ('p3@plant.test','bounced','now');");
  const post = async (body) => route.POST(new Request("https://crm.example.com/api/advanced", { method: "POST", headers, body: JSON.stringify(body) }));
  const enrolled = await post({ action: "enrollSequenceByTag", sequenceId: 1, tag: "CSI-W2" });
  assert.equal(enrolled.status, 201);
  assert.equal((await enrolled.json()).count, 17, "20 tagged minus unsubscribed, suppressed and already active");
  assert.equal((await (await post({ action: "enrollSequenceByTag", sequenceId: 1, tag: "csi-w2" })).json()).count, 0, "a second run adds nobody");
  sqlite.exec("UPDATE automation_enrollments SET status='Completed' WHERE id=1; UPDATE automation_enrollments SET next_run_at='2000-01-01 00:00:00' WHERE sequence_id=1 AND current_step=0");
  const before = graphSends.length;
  assert.deepEqual(await runDueAutomations("owner@example.com", tuesdayMorning), { processed: MAILBOX_SENDS_PER_RUN, failed: 0 });
  assert.equal(graphSends.length - before, MAILBOX_SENDS_PER_RUN);
  assert.equal(one("SELECT count(*) AS n FROM automation_enrollments WHERE sequence_id=1 AND current_step=0 AND next_run_at=?", due).n, 17 - MAILBOX_SENDS_PER_RUN, "the rest stay due");
  assert.equal((await post({ action: "setSequenceActive", sequenceId: 1, active: false })).status, 200);
  assert.equal(one("SELECT active FROM automation_sequences WHERE id=1").active, 0);
  console.log("PASS: tag enrollment, per-run cap and pause action");
} finally { globalThis.fetch = realFetch; console.error = realError; }
