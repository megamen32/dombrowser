import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {createRequire} from 'node:module';
const {WebSocket}=createRequire(new URL('../../engine/package.json',import.meta.url))('ws');

async function listen(handler){
 const server=http.createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');
 return {server,url:'http://127.0.0.1:'+server.address().port,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));}};
}
function mint(socketPath,url){return new Promise((resolve,reject)=>{
 const data=JSON.stringify({url});
 const q=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}},res=>{
  let text='';res.on('data',d=>text+=d);res.on('end',()=>{if(res.statusCode!==200)return reject(Error('Mint HTTP '+res.statusCode));resolve(JSON.parse(text).url);});
 });q.on('error',reject);q.end(data);
});}
const tokenOf=url=>decodeURIComponent(new URL(url).hash.slice(1));
async function post(url,authorization,data={},instance){
 const r=await fetch(url,{method:'POST',headers:{Authorization:authorization,'Content-Type':'application/json',...(instance?{'X-Client-Instance':instance}:{})},body:JSON.stringify(data)});
 return {status:r.status,body:await r.json()};
}
function chromeChildren(pid){
 const rows=execFileSync('ps',['-eo','pid,ppid,comm'],{encoding:'utf8'}).trim().split('\n').slice(1).map(line=>line.trim().split(/\s+/));
 const children=[String(pid)];
 for(let i=0;i<children.length;i++)for(const [p,ppid] of rows)if(ppid===children[i]&&!children.includes(p))children.push(p);
 return rows.filter(([p,_,name])=>children.includes(p)&&name==='chrome').length;
}

test('idle clean handoff frees Chromium; old control link resumes Scramjet; dirty or watched sessions remain', {timeout:90000},async()=>{
 let upstream,child,dir,browser,watch;
 const logs=[];
 try{
  upstream=await listen((req,res)=>{
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Set-Cookie':'idlecookie=kept; Path=/; HttpOnly; SameSite=Lax'});
   res.end('<!doctype html><title>Idle fixture</title><h1>Idle fixture</h1><input id="draft"><script>localStorage.setItem("idlekey","kept");'+(req.url.startsWith('/dirty')?'document.querySelector("#draft").value="unsaved";':'')+'</script>');
  });
  dir=await mkdtemp(join(tmpdir(),'dombrowser-idle-test-'));
  const probe=await listen((q,s)=>s.end());const port=Number(new URL(probe.url).port);await probe.close();
  const origin='http://127.0.0.1:'+port,mirror='http://localhost:'+port,socket=join(dir,'control.sock');
  child=spawn(process.execPath,['viewer-server.mjs'],{env:{...process.env,PORT:String(port),CLIENT_FIRST_ORIGIN:origin,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socket,CLIENT_FIRST_HANDOFF:'1',CLIENT_FIRST_IDLE_RETURN_MS:'1500',CLIENT_FIRST_SWEEP_MS:'200',DOM_MIRROR_CHROME_IDLE_MS:'200',DOM_MIRROR_ALLOW_ADDRESSES:'127.0.0.1/32',DOM_MIRROR_RESOURCE_ORIGIN:mirror},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',d=>logs.push(String(d).slice(0,250)));child.stderr.on('data',d=>logs.push(String(d).slice(0,250)));
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(origin)).ok){ready=true;break}}catch{}await delay(100)}assert.ok(ready,logs.join('\n'));
  async function transfer(path){
   const url=upstream.url+path,link=await mint(socket,url),token=tokenOf(link),instance=randomUUID();
   const hello=await post(origin+'/hello','Client '+token,{},instance);assert.equal(hello.status,200);
   const transfer=await post(origin+'/handoff','Client '+token,{url,cookies:{},storage:[],mode:'dom'},instance);
   assert.equal(transfer.status,200,JSON.stringify(transfer.body));
   assert.equal(transfer.body.phase,'handoff-prepared');
    const committed=await post(origin+'/complete-handoff','Client '+token,{revision:transfer.body.handoffRevision,storageScope:transfer.body.storageScope},instance);
    assert.equal(committed.status,200);assert.equal(committed.body.handoffStatus,'completed');
    return {url,link,token,instance,viewer:committed.body.viewer_url,viewToken:tokenOf(committed.body.viewer_url)};
  }
  const safe=await transfer('/safe');
  assert.ok(chromeChildren(child.pid)>0,'Chromium was launched');
  await delay(4500);
  assert.equal(chromeChildren(child.pid),0,'empty Chrome tree must exit');
  const returned=await post(mirror+'/view-api/hello','View '+safe.viewToken);
  const local=returned.body.structuredContent?.return_url;
  assert.ok(local?.startsWith(origin+'/#'),'old control capability resumes client');
  assert.equal((await post(origin+'/hello','Client '+safe.token,{},safe.instance)).status,401,'old local capability revoked');
  const bootstrap=await post(origin+'/hello','Client '+tokenOf(local),{},randomUUID());
  assert.equal(bootstrap.status,200);assert.equal(bootstrap.body.url,safe.url);
  assert.ok(bootstrap.body.bootstrap.storage.some(([k,v])=>k==='idlekey'&&v==='kept'));
  assert.ok(Object.values(bootstrap.body.bootstrap.cookies).some(c=>c.name==='idlecookie'&&c.value==='kept'));
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const page=await browser.newPage();await page.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:'<h1>Resumed client</h1>'}));
  await page.goto(safe.viewer);await page.waitForURL(u=>u.origin===origin,{timeout:12000});
  assert.equal(new URL(page.url()).hash,new URL(local).hash);
  await browser.close();browser=null;
  const dirty=await transfer('/dirty');
  const watched=await transfer('/safe');
  watch=new WebSocket(mirror.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+watched.viewToken],{origin:mirror});
  await once(watch,'open');
  await delay(4500);
  const dirtyStatus=await post(mirror+'/view-api/hello','View '+dirty.viewToken);
  const watchedStatus=await post(mirror+'/view-api/hello','View '+watched.viewToken);
  assert.ok(!dirtyStatus.body.isError&&!dirtyStatus.body.structuredContent.return_url,'dirty form stays server-side');
  assert.ok(!watchedStatus.body.isError&&!watchedStatus.body.structuredContent.return_url,'connected viewer stays server-side');
  assert.ok(chromeChildren(child.pid)>0);
  watch.close();await once(watch,'close');watch=null;
  await delay(4500);
  const resumed=await post(mirror+'/view-api/hello','View '+watched.viewToken);
  assert.ok(resumed.body.structuredContent?.return_url,'disconnected clean session is returned');
 }catch(e){console.error(logs.slice(-12));throw e;}
 finally{
  watch?.terminate();await browser?.close();
  if(child&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(3000)]);if(child.exitCode===null)child.kill('SIGKILL');}
  await upstream?.close();if(dir)await rm(dir,{recursive:true,force:true});
 }
});
