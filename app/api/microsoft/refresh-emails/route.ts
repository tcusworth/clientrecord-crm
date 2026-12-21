import { audit, crmUser } from "@/lib/crm-auth";
import { canConnectOwn, ownAccount, ReconnectRequired } from "@/lib/integrations/accounts";
import { refreshOlderEmails } from "@/lib/integrations/microsoft-text-refresh";
import { systemEvent } from "@/lib/operations";

// One-time refresh of the caller's OWN older emails. Without {"apply":true} it only reports what would change.
export async function POST(request:Request){
 const user=await crmUser(request);if(!user)return Response.json({error:"Sign in is required."},{status:401});if(!canConnectOwn(user))return Response.json({error:"Edit permission is required to refresh your emails."},{status:403});
 const account=await ownAccount("microsoft",user.email);if(!account)return Response.json({error:"Connect your Microsoft account first."},{status:404});
 const apply=(await request.json().catch(()=>null) as {apply?:unknown}|null)?.apply===true;
 try{
  const result=await refreshOlderEmails(account,apply);
  if(apply)await audit(user,"integration.refresh_emails","integration",account.id,`Refreshed ${result.text} older emails`,{provider:"microsoft",...result});
  return Response.json(result);
 }catch(error){const message=error instanceof Error?error.message:"The older emails could not be refreshed.";await systemEvent("error","integration","microsoft",message,{accountId:account.id,userEmail:account.user_email});return Response.json({error:message},{status:error instanceof ReconnectRequired?409:500})}
}
