// Pure capability tokens for the live viewer. A token names exactly one
// browser session, an expiry and a mode; it carries no owner and grants no
// MCP access. Side effects (clock, secret) are passed in by the caller.
import {createHmac,timingSafeEqual} from 'node:crypto';

const MODES=new Set(['watch','control']);
const b64=s=>Buffer.from(s).toString('base64url');
const unb64=s=>Buffer.from(s,'base64url').toString('utf8');
const mac=(key,body)=>createHmac('sha256',key).update('dombrowser:view:v1\n'+body).digest('base64url');

export function signViewToken(key,{session_id,mode='control',exp,front_route}){
  if(typeof session_id!=='string'||!session_id)throw Error('Session required');
  if(!MODES.has(mode))throw Error('Unknown viewer mode');
  if(!Number.isSafeInteger(exp))throw Error('Expiry required');
  if(front_route!==undefined&&(typeof front_route!=='string'||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(front_route)))throw Error('Invalid viewer front route');
  const body=b64(JSON.stringify({s:session_id,m:mode,e:exp,...(front_route===undefined?{}:{f:front_route})}));
  return body+'.'+mac(key,body);
}

export function verifyViewToken(key,token,now){
  if(typeof token!=='string'||token.length>1024)return null;
  const [body,sig,extra]=token.split('.');
  if(!body||!sig||extra!==undefined)return null;
  const want=Buffer.from(mac(key,body)),got=Buffer.from(sig);
  if(want.length!==got.length||!timingSafeEqual(want,got))return null;
  let claims;
  try{claims=JSON.parse(unb64(body));}catch{return null;}
  if(typeof claims?.s!=='string'||!MODES.has(claims.m)||!Number.isSafeInteger(claims.e)||claims.e<=now)return null;
  if(claims.f!==undefined&&(typeof claims.f!=='string'||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(claims.f)))return null;
  return {session_id:claims.s,mode:claims.m,exp:claims.e,...(claims.f===undefined?{}:{front_route:claims.f})};
}

// Which viewer RPCs a token may perform. Watchers only read the mirror;
// controllers additionally act like the human at the keyboard.
const READ={browser_snapshot:a=>a.view==='dom'};
export function viewerMayCall(claims,name,args){
  if(!claims||!args||typeof args!=='object'||args.session_id!==claims.session_id)return false;
  if(READ[name])return READ[name](args);
  if(name!=='browser_action'||claims.mode!=='control')return false;
  // A shared viewer never ends the agent's session.
  return args.action!=='close';
}

export function viewerURL(base,token,{root=false}={}){
  const path=(root?'/#':'/view#')+encodeURIComponent(token);
  if(!base)return path;
  return base.replace(/\/+$/,'')+path;
}
