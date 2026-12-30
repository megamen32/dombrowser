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
 const context={window,URL,URLSearchParams,JSON,location:new URL(client+'/?'+new URLSearchParams(params)),document:{body:{dataset:{}}}};
 runInNewContext(script,context);
 const bridge=context.DOMBrowserEmbed;
 const state={page:{url:'https://example.test/',title:'Fixture'},mode:'local',loading:false,allowed:['scramjet','pixels']};
 const handlers={navigate:url=>commands.push(['url',url]),mode:mode=>commands.push(['mode',mode])};
 return {bridge,messages,commands,state,publish:()=>bridge.publish(handlers,state),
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
