import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {buildClientViewer,buildLiveViewer,buildViewer} from './viewer-bundle.mjs';

const script=readFileSync(new URL('./embed-host.js',import.meta.url),'utf8');
const host='https://desk.example',client='https://browser.example',mirror='https://mirror.example';
const instance='cce05bea-168b-4dcf-90c4-f2f49c46b743',protocol='dombrowser.embed.v1';

function fixture(params={embed:host,instance},framed=true){
 const messages=[],events=new Map(),commands=[];
 const parent={postMessage:(data,origin)=>messages.push({data,origin})};
 const window={parent,addEventListener:(name,fn)=>events.set(name,fn)};
 if(!framed)window.parent=window;
 const context={window,AbortController,URL,URLSearchParams,JSON,location:new URL(client+'/?'+new URLSearchParams(params)),document:{body:{dataset:{}}}};
 runInNewContext(script,context);
 const bridge=context.DOMBrowserEmbed;
 const state={page:{url:'https://example.test/',title:'Fixture'},mode:'local',loading:false,allowed:['scramjet','pixels']};
 const handlers={navigate:url=>commands.push(['url',url]),mode:mode=>commands.push(['mode',mode])};
 return {bridge,messages,commands,state,handlers,publish:()=>bridge.publish(handlers,state),
  request:(data,origin=host,source=parent)=>events.get('message')({source,origin,data:{protocol,instance,...data}})};
}

test('standalone embed is scoped to the named parent and instance',()=>{
 for(const [params,framed] of [
  [{embed:host,instance},false],
  [{embed:host+'/path',instance},true],
  [{embed:'https://user@desk.example',instance},true],
  [{embed:host,instance:'missing'},true]
 ]) assert.equal(fixture(params,framed).bridge,undefined);

 const f=fixture();f.publish();f.publish();
 assert.deepEqual(f.messages.map(item=>[item.data.type,item.origin]),[['ready',host],['state',host]]);
 assert.deepEqual([...f.messages[1].data.modes],['local','screen']);
 assert.equal(f.messages[1].data.page.title,'Fixture');
 for(const [data,origin,source] of [
  [{type:'navigate',url:'https://example.test/'},'https://other.example'],
  [{type:'navigate',url:'https://example.test/'},host,{}],
  [{type:'navigate',instance:'other',url:'https://example.test/'}],
  [{type:'navigate',url:'javascript:alert(1)'}],
  [{type:'mode',mode:'__proto__'}],
  [{type:'navigate',url:'https://user:pass@example.test'}]
 ]) f.request(data,origin,source);
 assert.deepEqual(f.commands,[]);
 f.request({type:'navigate',url:'https://example.test'});
 f.request({type:'mode',mode:'screen'});
 assert.deepEqual(f.commands,[['url','https://example.test/'],['mode','pixels']]);
});

test('same window retains its scope over handoff without sending credentials to the parent',()=>{
 const f=fixture();
 const url=new URL(f.bridge.withScope(mirror+'/view#capability'));
 assert.equal(url.origin,mirror);
 assert.equal(url.searchParams.get('embed'),host);
 assert.equal(url.searchParams.get('instance'),instance);
 assert.equal(url.hash,'#capability');
 assert.deepEqual(f.messages.map(({data,origin})=>[data.type,origin,data.origin]),[['origin',host,mirror]]);
 assert.equal(JSON.stringify(f.messages).includes('capability'),false);
 assert.notEqual(f.bridge.key('viewer'),fixture({embed:host,instance:instance.replace(/3$/,'4')}).bridge.key('viewer'));
});

test('embed bridge precedes both standalone executors, absent in MCP Apps',()=>{
 const local=buildClientViewer(),live=buildLiveViewer(true);
 assert.ok(local.indexOf(protocol)>=0&&local.indexOf(protocol)<local.indexOf('src="/viewer.js"'));
 assert.ok(live.indexOf(protocol)>=0&&live.indexOf(protocol)<live.indexOf("view-token'"));
 assert.ok(!buildViewer().includes(protocol));
});

