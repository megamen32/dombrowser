import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {WebSocket} from 'ws';
import {encodeViewerFrame} from './viewer-wire.mjs';
import {unpackMirror} from './mirror-wire.mjs';

test('binary envelope preserves metadata and JPEG bytes; DOM stays JSON',()=>{
  const a=Buffer.from([255,216,1,255,217]),b=Buffer.from([255,216,2,255,217]);
  const mirror={session_id:'id',cursor:1,events:[{text:'z'.repeat(20000)}],pixels:{regions:[{x:0,jpeg:a.toString('base64')},{x:1,jpeg:b.toString('base64')}]}};
  const frame=encodeViewerFrame('mirror','id:1',mirror);
  const n=frame.readUInt32BE(0),decoded=JSON.parse(frame.subarray(4,4+n));
  assert.equal(decoded.event,'mirror');
  assert.deepEqual(unpackMirror(decoded.value).events,mirror.events);
  assert.deepEqual(decoded.value.pixels.regions,[{x:0,jpeg_size:a.length},{x:1,jpeg_size:b.length}]);
  assert.deepEqual(frame.subarray(4+n),Buffer.concat([a,b]));
  const dom={session_id:'id',events:[{type:4}],pixels:{regions:[]}};
  assert.deepEqual(JSON.parse(encodeViewerFrame('mirror','id:2',dom)),{event:'mirror',id:'id:2',value:dom});
});
test('real viewer negotiates authenticated WS, renders JPEG blob, and falls back to SSE', {timeout:90000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dombrowser-ws-test-'));
  const credential=join(dir,'test.token'),token=randomBytes(32).toString('hex');
  await writeFile(credential,token,{mode:0o600});await mkdir(join(dir,'profiles'),{mode:0o700});
  const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));
  const port=probe.address().port;await new Promise(r=>probe.close(r));const base='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),
    env:{...process.env,PORT:String(port),DOM_MIRROR_SECRET_FILE:credential,DOM_MIRROR_PROFILE_DIR:join(dir,'profiles'),DOM_MIRROR_PUBLIC_URL:base},stdio:['ignore','pipe','pipe']});
  let stderr='';child.stderr.on('data',d=>{stderr=(stderr+d).slice(-2000)});
  let id=0,browser,raw;
  const tool=async(name,args)=>{
    const r=await fetch(base+'/mcp',{method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})});
    const j=await r.json();if(j.error)throw Error(j.error.message);assert.ok(!j.result.isError,JSON.stringify(j.result.content));return j.result.structuredContent;
  };
  const denied=async(protocols,origin,status)=>{
    const ws=new WebSocket(base.replace('http','ws')+'/view-api/ws',protocols,{origin});
    await new Promise((resolve,reject)=>{
      ws.once('unexpected-response',(_,res)=>{res.resume();assert.equal(res.statusCode,status);ws.terminate();resolve()});
      ws.once('open',()=>{ws.terminate();reject(Error('unexpected upgrade'))});ws.on('error',()=>{});
    });
  };
  try{
    let ready=false;
    for(let i=0;i<100;i++){try{if((await fetch(base+'/health')).ok){ready=true;break;}}catch{}await delay(100)}
    assert.ok(ready,stderr);
    const {session_id,viewer_url,watch_url}=await tool('browser_open',{service:'demo'});
    const view=decodeURIComponent(new URL(viewer_url).hash.slice(1)),watch=decodeURIComponent(new URL(watch_url).hash.slice(1));
    await denied(['dombrowser-v1','view.invalid.invalid'],base,401);
    await denied(['dombrowser-v1','view.'+view],'https://untrusted.example',403);
    raw=new WebSocket(base.replace('http','ws')+'/view-api/ws',['dombrowser-v1','view.'+watch],{origin:base});
    await once(raw,'open');assert.equal(raw.protocol,'dombrowser-v1');
    const binary=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('no binary frame')),15000);
      raw.on('message',(data,isBinary)=>{if(!isBinary)return;const n=data.readUInt32BE(0),h=JSON.parse(data.subarray(4,4+n));if(!h.value.fallback)return;clearTimeout(timer);resolve(data)});
      raw.on('error',e=>{clearTimeout(timer);reject(e)});
    });
    await tool('browser_action',{session_id,action:'display',value:'pixels'});
    const frame=await binary,n=frame.readUInt32BE(0),header=JSON.parse(frame.subarray(4,4+n));
    assert.equal(header.value.session_id,session_id);assert.equal(header.value.fallback,true);
    assert.equal(frame[4+n],255);assert.equal(frame[5+n],216);
    raw.send('not an action');const [code]=await once(raw,'close');assert.equal(code,1008);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
    const page=await browser.newPage({viewport:{width:1000,height:720}});
    let sockets=0;page.on('websocket',ws=>{if(ws.url().endsWith('/view-api/ws'))sockets++});
    await page.goto(viewer_url);
    await page.waitForFunction(()=>{const img=document.querySelector('#surface [data-dom-mirror-pixel]');return img?.src.startsWith('blob:')&&img.complete&&img.naturalWidth>0;},null,{timeout:20000});
    assert.equal(sockets,1);
    const fallback=await browser.newPage();
    await fallback.addInitScript(()=>{window.WebSocket=class{constructor(){throw Error('blocked for test')}}});
    await fallback.goto(watch_url);
    await fallback.waitForFunction(()=>{const img=document.querySelector('#surface [data-dom-mirror-pixel]');return img?.src.startsWith('data:image/jpeg;base64,')&&img.complete&&img.naturalWidth>0;},null,{timeout:20000});
  }finally{
    raw?.terminate();await browser?.close();
    if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(3000)]);if(child.exitCode===null)child.kill('SIGKILL')}
    await rm(dir,{recursive:true,force:true});
  }
});
