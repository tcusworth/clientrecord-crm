import { bytesFromBase64 } from "@/lib/client-documents";

type Row=Record<string,unknown>;
export const MAX_BODY=24000; // same cap as captureInboxMessage
const MAX_HTML=400000;
const ENTITIES:Record<string,string>={amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" ",ndash:"–",mdash:"—",hellip:"…",lsquo:"‘",rsquo:"’",ldquo:"“",rdquo:"”",bull:"•",middot:"·",copy:"©",reg:"®",trade:"™",euro:"€",pound:"£",zwnj:"",zwj:"",shy:""};
const HIDDEN=new Set(["head","style","script","title"]);
const BREAKS=new Set(["br","p","div","li","tr","table","ul","ol","blockquote","h1","h2","h3","h4","h5","h6","hr"]);

const decodeEntities=(value:string)=>value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi,(whole,name:string)=>{
 if(name[0]!=="#")return ENTITIES[name.toLowerCase()]??whole;
 const code=/^#x/i.test(name)?parseInt(name.slice(2),16):Number(name.slice(1));
 return code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):"";
});
const tidy=(value:string)=>value.replace(/\r\n?/g,"\n").replace(/[\u0000\u00ad\u034f\u200b-\u200d\ufeff]/g,"").replace(/\u00a0/g," ").split("\n").map(line=>line.trimEnd()).join("\n").replace(/\n{3,}/g,"\n\n").trim();

// Single forward scan rather than regexes: the HTML comes from strangers, so the cost must stay linear.
export function htmlToText(input:string){
 const html=input.slice(0,MAX_HTML),lower=html.toLowerCase();let out="",at=0;
 while(at<html.length){
  const open=html.indexOf("<",at);
  if(open<0){out+=html.slice(at).replace(/\s+/g," ");break}
  out+=html.slice(at,open).replace(/\s+/g," ");
  if(html.startsWith("<!--",open)){const end=html.indexOf("-->",open+4);if(end<0)break;at=end+3;continue}
  const tag=/^<(\/?)([a-z][a-z0-9]*)|^<[!?]/.exec(lower.slice(open,open+24));
  if(!tag){out+="<";at=open+1;continue}
  const end=html.indexOf(">",open);if(end<0)break;at=end+1;
  const name=tag[2]||"";
  if(!tag[1]&&HIDDEN.has(name)){const close=lower.indexOf(`</${name}`,at);if(close<0)break;const after=html.indexOf(">",close);if(after<0)break;at=after+1;continue}
  if(BREAKS.has(name)){out+="\n";if(name==="li"&&!tag[1])out+="- "}else if(name==="td"||name==="th")out+=" ";
 }
 return tidy(decodeEntities(out).split("\n").map(line=>line.replace(/[ \t]+/g," ").trim()).join("\n"));
}

const headerOf=(part:Row,name:string)=>String((part.headers as Array<{name:string;value:string}>|undefined)?.find(header=>header.name.toLowerCase()===name)?.value||"");
function decode(part:Row,data:string){
 const bytes=bytesFromBase64(data);
 try{return new TextDecoder("utf-8",{fatal:true}).decode(bytes)}catch{/* not UTF-8: use the declared charset */}
 try{return new TextDecoder(/charset="?([^";\s]+)/i.exec(headerOf(part,"content-type"))?.[1]||"windows-1252").decode(bytes)}catch{return new TextDecoder("windows-1252").decode(bytes)}
}

// Graph is asked for plain text (Prefer header in lib/microsoft.ts); HTML is converted in case it is returned anyway.
export function microsoftBody(item:Row,subject:string):string{
 const body=(item.body||{}) as Row,content=String(body.content||""),text=String(body.contentType).toLowerCase()==="html"?htmlToText(content):tidy(content);
 return (text||tidy(String(item.bodyPreview||""))||subject).slice(0,MAX_BODY);
}

// The readable text of a Gmail message (format=full). `loadPart` fetches text Gmail stores separately because it is large.
// Falls back to Gmail's snippet, then the subject, so a malformed message never stops the sync.
export async function gmailBody(item:Row,subject:string,loadPart:(attachmentId:string)=>Promise<string>):Promise<string>{
 const partText=async(part:Row):Promise<string>=>{
  const body=(part.body||{}) as Row,data=String(body.data||"")||(body.attachmentId?await loadPart(String(body.attachmentId)):"");
  if(!data)return "";
  const text=decode(part,data);return String(part.mimeType).toLowerCase()==="text/html"?htmlToText(text):tidy(text);
 };
 const read=async(part:Row):Promise<string>=>{
  const type=String(part.mimeType||"").toLowerCase(),children=Array.isArray(part.parts)?part.parts as Row[]:[];
  if(part.filename||/^attachment/i.test(headerOf(part,"content-disposition"))||type==="message/rfc822")return "";
  if(type==="text/plain"||type==="text/html")return partText(part);
  if(type==="multipart/alternative"){
   // Same content in several formats: use the plain text one, else the first that has any text.
   const ordered=[...children.filter(child=>child.mimeType==="text/plain"),...children.filter(child=>child.mimeType!=="text/plain")];
   for(const child of ordered){const text=await read(child);if(text)return text}
   return "";
  }
  const texts:string[]=[];for(const child of children){const text=await read(child);if(text)texts.push(text)}
  return texts.join("\n\n");
 };
 let text="";
 try{text=await read((item.payload||{}) as Row)}catch(error){if((error as {status?:number}|null)?.status===401)throw error;console.error("Gmail message text could not be read; using the snippet.",error instanceof Error?error.message:"")}
 return (text||tidy(decodeEntities(String(item.snippet||"")))||subject).slice(0,MAX_BODY);
}
