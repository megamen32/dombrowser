import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {open,act,snapshot,shutdown} from './browser.mjs';
const role=(s,type,name)=>{const n=s.nodes.find(n=>n.role===type&&n.name===name);assert.ok(n?.ref,type+' '+name);return n.ref;};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
test('owner profile survives context close; tabs share storage and reject stale refs',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'dom-browser-profile-'));
 const prev=process.env.DOM_MIRROR_PROFILE_DIR;process.env.DOM_MIRROR_PROFILE_DIR=dir;
 try{
  const owner='profile-owner',profile='airlock';
  const a=await open(owner,{service:'demo',profile});
  const again=await open(owner,{profile,resume:true});
  assert.equal(again.session_id,a.session_id,'same profile must reattach, not create another context');
  await act(owner,{session_id:a.session_id,action:'click',target:role(again,'button','Save test browser state')});
  const popupState=await act(owner,{session_id:a.session_id,action:'click',target:role(again,'link','Open test tab')});
  let p;
  for(let i=0;i<50;i++){
    p=(await snapshot(owner,{session_id:a.session_id})).structured;
    if(p.tabs.length===2&&p.tabs.some(t=>t.url==='https://demo.invalid/fixture/next'))break;
    await delay(100);
  }
  assert.equal(p.tabs.length,2,'native popup must be retained');
  const first=a.active_tab,second=p.tabs.find(t=>t.id!==first);
  await assert.rejects(act('other-owner',{session_id:a.session_id,action:'tab_select',tab_id:second.id}),/Unknown or expired/);
  const old=role(p,'textbox','Поиск');
  p=await act(owner,{session_id:a.session_id,action:'tab_select',tab_id:second.id});
  assert.equal(p.url,'https://demo.invalid/fixture/next');
  assert.equal(p.active_tab,second.id);
  await assert.rejects(act(owner,{session_id:a.session_id,action:'click',target:old}),/Stale element/);
  await assert.rejects(act(owner,{session_id:a.session_id,expected_tab:first,action:'click_at',x:10,y:10}),/Active browser tab changed/);
  p=await act(owner,{session_id:a.session_id,action:'tab_new',url:'https://demo.invalid/fixture'});
  assert.equal(p.tabs.length,3);
  assert.ok(p.nodes.some(n=>n.name==='Stored test state: ready'),'tabs must share cookies and local storage');
  await act(owner,{session_id:a.session_id,action:'tab_close',tab_id:second.id});
  p=(await snapshot(owner,{session_id:a.session_id})).structured;
  assert.equal(p.tabs.length,2);
  await act(owner,{session_id:a.session_id,action:'close'});
  const restored=await open(owner,{profile,resume:true});
  assert.notEqual(restored.session_id,a.session_id);
  assert.equal(restored.tabs.length,2);
  assert.ok(restored.nodes.some(n=>n.name==='Stored test state: ready'),'stored state must survive a new context');
  const stranger=await open('profile-stranger',{service:'demo',profile});
  assert.ok(!stranger.nodes.some(n=>n.name==='Stored test state: ready'),'different owner must not inherit state');
  await assert.rejects(open(owner,{profile:'../bad',resume:true}),/Invalid browser profile name/);
  for(const name of await readdir(dir)){const s=await stat(join(dir,name));assert.equal(s.mode&0o077,0,'profile file must not be group/world-readable');}
  console.log('PASS profile reattach, popup, tabs, storage restore, stale refs, owner isolation');
 }finally{
  await shutdown();
  if(prev===undefined)delete process.env.DOM_MIRROR_PROFILE_DIR;else process.env.DOM_MIRROR_PROFILE_DIR=prev;
  await rm(dir,{recursive:true,force:true});
 }
});
