import assert from 'node:assert/strict';
import test from 'node:test';
import {waitForAXText} from './test-widget-ax.mjs';

const expected='Expected public-page marker';
const contains=page=>page.nodes.some(node=>node.name?.includes(expected));

for(const [backend,defaultLimit] of [['Go',80],['retained Node',160]]) {
  test('finds expected text beyond the default '+backend+' AX page',async()=>{
    const all=Array.from({length:451},(_,i)=>({role:'StaticText',name:backend==='retained Node'&&i<200?'':'Filler '+i}));
    all[430]={role:'heading',name:expected};
    // Node total counts candidate nodes, but empty StaticText entries can be
    // absent from the returned nodes array. Offset must still move forward.
    const page=(offset,limit)=>({nodes:all.slice(offset,offset+limit).filter(n=>n.name),total:all.length});
    const offsets=[];
    const found=await waitForAXText(page(0,defaultLimit),expected,async args=>{
      assert.ok(args.limit>=1&&args.limit<=200,'Both MCP schemas cap limit at 200');
      offsets.push(args.offset);
      return {structuredContent:page(args.offset,args.limit)};
    },{timeoutMs:1000,pollMs:1});
    assert.ok(contains(found));
    assert.ok(offsets.some(offset=>offset>=400),'Expected text must be read from a later AX page');
  });
}

test('restarts pagination and waits for text added after the initial scan',async()=>{
  let scans=0;
  const offsets=[];
  const initial={nodes:[{name:'Pending hydration'}],total:250};
  const found=await waitForAXText(initial,expected,async args=>{
    offsets.push(args.offset);
    if(args.offset===0)scans++;
    return {structuredContent:{nodes:scans>=2&&args.offset===0?[{name:expected}]:[{name:'Still pending'}],total:250}};
  },{timeoutMs:1000,pollMs:1});
  assert.ok(contains(found));
  assert.ok(scans>=2,'An initially missing marker must be polled');
  assert.ok(offsets.indexOf(0,1)>0,'A new scan must restart at the first page');
});

test('missing expected text remains a bounded acceptance failure',async()=>{
  let calls=0;
  await assert.rejects(waitForAXText({nodes:[],total:0},expected,async()=>{
    calls++;
    return {structuredContent:{nodes:[],total:0}};
  },{timeoutMs:30,pollMs:1}),/WIDGET_PUBLIC_TEXT/);
  assert.ok(calls>1,'Absence must be retried until the bounded deadline');
});

test('the same deadline aborts an in-flight snapshot request',async()=>{
  let observedSignal;
  await assert.rejects(waitForAXText({nodes:[],total:0},expected,(_args,signal)=>{
    observedSignal=signal;
    return new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
  },{timeoutMs:30,pollMs:1}),/WIDGET_PUBLIC_TEXT/);
  assert.ok(observedSignal?.aborted,'A stalled HTTP snapshot must receive cancellation');
});

test('MCP tool errors fail immediately instead of being treated as missing text',async()=>{
  let calls=0;
  await assert.rejects(waitForAXText({nodes:[],total:0},expected,async()=>{
    calls++;
    return {isError:true,content:[{type:'text',text:'Fixture snapshot error'}]};
  },{timeoutMs:1000,pollMs:1}),/browser_snapshot/);
  assert.equal(calls,1);
});