test('embed page tools take one exact target from this viewer’s snapshot',async()=>{
 const f=fixture(),calls=[];
 const [id,write,repeat]=[
  '440b87ac-8a38-4e15-9182-353529617211','440b87ac-8a38-4e15-9182-353529617212','440b87ac-8a38-4e15-9182-353529617213'
 ];
 f.handlers.tools={
  read:()=>({documentId:'private',revision:4,nodes:[{ref:'private-ref',role:'button',name:'Save',actions:['click','key']}]}),
  write:(name,args,seen)=>{calls.push([name,args.ref,seen.documentId]);return {status:'applied'};}
 };
 f.publish();
 const flush=()=>new Promise(resolve=>setImmediate(resolve));
 f.request({type:'tool',id,name:'browser_snapshot'},'https://other.example');
 await flush();
 assert.equal(f.messages.length,2);
 f.request({type:'tool',id,name:'browser_snapshot'});
 await flush();
 const snapshot=f.messages.at(-1).data;
 assert.equal(snapshot.type,'tool-result');
 assert.equal(snapshot.value.nodes[0].target,1);
 assert.deepEqual([...snapshot.value.nodes[0].actions],['click']);
 assert.equal(JSON.stringify(snapshot).includes('private'),false);
 for(const [name,target,seen,allowed] of [
  ['browser_eval',1,id,false],
  ['browser_type',1,id,false],
  ['browser_click',1,'other',false],
  ['browser_click',2,id,false],
  ['browser_click',1,id,true],
  ['browser_click',1,id,false]
 ]){
  f.request({type:'tool',id:allowed?write:repeat,name,snapshot:seen,target});
  await flush();
  assert.equal(f.messages.at(-1).data.error,allowed?undefined:true);
 }
 assert.deepEqual(calls,[['browser_click','private-ref','private']]);
});


test('write decisions are pure and enforce snapshot, target, action, and text bounds',()=>{
 const decide=fixture().bridge.writeDecision;
 const seen={id:'snapshot',result:{nodes:[{ref:'private'}]},nodes:[{actions:['type']} ]};
 const base={name:'browser_type',snapshot:'snapshot',target:1};
 assert.equal(decide({...base,name:'browser_eval',text:'ok'},seen),null);
 assert.equal(decide({...base,snapshot:'stale',text:'ok'},seen),null);
 assert.equal(decide({...base,target:2,text:'ok'},seen),null);
 assert.equal(decide({...base,text:7},seen),null);
 assert.equal(decide({...base,text:'x'.repeat(4097)},seen),null);
 assert.equal(JSON.stringify(decide({...base,text:'x'.repeat(4096)},seen)),
  JSON.stringify({name:'browser_type',args:{ref:'private',text:'x'.repeat(4096),clear:true}}));
});

test('busy tool request rejects a distinct valid ID and ignores malformed or duplicate IDs',async()=>{
 const f=fixture(),id='440b87ac-8a38-4e15-9182-353529617211';
 let complete;
 f.handlers.tools={read:()=>new Promise(resolve=>{complete=resolve;})};f.publish();
 f.request({type:'tool',id,name:'browser_snapshot'});
 f.request({type:'tool',id:'bad',name:'browser_snapshot'});
 f.request({type:'tool',id,name:'browser_snapshot'});
 f.request({type:'tool',id:'440b87ac-8a38-4e15-9182-353529617212',name:'browser_snapshot'});
 assert.equal(f.messages.at(-1).data.error,true);
 assert.equal(f.messages.filter(x=>x.data.type==='tool-result').length,1);
 complete({documentId:'doc',revision:1,nodes:[]});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.messages.filter(x=>x.data.type==='tool-result').length,2);
});

test('cancellation discards a late snapshot reply and its controls',async()=>{
 const f=fixture(),id='440b87ac-8a38-4e15-9182-353529617211';
 let complete,signal;
 f.handlers.tools={read:s=>{signal=s;return new Promise(resolve=>{complete=resolve;});}};
 f.publish();
 f.request({type:'tool',id,name:'browser_snapshot'});
 f.request({type:'tool-cancel',id});
 assert.equal(signal.aborted,true);
 complete({documentId:'doc',revision:1,nodes:[]});
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(f.messages.map(x=>x.data.type),['ready','state']);
});
