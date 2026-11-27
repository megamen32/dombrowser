import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const worker=String.raw`
import assert from 'node:assert/strict';
import {open,act,shutdown} from './browser.mjs';
try{
 const owner='restart-owner',profile='airlock';
 const state=await open(owner,{profile,resume:true});
 if(process.env.TEST_PROFILE_PHASE==='save'){
  const target=state.nodes.find(n=>n.role==='button'&&n.name==='Save test browser state')?.ref;
  assert.ok(target);
  await act(owner,{session_id:state.session_id,action:'click',target});
  const tabs=await act(owner,{session_id:state.session_id,action:'tab_new',url:'https://demo.invalid/fixture'});
  assert.equal(tabs.tabs.length,2);
  assert.ok(tabs.nodes.some(n=>n.name==='Stored test state: ready'));
 }else{
  assert.equal(state.tabs.length,2);
  assert.ok(state.nodes.some(n=>n.name==='Stored test state: ready'));
  console.log('PASS profile recovered after complete process restart');
 }
}finally{await shutdown();}
`;
test('cookies, localStorage and tabs survive actual server process restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'dom-browser-restart-'));
 try{
  for(const phase of ['save','restore']){
   const {stdout}=await exec(process.execPath,['--input-type=module','-e',worker],{cwd:new URL('.',import.meta.url),env:{...process.env,DOM_MIRROR_PROFILE_DIR:dir,TEST_PROFILE_PHASE:phase},timeout:60000});
   if(stdout)console.log(stdout.trim());
  }
 }finally{await rm(dir,{recursive:true,force:true});}
});
