// Sequence emails carry a working opt-out, and bounces/complaints on any email this app sent suppress the contact.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createTestContext } from "./test-helpers.mjs";

const secret = Buffer.from("webhook-test-secret").toString("base64");
const { sqlite, env, load } = createTestContext({ RESEND_API_KEY: "re_test", RESEND_FROM_EMAIL: "Acme <hello@acme.test>", RESEND_WEBHOOK_SECRET: `whsec_${secret}`, CRM_TOKEN_ENCRYPTION_KEY: "test-key", APP_URL: "https://crm.example.com" });
const { runDueAutomations } = load("lib/operations.ts"), unsubscribe = load("app/api/unsubscribe/route.ts"), webhook = load("app/api/resend/webhook/route.ts");
const due = "2000-01-01 00:00:00", one = (sql, ...args) => ({ ...sqlite.prepare(sql).get(...args) });
const people = ["casey", "dana", "erin", "finn", "gale", "hana", "ivan"];
people.forEach((name, index) => sqlite.prepare("INSERT INTO contacts(id,first_name,last_name,email,subscribed,created_at) VALUES (?,?,'Test',?,1,'2026-01-01')").run(index + 1, name === "casey" ? "<Casey>" : name, `${name}@acme.test`));
sqlite.exec(`INSERT INTO brand_settings(id,business_name,physical_address,updated_at) VALUES (1,'Acme & Co','1 Main St
Denver, CO 80202','now') ON CONFLICT(id) DO UPDATE SET business_name=excluded.business_name,physical_address=excluded.physical_address;
INSERT INTO automation_sequences(id,name,created_at,updated_at) VALUES (1,'Emails','now','now');
INSERT INTO automation_steps(sequence_id,step_order,action_type,subject,body) VALUES (1,0,'email','Hello','Hi {{first_name}},
<b>news</b>'),(1,1,'email','Again','Second');`);
const enroll = (id, contactId) => sqlite.prepare("INSERT INTO automation_enrollments(id,sequence_id,contact_id,next_run_at,enrolled_at) VALUES (?,1,?,?,'now')").run(id, contactId, due);

const sent = [], realFetch = globalThis.fetch, realError = console.error;
globalThis.fetch = async (url, init) => { assert.equal(url, "https://api.resend.com/emails"); sent.push(JSON.parse(init.body)); return Response.json({ id: `email-${sent.length}` }); };
try {
  // 1. The email has a footer link, sender address and one-click headers, and still escapes authored text.
  enroll(1, 1);
  assert.deepEqual(await runDueAutomations("owner@example.com"), { processed: 1, failed: 0 });
  const [email] = sent, link = email.html.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&"), oneClick = email.headers["List-Unsubscribe"].slice(1, -1);
  assert.match(email.html, /Hi &lt;Casey&gt;,<br>&lt;b&gt;news&lt;\/b&gt;/);
  assert.match(email.html, /Acme &amp; Co · 1 Main St, Denver, CO 80202/);
  assert.ok(link.startsWith("https://crm.example.com/unsubscribe?email=casey%40acme.test&token="), link);
  assert.ok(oneClick.startsWith("https://crm.example.com/api/unsubscribe?email=casey%40acme.test&token="), oneClick);
  assert.equal(email.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.deepEqual(email.tags, [{ name: "app", value: "clientrecord" }]);

  // 2. GET only redirects to the confirmation page; the one-click POST unsubscribes; the next step is not sent.
  const get = unsubscribe.GET(new Request(oneClick));
  assert.equal(get.status, 302); assert.equal(get.headers.get("location"), link);
  assert.equal(one("SELECT subscribed FROM contacts WHERE id=1").subscribed, 1, "GET never unsubscribes");
  const post = (url, ip = "198.51.100.1") => unsubscribe.POST(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip }, body: "List-Unsubscribe=One-Click" }));
  assert.equal((await post(oneClick.replace("casey", "dana"))).status, 403, "a token only works for its own address");
  assert.equal(one("SELECT subscribed FROM contacts WHERE id=2").subscribed, 1);
  assert.equal((await post(oneClick)).status, 200);
  assert.deepEqual(one("SELECT subscribed,suppression_reason FROM contacts WHERE id=1"), { subscribed: 0, suppression_reason: "Recipient unsubscribe" });
  sqlite.prepare("UPDATE automation_enrollments SET next_run_at=? WHERE id=1").run(due);
  await runDueAutomations("owner@example.com");
  assert.equal(sent.length, 1, "no email after unsubscribing");
  assert.equal(one("SELECT status FROM automation_enrollments WHERE id=1").status, "Suppressed");

  // 3. One mail provider IP can unsubscribe many people in a minute; replaying one link is limited.
  const { unsubscribeOptions } = load("lib/resend.ts");
  for (let i = 0; i < 15; i++) { const url = (await unsubscribeOptions(`bulk${i}@acme.test`)).headers["List-Unsubscribe"].slice(1, -1); assert.equal((await post(url, "192.0.2.7")).status, 200); }
  const replay = (await unsubscribeOptions("replay@acme.test")).headers["List-Unsubscribe"].slice(1, -1), statuses = [];
  for (let i = 0; i < 21; i++) statuses.push((await post(replay)).status); // 21 calls exceed the limit even across a window boundary
  assert.ok(statuses.includes(429));

  // 4. Nothing is sent when an opt-out link cannot be built, and the enrollment stays due.
  console.error = () => {};
  enroll(2, 2);
  for (const name of ["APP_URL", "CRM_TOKEN_ENCRYPTION_KEY"]) {
    const saved = env[name]; delete env[name];
    assert.deepEqual(await runDueAutomations("owner@example.com"), { processed: 0, failed: 1 }, `${name} missing`);
    env[name] = saved;
    assert.deepEqual(one("SELECT status,current_step,next_run_at FROM automation_enrollments WHERE id=2"), { status: "Active", current_step: 0, next_run_at: due });
  }
  assert.equal(sent.length, 1);
} finally { globalThis.fetch = realFetch; console.error = realError; }

