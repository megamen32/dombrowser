// Build-time only: reuse the canonical viewer and existing resource rewriter.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {pixelGeometry} from '../engine/pixel-geometry.mjs';
import {buildLiveViewer,buildViewer} from '../engine/viewer-bundle.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../engine');
const out=process.argv[2];if(!out)throw Error('Usage: node go-engine/build-assets.mjs OUTPUT_DIR');
mkdirSync(out,{recursive:true});
writeFileSync(join(out,'viewer.html'),buildLiveViewer(true));
writeFileSync(join(out,'widget.html'),buildViewer());
writeFileSync(join(out,'pixel-geometry.js'),pixelGeometry.toString());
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
 function rewriteCSSValue(css,base,prefix){return rewriteCss(css,base,u=>resourceURLFor(prefix,u))}`
].join('\n;\n');
writeFileSync(join(out,'rewrite.js'),bundle);
console.log('Generated existing live viewer and resource rewriter in '+out);
