// One-time refresh of Microsoft emails that were saved as a short preview: previews first, then corrects text and recipients only.
import assert from "node:assert/strict";
import { createTestContext } from "./test-helpers.mjs";

const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const { sqlite, load } = createTestContext({ TRUST_PLATFORM_IDENTITY_HEADERS: "true", MS_CLIENT_ID: "ms-id", MS_CLIENT_SECRET: "ms-secret", CRM_TOKEN_ENCRYPTION_KEY: key, CRM_ALLOWED_EMAILS: "owner@example.com" });
const { encryptToken } = load("lib/microsoft.ts"), { ownAccount } = load("lib/integrations/accounts.ts");
const { olderEmailCount, refreshOlderEmails } = load("lib/integrations/microsoft-text-refresh.ts");
const BOX = "box@corp.test", CLIENT = "client@acme.test", at = (n) => new Date(Date.UTC(2026, 9, 1, 10, 0, n)).toISOString().replace(".000", "");
sqlite.exec(`INSERT INTO team_members(email,name,role,permissions,created_at,updated_at) VALUES ('editor@example.com','Eddie','editor','{}','now','now'),('viewer@example.com','Vi','viewer','{}','now','now');
INSERT INTO companies(id,name,updated_at) VALUES (1,'Acme','2026-01-01');
INSERT INTO contacts(id,first_name,last_name,email,company,created_at,updated_at) VALUES (1,'Casey','Client','${CLIENT}','Acme','2026-01-01','2026-01-01');
INSERT INTO deals(id,name,company,company_id,contact_id,stage,stage_key,pipeline_key,owner,status,created_at,updated_at) VALUES (1,'Acme deal','Acme',1,1,'Proposal','proposal','default','editor@example.com','Open','2026-01-01','2026-01-01');`);
for (const who of ["editor@example.com", "owner@example.com"]) sqlite.prepare("INSERT INTO integration_accounts(provider,user_email,account_email,access_token,refresh_token,expires_at,created_at,updated_at) VALUES ('microsoft',?,?,?,?,'2099-01-01T00:00:00Z','now','now')").run(who, BOX, await encryptToken("acc"), await encryptToken("ref"));
const account = await ownAccount("microsoft", "editor@example.com"), other = await ownAccount("microsoft", "owner@example.com");

const save = (id, n, { out = false, created = "2026-12-01T00:00:00.000Z", owner = account.id, body = `preview ${id}`, dealBody = body } = {}) => {
  sqlite.prepare("INSERT INTO inbox_messages(id,provider,external_id,direction,from_email,from_name,to_emails,subject,body,attachments_json,thread_key,status,owner,contact_id,company_id,deal_id,occurred_at,account_id,created_at,updated_at) VALUES (?,'Microsoft',?,?,?,'',?,?,?,'[]','t','Resolved','editor@example.com',1,1,1,?,?,?,'before')")
    .run(`microsoft:${id}`, id, out ? "Outbound" : "Inbound", out ? BOX : CLIENT, JSON.stringify([BOX]), `About ${id}`, body, at(n), owner, created);
  sqlite.prepare("INSERT INTO deal_activities(deal_id,company_id,contact_id,type,subject,body,owner,happened_at,source,external_id,created_at,updated_at) VALUES (1,1,1,'Email received',?,?,'editor@example.com',?,'Microsoft',?,'now','now')").run(`About ${id}`, dealBody, at(n), id);
};
save("stay/1=", 1); save("sent", 2, { out: true }); save("moved", 3); save("gone", 4); save("edited", 5, { dealBody: "my own notes" });
save("twins", 6); save("busy", 7); save("right", 8, { body: "already full" });
save("new", 9, { created: "2026-12-22T00:00:00.000Z" }); save("theirs", 10, { owner: other.id });
for (let i = 0; i < 25; i++) save(`bulk${i}`, 20 + i);

