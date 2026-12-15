import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('viewer.js',import.meta.url),'utf8');
test('Local MCP uses the active document and refuses a replaced target',async()=>{
 let el={},clicks=0;
 const replies=[],commands=['browser_snapshot','browser_snapshot','browser_click','browser_snapshot','browser_click'];
 const context={crypto,phase:'client',committedReturnCoordinator:null,currentURL:()=>({href:'https://example.org/'}),
  active:{element:{contentDocument:{body:{},querySelector:()=>el}}},
  async api(path,{reply}={}){
   assert.equal(path,'/local-tool');
   if(reply){replies.push(reply);return}
   if(!commands.length){context.phase='done';return {json:()=>({})}}
   if(commands.length===1)el={};
   return {json:()=>({id:String(commands.length),name:commands.shift(),ref:replies.at(-1)?.nodes?.[0].ref})};
  }};
 vm.runInNewContext(source.slice(source.indexOf('function localNodes('),source.indexOf('function installWebMCP(')),context);
 await context.serveLocalTools({snapshot:()=>({nodes:[{name:'Главная',role:'a',selector:'#home'},{name:'Disabled',role:'button',disabled:true}],text:'История'}),localAction:()=>clicks++});
 assert.equal(replies[0].nodes[0].role,'link');assert.ok(replies[0].nodes[0].ref);
 assert.equal(replies[0].nodes[0].ref,replies[1].nodes[0].ref);assert.equal(replies[0].nodes[1].ref,undefined);
 assert.equal(replies[0].nodes[2].name,'История');assert.equal(clicks,1);assert.equal(replies[4].failed,true);
});
