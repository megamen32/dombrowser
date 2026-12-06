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

test('standalone MCP authenticates without external owner metadata', {timeout:30000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dombrowser-mcp-test-'));
  const credential=join(dir,'test.token');
  // Ephemeral test fixture, never a deployment credential.
  const token=randomBytes(32).toString('hex');
  await writeFile(credential,token,{mode:0o600});
  await mkdir(join(dir,'profiles'),{mode:0o700});
  const probe=createServer();
  await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const endpoint='http://127.0.0.1:'+port+'/mcp';
  const child=spawn(process.execPath,['server.mjs'],{
    cwd:new URL('.',import.meta.url),
    env:{...process.env,PORT:String(port),DOM_MIRROR_SECRET_FILE:credential,DOM_MIRROR_PROFILE_DIR:join(dir,'profiles')},
    stdio:['ignore','pipe','pipe']
  });
  let id=0, stderr='';
  child.stderr.on('data',data=>{stderr=(stderr+data).slice(-2000);});
  const request=async(method,params,authorized=true)=>{
    const r=await fetch(endpoint,{method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',...(authorized?{Authorization:'Bearer '+token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})});
    if(!r.ok)throw Error('HTTP '+r.status);
    const j=await r.json();if(j.error)throw Error(j.error.message);
    return j.result;
  };
  const tool=(name,args,meta)=>request('tools/call',{name,arguments:args,...(meta?{_meta:meta}:{})});
  try{
    let ready=false;
    for(let i=0;i<60;i++){
      if(child.exitCode!==null)break;
      try{if((await fetch(endpoint.replace('/mcp','/health'))).ok){ready=true;break;}}catch{}
      await delay(100);
    }
    assert.ok(ready,stderr);
    await assert.rejects(request('tools/list',{},false),/HTTP 401/);
    const list=await request('tools/list',{});
    assert.ok(list.tools.some(t=>t.name==='browser_open'));
    const open=await tool('browser_open',{service:'demo'});
    assert.ok(!open.isError,JSON.stringify(open.content));
    const sid=open.structuredContent.session_id;
    const spoof=await tool('browser_snapshot',{session_id:sid,view:'ax'},{'dombrowser/test-owner':'different'});
    assert.ok(!spoof.isError,'client metadata cannot change server-owned identity');
    assert.ok(spoof.structuredContent.nodes.some(n=>n.role==='textbox'));
    // Agent tools over the wire: compact text in content, model-only visibility.
    const names=list.tools.map(t=>t.name);
    assert.deepEqual(list.tools.find(t=>t.name==='browser_action')._meta.ui.visibility,['app']);
    assert.equal(list.tools.find(t=>t.name==='browser_open')._meta.ui.resourceUri,'ui://dom-mirror/browser-v1.html');
    for(const n of ['browser_click','browser_type','browser_key','browser_scroll','browser_navigate','browser_read','browser_screenshot','browser_wait','browser_tabs','browser_eval'])assert.ok(names.includes(n),n);
    assert.match(open.content[0].text,/^session_id=\S+\nhttps:\/\/demo\.invalid\/fixture/);
    const typed=await tool('browser_type',{session_id:sid,find:'Поиск',role:'textbox',text:'wire',submit:true});
    assert.ok(!typed.isError,typed.content[0].text);
    const waited=await tool('browser_wait',{session_id:sid,text:'Результат: wire'});
    assert.doesNotMatch(waited.content[0].text,/timeout/);
    const filtered=await tool('browser_snapshot',{session_id:sid,role:'button'});
    assert.match(filtered.content[0].text,/matches\n(e\d+ button .*\n?)+$/);
    const bad=await tool('browser_key',{session_id:sid,key:'Enter;x'});
    assert.ok(bad.isError&&/Bad key/.test(bad.content[0].text));
    const close=await tool('browser_tabs',{session_id:sid,action:'close_session'});
    assert.ok(!close.isError);
  }finally{
    if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(3000)]);if(child.exitCode===null)child.kill('SIGKILL');}
    await rm(dir,{recursive:true,force:true});
  }
});
