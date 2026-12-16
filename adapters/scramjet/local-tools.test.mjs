import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('viewer.js',import.meta.url),'utf8');
const navigation=await readFile(new URL('../../engine/tab-strip.js',import.meta.url),'utf8');
function mountTools(context){
 context.URL=URL;
 context.document={querySelector:()=>({addEventListener(){}}),getElementById:()=>null};
 vm.runInNewContext(navigation+'\nvar tabNavigation=createTabNavigation();\n'+source.slice(source.indexOf('function localNodes('),source.indexOf('function installWebMCP(')),context);
 context.tabNavigation.update([context.active],context.active.id,()=>{});
}
test('Local chat types, toggles real and custom controls and shows the action cursor',{skip:!process.env.CHROME_BIN},async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,chromiumSandbox:true});
 try{
  const page=await browser.newPage({reducedMotion:'reduce'});
  await page.route('https://viewer.test/',route=>route.fulfill({contentType:'text/html',body:'<iframe width="600" height="360"></iframe>'}));
  await page.goto('https://viewer.test/');
  await page.addScriptTag({path:new URL('../../engine/vendor/bezbrowser-webmcp.js',import.meta.url).pathname});
  await page.addScriptTag({content:navigation+'\n'+source.slice(source.indexOf('function localNodes('),source.indexOf('function installWebMCP('))});
  const result=await page.evaluate(async()=>{
   const frame=document.querySelector('iframe'),doc=frame.contentDocument;
   doc.body.innerHTML=`<label>Сценарий<textarea></textarea></label><input type="checkbox" aria-label="Голос"><div role="checkbox" aria-checked="false">Базовый анализ разговора</div><div style="cursor:pointer"><span>Критерий</span></div><input disabled placeholder="Disabled"><input type="password" placeholder="Password">`;
   doc.body.insertAdjacentHTML('beforeend','<button role="checkbox" aria-labelledby="criterion"></button><span id="criterion">Голосовые маркеры</span><label><input hidden type="checkbox">Текст разговора</label>');
   const box=doc.querySelector('[role]');box.onclick=()=>box.setAttribute('aria-checked','true');
   let count=0,inputs=0;doc.querySelector('[style]').onclick=()=>count++;doc.querySelector('textarea').oninput=()=>inputs++;
   const steps=[['browser_snapshot'],['browser_type','Сценарий'],['browser_snapshot'],['browser_click','Голос'],['browser_snapshot'],['browser_click','Базовый анализ разговора'],['browser_snapshot'],['browser_click','Критерий'],['browser_snapshot']];
   let nodes=[],last,marks=0,failed=false;
   Object.assign(window,{phase:'client',returnSourceSessionId:'qa',active:{id:'1',element:frame},committedReturnCoordinator:null,currentURL:()=>({href:'https://example.org/'}),async api(path,{reply}={}){
    if(reply){if(reply.failed)failed=true;else if(reply.nodes)nodes=reply.nodes;else if(document.querySelectorAll('[data-bezbrowser-cursor]').length===1)marks++;return}
    if(!steps.length){window.phase='done';return {json:()=>({})}}
    const [name,label]=steps.shift();last=nodes.find(n=>n.name===label&&n.ref);
    return {json:()=>({id:String(steps.length),name,ref:last?.ref,text:'Продажа Lexis Voice',clear:true})};
   }});
   document.body.insertAdjacentHTML('beforeend','<form id="nav"><input id="address"></form>');
   window.tabNavigation=createTabNavigation();
   tabNavigation.update([active],active.id,()=>{});
   await serveLocalTools(BezBrowserWebMCP);
   if(failed)throw Error('Local dispatch failure: '+JSON.stringify(nodes));
   for(const label of ['Голосовые маркеры','Текст разговора'])if(!nodes.some(n=>n.name===label&&n.ref))throw Error('Missing '+label);
   return [doc.querySelector('textarea').value,inputs,doc.querySelector('input').checked,box.ariaChecked,count,marks,nodes.filter(n=>n.flags?.includes('checked')).length,nodes.some(n=>n.ref&&['Disabled','Password'].includes(n.name))];
  });
  assert.deepEqual(result,['Продажа Lexis Voice',1,true,'true',1,4,2,false]);
 }finally{await browser.close()}
});
test('a live media track keeps Local ownership even after the signalling socket closes',()=>{
 const detect=vm.runInNewContext(`(localSockets,active)=>{${source.slice(source.indexOf('function hasLiveSource('),source.indexOf('async function transfer(mode)'))}return hasLiveSource()}`);
 for(const [size,streams,want] of [[1,[],true],[0,[null,{active:true}],true],[0,[{active:false}],false],[0,[],false]]){
  const media=streams.map(srcObject=>({srcObject}));
  assert.equal(detect({size},{element:{contentDocument:{querySelectorAll:()=>media}}}),want);
 }
});
test('Local MCP can navigate a newly created blank tab before its first document loads',async()=>{
 const replies=[],commands=['browser_tabs','browser_navigate'];
 const context={phase:'client',active:{id:'2',element:{}},tabs:[{},{}],committedReturnCoordinator:null,
  currentURL(){throw Error('blank')},async api(path,{reply}={}){
   if(reply){replies.push(reply);return}
   if(!commands.length){context.phase='done';return {json:()=>({})}}
   return {json:()=>({id:String(commands.length),name:commands.shift(),url:'https://example.org/'})};
  }};
 mountTools(context);
 let destination;
 context.tabNavigation.bind((name,url)=>{if(name==='navigate')destination=url});
 await context.serveLocalTools({});
 assert.equal(replies[0].active_tab,'2');assert.equal(destination,'https://example.org/');assert.equal(replies[1].status,'applied');
});
test('Local MCP uses the active document and refuses a replaced target',async()=>{
 let el={},clicks=0;
 const replies=[],commands=['browser_snapshot','browser_snapshot','browser_click','browser_snapshot','browser_click'];
 const context={crypto,phase:'client',sessionStorage:null,returnSourceSessionId:'qa',committedReturnCoordinator:null,currentURL:()=>({href:'https://example.org/'}),
  active:{id:'1',element:{contentDocument:{body:{}}}},
  async api(path,{reply}={}){
   assert.equal(path,'/local-tool');
   if(reply){replies.push(reply);return}
   if(!commands.length){context.phase='done';return {json:()=>({})}}
   if(commands.length===1)el={};
   return {json:()=>({id:String(commands.length),name:commands.shift(),ref:replies.at(-1)?.nodes?.[0].ref})};
  }};
 mountTools(context);
 const original=el;
 await context.serveLocalTools({snapshot:()=>({text:'История'}),connect:()=>({
  snapshot:()=>({nodes:[{name:'Главная',role:'link',ref:'home',actions:['click']},{name:'Disabled',role:'button',actions:[]}]}),
  execute:({args})=>{if(el!==original||args.ref!=='home')return {status:'stale'};clicks++;return {status:'applied'}}
 })});
 assert.equal(replies[0].nodes[0].role,'link');assert.ok(replies[0].nodes[0].ref);
 assert.equal(replies[0].nodes[0].ref,replies[1].nodes[0].ref);assert.equal(replies[0].nodes[1].ref,undefined);
 assert.equal(replies[0].nodes[2].name,'История');assert.equal(clicks,1);assert.equal(replies[4].failed,true);
});
