import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';

test('a human opens the viewer link, watches the agent and takes over', {timeout:90000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dombrowser-live-test-'));
  const credential=join(dir,'test.token'),token=randomBytes(32).toString('hex');
  await writeFile(credential,token,{mode:0o600});
  await mkdir(join(dir,'profiles'),{mode:0o700});
  const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));
  const port=probe.address().port;await new Promise(r=>probe.close(r));
  const base='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),
    env:{...process.env,PORT:String(port),DOM_MIRROR_SECRET_FILE:credential,DOM_MIRROR_PROFILE_DIR:join(dir,'profiles'),DOM_MIRROR_PUBLIC_URL:base,DOM_MIRROR_PACK_THRESHOLD:'1'},stdio:['ignore','pipe','pipe']});
  let stderr='';child.stderr.on('data',d=>{stderr=(stderr+d).slice(-2000);});
  let id=0,browser;
  const tool=async(name,args)=>{
    const r=await fetch(base+'/mcp',{method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})});
    const j=await r.json();if(j.error)throw Error(j.error.message);return j.result;
  };
  try{
    for(let i=0;i<60;i++){try{if((await fetch(base+'/health')).ok)break;}catch{}await delay(100);}
    const opened=await tool('browser_open',{service:'demo'});
    assert.ok(!opened.isError,JSON.stringify(opened.content)+stderr);
    const {session_id,viewer_url,watch_url}=opened.structuredContent;
    assert.match(viewer_url,/^http:\/\/127\.0\.0\.1:\d+\/view#/);
    // The token never reaches the MCP endpoint, and a bad token is refused.
    const bad=await fetch(base+'/view-api/hello',{method:'POST',headers:{Authorization:'View nope.nope'}});
    assert.equal(bad.status,401);
    const watchToken=decodeURIComponent(new URL(watch_url).hash.slice(1));
    const denied=await fetch(base+'/view-api/rpc',{method:'POST',headers:{Authorization:'View '+watchToken,'Content-Type':'application/json'},body:JSON.stringify({name:'browser_action',arguments:{session_id,action:'click_at',x:1,y:1}})});
    assert.equal(denied.status,403,'watch link cannot act');
    const mcpWithView=await fetch(base+'/mcp',{method:'POST',headers:{Authorization:'View '+watchToken,'Content-Type':'application/json'},body:'{}'});
    assert.equal(mcpWithView.status,401,'viewer token is not an MCP credential');

    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
    const page=await browser.newPage({viewport:{width:1000,height:720}});
    await page.goto(viewer_url);
    assert.equal(new URL(page.url()).hash,'','token is removed from the address bar');
    const mirror=page.frameLocator('#surface iframe');
    await mirror.getByRole('heading',{name:'Тестовая форма'}).waitFor({timeout:15000});
    // The agent acts over MCP; the human sees it live (SSE push).
    const ax=(await tool('browser_snapshot',{session_id})).structuredContent;
    const field=ax.nodes.find(n=>n.role==='textbox'&&n.name==='Поиск').ref;
    await tool('browser_action',{session_id,action:'fill',target:field,value:'kimi vs glm'});
    const run=ax.nodes.find(n=>n.role==='button'&&n.name==='Выполнить').ref;
    await tool('browser_action',{session_id,action:'click',target:run});
    await mirror.getByText('Результат: kimi vs glm · quick · нет',{exact:true}).waitFor({timeout:10000});
    // The human takes over in the same session.
    await mirror.getByRole('button',{name:'Save test browser state'}).click();
    for(let i=0;i<40;i++){
      const s=(await tool('browser_snapshot',{session_id})).structuredContent;
      if(s.nodes.some(n=>n.name==='Stored test state: ready'))break;
      assert.ok(i<39,'human click did not reach the agent browser');await delay(150);
    }
    if(process.env.LIVE_VIEW_SCREENSHOT)await page.screenshot({path:process.env.LIVE_VIEW_SCREENSHOT});
    // A watch-only viewer renders but cannot act.
    const watcher=await browser.newPage();
    await watcher.goto(watch_url);
    await watcher.frameLocator('#surface iframe').getByText('Stored test state: ready').waitFor({timeout:15000});
    assert.equal(await watcher.locator('#nav').isVisible(),false);
    console.log('PASS live viewer: push mirror, agent+human control, watch-only link, token isolation');
  }finally{
    await browser?.close();
    if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(3000)]);if(child.exitCode===null)child.kill('SIGKILL');}
    await rm(dir,{recursive:true,force:true});
  }
});

