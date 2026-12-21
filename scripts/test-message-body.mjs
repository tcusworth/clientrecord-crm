// Gmail and Microsoft sync store what the email says (not just its subject) and who it was sent to.
import assert from "node:assert/strict";
import { createTestContext } from "./test-helpers.mjs";

const b64 = (value) => Buffer.from(value).toString("base64url");
const part = (mimeType, value, extra = {}) => ({ mimeType, body: { data: b64(value) }, ...extra });
const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const { sqlite, load } = createTestContext({ MS_CLIENT_ID: "ms-id", MS_CLIENT_SECRET: "ms-secret", GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret", CRM_TOKEN_ENCRYPTION_KEY: key });
const { gmailBody, microsoftBody, htmlToText, MAX_BODY } = load("lib/integrations/message-body.ts");
const none = async () => { throw new Error("nothing to load"); };
const read = (payload, snippet = "", loadPart = none) => gmailBody({ payload, snippet }, "Subject", loadPart);

// Plain text wins over HTML; attachments (including text files) are not part of the message.
assert.equal(await read({ mimeType: "multipart/mixed", parts: [
  { mimeType: "multipart/alternative", parts: [part("text/html", "<p>html</p>"), part("text/plain", "Hi Trevor,\r\n\r\n\r\n\r\nCafé at 3 – ok?  \r\n")] },
  part("text/plain", "attached notes", { filename: "notes.txt" }),
  { mimeType: "message/rfc822", parts: [part("text/plain", "attached email")] },
] }), "Hi Trevor,\n\nCafé at 3 – ok?");
// HTML only, and an empty plain part next to real HTML.
const html = "<html><head><title>T</title><style>p{color:red}</style></head><body><!-- x --><p>Price is &pound;5 &amp; 2 &lt; 3&#8217;s</p><div>Line&nbsp;two<br>three</div><ul><li>one</li></ul><script>bad()</script></body></html>";
const expected = "Price is £5 & 2 < 3’s\n\nLine two\nthree\n\n- one";
assert.equal(await read(part("text/html", html)), expected);
assert.equal(await read({ mimeType: "multipart/alternative", parts: [part("text/plain", " \r\n"), part("text/html", html)] }), expected);
// Older charsets decode, and an unknown one does not break the sync.
const latin = (charset) => ({ mimeType: "text/plain", headers: [{ name: "Content-Type", value: `text/plain; charset="${charset}"` }], body: { data: Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString("base64url") } });
assert.equal(await read(latin("iso-8859-1")), "café"); assert.equal(await read(latin("made-up")), "café");
// Large text is loaded separately; if that fails the snippet is used, but an expired token is passed on.
const large = { mimeType: "text/plain", body: { attachmentId: "big" } };
assert.equal(await read(large, "", async (id) => b64(`loaded ${id}`)), "loaded big");
const quiet = console.error; console.error = () => {};
assert.equal(await read(large, "It&#39;s a snippet"), "It's a snippet");
assert.equal(await read({ mimeType: "text/plain", body: { data: "%%%" } }, ""), "Subject");
console.error = quiet;
await assert.rejects(read(large, "s", async () => { throw Object.assign(new Error("expired"), { status: 401 }); }), /expired/);
assert.equal(await read(undefined), "Subject");
assert.equal((await read(part("text/plain", "x".repeat(MAX_BODY + 50)))).length, MAX_BODY);
// Microsoft: full text, HTML converted, then the preview, then the subject.
const long = `Hello,\r\n\r\n${"word ".repeat(200)}end`;
assert.equal(microsoftBody({ bodyPreview: long.slice(0, 255), body: { contentType: "text", content: long } }, "Subject"), long.replace(/\r/g, ""));
assert.equal(microsoftBody({ body: { contentType: "html", content: html } }, "Subject"), expected);
assert.equal(microsoftBody({ bodyPreview: "Preview", body: { contentType: "text", content: " \r\n" } }, "Subject"), "Preview");
assert.equal(microsoftBody({}, "Subject"), "Subject");
assert.equal(microsoftBody({ body: { contentType: "text", content: "x".repeat(MAX_BODY + 50) } }, "Subject").length, MAX_BODY);
// Hostile HTML finishes quickly.
const started = Date.now();
for (const junk of ["<style", "<style>", "<!--", "<", "&", "<p "]) htmlToText(junk.repeat(200000));
assert.ok(Date.now() - started < 3000, "HTML conversion stays linear");

// End to end.
sqlite.exec(`INSERT INTO team_members(email,name,role,permissions,created_at,updated_at) VALUES ('editor@example.com','Eddie','editor','{}','now','now');
INSERT INTO companies(id,name,updated_at) VALUES (1,'Acme','2026-01-01');
INSERT INTO contacts(id,first_name,last_name,email,company,created_at,updated_at) VALUES (1,'Casey','Client','client@acme.test','Acme','2026-01-01','2026-01-01');
INSERT INTO deals(id,name,company,company_id,contact_id,stage,stage_key,pipeline_key,owner,status,created_at,updated_at) VALUES (1,'Acme deal','Acme',1,1,'Proposal','proposal','default','editor@example.com','Open','2026-01-01','2026-01-01');`);
const { encryptToken } = load("lib/microsoft.ts");
sqlite.prepare("INSERT INTO integration_accounts(provider,user_email,account_email,access_token,refresh_token,expires_at,auto_tasks,created_at,updated_at) VALUES ('google','editor@example.com','box@corp.test',?,?,'2099-01-01T00:00:00Z',0,'now','now')").run(await encryptToken("acc"), await encryptToken("ref"));
const mail = {
  in: { from: "client@acme.test", to: "box@corp.test", payload: part("text/plain", "Can you send pricing?") },
  out: { from: "box@corp.test", to: "Casey <client@acme.test>", payload: part("text/html", "<p>Attached.</p>") },
  new: { from: "box@corp.test", to: "stranger@unknown.test", payload: part("text/plain", "Nice to meet you") },
};
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("/messages?")) return Response.json({ messages: Object.keys(mail).map((id) => ({ id })) });
  if (u.includes("/calendar/")) return Response.json({ items: [] });
  const id = u.match(/messages\/(\w+)\?/)?.[1], m = mail[id]; if (!m) throw new Error(`Unexpected fetch ${u}`);
  return Response.json({ id, threadId: "t", internalDate: String(Date.now() - 3600000), payload: { ...m.payload, headers: [{ name: "From", value: m.from }, { name: "To", value: m.to }, { name: "Subject", value: `About ${id}` }] } });
};
const account = await load("lib/integrations/accounts.ts").ownAccount("google", "editor@example.com");
const result = await load("lib/integrations/google-sync.ts").syncGoogleAccount(account);
assert.deepEqual([result.emails, result.linked, result.reviewQueued], [2, 2, 1]);
const plain = (rows) => rows.map((row) => ({ ...row }));
assert.deepEqual(plain(sqlite.prepare("SELECT external_id,subject,body,to_emails FROM inbox_messages ORDER BY external_id").all()), [
  { external_id: "in", subject: "About in", body: "Can you send pricing?", to_emails: '["box@corp.test"]' },
  { external_id: "out", subject: "About out", body: "Attached.", to_emails: '["client@acme.test"]' },
]);
assert.deepEqual(plain(sqlite.prepare("SELECT external_id,body FROM deal_activities ORDER BY external_id").all()), [{ external_id: "in", body: "Can you send pricing?" }, { external_id: "out", body: "Attached." }]);
assert.equal(JSON.parse(sqlite.prepare("SELECT evidence_json AS e FROM communication_review_items").get().e).bodyExcerpt, "Nice to meet you");