// 5. Webhook failures on our own mail (tagged, no broadcast_id) suppress the contact.
let delivery = 0;
const ours = { app: "clientrecord" };
async function deliver(type, { tags = ours, ...rest }) {
  const data = tags ? { ...rest, tags } : rest;
  const payload = JSON.stringify({ type, created_at: "2026-12-21T10:00:00Z", data }), id = `msg_${++delivery}`, timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(secret, "base64")).update(`${id}.${timestamp}.${payload}`).digest("base64");
  const response = await webhook.POST(new Request("https://crm.example.com/api/resend/webhook", { method: "POST", headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` }, body: payload }));
  assert.equal(response.status, 200);
}
const contact = name => one("SELECT subscribed,suppression_reason AS reason FROM contacts WHERE email=?", `${name}@acme.test`);
const logs = name => one("SELECT count(*) AS count FROM delivery_logs WHERE kind='webhook' AND recipient=?", `${name}@acme.test`).count;
const bounce = { email_id: "e-dana", to: ["dana@acme.test"], bounce: { type: "Permanent" } };
await deliver("email.bounced", bounce);
assert.deepEqual(contact("dana"), { subscribed: 0, reason: "bounced" });
assert.equal(one("SELECT source FROM suppressions WHERE email='dana@acme.test' AND removed_at IS NULL").source, "Resend");
const before = sent.length; await runDueAutomations("owner@example.com");
assert.equal(sent.length, before); assert.equal(one("SELECT status FROM automation_enrollments WHERE id=2").status, "Suppressed");

// A retried webhook does not undo an admin's later restore.
sqlite.exec("UPDATE suppressions SET removed_at='now' WHERE email='dana@acme.test'; UPDATE contacts SET subscribed=1,suppression_reason=NULL WHERE id=2");
await deliver("email.bounced", bounce);
assert.deepEqual(contact("dana"), { subscribed: 1, reason: null }); assert.equal(logs("dana"), 1);

await deliver("email.complained", { email_id: "e-erin", to: ["Erin@acme.test"] });
assert.deepEqual(contact("erin"), { subscribed: 0, reason: "complained" }, "recipient case is ignored");
await deliver("email.bounced", { email_id: "e-finn", to: ["finn@acme.test"], bounce: { type: "Temporary" } });
assert.deepEqual(contact("finn"), { subscribed: 1, reason: null }, "temporary bounces are not suppressed"); assert.equal(logs("finn"), 1);
await deliver("email.bounced", { email_id: "e-finn", to: ["finn@acme.test"], bounce: { type: "Permanent" } });
assert.deepEqual(contact("finn"), { subscribed: 0, reason: "bounced" }, "a later permanent bounce of the same email still counts");
await deliver("email.suppressed", { email_id: "e-many", to: ["gale@acme.test", "hana@acme.test"] });
assert.deepEqual([contact("gale"), contact("hana")].map(row => row.reason), ["suppressed", "suppressed"], "every impacted recipient");
await deliver("email.delivered", { email_id: "e-ivan", to: ["ivan@acme.test"] });
assert.deepEqual(contact("ivan"), { subscribed: 1, reason: null });

// The Resend account is shared: other apps' failures are neither logged nor suppressed.
for (const [index, foreign] of [{ tags: null }, { tags: { app: "other" } }, { tags: null, broadcast_id: "someone-elses" }].entries()) {
  for (const type of ["email.bounced", "email.complained", "email.suppressed", "email.unsubscribed"]) await deliver(type, { email_id: `foreign-${index}`, to: ["ivan@acme.test"], ...foreign });
}
assert.deepEqual(contact("ivan"), { subscribed: 1, reason: null }); assert.equal(logs("ivan"), 0);
assert.equal(one("SELECT count(*) AS count FROM suppressions WHERE email='ivan@acme.test'").count, 0);

// Campaign events (matched by broadcast, untagged) still update counters and suppress.
sqlite.exec("INSERT INTO campaigns(id,name,subject,audience,resend_broadcast_id,created_at,updated_at) VALUES (1,'News','News','All subscribed contacts','b-1','now','now')");
await deliver("email.bounced", { tags: null, broadcast_id: "b-1", email_id: "e-ivan-2", to: ["ivan@acme.test"], bounce: { type: "Permanent" } });
assert.equal(one("SELECT bounced_count AS count FROM campaigns WHERE id=1").count, 1);
assert.deepEqual(contact("ivan"), { subscribed: 0, reason: "bounced" });

console.log("PASS: sequence emails include unsubscribe links and one-click headers, and bounces/complaints on our own mail (not other apps on the shared Resend account) suppress the contact once.");
