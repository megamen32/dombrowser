import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {configuredModes, checkedModes, intersectModes, requireMode, nativeMode} from './mode-policy.mjs';

const names = ['DOMBROWSER_ENABLE_SCRAMJET', 'DOMBROWSER_ENABLE_DOM', 'DOMBROWSER_ENABLE_SCREEN'];
test('mode flags preserve legacy defaults and accept only explicit booleans', () => {
  assert.deepEqual(configuredModes({}), ['scramjet','dom','pixels']);
  for (const value of ['false','FALSE','  false  ','0',' 0 ']) assert.deepEqual(configuredModes({[names[0]]:value}), ['dom','pixels']);
  for (const value of ['true','TRUE',' True ','1',' 1 ']) assert.deepEqual(configuredModes({[names[0]]:value}), ['scramjet','dom','pixels']);
  for (const name of names) for (const value of ['', ' ', 'yes', 'no', 't', 'f', '2', 'enabled']) assert.throws(() => configuredModes({[name]:value}), new RegExp(name));
  assert.throws(() => configuredModes(Object.fromEntries(names.map(name=>[name,'false']))), /at least one/i);
});

test('each nonempty mode combination is valid and native default never enables a forbidden mode', () => {
  for(let mask=1;mask<8;mask++) {
    const env=Object.fromEntries(names.map((name,i)=>[name,String(Boolean(mask&(1<<i)))]));
    const expected=['scramjet','dom','pixels'].filter((_,i)=>mask&(1<<i));
    const modes=configuredModes(env);
    assert.deepEqual(modes,expected);
    if(expected.includes('dom'))assert.equal(nativeMode(modes),'dom');
    else if(expected.includes('pixels'))assert.equal(nativeMode(modes),'pixels');
    else assert.throws(()=>nativeMode(modes),error=>error.status===403&&error.code==='mode_disabled');
    for(const mode of ['scramjet','dom','pixels']) {
      if(expected.includes(mode))assert.equal(requireMode(modes,mode),mode);
      else assert.throws(()=>requireMode(modes,mode),error=>error.status===403&&error.code==='mode_disabled');
    }
  }
  assert.throws(()=>nativeMode(['scramjet','pixels'],'dom'), /disabled/);
  assert.throws(()=>nativeMode(['scramjet','pixels'],'scramjet'), /server display/);
});

test('backend policy intersection cannot widen configuration or accept malformed advertisements', () => {
  assert.deepEqual(intersectModes(['dom','pixels'], ['scramjet','pixels']), ['pixels']);
  assert.deepEqual(intersectModes(['dom','pixels'], undefined), ['dom','pixels']);
  assert.deepEqual(intersectModes(['dom'], ['pixels']), []);
  assert.throws(()=>checkedModes(['dom','dom']), /mode/);
  assert.throws(()=>checkedModes(['screen']), /mode/);
  assert.throws(()=>checkedModes([]), /mode/);
  assert.throws(()=>intersectModes(['dom'], 'dom'), /mode/);
});

test('browser mode policy hides disabled choices and only narrows after native hello', () => {
  const buttons=['scramjet','dom','pixels'].map(mode=>({dataset:{mode},hidden:false,disabled:false}));
  const body={dataset:{allowedModes:'dom pixels'}};
  const context={document:{body,querySelectorAll:()=>buttons},Object,Set,Array,Error};
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('./mode-policy-client.js',import.meta.url),'utf8'),context);
  const policy=context.DOMBrowserModes;
  assert.deepEqual(Array.from(policy.allowed()),['dom','pixels']);
  assert.equal(buttons[0].hidden,true);assert.equal(buttons[0].disabled,true);
  let notifications=0;policy.subscribe(()=>notifications++);
  policy.restrict(['scramjet','pixels']);
  assert.deepEqual(Array.from(policy.allowed()),['pixels']);
  assert.equal(policy.allows('dom'),false);assert.equal(buttons[1].hidden,true);
  policy.restrict(['scramjet','dom','pixels']);
  assert.deepEqual(Array.from(policy.allowed()),['pixels']);
  assert.equal(notifications,1);
  assert.throws(()=>policy.restrict(['invalid']),/mode/);
  policy.restrict(['dom']);assert.equal(policy.allowed().length,0);
  assert.equal(buttons[2].hidden,true);
});
