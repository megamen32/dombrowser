import test from 'node:test';
import assert from 'node:assert/strict';
import {clientEnvironment} from '../client-environment.mjs';
test('normalizes the actual client preferences independently; malformed values retain existing defaults',()=>{
 const ua='Mozilla/5.0 Client fixture';
 assert.deepEqual(clientEnvironment({userAgent:ua,language:'ru-ru',languages:['ru-RU','ru','en-US'],timeZone:'Asia/Tokyo'}),{userAgent:ua,locale:'ru-RU',acceptLanguage:'ru-RU,ru,en-US',acceptLanguageHeader:'ru-RU,ru;q=0.9,en-US;q=0.8',timezoneId:'Asia/Tokyo'});
 assert.deepEqual(clientEnvironment({userAgent:'bad\r\nheader',language:'bad language',languages:[null,'en-US','en-US'],timeZone:'Not/AZone'}),{locale:'en-US',acceptLanguage:'en-US',acceptLanguageHeader:'en-US'});
 assert.deepEqual(clientEnvironment(undefined),{});
 assert.deepEqual(clientEnvironment({userAgent:' '.repeat(2000),languages:[{}],timeZone:'../../etc/passwd'}),{});
});

test('two simultaneous browser contexts retain independent client environments',{timeout:40000},async()=>{
 const {createServer}=await import('node:http');
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const received=new Map();
 const server=createServer((req,res)=>{
  received.set(req.url,{ua:req.headers['user-agent'],language:req.headers['accept-language']});
  res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><h1>Environment fixture</h1>');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const dir=await mkdtemp(join(tmpdir(),'client-environment-'));
 const previous=process.env.DOM_MIRROR_SITES;
 process.env.DOM_MIRROR_SITES=join(dir,'sites.json');
 await writeFile(process.env.DOM_MIRROR_SITES,JSON.stringify({fixture:{start:origin+'/',origins:[origin]}}));
 let engine;
 try{
  engine=await import('../browser.mjs');
  const check=async(owner,language,timeZone)=>{
   const userAgent='DOMBrowser environment fixture '+owner;
   const url=origin+'/'+owner;
   const opened=await engine.openHandoff(owner,{service:'fixture',url},{cookies:[],origins:[]},'dom',{userAgent,language,languages:[language,language.split('-')[0]],timeZone});
   const result=await engine.withSession(owner,opened.session_id,undefined,async s=>{
    await s.page.locator('h1').waitFor({timeout:8000});
    return s.page.evaluate(()=>({userAgent:navigator.userAgent,language:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}));
   });
   assert.deepEqual(result,{userAgent,language,timeZone});
   assert.equal(received.get('/'+owner).ua,userAgent);
   assert.ok(received.get('/'+owner).language.startsWith(language));
   return opened;
  };
  const a=await check('a','ru-RU','Asia/Tokyo');
  const b=await check('b','de-DE','Europe/Berlin');
  assert.notEqual(a.session_id,b.session_id);
  const after=await engine.withSession('a',a.session_id,undefined,s=>s.page.evaluate(()=>({language:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone})));
  assert.deepEqual(after,{language:'ru-RU',timeZone:'Asia/Tokyo'});
 }finally{
  await engine?.shutdown();
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  if(previous===undefined)delete process.env.DOM_MIRROR_SITES;else process.env.DOM_MIRROR_SITES=previous;
  await rm(dir,{recursive:true,force:true});
 }
});
