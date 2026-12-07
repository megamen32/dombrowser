// Convert Scramjet's cookie jar and the active origin's localStorage into
// Playwright storageState. MVP: one registered fixture origin, fresh profile.
export function toStorageState(state,origin){
 const url=new URL(state.url),site=new URL(origin);
 if(url.origin!==site.origin)throw Error('Handoff origin mismatch');
 const cookies=Object.values(state.cookies).filter(c=>{
  const domain=String(c.domain||url.hostname).replace(/^\./,'');
  return domain===url.hostname&&!(Number.isFinite(c.expires)&&c.expires<=Date.now());
 }).map(c=>({
  name:c.name,value:c.value,domain:c.hostOnly?url.hostname:'.'+String(c.domain||url.hostname).replace(/^\./,''),
  path:c.path||'/',expires:Number.isFinite(c.expires)?Math.floor(c.expires/1000):-1,
  httpOnly:Boolean(c.httpOnly),secure:Boolean(c.secure),
  sameSite:({strict:'Strict',lax:'Lax',none:'None'})[String(c.sameSite).toLowerCase()]||'Lax'
 }));
 return {cookies,origins:[{origin:site.origin,localStorage:state.storage.map(([name,value])=>({name,value}))}]};
}
