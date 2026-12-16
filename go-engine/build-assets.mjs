// Build-time only: reuse the canonical viewer and existing resource rewriter.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {pixelGeometry} from '../engine/pixel-geometry.mjs';
import {remapEvent} from '../engine/frame-dom.mjs';
import {nativeMediaControl} from '../engine/media-control.mjs';
import {buildLiveViewer,buildViewer} from '../engine/viewer-bundle.mjs';
import {catalog} from '../engine/mcp-catalog.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../engine');
const out=process.argv[2];if(!out)throw Error('Usage: node go-engine/build-assets.mjs OUTPUT_DIR');
mkdirSync(out,{recursive:true});
writeFileSync(join(out,'tools.json'),JSON.stringify(catalog));
writeFileSync(join(out,'viewer.html'),buildLiveViewer(true));
writeFileSync(join(out,'widget.html'),buildViewer());
writeFileSync(join(out,'pixel-geometry.js'),pixelGeometry.toString());
writeFileSync(join(out,'media-control.js'),nativeMediaControl.toString());
const read=p=>readFileSync(join(root,p),'utf8');
// These exact libraries are already pinned by the original engine.
const rewrite=read('resources/rewrite.mjs').replace(/^import .*;\r?\n/gm,'').replace(/^export function /gm,'function ');
const bundle=[
 read('node_modules/css-tree/dist/csstree.js'),
 read('node_modules/parse-srcset/src/parse-srcset.js'),
 'var cssTree=csstree;',
 `function normalizeURL(raw,base){try{const u=new URL(raw,base);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return null;u.hash='';return u.href}catch{return null}}
 function resourceURLFor(prefix,raw){try{const u=new URL(raw);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||raw.length>24576)return 'about:blank';u.hash='';return prefix+btoa(u.href).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}catch{return 'about:blank'}}`,
 rewrite,
 `const originalRewriteCss=rewriteCss;
 let cssMemo=null;
 rewriteCss=function(css,base,resolve,context='stylesheet'){
   if(typeof css!=='string'||!css||!/(?:url|image-set|@import|https?:|\\/\\/|\\\\)/i.test(css))return css;
   const key=cssMemo&&css.length<=65536?context+'\\0'+base+'\\0'+css:null;
   if(key&&cssMemo.has(key))return cssMemo.get(key);
   const result=originalRewriteCss(css,base,resolve,context);
   if(key&&cssMemo.size<256)cssMemo.set(key,result);
   return result;
 };
 const rewriteIndices=new Map();
 function rewriteEventJSON(raw,base,prefix,key,reset){
   let index=rewriteIndices.get(key);
   if(!index||reset){index=new Map();rewriteIndices.set(key,index)}
   cssMemo=new Map();
   try{const result=rewriteMirrorEvents([JSON.parse(raw)],{base,resolve:u=>resourceURLFor(prefix,u),index})[0];if(index.size>200000){rewriteIndices.delete(key);throw Error('resource index limit')}return JSON.stringify(result)}
   finally{cssMemo=null}
 }
 function releaseRewriteIndex(key){rewriteIndices.delete(key);return "ok"}
 function releaseRewritePrefix(prefix){for(const key of rewriteIndices.keys())if(key.startsWith(prefix))rewriteIndices.delete(key);return "ok"}
 function rewriteCSSValue(css,base,prefix){return rewriteCss(css,base,u=>resourceURLFor(prefix,u))}`
].join('\n;\n');
writeFileSync(join(out,'rewrite.js'),bundle);
console.log('Generated existing live viewer and resource rewriter in '+out);

