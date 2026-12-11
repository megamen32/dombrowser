import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLiveViewer,buildClientViewer,buildViewer} from './viewer-bundle.mjs';

test('server-only live shell advertises DOM and Screen and never offers Local',()=>{
  const html=buildLiveViewer(true,{allowedModes:['dom','pixels']});
  assert.ok(/<body[^>]*data-allowed-modes="dom pixels"/.test(html),'server-only shell carries DOM and Screen policy');
  assert.ok(/<button[^>]*id="mode-scramjet"[^>]*hidden[^>]*>/.test(html),'Local is hidden');
  assert.ok(!/<button[^>]*id="mode-dom"[^>]*hidden[^>]*>/.test(html),'DOM is available');
  assert.ok(html.includes('DOMBrowserModes'),'runtime policy helper is included');
});

test('Screen-only is a valid shell while constructing a disabled Local shell is refused',()=>{
  const html=buildLiveViewer(true,{allowedModes:['pixels']});
  assert.ok(/<body[^>]*data-allowed-modes="pixels"/.test(html),'Screen-only shell carries policy');
  assert.ok(/<button[^>]*id="mode-dom"[^>]*hidden[^>]*>/.test(html),'DOM is hidden');
  assert.ok(/<button[^>]*id="mode-scramjet"[^>]*hidden[^>]*>/.test(html),'Local is hidden');
  assert.throws(()=>buildClientViewer({allowedModes:['dom','pixels']}),error=>error.status===403&&error.code==='mode_disabled');
});

test('packaged viewer keeps runtime negotiation while the adapter shell follows startup env',()=>{
  const keys=['DOMBROWSER_ENABLE_SCRAMJET','DOMBROWSER_ENABLE_DOM','DOMBROWSER_ENABLE_SCREEN'];
  const old=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try{
    keys.forEach((key,index)=>{process.env[key]=index===2?'true':'false';});
    assert.ok(/data-allowed-modes="scramjet dom pixels"/.test(buildViewer()),'static asset must not bake an image-build environment policy');
    assert.ok(/data-allowed-modes="pixels"/.test(buildLiveViewer(true)),'runtime-generated shell follows startup flags');
  }finally{for(const key of keys)if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];}
});
