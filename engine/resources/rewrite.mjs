import * as cssTree from 'css-tree';
import parseSrcset from 'parse-srcset';
import {normalizeURL} from './cache.mjs';

const safeData=/^data:(?:image\/(?:png|jpeg|webp|avif|gif|x-icon)|font\/(?:woff2?|ttf|otf)|application\/(?:font-woff|x-font-woff));base64,/i;
const blank='about:blank';
export function rewriteURL(value,base,resolve){
 if(typeof value!=='string')return value;
 const raw=value.trim();
 if(!raw||raw.startsWith('#'))return raw;
 if(safeData.test(raw)&&raw.length<=256*1024)return raw;
 const url=normalizeURL(raw,base);if(!url)return blank;
 let fragment='';try{fragment=new URL(raw,base).hash}catch{}
 return resolve(url)+fragment;
}
export function rewriteCss(css,base,resolve,context='stylesheet'){
 if(typeof css!=='string'||!css)return css;
 try{
  const ast=cssTree.parse(css,{context,parseCustomProperty:true});
  cssTree.walk(ast,{enter(n){
   if(n.type==='Url')n.value=rewriteURL(n.value,base,resolve);
   else if(n.type==='String'&&(this.atrule?.name.toLowerCase()==='import'||['image-set','-webkit-image-set'].includes(this.function?.name.toLowerCase())))n.value=rewriteURL(n.value,base,resolve);
   else if(n.type==='Raw'&&/(?:url\s*\(|image-set\s*\(|@import|https?:|\/\/|\\)/i.test(n.value))n.value='';
  }});
  return cssTree.generate(ast);
 }catch{return ''}
}
function rewriteSrcset(value,base,resolve){
 try{return parseSrcset(value).map(c=>[rewriteURL(c.url,base,resolve),c.w&&c.w+'w',c.h&&c.h+'h',c.d&&c.d+'x'].filter(Boolean).join(' ')).join(', ')}catch{return ''}
}
function attrsFor(a,tag,base,resolve,meta){
 const out={...a};
 const rel=String(out.rel??meta?.rel??'').toLowerCase();
 const hrefResource=(tag==='link'&&rel.split(/\s+/).includes('stylesheet'))||tag==='image'||tag==='use';
 for(const key of ['src','poster','background']){
  if(typeof out[key]==='string'&&['img','image','source','video','audio','track','input','body','table','td','th','tr'].includes(tag))out[key]=rewriteURL(out[key],base,resolve);
 }
 if(hrefResource){for(const key of ['href','xlink:href'])if(typeof out[key]==='string')out[key]=rewriteURL(out[key],base,resolve);if(tag==='link'){delete out.integrity;delete out.crossorigin}}
 if(typeof out.srcset==='string'&&['img','source'].includes(tag))out.srcset=rewriteSrcset(out.srcset,base,resolve);
 if(typeof out._cssText==='string')out._cssText=rewriteCss(out._cssText,base,resolve);
 if(typeof out.style==='string')out.style=rewriteCss(out.style,base,resolve,'declarationList');
 else if(out.style&&typeof out.style==='object'){
  out.style=Object.fromEntries(Object.entries(out.style).map(([k,v])=>[k,typeof v==='string'?rewriteCss(v,base,resolve,'value'):Array.isArray(v)&&typeof v[0]==='string'?[rewriteCss(v[0],base,resolve,'value'),...v.slice(1)]:v]));
 }
 // The replay must not prefetch or open network resources independently.
 if(tag==='link'&&!hrefResource&&/\b(preload|prefetch|preconnect|dns-prefetch|modulepreload|manifest|icon)\b/.test(rel)&&out.href)out.href=blank;
 return out;
}
function rewriteNode(node,base,resolve,index){
 if(!node||typeof node!=='object')return;
 if(node.tagName){
  const tag=node.tagName.toLowerCase(),a=node.attributes||{};
  index.set(node.id,{tag,rel:a.rel});
  node.attributes=attrsFor(a,tag,base,resolve);
 }
 if(node.isStyle&&typeof node.textContent==='string'){index.set(node.id,{tag:'style'});node.textContent=rewriteCss(node.textContent,base,resolve)}
 for(const child of node.childNodes||[])rewriteNode(child,base,resolve,index);
}
export function rewriteMirrorEvents(events,{base,resolve,index=new Map()}){
 return events.map(event=>{
  // Only events carrying resource references need a copy.
  if(event.type!==2&&event.type!==3)return event;
  const source=event.data?.source;
  if(event.type===3&&![0,8,13,15].includes(source))return event;
  const e=structuredClone(event),d=e.data;
  if(e.type===2){index.clear();rewriteNode(d.node,base,resolve,index);return e}
  if(source===0){
   for(const a of d.adds||[])rewriteNode(a.node,base,resolve,index);
   for(const a of d.attributes||[]){
    const meta=index.get(a.id);
    if(meta){a.attributes=attrsFor(a.attributes||{},meta.tag,base,resolve,meta);if('rel' in a.attributes)meta.rel=a.attributes.rel}
   }
   for(const t of d.texts||[])if(index.get(t.id)?.tag==='style'&&typeof t.value==='string')t.value=rewriteCss(t.value,base,resolve);
   // Removed ids are never reused in the current snapshot.
   for(const r of d.removes||[])index.delete(r.id);
  }else if(source===8){
   for(const a of d.adds||[])if(typeof a.rule==='string')a.rule=rewriteCss(a.rule,base,resolve);
   if(typeof d.replace==='string')d.replace=rewriteCss(d.replace,base,resolve);
   if(typeof d.replaceSync==='string')d.replaceSync=rewriteCss(d.replaceSync,base,resolve);
  }else if(source===13&&typeof d.set?.value==='string')d.set.value=rewriteCss(d.set.value,base,resolve,'value');
  else if(source===15)for(const s of d.styles||[])for(const a of s.rules||[])if(typeof a.rule==='string')a.rule=rewriteCss(a.rule,base,resolve);
  return e;
 });
}
