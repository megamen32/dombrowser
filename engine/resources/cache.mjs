import {createHash} from 'node:crypto';
import {capability} from '../pool-worker.mjs';

const safeMimes=new Set(['text/css','image/png','image/jpeg','image/webp','image/avif','image/gif','image/x-icon','image/vnd.microsoft.icon','font/woff','font/woff2','font/ttf','font/otf','application/font-woff','application/x-font-woff','application/x-font-ttf','application/vnd.ms-fontobject']);
export function allowedMime(mime){return safeMimes.has(String(mime).split(';')[0].trim().toLowerCase())}
export function normalizeURL(raw,base){
 try{const u=new URL(raw,base);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return null;u.hash='';return u.href}catch{return null}
}
const groupOf=scope=>scope.split(':')[0];
export class ResourceCache{
 constructor({origin,maxBytes=128*1024*1024,maxScopeBytes=32*1024*1024,maxResourceBytes=8*1024*1024,maxEntries=16384,maxScopeEntries=4096}={}){
  this.origin=String(origin||'').replace(/\/$/,'');Object.assign(this,{maxBytes,maxScopeBytes,maxResourceBytes,maxEntries,maxScopeEntries});
  this.scopes=new Map();this.entries=new Map();this.blobs=new Map();this.groups=new Map();this.bytes=0;this.rejected=0;this.hits=0;this.misses=0;
 }
 scope(scope){let s=this.scopes.get(scope);if(!s){s=new Map();this.scopes.set(scope,s)}return s}
 group(scope){const key=groupOf(scope);let g=this.groups.get(key);if(!g){g={bytes:0,entries:0,blobs:new Map()};this.groups.set(key,g)}return g}
 entry(scope,url,create=true){
  url=normalizeURL(url);if(!url)return;
  const s=this.scopes.get(scope);let e=s?.get(url);if(e||!create)return e;
  const g=this.group(scope);
  if(this.entries.size>=this.maxEntries||g.entries>=this.maxScopeEntries){this.rejected++;return}
  const id=capability(24);
  e={id,scope,url,finalUrl:url,mime:null,hash:null};this.scope(scope).set(url,e);this.entries.set(id,e);g.entries++;return e;
 }
 reference(scope,url){const e=this.entry(scope,url);return e?this.origin+'/r/'+e.id:'about:blank'}
 // All references are capabilities scoped to their owner's session/tab, not content hashes.
 put(scope,url,mime,body,finalUrl=url,metadata={}){
  mime=String(mime).split(';')[0].trim().toLowerCase();
  if(!allowedMime(mime)||!Buffer.isBuffer(body)||body.length>this.maxResourceBytes||!body.length){this.rejected++;return false}
  const e=this.entry(scope,url);if(!e)return false;
  const hash=createHash('sha256').update(body).digest('hex'),g=this.group(scope);
  if(e.hash===hash){e.mime=mime;e.finalUrl=normalizeURL(finalUrl)||e.url;e.proxyReusable=metadata.proxyReusable;e.proxyUntil=metadata.proxyUntil;return true}
  const old=e.hash&&this.blobs.get(e.hash),newBlob=this.blobs.get(hash);
  const oldGlobal=old&&old.refs===1?old.body.length:0;
  const oldGroup=old&&g.blobs.get(e.hash)===1?old.body.length:0;
  if(this.bytes-oldGlobal+(newBlob?0:body.length)>this.maxBytes||g.bytes-oldGroup+(g.blobs.has(hash)?0:body.length)>this.maxScopeBytes){this.rejected++;return false}
  this.detach(e);
  let b=this.blobs.get(hash);if(!b){b={body:Buffer.from(body),refs:0};this.blobs.set(hash,b);this.bytes+=body.length}
  b.refs++;
  if(!g.blobs.has(hash))g.bytes+=body.length;
  g.blobs.set(hash,(g.blobs.get(hash)||0)+1);
  e.hash=hash;e.mime=mime;e.finalUrl=normalizeURL(finalUrl)||e.url;e.proxyReusable=metadata.proxyReusable;e.proxyUntil=metadata.proxyUntil;return true;
 }
 detach(e){
  if(!e.hash)return;
  const b=this.blobs.get(e.hash),g=this.group(e.scope),n=g.blobs.get(e.hash);
  if(n===1){g.blobs.delete(e.hash);g.bytes-=b.body.length}else g.blobs.set(e.hash,n-1);
  if(--b.refs===0){this.blobs.delete(e.hash);this.bytes-=b.body.length}
  e.hash=null;e.mime=null;
 }
 get(id){const e=this.entries.get(id);if(!e){this.misses++;return}const body=e.hash?this.blobs.get(e.hash)?.body:null;if(body)this.hits++;else this.misses++;return {...e,body:body||null}}
 releaseScope(scope){
  const s=this.scopes.get(scope);if(!s)return;
  const g=this.group(scope);
  for(const e of s.values()){this.detach(e);this.entries.delete(e.id);g.entries--}
  this.scopes.delete(scope);if(!g.entries)this.groups.delete(groupOf(scope));
 }
 releaseSession(session){for(const scope of [...this.scopes.keys()])if(groupOf(scope)===session)this.releaseScope(scope)}
 stats(){return {bytes:this.bytes,entries:this.entries.size,blobs:this.blobs.size,hits:this.hits,misses:this.misses,rejected:this.rejected}}
}
