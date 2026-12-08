// Development-only interoperability check against the pinned original engine.
import {chromium} from '../engine/node_modules/playwright-core/index.mjs';
import {readFileSync} from 'node:fs';
const seed=async () => {
 localStorage.setItem('profile','legacy');
 const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('typed-profile',3);r.onupgradeneeded=()=>{const store=r.result.createObjectStore('records',{keyPath:'id'});store.createIndex('byName','name',{unique:true});r.result.createObjectStore('keyed')};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
 const record={id:'rich',name:'alpha',bytes:new Uint8Array([0,2,255]),buffer:new Uint8Array([7,8]).buffer,date:new Date('2024-01-02T03:04:05.000Z'),regex:/hello/gi,map:new Map([['key',{answer:42}]]),set:new Set(['x',3]),big:12345678901234567890n,nan:NaN};
 record.self=record;
 await new Promise((resolve,reject)=>{const tx=db.transaction(['records','keyed'],'readwrite');tx.objectStore('records').put(record);tx.objectStore('keyed').put({outOfLine:true},['compound',7]);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});
 db.close();
};
const check=async () => {
 const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('typed-profile');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
 const tx=db.transaction(['records','keyed'],'readonly'),store=tx.objectStore('records');
 const get=request=>new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
 const [v,keyed]=await Promise.all([get(store.get('rich')),get(tx.objectStore('keyed').get(['compound',7]))]);
 const ok=db.version===3&&store.keyPath==='id'&&store.index('byName').unique&&v.self===v&&v.bytes instanceof Uint8Array&&v.bytes.join(',')==='0,2,255'&&v.buffer instanceof ArrayBuffer&&new Uint8Array(v.buffer).join(',')==='7,8'&&v.date instanceof Date&&v.date.toISOString()==='2024-01-02T03:04:05.000Z'&&v.regex instanceof RegExp&&v.regex.source==='hello'&&v.regex.flags==='gi'&&v.map instanceof Map&&v.map.get('key').answer===42&&v.set instanceof Set&&v.set.has('x')&&v.set.has(3)&&v.big===12345678901234567890n&&Number.isNaN(v.nan)&&keyed.outOfLine&&localStorage.getItem('profile')==='legacy';
 db.close();return {ok};
};
const mode=process.argv[2];
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true,proxy:{server:'http://127.0.0.1:9',bypass:'<-loopback>'}});
try{
 const context=await browser.newContext(mode==='verify'?{storageState:JSON.parse(readFileSync(0,'utf8'))}:{});
 await context.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Storage test</title>'}));
 const page=await context.newPage();await page.goto('https://demo.invalid/fixture');
 if(mode==='produce'){
  await page.evaluate(seed);
  await context.addCookies([{name:'partitioned-profile',value:'synthetic',domain:'demo.invalid',path:'/',secure:true,httpOnly:true,sameSite:'None',partitionKey:'https://demo.invalid',_crHasCrossSiteAncestor:false}]);
  console.log(JSON.stringify(await context.storageState({indexedDB:true})));
 }else if(mode==='verify'){
  const result=await page.evaluate(check),cookies=await context.cookies();
  result.partitioned=cookies.some(c=>c.name==='partitioned-profile'&&c.partitionKey==='https://demo.invalid'&&c._crHasCrossSiteAncestor===false);
  console.log(JSON.stringify(result));
 }else throw Error('Unknown storage test mode');
}finally{await browser.close()}
