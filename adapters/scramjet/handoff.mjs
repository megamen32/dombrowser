// Convert Scramjet's cookie jar and the active origin's localStorage into
// Playwright storageState. MVP: one registered fixture origin, fresh profile.
export function toStorageState(state,origin){
 const url=new URL(state.url),site=new URL(origin);
 if(url.origin!==site.origin)throw Error('Handoff origin mismatch');
 const cookies=Object.values(state.cookies).filter(c=>{
  const domain=String(c.domain||url.hostname).replace(/^\./,'');
  return (domain===url.hostname||(!c.hostOnly&&url.hostname.endsWith('.'+domain)))&&!(Number.isFinite(c.expires)&&c.expires<=Date.now());
 }).map(c=>({
  name:c.name,value:c.value,domain:c.hostOnly?String(c.domain||url.hostname).replace(/^\./,''):'.'+String(c.domain||url.hostname).replace(/^\./,''),
  path:c.path||'/',expires:Number.isFinite(c.expires)?Math.floor(c.expires/1000):-1,
  httpOnly:Boolean(c.httpOnly),secure:Boolean(c.secure),
  sameSite:({strict:'Strict',lax:'Lax',none:'None'})[String(c.sameSite).toLowerCase()]||'Lax'
 }));
 return {cookies,origins:[{origin:site.origin,localStorage:state.storage.map(([name,value])=>({name,value}))}]};
}

// Inverse of toStorageState, matching Scramjet 2.1's cookie jar format.
// Only cookies belonging to the active host are transferred.
export function fromStorageState(url, state) {
 const u=new URL(url),cookies=Object.create(null);
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Expected HTTP(S) page');
 for(const c of state.cookies||[]){
  const domain=c.domain.replace(/^\./,''),hostOnly=!c.domain.startsWith('.');
  if(c.partitionKey||!(u.hostname===domain||(!hostOnly&&u.hostname.endsWith('.'+domain))))continue;
  if(c.expires>0&&c.expires*1000<=Date.now())continue;
  const path=c.path||'/';
  // CookieJar indexes the canonical dotted domain, even for host-only cookies.
  const jarDomain='.'+domain;
  cookies[jarDomain+'@'+path+'@'+c.name]={
   name:c.name,value:c.value,domain:jarDomain,hostOnly,path,secure:!!c.secure,httpOnly:!!c.httpOnly,
   sameSite:String(c.sameSite||'Lax').toLowerCase(),...(c.expires>0?{expires:c.expires*1000}:{})
  };
 }
 const storage=(state.origins||[]).find(o=>o.origin===u.origin)?.localStorage||[];
 return {url:u.href,cookies,storage:storage.map(({name,value})=>[name,value])};
}
