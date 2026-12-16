import test from 'node:test';
import assert from 'node:assert/strict';
import {presentationRoute,fitLine,mediaMask} from './live-presentation.mjs';

test('expose only visible media rectangles, including overlapping images and icons',()=>{
 assert.equal(mediaMask([]),'none');
 const mask=decodeURIComponent(mediaMask([{left:-2,top:4,width:30,height:21},{left:10,top:9,width:12,height:10}]));
 assert.match(mask,/x="-2" y="4" width="30" height="21"/);
 assert.match(mask,/x="10" y="9" width="12" height="10"/);
 assert.equal(mediaMask([{left:NaN,top:0,width:1,height:1}]),'none');
});

test('fit a measured line inside its source bounds without enlarging it',()=>{
 for(const [width,height,measured,size,expected] of [[50,30,100,16,8],[100,23,50,25,20],[100,30,0,16,16],[100,30,80,16,16]]){
  assert.equal(fitLine(width,height,measured,size),expected);
 }
});

test('never retire a live call, resume native handoff after disconnection',()=>{
 for(const mode of ['dom','pixels']){
  assert.equal(presentationRoute(mode,true),'mirror');
  assert.equal(presentationRoute(mode,false),'transfer');
 }
 assert.equal(presentationRoute('scramjet',true),'source');
});