// Microsoft, end to end.
for (const table of ["sync_records", "inbox_messages", "activities", "deal_activities", "communication_review_items"]) sqlite.exec(`DELETE FROM ${table}`);
sqlite.prepare("INSERT INTO integration_accounts(provider,user_email,account_email,access_token,refresh_token,expires_at,auto_tasks,created_at,updated_at) VALUES ('microsoft','editor@example.com','box@corp.test',?,?,'2099-01-01T00:00:00Z',0,'now','now')").run(await encryptToken("acc"), await encryptToken("ref"));
const address = (value) => ({ emailAddress: { address: value } });
const message = (id, from, to, content) => ({ id, conversationId: "c", subject: `About ${id}`, bodyPreview: content.slice(0, 255), body: { contentType: "text", content }, from: address(from), toRecipients: [address(to)], receivedDateTime: new Date(Date.now() - 3600000).toISOString(), hasAttachments: false });
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes("/me?")) return Response.json({ mail: "box@corp.test" });
  if (u.includes("/me/calendarView?")) return Response.json({ value: [] });
  const messages = [message("in", "client@acme.test", "box@corp.test", long), message("out", "box@corp.test", "client@acme.test", "Attached.")];
  if (u.endsWith("/$batch")) return Response.json({ responses: JSON.parse(init.body).requests.map(({ id, url: path, headers }) => { assert.match(headers.Prefer, /outlook\.body-content-type="text"/); return { id, status: 200, body: { body: messages.find((item) => path.startsWith(`/me/messages/${item.id}?`)).body } }; }) });
  assert.match(u, /\/me\/messages\?/); return Response.json({ value: messages.map((item) => ({ ...item, body: undefined })) });
};
const ms = await load("lib/integrations/microsoft-sync.ts").syncMicrosoftAccount(await load("lib/integrations/accounts.ts").ownAccount("microsoft", "editor@example.com"));
assert.deepEqual([ms.emails, ms.linked], [2, 2]);
const full = long.replace(/\r/g, "");
assert.deepEqual(plain(sqlite.prepare("SELECT external_id,body,to_emails FROM inbox_messages ORDER BY external_id").all()), [
  { external_id: "in", body: full, to_emails: '["box@corp.test"]' }, { external_id: "out", body: "Attached.", to_emails: '["client@acme.test"]' },
]);
assert.deepEqual(plain(sqlite.prepare("SELECT external_id,body FROM deal_activities ORDER BY external_id").all()), [{ external_id: "in", body: full }, { external_id: "out", body: "Attached." }]);
console.log("Message body tests passed.");