async function localReturnHost(replies,choice){
 const requests=[],prompts=[];
 const sandbox={
  location:{hash:'#owned-test-token',pathname:'/view'},
  history:{replaceState(){}},sessionStorage:{setItem(){},getItem(){return ''}},
  document:{body:{hasAttribute:name=>name==='data-three-modes'},addEventListener(){}},
  addEventListener(){},clearTimeout(){},
  confirm(message){prompts.push(message);return choice;},
  async fetch(path,options){
   requests.push({path,body:JSON.parse(options.body)});
   const next=replies.shift();assert.ok(next,'unexpected additional return request');
   return {ok:next.status===200,status:next.status,json:async()=>next.body};
  }
 };
 sandbox.window=sandbox;
 runInNewContext(await readFile(new URL('./live-host.js',import.meta.url),'utf8'),sandbox);
 return {transport:sandbox.DOMBrowserTransport,requests,prompts};
}
const unsupportedReturn={status:409,body:{code:'unsupported_client_storage',error:'Native storage cannot be transferred'}};
const localReturnReady={status:200,body:{viewer_url:'https://local.example/view'}};

test('local return does not request data-loss consent for transferable state',async()=>{
 const h=await localReturnHost([localReturnReady],true);
 assert.equal((await h.transport.returnClient()).viewer_url,localReturnReady.body.viewer_url);
 assert.equal(h.requests.length,1);assert.equal(h.prompts.length,0);
 assert.equal(h.requests[0].body.discardUnsupportedStorage,undefined);
});
test('local return refuses unsupported state without a prompt or a destructive retry',async()=>{
 const h=await localReturnHost([unsupportedReturn,localReturnReady],true);
 await assert.rejects(h.transport.returnClient(),/Native storage cannot be transferred/);
 assert.equal(h.prompts.length,0);assert.equal(h.requests.length,1);
 assert.equal(h.requests[0].body.discardUnsupportedStorage,undefined);
});
test('a later manual local-return attempt still never authorizes discard',async()=>{
 const h=await localReturnHost([unsupportedReturn,localReturnReady],true);
 await assert.rejects(h.transport.returnClient(),/Native storage cannot be transferred/);
 assert.equal((await h.transport.returnClient()).viewer_url,localReturnReady.body.viewer_url);
 assert.equal(h.prompts.length,0);assert.equal(h.requests.length,2);
 assert.ok(h.requests.every(r=>!Object.hasOwn(r.body,'discardUnsupportedStorage')));
});
test('repeated unsupported responses each leave the source under its current owner',async()=>{
 const h=await localReturnHost([unsupportedReturn,unsupportedReturn],true);
 await assert.rejects(h.transport.returnClient(),/Native storage cannot be transferred/);
 await assert.rejects(h.transport.returnClient(),/Native storage cannot be transferred/);
 assert.equal(h.prompts.length,0);assert.equal(h.requests.length,2);
 assert.ok(h.requests.every(r=>!Object.hasOwn(r.body,'discardUnsupportedStorage')));
});
test('local return does not offer data discard for unrelated failures',async()=>{
 const h=await localReturnHost([{status:409,body:{error:'page changed during transfer; retry'}}],true);
 await assert.rejects(h.transport.returnClient(),/page changed/);
 assert.equal(h.prompts.length,0);assert.equal(h.requests.length,1);
 assert.equal(h.requests[0].body.discardUnsupportedStorage,undefined);
});
test('an uncertain local return can be retried without consent or data omission',async()=>{
 const h=await localReturnHost([{status:503,body:{error:'transition outcome uncertain'}},localReturnReady],true);
 await assert.rejects(h.transport.returnClient(),/outcome uncertain/);
 assert.equal(h.requests.length,1);
 assert.equal((await h.transport.returnClient()).viewer_url,localReturnReady.body.viewer_url);
 assert.equal(h.prompts.length,0);assert.equal(h.requests.length,2);
 assert.ok(h.requests.every(r=>!Object.hasOwn(r.body,'discardUnsupportedStorage')));
});
