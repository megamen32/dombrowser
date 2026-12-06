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
