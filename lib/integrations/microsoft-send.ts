import { canSendMail, sendMicrosoftMail } from "@/lib/microsoft";
import { ownAccount } from "./accounts";
import { microsoftAccess } from "./microsoft-sync";

// Sends one sequence email from the CRM owner's connected Microsoft 365 mailbox, so it arrives as a normal
// Outlook message and the copy sits in their Sent Items. Replies are picked up by the usual mailbox sync,
// which stops the contact's sequence.
export async function sendSequenceMailFromMicrosoft(ownerEmail: string, message: { to: string; subject: string; html: string }) {
  const account = await ownAccount("microsoft", ownerEmail);
  if (!account || account.status !== "connected") throw new Error("Connect your Microsoft 365 mailbox under More → Email & calendar to send this sequence.");
  if (!canSendMail(account.scopes)) throw new Error("Reconnect your Microsoft 365 mailbox under More → Email & calendar and allow sending, so this sequence can send from it.");
  const { access } = await microsoftAccess(account);
  await sendMicrosoftMail(access, message);
}