const address = (value) => ({ emailAddress: { address: value } });
const msg = (id, n, { out = false, text = `full text of ${id}` } = {}) => ({ id, subject: `About ${id}`, bodyPreview: text.slice(0, 255), body: { contentType: "text", content: text }, from: address(out ? BOX : "Client@Acme.test"), toRecipients: [address(out ? CLIENT : BOX)], receivedDateTime: at(n) });
const box = new Map([["stay/1=", msg("stay/1=", 1)], ["sent", msg("sent", 2, { out: true })], ["edited", msg("edited", 5)], ["right", msg("right", 8, { text: "already full" })], ["new", msg("new", 9)], ["theirs", msg("theirs", 10)]]);
for (let i = 0; i < 25; i++) box.set(`bulk${i}`, msg(`bulk${i}`, 20 + i));
// "moved" has a new id beside an unrelated email from the same second; "twins" matches two emails, so neither is trusted.
const atTime = { [at(3)]: [{ ...msg("moved", 3), id: "new-id" }, { ...msg("other", 3), id: "x" }], [at(6)]: [msg("twins", 6), msg("twins", 6)] };
let throttle = true, inner401 = false, calls = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://graph.microsoft.com/v1.0/$batch"); assert.equal(init.method, "POST");
  const { requests } = JSON.parse(init.body); calls.push(requests.length); assert.ok(requests.length <= 20, "Graph allows 20 per batch");
  const responses = requests.map(({ id, method, url: path, headers }) => {
    assert.equal(method, "GET", "the mailbox is only read"); assert.match(headers.Prefer, /body-content-type="text"/);
    if (inner401) return { id, status: 401 };
    const one = path.match(/^\/me\/messages\/([^?]+)\?/);
    if (one) { const name = decodeURIComponent(one[1]); if (name === "busy" && throttle) return { id, status: 429 }; return box.has(name) ? { id, status: 200, body: box.get(name) } : { id, status: 404 }; }
    const from = new URL(path, "https://x").searchParams.get("$filter").match(/^receivedDateTime ge (\S+) and receivedDateTime lt \S+$/)[1].replace(".000", "");
    return { id, status: 200, body: { value: atTime[from] || [] } };
  });
  return Response.json({ responses: responses.reverse() });
};
const all = () => JSON.stringify([sqlite.prepare("SELECT * FROM inbox_messages ORDER BY id").all(), sqlite.prepare("SELECT * FROM deal_activities ORDER BY id").all(), sqlite.prepare("SELECT * FROM integration_accounts ORDER BY id").all()]);
const inbox = (id) => ({ ...sqlite.prepare("SELECT body,to_emails AS toEmails,status,updated_at AS updated FROM inbox_messages WHERE external_id=?").get(id) });
const deal = (id) => sqlite.prepare("SELECT body FROM deal_activities WHERE external_id=?").get(id).body;

// Preview: reports, changes nothing.
assert.equal(await olderEmailCount(account.id), 33);
const before = all(), plan = await refreshOlderEmails(account, false);
assert.deepEqual(plan, { total: 33, found: 30, missing: 2, retry: 1, text: 29, recipients: 1, applied: false });
assert.equal(all(), before, "a preview writes nothing"); assert.deepEqual(calls, [20, 13, 3]);

// Apply: text and recipients only.
const done = await refreshOlderEmails(account, true);
assert.deepEqual(done, { ...plan, applied: true });
assert.deepEqual(inbox("stay/1="), { body: "full text of stay/1=", toEmails: `["${BOX}"]`, status: "Resolved", updated: "before" }); assert.equal(deal("stay/1="), "full text of stay/1=");
assert.equal(inbox("sent").toEmails, `["${CLIENT}"]`); assert.equal(inbox("moved").body, "full text of moved"); assert.equal(inbox("bulk24").body, "full text of bulk24");
for (const id of ["gone", "twins", "busy", "new", "theirs"]) assert.equal(inbox(id).body, `preview ${id}`, `${id} is left alone`);
assert.equal(inbox("edited").body, "full text of edited"); assert.equal(deal("edited"), "my own notes", "an edited deal note is kept");

// Something was throttled, so it stays available; the next run changes only that one and then finishes.
assert.equal(await olderEmailCount(account.id), 33);
throttle = false; box.set("busy", msg("busy", 7));
const again = await refreshOlderEmails(account, true);
assert.deepEqual([again.text, again.recipients, again.retry, again.missing], [1, 0, 0, 2]);
assert.equal(inbox("busy").body, "full text of busy"); assert.equal(await olderEmailCount(account.id), 0); assert.equal(await olderEmailCount(other.id), 1, "other accounts keep theirs");
assert.equal((await refreshOlderEmails(account, true)).total, 0);

// Route: signed in, edit access, own account; anything but apply:true is a preview.
const { POST } = load("app/api/microsoft/refresh-emails/route.ts"), integrations = load("app/api/integrations/route.ts");
const call = (email, body) => POST(new Request("https://crm.example.com/api/microsoft/refresh-emails", { method: "POST", headers: { "content-type": "application/json", ...(email ? { "oai-authenticated-user-id": `u-${email}`, "oai-authenticated-user-email": email } : {}) }, body }));
assert.equal((await call("", "{}")).status, 401); assert.equal((await call("viewer@example.com", "{}")).status, 403);
const mine = async () => (await (await integrations.GET(new Request("https://crm.example.com/api/integrations", { headers: { "oai-authenticated-user-id": "u-owner", "oai-authenticated-user-email": "owner@example.com" } }))).json()).personal.mine[0].olderEmails;
assert.equal(await mine(), 1);
for (const body of ["", "{}", '{"apply":"true"}']) assert.equal((await (await call("owner@example.com", body)).json()).applied, false);
assert.equal(inbox("theirs").body, "preview theirs");
const quiet = console.error; console.error = () => {}; inner401 = true; assert.equal((await call("owner@example.com", '{"apply":true}')).status, 500); inner401 = false; console.error = quiet;
assert.equal(inbox("theirs").body, "preview theirs", "a rejected token changes nothing");
assert.equal((await (await call("owner@example.com", '{"apply":true}')).json()).text, 1);
assert.equal(inbox("theirs").body, "full text of theirs"); assert.equal(await mine(), 0);
console.log("Refresh older emails tests passed.");
