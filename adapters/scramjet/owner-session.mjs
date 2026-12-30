// A desktop window starts as the signed-in owner's own MCP session: the existing
// DOMBrowser login decides, the existing MCP entry opens the session, and the
// Local viewer adopts it. No credential reaches the desktop or the window address.
import {readFile} from 'node:fs/promises';
import net from 'node:net';

const profileName=/^[a-z0-9][a-z0-9_:-]{0,47}$/;
const cookieName=/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const sessionID=/^(?=.{1,128}$)(?:[a-z0-9][a-z0-9-]{0,62}~)?[\w-]{1,128}$/;

// Same contract as the Connections login file: a loopback verifier names the
// signed-in user and only a mapped user is admitted. Here the mapped value is
// the user's durable browser profile.
export function parseOwnerLogin(raw){
  let cfg;
  try{cfg=JSON.parse(raw);}catch{throw Error('Invalid owner login configuration');}
  const invalid=()=>{throw Error('Invalid owner login configuration');};
  if(!cfg||typeof cfg!=='object'||Array.isArray(cfg))invalid();
  let check;
  try{check=new URL(cfg.check);}catch{return invalid();}
  if(check.protocol!=='http:'||check.username||check.password||!isLoopback(check.hostname))invalid();
  if(typeof cfg.cookie!=='string'||!cookieName.test(cfg.cookie))invalid();
  if(cfg.login!==undefined){let login;try{login=new URL(cfg.login);}catch{return invalid();}if(login.protocol!=='https:'||!login.host||login.username||login.password)invalid();}
  const subjects=cfg.subjects;
  if(!subjects||typeof subjects!=='object'||Array.isArray(subjects))invalid();
  for(const [user,profile] of Object.entries(subjects))if(!user||typeof profile!=='string'||!profileName.test(profile))invalid();
  return {check:check.href,cookie:cfg.cookie,subjects:{...subjects}};
}
function isLoopback(host){
  const address=host.replace(/^\[|\]$/g,'');
  const version=net.isIP(address);
  if(version===4)return address.startsWith('127.');
  if(version===6)return address==='::1';
  return false;
}

export function cookieValue(header,name){
  for(const part of String(header||'').split(';')){
    const [key,...value]=part.trim().split('=');
    if(key===name)return value.join('=');
  }
  return null;
}

// Mirrors the worker's decision: only one named, mapped user is the owner.
export function loginSubject(config,status,user){
  if(status!==204||typeof user!=='string'||!user)return null;
  return Object.hasOwn(config.subjects,user)?config.subjects[user]:null;
}

// The MCP reply of browser_open: the session and its control view capability.
export function ownerSession(body){
  const content=body?.result?.structuredContent;
  if(body?.error||body?.result?.isError||typeof content?.session_id!=='string'||!sessionID.test(content.session_id)||typeof content.viewer_url!=='string')throw Error('The owner browser session is unavailable');
  const control=new URL(content.viewer_url,'http://localhost').hash.slice(1);
  if(!control)throw Error('The owner browser session is unavailable');
  return {session_id:content.session_id,control};
}

// The page the window opens; anything else is not a page address.
export function pageURL(raw){
  if(typeof raw!=='string'||raw.length>4096)return '';
  try{
    const url=new URL(raw);
    return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?url.href:'';
  }catch{return '';}
}

export async function createOwnerSession({loginFile=process.env.DOM_OWNER_LOGIN_FILE,tokenFile=process.env.DOM_GO_MCP_TOKEN_FILE,url=process.env.DOM_GO_ENGINE_URL,fetchImpl=fetch}={}){
  if(!loginFile||!tokenFile||!url)return null;
  const config=parseOwnerLogin(await readFile(loginFile,'utf8'));
  const token=(await readFile(tokenFile,'utf8')).trim();
  if(token.length<32)throw Error('Invalid owner MCP token file');
  const mcp=new URL('/mcp',url);
  return Object.freeze({async open(cookieHeader,raw){
    // The session starts on the window's page: an empty page cannot move to Local.
    const page=pageURL(raw);
    if(!page)return null;
    const value=cookieValue(cookieHeader,config.cookie);
    if(!value)return null;
    const check=await fetchImpl(config.check,{headers:{cookie:config.cookie+'='+value},redirect:'manual',signal:AbortSignal.timeout(10000)});
    const profile=loginSubject(config,check.status,check.headers.get('x-gptadmin-user'));
    if(!profile)return null;
    const reply=await fetchImpl(mcp,{method:'POST',redirect:'manual',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'browser_open',arguments:{profile,url:page}}}),signal:AbortSignal.timeout(10000)});
    if(!reply.ok)throw Error('The owner browser session is unavailable');
    return ownerSession(await reply.json());
  }});
}
