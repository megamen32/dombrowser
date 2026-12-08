import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium} from 'playwright-core';
import {recorder} from '../browser.mjs';

test('DOM recorder produces a full snapshot before a stalled image finishes loading',{timeout:20000},async()=>{
 let browser;const timers=new Set();
 const server=http.createServer((req,res)=>{
  if(req.url==='/slow.png'){
   const t=setTimeout(()=>{timers.delete(t);res.writeHead(404).end()},12000);timers.add(t);return;
  }
  res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><h1>Ready</h1><img src="/slow.png">');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const page=await browser.newPage();const events=[];
  await page.exposeBinding('__mirrorRecord',(_,event)=>{events.push(event)});
  await page.addInitScript({content:recorder});
  await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'domcontentloaded',timeout:8000});
  assert.equal(await page.evaluate(()=>document.readyState),'interactive');
  const end=Date.now()+2500;
  while(!events.some(e=>e.type===2)&&Date.now()<end)await new Promise(r=>setTimeout(r,25));
  assert.ok(events.some(e=>e.type===2),'full DOM snapshot must not wait for load');
 }finally{
  await browser?.close();for(const t of timers)clearTimeout(t);
  server.closeAllConnections();await new Promise(r=>server.close(r));
 }
});


test('recorder starts when parser finishes, without waiting for a deferred script',{timeout:20000},async()=>{
 let browser;const timers=new Set();
 const server=http.createServer((req,res)=>{
  if(req.url==='/deferred.js'){
   const t=setTimeout(()=>{timers.delete(t);res.writeHead(200,{'Content-Type':'text/javascript'}).end('')},12000);timers.add(t);return;
  }
  res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><script defer src="/deferred.js"></script><h1>Parsed before deferred script</h1>');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const page=await browser.newPage();const events=[];
  await page.exposeBinding('__mirrorRecord',(_,event)=>{events.push(event)});
  await page.addInitScript({content:recorder});
  await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'commit',timeout:8000});
  await page.waitForFunction(()=>document.readyState==='interactive',{},{timeout:4000});
  const end=Date.now()+2500;
  while(!events.some(e=>e.type===2)&&Date.now()<end)await new Promise(r=>setTimeout(r,25));
  assert.ok(events.some(e=>e.type===2&&JSON.stringify(e).includes('Parsed before deferred script')));
  assert.equal(await page.evaluate(()=>document.readyState),'interactive');
 }finally{
  await browser?.close();for(const t of timers)clearTimeout(t);
  server.closeAllConnections();await new Promise(r=>server.close(r));
 }
});
