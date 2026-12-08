import test from 'node:test';
import assert from 'node:assert/strict';
import {signViewToken,verifyViewToken,viewerMayCall,viewerURL} from './view-token.mjs';
const key=Buffer.from('k'.repeat(32));
test('viewer tokens bind one session, mode and expiry',()=>{
  const t=signViewToken(key,{session_id:'abc',mode:'watch',exp:2000});
  assert.deepEqual(verifyViewToken(key,t,1000),{session_id:'abc',mode:'watch',exp:2000});
  assert.equal(verifyViewToken(key,t,2000),null,'expired');
  assert.equal(verifyViewToken(Buffer.from('x'.repeat(32)),t,1000),null,'other key');
  const [body,sig]=t.split('.');
  const forged=Buffer.from(JSON.stringify({s:'abc',m:'control',e:2000})).toString('base64url')+'.'+sig;
  assert.equal(verifyViewToken(key,forged,1000),null,'mode cannot be upgraded');
  assert.equal(verifyViewToken(key,body,1000),null);
  assert.throws(()=>signViewToken(key,{session_id:'abc',mode:'root',exp:1}));
});
test('optional original-front route is signed without changing legacy token claims',()=>{
  const legacy=signViewToken(key,{session_id:'browser-a~'+ 'a'.repeat(32),exp:2000});
  assert.deepEqual(JSON.parse(Buffer.from(legacy.split('.')[0],'base64url').toString()),{s:'browser-a~'+'a'.repeat(32),m:'control',e:2000});
  const token=signViewToken(key,{session_id:'browser-a~'+'a'.repeat(32),front_route:'front-a',exp:2000});
  assert.deepEqual(verifyViewToken(key,token,1000),{session_id:'browser-a~'+'a'.repeat(32),mode:'control',exp:2000,front_route:'front-a'});
  const [body,signature]=token.split('.'),claims=JSON.parse(Buffer.from(body,'base64url').toString());
  claims.f='front-b';
  const forged=Buffer.from(JSON.stringify(claims)).toString('base64url')+'.'+signature;
  assert.equal(verifyViewToken(key,forged,1000),null,'original front cannot be changed');
  for(const front_route of ['',null,12,'UPPER','a/b','a~b','a'.repeat(64)])assert.throws(()=>signViewToken(key,{session_id:'s',front_route,exp:2000}));
});
test('viewer permissions',()=>{
  const watch={session_id:'s',mode:'watch'},control={session_id:'s',mode:'control'};
  assert.ok(viewerMayCall(watch,'browser_snapshot',{session_id:'s',view:'dom'}));
  assert.ok(!viewerMayCall(watch,'browser_snapshot',{session_id:'s',view:'ax'}));
  assert.ok(!viewerMayCall(watch,'browser_action',{session_id:'s',action:'click'}));
  assert.ok(viewerMayCall(control,'browser_action',{session_id:'s',action:'click'}));
  assert.ok(!viewerMayCall(control,'browser_action',{session_id:'s',action:'close'}));
  assert.ok(!viewerMayCall(control,'browser_action',{session_id:'other',action:'click'}));
  assert.ok(!viewerMayCall(control,'browser_open',{session_id:'s'}));
  assert.equal(viewerURL('https://b.example/',"a.b"),'https://b.example/view#a.b');
  assert.equal(viewerURL('',"a.b"),'/view#a.b');
});
test('desktop identity hides headless markers',async()=>{
  const {desktopIdentity}=await import('./browser.mjs');
  const id=desktopIdentity('131.0.6778.85','linux');
  assert.match(id.userAgent,/Chrome\/131\.0\.0\.0 Safari/);
  assert.ok(!/Headless/i.test(JSON.stringify(id)));
  assert.equal(id.metadata.platform,'Linux');
  assert.match(desktopIdentity('131.0.1','darwin').userAgent,/Macintosh/);
});
test('mirror batches are gzip-packed on the wire and round-trip',async()=>{
  const {packMirror,unpackMirror}=await import('./mirror-wire.mjs');
  const small={session_id:'s',events:[{type:3,data:{}}],cursor:1};
  assert.equal(packMirror(small),small);
  const big={session_id:'s',cursor:9,events:Array.from({length:2000},(_,i)=>({type:3,data:{text:'node '+i+' '.repeat(20)}}))};
  const packed=packMirror(big);
  assert.deepEqual(packed.events,[]);assert.ok(packed.events_gz.length<JSON.stringify(big.events).length/4);
  assert.deepEqual(unpackMirror(packed),big);
});
