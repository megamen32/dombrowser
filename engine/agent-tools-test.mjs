import test from 'node:test';
import assert from 'node:assert/strict';
import {open,shutdown} from './browser.mjs';
import {callAgentTool,compactSnapshot,chooseTarget,diffLines,parseRef,docLines,formatLine,validKey} from './agent-tools.mjs';

test('pure helpers: refs, lines, target choice, diff',()=>{
  assert.deepEqual(parseRef('e12'),{node:12,frameKey:undefined});
  assert.deepEqual(parseRef('e12@3'),{node:12,frameKey:'3'});
  assert.deepEqual(parseRef('7.a99'),{node:99});
  assert.equal(parseRef('button'),null);
  const lines=docLines([
    {role:{value:'RootWebArea'},name:{value:'T'}},
    {role:{value:'button'},name:{value:'Go'},backendDOMNodeId:5},
    {role:{value:'StaticText'},name:{value:'Go'}},
    {role:{value:'button'},name:{value:'Go back'},backendDOMNodeId:6},
    {role:{value:'textbox'},name:{value:'Q'},value:{value:'x'},backendDOMNodeId:7,properties:[{name:'focused',value:{value:true}}]},
    {role:{value:'generic'},name:{value:''}},
  ]);
  assert.deepEqual(lines.map(formatLine),['e5 button "Go"','e6 button "Go back"','e7 textbox "Q" = "x" [focused]']);
  assert.deepEqual(chooseTarget(lines,'go'),{ref:'e5'});
  assert.match(chooseTarget(lines,'o').error,/Ambiguous/);
  assert.match(chooseTarget(lines,'nope').error,/No actionable/);
  assert.deepEqual(diffLines(['a','b','b'],['b','c']),{added:['c'],removed:2});
  assert.ok(validKey('Enter')&&validKey('Control+a')&&validKey('a')&&!validKey('Enter;rm'));
});

test('agent tools drive the demo page with compact output',{timeout:60000},async()=>{
  const owner='agent-owner';
  const call=(name,args)=>callAgentTool(name,owner,{session_id:sid,...args}).then(r=>r.content[0].text);
  let sid;
  try{
    sid=(await open(owner,{service:'demo'})).session_id;
    const snap=await compactSnapshot(owner,sid);
    assert.match(snap,/^https:\/\/demo\.invalid\/fixture · /);
    assert.match(snap,/e\d+ textbox "Поиск"/);
    const filtered=await compactSnapshot(owner,sid,undefined,{role:'button'});
    assert.ok(!/textbox/.test(filtered)&&/button "Выполнить"/.test(filtered));
    // type by find, select by label, click by find; diff shows the result line.
    await call('browser_type',{find:'Поиск',role:'textbox',text:'agent-AX'});
    assert.match(await call('browser_type',{find:'Режим',text:'Глубокий'}),/selected "Глубокий"/);
    await call('browser_click',{find:'Дополнительная опция'});
    await call('browser_click',{find:'Выполнить',role:'button'});
    const waited=await call('browser_wait',{text:'Результат: agent-AX'});
    assert.doesNotMatch(waited,/timeout/);
    assert.match(await call('browser_read',{}),/Результат: agent-AX · deep · да/);
    // ref from a filtered snapshot, key with ref, append without clear
    const ref=/(e\d+) textbox "Поиск"/.exec(await compactSnapshot(owner,sid,undefined,{query:'Поиск'}))[1];
    await call('browser_type',{ref,text:'-2',clear:false,submit:true});
    await call('browser_wait',{text:'Результат: agent-AX-2'});
    await call('browser_key',{ref,key:'Control+a'});
    // scroll page and an inner area
    const sc=await call('browser_scroll',{direction:'down',pages:1});
    assert.match(sc,/scroll \{"x":0,"y":[1-9]/);
    assert.match(await call('browser_scroll',{direction:'bottom'}),/scroll/);
    // screenshot: image content
    const shot=await callAgentTool('browser_screenshot',owner,{session_id:sid});
    assert.equal(shot.content[1].type,'image');
    assert.equal(Buffer.from(shot.content[1].data,'base64').subarray(0,2).toString('hex'),'ffd8');
    const el=await callAgentTool('browser_screenshot',owner,{session_id:sid,find:'Выполнить',role:'button'});
    assert.equal(el.content[1].type,'image');
    // eval: expression and statement bodies
    assert.equal(await call('browser_eval',{expression:'document.querySelector("#mode").value'}),'"deep"');
    assert.equal(await call('browser_eval',{expression:'const a=2; return a*21'}),'42');
    // navigate: link, then back; stale ref after navigation is a clear error
    const nav=await call('browser_click',{find:'Открыть следующую страницу'});
    assert.match(nav,/fixture\/next.*\(navigated\)/);
    await assert.rejects(call('browser_click',{ref}),/gone|page changed/);
    assert.match(await call('browser_navigate',{go:'back'}),/demo\.invalid\/fixture ·/);
    // tabs
    assert.match(await call('browser_tabs',{action:'new',url:'https://demo.invalid/fixture/next'}),/\* \S+ https:\/\/demo\.invalid\/fixture\/next/);
    assert.equal((await call('browser_tabs',{action:'list'})).split('\n').length,2);
    assert.match(await call('browser_tabs',{action:'close_session'}),/closed/);
  }finally{await shutdown();}
});
