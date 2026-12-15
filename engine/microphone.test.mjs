import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('only a new microphone request moves a connected viewer to Local',()=>{
 const widget=readFileSync(new URL('./widget.js',import.meta.url),'utf8');
 const needsDevice=vm.runInNewContext(widget.slice(widget.indexOf('  function needsDevice('),widget.indexOf('  function show(batch)'))+';needsDevice');
 for(const [before,after,want] of [[undefined,1,false],[0,1,true],[1,1,false],[1,2,true],[1,0,false],[0,undefined,false]])
  assert.equal(needsDevice(before,after),want);
});
