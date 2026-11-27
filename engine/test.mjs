import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {open,act,snapshot,shutdown} from './browser.mjs';

test('two owners share no state; browser actions use current native AX references',async()=>{
  try{
    const a=await open('owner-one',{service:'demo'});
    const b=await open('owner-two',{service:'demo'});
    const get=(page,role,name)=>{const hit=page.nodes.find(n=>n.role===role&&n.name===name);assert.ok(hit?.ref,role+' '+name);return hit.ref;};
    await assert.rejects(snapshot('owner-two',{session_id:a.session_id}),/Unknown or expired/);
    await assert.rejects(act('owner-two',{session_id:a.session_id,action:'click',target:get(a,'button','Выполнить')}),/Unknown or expired/);
    await act('owner-one',{session_id:a.session_id,action:'fill',target:get(a,'textbox','Поиск'),value:'widget-AX'});
    await act('owner-one',{session_id:a.session_id,action:'click',target:get(a,'button','Выполнить')});
    await new Promise(resolve=>setTimeout(resolve,250));
    const changed=(await snapshot('owner-one',{session_id:a.session_id})).structured;
    assert.ok(changed.nodes.some(n=>n.name.includes('Результат: widget-AX')));
    const other=(await snapshot('owner-two',{session_id:b.session_id})).structured;
    assert.ok(!other.nodes.some(n=>n.name.includes('widget-AX')||n.value==='widget-AX'));
    const native=get(changed,'button','Native-only button');
    await act('owner-one',{session_id:a.session_id,action:'click',target:native});
    const independent=(await snapshot('owner-one',{session_id:a.session_id})).structured;
    assert.ok(independent.nodes.some(n=>n.name==='Native AX passed'),'native action must work in rrweb-blocked region');
    const view=(await snapshot('owner-one',{session_id:a.session_id,view:'dom'})).meta.mirror;
    assert.ok(view.reset && view.events.some(e=>e.type===2));
    assert.ok(!JSON.stringify(view.events).includes('Native-only button'),'fixture must actually omit the native-only element from the DOM mirror');
    const next=(await snapshot('owner-one',{session_id:a.session_id,view:'dom',after:view.cursor})).meta.mirror;
    assert.equal(next.reset,false);
    await assert.rejects(act('owner-one',{session_id:a.session_id,action:'navigate',url:'http://127.0.0.1/'}),/outside/);
    await act('owner-one',{session_id:a.session_id,action:'click',target:get(a,'link','Открыть следующую страницу')});
    await new Promise(resolve=>setTimeout(resolve,250));
    await assert.rejects(act('owner-one',{session_id:a.session_id,action:'focus',target:get(a,'textbox','Поиск')}),/Stale element/);
    const back=await act('owner-one',{session_id:a.session_id,action:'back'});
    assert.equal(back.url,'https://demo.invalid/fixture');
    const forward=await act('owner-one',{session_id:a.session_id,action:'forward'});
    assert.equal(forward.url,'https://demo.invalid/fixture/next');
    assert.equal((await act('owner-one',{session_id:a.session_id,action:'reload'})).url,forward.url);
    await verifyOrigins();
  }finally{await shutdown();}
});

async function fixture(handler) {
  const server=http.createServer(handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  return {server,origin:'http://127.0.0.1:'+server.address().port};
}
async function stop(server){
  server.closeAllConnections();
  await new Promise(r=>server.close(r));
}
async function verifyOrigins(){
  let forbiddenRequests=0;
  const forbidden=await fixture((req,res)=>{forbiddenRequests++;res.end('out of scope');});
  forbidden.server.on('upgrade',(_,socket)=>{forbiddenRequests++;socket.destroy();});
  const allowed=await fixture((req,res)=>{
    if(req.url==='/redirect'){
      res.writeHead(302,{Location:forbidden.origin+'/private'}).end();return;
    }
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end('<h1>Approved page</h1><img src="'+forbidden.origin+'/pixel"><iframe src="'+forbidden.origin+'/frame"></iframe><script>new WebSocket("'+forbidden.origin.replace('http:', 'ws:')+'/feed")</script>');
  });
  const dir=await mkdtemp(join(tmpdir(),'dom-mirror-test-'));
  const prev=process.env.DOM_MIRROR_SITES;
  try{
    const file=join(dir,'sites.json');
    await writeFile(file,JSON.stringify({allowed:{start:allowed.origin+'/',origins:[allowed.origin]}}));
    process.env.DOM_MIRROR_SITES=file;
    await assert.rejects(open('owner-three',{url:forbidden.origin}),/Non-public/);
    await assert.rejects(open('owner-three',{service:'allowed',url:forbidden.origin}),/registered/);
    const s=await open('owner-three',{service:'allowed',url:allowed.origin+'/'});
    assert.ok(s.nodes.some(n=>n.name==='Approved page'));
    await assert.rejects(act('owner-three',{session_id:s.session_id,action:'navigate',url:allowed.origin+'/redirect'}));
    await new Promise(r=>setTimeout(r,300));
    assert.equal(forbiddenRequests,0,'blocked destinations should never receive a network request');
  } finally {
    if(prev===undefined)delete process.env.DOM_MIRROR_SITES;else process.env.DOM_MIRROR_SITES=prev;
    await stop(forbidden.server);await stop(allowed.server);await rm(dir,{recursive:true,force:true});
  }
}
