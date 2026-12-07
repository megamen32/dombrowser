import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
process.env.DOM_MIRROR_RESOURCE_ORIGIN='http://127.0.0.1:39827';
process.env.DOM_MIRROR_RESOURCE_PROXY_V2='1';
const {open,act,snapshot,withSession,shutdown}=await import('../browser.mjs');

test('UI commands acknowledge without rebuilding AX; model commands still return AX',{timeout:30000},async()=>{
 const owner='ui-ack-fixture';
 try{
  const opened=await open(owner,{service:'demo'}),sid=opened.session_id;
  let calls=0,extraDelay=0;
  const ref=await withSession(owner,sid,undefined,async s=>{
   const original=s.cdp.send.bind(s.cdp);
   s.cdp.send=async(method,...args)=>{
    if(method==='Accessibility.getFullAXTree'){calls++;if(extraDelay)await delay(extraDelay)}
    return original(method,...args);
   };
   const id=await s.page.evaluate(()=>rrweb.record.mirror.getId(document.querySelector('#run')));
   assert.ok(id>0);
   return s.generation+'.d'+id;
  });
  const times={legacy:[],fast:[]};let legacyBytes,fastBytes;
  for(const fast of [false,true]){
   for(let i=0;i<6;i++){
    calls=0;const started=performance.now();
    const result=await act(owner,{session_id:sid,action:'click',target:ref,...(fast?{ui_ack:true}:{})});
    times[fast?'fast':'legacy'].push(performance.now()-started);
    if(fast){
     assert.equal(calls,0,'viewer action must not collect AX');
     assert.equal(result.ok,true);
     assert.equal(result.session_id,sid);
     assert.equal(result.nodes,undefined);
     fastBytes=Buffer.byteLength(JSON.stringify(result));
    }else{
     assert.ok(calls>0);
     assert.ok(result.nodes.length);
     legacyBytes=Buffer.byteLength(JSON.stringify(result));
    }
   }
  }
  const p50=a=>Number(a.sort((x,y)=>x-y)[Math.floor(a.length/2)].toFixed(1));
  console.log(JSON.stringify({fixture:'UI action receipt',legacy_p50_ms:p50(times.legacy),ack_p50_ms:p50(times.fast),legacyBytes,fastBytes}));
  extraDelay=350;calls=0;
  const t=performance.now();
  const ack=await act(owner,{session_id:sid,action:'click',target:ref,ui_ack:true});
  assert.equal(calls,0);assert.equal(ack.ok,true);
  console.log(JSON.stringify({injected_ax_delay_ms:350,ack_ms:Number((performance.now()-t).toFixed(1))}));
  const visible=await snapshot(owner,{session_id:sid});
  assert.ok(visible.structured.nodes.some(n=>n.name.includes('Результат:')));
  assert.ok(calls>0,'model snapshot must still read AX');
  await assert.rejects(act(owner,{session_id:sid,action:'click',target:'0.d1',ui_ack:true}),/stale/i);
  await withSession(owner,sid,undefined,async s=>{
   assert.ok(s.activeTab.resourceCapture);
   s.activeTab.resourceCapture.waitIdle=async()=>{throw Error('v2 capture must not block DOM delivery')};
  });
  const dom=await snapshot(owner,{session_id:sid,view:'dom'});
  assert.ok(dom.meta.mirror.events.some(e=>e.type===2));
  console.log('PASS lazy resource proxy does not wait for capture');
 }finally{await shutdown()}
});
