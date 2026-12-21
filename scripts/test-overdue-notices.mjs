// Overdue-response notices: one per email, never repeated daily, and none once the conversation has been answered.
import assert from "node:assert/strict";
import { createTestContext } from "./test-helpers.mjs";

const { sqlite, load } = createTestContext({ CRM_ALLOWED_EMAILS: "owner@example.com" });
const { runInboxSlaAlerts } = load("lib/operations.ts");
const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
const add = (id, direction, thread, hours, { due = null, status = "Matched" } = {}) => sqlite.prepare("INSERT INTO inbox_messages(id,provider,external_id,direction,from_email,subject,body,thread_key,response_due_at,status,owner,occurred_at,created_at,updated_at) VALUES (?,'Microsoft',?,?,'a@x.test',?,'b',?,?,?,'owner@example.com',?,'now','now')").run(id, id, direction, `About ${id}`, thread, due, status, ago(hours));
const notices = () => sqlite.prepare("SELECT entity_id AS id FROM notifications WHERE kind='inbox_sla' ORDER BY entity_id").all().map((row) => row.id);
const status = (id) => sqlite.prepare("SELECT status FROM inbox_messages WHERE id=?").get(id).status;

add("late", "Inbound", "t1", 30, { due: ago(6) });
add("answered", "Inbound", "t2", 30, { due: ago(6), status: "Overdue" }); add("answered-reply", "Outbound", "t2", 20);
add("replied-first", "Outbound", "t3", 40); add("later-question", "Inbound", "t3", 30, { due: ago(6) });
add("not-yet", "Inbound", "t4", 2, { due: new Date(Date.now() + 22 * 3600000).toISOString() });
add("old-import", "Inbound", "t5", 900);
add("had-notice", "Inbound", "t6", 400, { due: ago(370), status: "Overdue" });
sqlite.prepare("INSERT INTO notifications(owner_email,kind,title,body,entity_id,created_at) VALUES ('owner@example.com','inbox_sla','Response overdue','x','inbox:had-notice:2026-12-01','2026-12-01')").run();

assert.equal(await runInboxSlaAlerts(), 2, "the unanswered ones get a notice");
assert.deepEqual(notices(), ["inbox:had-notice:2026-12-01", "inbox:later-question", "inbox:late"].sort());
assert.equal(status("late"), "Overdue"); assert.equal(status("later-question"), "Overdue", "a question asked after our last reply still counts");
assert.equal(status("answered"), "Resolved", "answered in its conversation"); assert.equal(status("not-yet"), "Matched"); assert.equal(status("old-import"), "Matched", "no target, no alert");
assert.ok(sqlite.prepare("SELECT first_response_at AS at FROM inbox_messages WHERE id='answered'").get().at, "the reply time is kept");

// Days later: still the same single notice each.
for (let day = 0; day < 3; day++) { sqlite.exec("UPDATE notifications SET created_at=datetime(created_at,'-1 day')"); assert.equal(await runInboxSlaAlerts(), 0); }
assert.equal(notices().length, 3);
// Answering later in Outlook stops it being overdue, and a brand new email still gets its own notice.
add("late-reply", "Outbound", "t1", 0); await runInboxSlaAlerts(); assert.equal(status("late"), "Resolved");
add("another", "Inbound", "t7", 30, { due: ago(6) }); assert.equal(await runInboxSlaAlerts(), 1);
console.log("Overdue notice tests passed.");
