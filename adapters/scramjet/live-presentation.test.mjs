import test from 'node:test';
import assert from 'node:assert/strict';
import {presentationRoute} from './live-presentation.mjs';

test('never retire a live call, resume native handoff after disconnection',()=>{
 for(const mode of ['dom','pixels']){
  assert.equal(presentationRoute(mode,true),'mirror');
  assert.equal(presentationRoute(mode,false),'transfer');
 }
 assert.equal(presentationRoute('scramjet',true),'source');
});
