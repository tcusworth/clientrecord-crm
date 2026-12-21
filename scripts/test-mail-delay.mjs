// Microsoft mail sync reads the newest mail first and every page, catches up without duplicates or a burst of overdue alerts.
import assert from "node:assert/strict";
import { createTestContext } from "./test-helpers.mjs";

const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const { sqlite, load } = createTestContext({ MS_CLIENT_ID: "ms-id", MS_CLIENT_SECRET: "ms-secret", CRM_TOKEN_ENCRYPTION_KEY: key });
const BOX = "box@corp.test", CLIENT = "client@acme.test", GRAPH = "https://graph.microsoft.com/v1.0", now = Date.now();
const at = (hoursAgo) => new Date(now - hoursAgo * 3600000).toISOString().replace(/\.\d+Z$/, "Z");
sqlite.exec(`INSERT INTO team_members(email,name,role,permissions,created_at,updated_at) VALUES ('editor@example.com','Eddie','editor','{}','now','now');
INSERT INTO contacts(id,first_name,last_name,email,company,created_at,updated_at) VALUES (1,'Casey','Client','${CLIENT}','','2026-01-01','2026-01-01');`);
const { encryptToken } = load("lib/microsoft.ts"), { MAX_NEW } = load("lib/integrations/microsoft-mail.ts"), { syncMicrosoftAccount } = load("lib/integrations/microsoft-sync.ts");
const { runInboxSlaAlerts } = load("lib/operations.ts");
sqlite.prepare("INSERT INTO integration_accounts(provider,user_email,account_email,access_token,refresh_token,expires_at,auto_tasks,created_at,updated_at) VALUES ('microsoft','editor@example.com',?,?,?,'2099-01-01T00:00:00Z',0,'now','now')").run(BOX, await encryptToken("acc"), await encryptToken("ref"));
const account = await load("lib/integrations/accounts.ts").ownAccount("microsoft", "editor@example.com");

const address = (value) => ({ emailAddress: { address: value } });
const mail = (id, hoursAgo, from = CLIENT, to = BOX) => ({ id, conversationId: `c-${id}`, subject: `About ${id}`, bodyPreview: `preview ${id}`, from: address(from), toRecipients: [address(to)], receivedDateTime: at(hoursAgo), hasAttachments: false });
let mailbox = [], unavailable = new Set(), pages = 0;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith(`${GRAPH}/me?`)) return Response.json({ mail: BOX });
  if (u.startsWith(`${GRAPH}/me/calendarView?`)) return Response.json({ value: [] });
  if (u === `${GRAPH}/$batch`) {
    const { requests } = JSON.parse(init.body); assert.ok(requests.length <= 20);
    return Response.json({ responses: requests.map(({ id, url: path, headers }) => { assert.match(headers.Prefer, /IdType="ImmutableId"/); const name = decodeURIComponent(path.split("/")[3].split("?")[0]); return unavailable.has(name) ? { id, status: 429 } : { id, status: 200, body: { body: { contentType: "text", content: `full text of ${name}` } } }; }) });
  }
  const query = new URL(u).searchParams; assert.ok(u.startsWith(`${GRAPH}/me/messages?`), u); pages++;
  assert.match(new Headers(init.headers).get("prefer"), /IdType="ImmutableId"/, "ids survive a move");
  // Like Graph: without this order the oldest mail comes back first.
  const newestFirst = query.get("$orderby") === "receivedDateTime desc", sorted = [...mailbox].sort((a, b) => (newestFirst ? -1 : 1) * a.receivedDateTime.localeCompare(b.receivedDateTime));
  const skip = Number(query.get("$skip") || 0), top = Number(query.get("$top")); query.set("$skip", String(skip + top));
  return Response.json({ value: sorted.slice(skip, skip + top), ...(skip + top < sorted.length ? { "@odata.nextLink": `${GRAPH}/me/messages?${query}` } : {}) });
};
const count = (sql) => sqlite.prepare(`SELECT count(*) AS n FROM ${sql}`).get().n;
const stored = (id) => sqlite.prepare("SELECT * FROM inbox_messages WHERE external_id=?").get(id);

// Already in the CRM under an older id: one email, and one unknown recipient whose review was already handled.
sqlite.prepare("INSERT INTO inbox_messages(id,provider,external_id,direction,from_email,subject,body,thread_key,status,contact_id,occurred_at,account_id,created_at,updated_at) VALUES ('microsoft:old','Microsoft','old','Inbound',?,'About filed','preview','t','Overdue',1,?,?,'2026-12-01','x')").run(CLIENT, at(600), account.id);
sqlite.prepare("INSERT INTO sync_records(provider,external_id,item_type,contact_id,occurred_at,created_at) VALUES ('microsoft','old','email',1,?,'now')").run(at(600));
sqlite.prepare("INSERT INTO communication_review_items(id,source,source_id,kind,status,sender_email,subject,evidence_json,created_at) VALUES ('r','Microsoft','old-r','Unknown contact','Dismissed','stranger@unknown.test','About asked',?,'now')").run(JSON.stringify({ occurredAt: at(500) }));

// A busy month: 600 newsletters, 150 client emails, and one that arrived an hour ago.
mailbox = [mail("filed", 600), mail("asked", 500, BOX, "stranger@unknown.test"), mail("fresh", 1), mail("sent", 2, BOX, CLIENT), mail("intro", 3, BOX, "new@prospect.test"),
  ...Array.from({ length: 600 }, (_, i) => mail(`news${i}`, 5 + i, "news@vendor.test")), ...Array.from({ length: 150 }, (_, i) => mail(`c${i}`, 30 + i * 4))];
unavailable = new Set(["c3"]);
const first = await syncMicrosoftAccount(account);
assert.equal(pages, 4, "reads every page"); assert.equal(stored("fresh").body, "full text of fresh", "today's mail arrives on the first sync");
assert.equal(first.emails + first.reviewQueued, MAX_NEW - 1, "one sync handles a bounded number"); assert.equal(stored("c3"), undefined, "not saved without its text");

// Later syncs finish the backlog and then settle.
unavailable.clear(); await syncMicrosoftAccount(account);
assert.equal(stored("c3").body, "full text of c3"); assert.equal(count("inbox_messages"), 153, "150 client emails, fresh, sent and the one already saved");
const settled = await syncMicrosoftAccount(account); assert.deepEqual([settled.emails, settled.reviewQueued, settled.skipped], [0, 0, 153]);
// The older ids were recognised.
assert.equal(stored("filed"), undefined); assert.equal(count("communication_review_items"), 2); assert.equal(count("communication_review_items WHERE source_id='asked'"), 0);

// Only mail still inside its 24 hour target gets one, so the backlog raises no alerts.
assert.ok(stored("fresh").response_due_at); assert.equal(stored("c0").response_due_at, null); assert.equal(count("inbox_messages WHERE response_due_at IS NOT NULL"), 1);
assert.equal(await runInboxSlaAlerts(), 0); assert.equal(count("notifications"), 0);

// Adding a contact later still brings in their recent history.
sqlite.exec("INSERT INTO contacts(id,first_name,last_name,email,company,created_at,updated_at) VALUES (2,'New','Prospect','new@prospect.test','','2026-01-01','2026-01-01')");
assert.equal((await syncMicrosoftAccount(account)).emails, 1); assert.equal(stored("intro").contact_id, 2);
console.log("Mail delay tests passed.");