// Reuse Playwright's pinned browser-side storage codec, including its rich
// IndexedDB serializer. Only the generated source string is extracted; no
// Playwright service or Node process is needed by the Go engine at runtime.
const playwright=JSON.parse(read('node_modules/playwright-core/package.json'));
if(playwright.version!=='1.65.1')throw Error('Review storage codec extraction for Playwright '+playwright.version);
const core=read('node_modules/playwright-core/lib/coreBundle.js');
const storageStart=core.indexOf('// packages/playwright-core/src/generated/storageScriptSource.ts');
const storageEnd=core.indexOf('// packages/playwright-core/src/server/browserContext.ts',storageStart);
if(storageStart<0||storageEnd<storageStart)throw Error('Pinned Playwright storage source section missing');
const storageLiteral=/source\d+ = ('(?:\\.|[^'\\])*');/.exec(core.slice(storageStart,storageEnd))?.[1];
if(!storageLiteral)throw Error('Pinned Playwright storage source literal missing');
const storageSource=runInNewContext(storageLiteral,{}, {timeout:1000});
const legacyStorageExpression=`(()=>{
 const module={exports:{}};
 ${storageSource}
 // The official codec has no representation for Blob/File/DataView or
 // filesystem handles. Refuse them instead of serializing an empty object.
 const supportedTags=new Set(['Object','Array','Date','RegExp','Map','Set','ArrayBuffer','Error','Int8Array','Uint8Array','Uint8ClampedArray','Int16Array','Uint16Array','Int32Array','Uint32Array','Float32Array','Float64Array','BigInt64Array','BigUint64Array'].map(n=>'[object '+n+']'));
 const originalSerialize=serializeAsCallArgument;
 serializeAsCallArgument=(value,handle,options)=>originalSerialize(value,item=>{
   if(item&&typeof item==='object'&&!supportedTags.has(Object.prototype.toString.call(item)))throw Error('Unsupported IndexedDB value type');
   if(item instanceof Date&&!Number.isFinite(item.getTime()))throw Error('Invalid IndexedDB date');
   return handle(item);
 },options);
 return new (module.exports.StorageScript())('chromium');
})()`;
const transferSource=read('storage-transfer.js').replace(/^export /gm,'');
const pageSource=read('page-state.js').replace(/^export /gm,'');
const storageExpression=`(()=>{
 ${transferSource}
 ${pageSource}
 const legacy=${legacyStorageExpression};
 return {version:STORAGE_TRANSFER_VERSION,pageState,collect:()=>collectStorage(),restore:state=>restoreStorage(state),restoreLegacy:state=>legacy.restore(state)};
})()`;
const storageCodec=runInNewContext(storageExpression,{}, {timeout:1000});
if(typeof storageCodec.collect!=='function'||typeof storageCodec.restore!=='function')throw Error('Invalid pinned storage codec');
writeFileSync(join(out,'storage.js'),storageExpression);

// Reuse the canonical rrweb frame-event remapper in the trusted root target.
// Caller-controlled documents never receive another origin's event bytes.
const frameBundle=`
 const remapFrameEvent=(${remapEvent.toString()});
 const frameTabs=new Map();
 function resetFrameTab(key,epoch){
  let t=frameTabs.get(key);if(!t){t={nextId:1000000000,epoch,frames:new Map()};frameTabs.set(key,t)}
  if(epoch>=t.epoch){t.epoch=epoch;t.frames.clear()}return "ok";
 }
 function remapFrameEventJSON(raw,key,frame,identity,epoch,parentId){
  const t=frameTabs.get(key);if(!t||t.epoch!==epoch)return '{}';
  let s=t.frames.get(frame);
  if(!s||s.identity!==identity){
   if(t.frames.size>=15&&!t.frames.has(frame))throw Error('frame limit');
   s={identity,parentNodeId:parentId,nodes:new Map(),styles:new Map(),rootId:null};t.frames.set(frame,s);
  }
  const added=[];
  const event=remapFrameEvent(JSON.parse(raw),s,(state,id,style)=>{
   const map=style?state.styles:state.nodes;
   if(!map.has(id)){
    if(t.nextId>=2147483647||map.size>=200000)throw Error('frame node limit');
    const global=t.nextId++;map.set(id,global);if(!style)added.push([id,global]);
   }
   return map.get(id);
  });
  return JSON.stringify({event:event||null,rootId:s.rootId,added});
 }
 function releaseFrameDocument(key,frame,identity){
  const t=frameTabs.get(key),s=t?.frames.get(frame);
  if(s&&(!identity||s.identity===identity))t.frames.delete(frame);return "ok";
 }
 function releaseFrameTab(key){frameTabs.delete(key);return "ok"}
`;
writeFileSync(join(out,'frame-dom.js'),frameBundle);
