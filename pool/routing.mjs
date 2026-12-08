// Routing hints are not authorization. Each worker verifies its own capability.
const routeRE=/^[a-z0-9][a-z0-9-]{0,62}$/;
export const validRoute=id=>typeof id==='string'&&routeRE.test(id);
export function capabilityRoute(value,length){
 if(typeof value!=='string'||value.length>128)return null;
 const [id,nonce,extra]=value.split('~');
 return extra===undefined&&validRoute(id)&&typeof nonce==='string'&&nonce.length===length&&/^[A-Za-z0-9_-]+$/.test(nonce)?id:null;
}
export function viewRoute(value){
 if(typeof value!=='string'||value.length>1024)return null;
 const [body,sig,extra]=value.split('.');
 if(!body||!sig||extra!==undefined||!/^[A-Za-z0-9_-]+$/.test(body)||!(/^[A-Za-z0-9_-]{43}$/).test(sig))return null;
 try{return capabilityRoute(JSON.parse(Buffer.from(body,'base64url').toString('utf8')).s,32);}catch{return null;}
}
export function wsRoute(protocols){
 const tokens=String(protocols||'').split(',').map(p=>p.trim()).filter(p=>p.startsWith('view.'));
 return tokens.length===1?viewRoute(tokens[0].slice(5)):null;
}
export function resourceRoute(path){
 const m=/^\/(?:r|p)\/([^/]+)(?:\/|$)/.exec(path);
 return m?capabilityRoute(m[1],32):null;
}
export function clientRoute(auth){
 const m=/^Client (\S+)$/.exec(String(auth||''));
 return m?capabilityRoute(m[1],43):null;
}
export function viewerRoute(auth){
 const m=/^View (\S+)$/.exec(String(auth||''));
 return m?viewRoute(m[1]):null;
}
export function mcpTarget(message,profileRoute){
 if(!message||typeof message!=='object'||Array.isArray(message))throw Error('Expected one JSON-RPC request');
 if(message.method!=='tools/call')return {kind:'mcp'};
 const {name,arguments:args={}}=message.params||{};
 if(name==='browser_open'){
  if(args.profile){if(!validRoute(profileRoute))throw Error('Persistent profiles require DOM_POOL_PROFILE_ROUTE');return {kind:'mcp',route:profileRoute};}
  return {kind:'mcp',newSession:true};
 }
 if(args.session_id!==undefined){
  const route=capabilityRoute(args.session_id,32);
  if(!route)throw Error('Session is not assigned to a pool worker');
  return {kind:'mcp',route};
 }
 throw Error('A routed browser session is required');
}
