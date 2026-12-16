import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const project=process.cwd();
const engine=process.env.DOM_BROWSER_TEST_ENGINE;
const sdk=process.env.AIRLOCK_WEBUI_DIR;
const {chromium}=await import(pathToFileURL(join(engine,'node_modules/playwright-core/index.mjs')));
const {open,snapshot,act,observeMirror,shutdown}=await import(pathToFileURL(join(engine,'browser.mjs')));
const owner='a'.repeat(64),servers=[],streams=new Set();
let browser,session;
const listen=async handler=>{const s=http.createServer(handler);servers.push(s);await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port;};
const reply=(res,obj)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(obj));};
const result=v=>({structuredContent:v});
const assets=join(project,'panel/web');
try{
 session=await open(owner,{service:'demo'});
 const id=session.session_id;let hostOrigin='';
 const appOrigin=await listen(async(req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  try{
   if(path==='/__air/assets/web-ui-v1.js'){
    const files=await fs.readdir(sdk);
    const scripts=await Promise.all(['ui-feedback.js','ui-actions.js','web-ui.js'].filter(x=>files.includes(x)).map(x=>fs.readFile(join(sdk,x),'utf8')));
    res.writeHead(200,{'Content-Type':'application/javascript'});res.end('(function(trustedParentOrigin){\n'+scripts.join('\n')+'\n})('+JSON.stringify(hostOrigin)+');');return;
   }
   if(path==='/browser/events'){
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});res.flushHeaders();
    const ctl=new AbortController();streams.add(ctl);res.on('close',()=>{ctl.abort();streams.delete(ctl);});
    const send=(event,eventId,value)=>{if(!res.destroyed)res.write((eventId?'id: '+eventId+'\n':'')+'event: '+event+'\ndata: '+JSON.stringify(value)+'\n\n');};
    send('session','',result(session));
    try{await observeMirror(owner,id,undefined,ctl.signal,send);}catch(e){if(!ctl.signal.aborted)send('browser-error','',{message:e.message});}
    if(!res.destroyed)res.end();return;
   }
   if(path==='/browser/rpc'){
    let raw='';for await(const chunk of req)raw+=chunk;
    const q=JSON.parse(raw);
    if(q.kind==='current'||q.kind==='ensure'){reply(res,result(session));return;}
    if(q.name==='browser_action'){reply(res,result(await act(owner,q.arguments)));return;}
    if(q.name==='browser_snapshot'){const s=await snapshot(owner,q.arguments);reply(res,{structuredContent:s.structured,_meta:s.meta});return;}
    throw Error('Unexpected request');
   }
   const name=path==='/'?'index.html':path.startsWith('/static/')?path.slice(8):'';
   if(!name||name.includes('/')){res.writeHead(404).end();return;}
   res.writeHead(200,{'Content-Type':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'text/html'});res.end(await fs.readFile(join(assets,name)));
  }catch(e){if(!res.headersSent)reply(res,{isError:true,content:[{text:e.message}]});else res.end();}
 });
 hostOrigin=await listen((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end('<html><body style="margin:0"><iframe id="app" allow="tools" src="'+appOrigin+'/" style="width:100vw;height:100vh;border:0"></iframe></body></html>');});
 browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true,chromiumSandbox:true,args:['--enable-features=WebMCPTesting']});
 const page=await browser.newPage({viewport:{width:1256,height:850}});
 page.on('pageerror',e=>console.log('pageerror:',e.message.slice(0,200)));
 await page.goto(hostOrigin);
 const app=page.frameLocator('#app'),mirror=app.frameLocator('#surface iframe');
 await mirror.getByRole('textbox',{name:'Поиск'}).waitFor({timeout:20000});
 const ask=async(action,fields={},expected=action==='probe'?'capabilities':action==='inspect'?'context':action==='perform'?'performed':'highlighted')=>page.evaluate(({action,fields,expected,appOrigin})=>new Promise((resolve,reject)=>{
  const frame=document.querySelector('#app');
  const timer=setTimeout(()=>{window.removeEventListener('message',listener);reject(Error('WebUI timeout '+action));},8000);
  function listener(e){
   if(e.source!==frame.contentWindow||e.origin!==appOrigin||e.data?.type!=='airlock:web-ui:v1'||e.data.action!==expected)return;
   if(fields.requestId&&e.data.requestId!==fields.requestId)return;
   clearTimeout(timer);window.removeEventListener('message',listener);resolve(e.data);
  }
  window.addEventListener('message',listener);
  frame.contentWindow.postMessage({type:'airlock:web-ui:v1',action,nonce:'dom-inspection-regression',...fields},appOrigin);
 }),{action,fields,expected,appOrigin});
 const caps=await ask('probe');
 if(!caps.features.includes('ui-context')&&!caps.features.includes('ui-actions')){
  assert.ok(caps.features.includes('location'));
  const frame=page.frames().find(f=>f.url()===appOrigin+'/');
  const invoke=(name,args={})=>frame.evaluate(async({name,args})=>{
   const api=document.modelContext,tool=(await api.getTools()).find(t=>t.name===name);
   if(!tool)throw Error('Missing tool '+name);
   const result=await api.executeTool(tool,JSON.stringify(args));
   return typeof result==='string'?JSON.parse(result):result;
  },{name,args});
  const tabId=(await invoke('browser_tabs')).find(t=>t.active).tabId;
  const snap=await invoke('browser_snapshot',{tabId});
  assert.ok(snap.nodes.some(n=>n.selector==='#search'));
  assert.equal((await invoke('browser_type',{tabId,selector:'#search',text:'DOM Inspector QA',clear:true})).ok,true);
  assert.ok((await snapshot(owner,{session_id:id,view:'ax'})).structured.nodes.some(n=>n.role==='textbox'&&n.value==='DOM Inspector QA'));
  const submit=snap.nodes.find(n=>n.selector==='#run');
  assert.equal((await invoke('browser_click',{tabId,selector:submit.selector})).ok,true);
  await mirror.getByText('Результат: DOM Inspector QA · quick · нет',{exact:true}).waitFor({timeout:12000});
  console.log('PASS Airlock SDK probe and embedded WebMCP snapshot, native typing, click and rendered result');
 }else{
 assert.ok(caps.features.includes('ui-context')&&caps.features.includes('ui-actions'));
 const read=requestId=>ask('inspect',{requestId});
 let view=await read('inspect-1');
 assert.ok(view.visibleText?.includes('Тестовый удалённый браузер'),JSON.stringify(view).slice(0,1400));
 assert.ok(!view.targets.some(t=>t.label==='Адрес сайта'));
 const input=view.targets.find(t=>t.role==='input'&&t.label.includes('Поиск'));
 assert.ok(input?.actions?.includes('type'),JSON.stringify(view.targets));
 assert.equal((await ask('highlight',{ref:input.ref})).found,true);
 let done=await ask('perform',{requestId:'type-1',snapshotId:'inspect-1',ref:input.ref,operation:'type',text:'DOM Inspector QA'});
 assert.equal(done.ok,true,JSON.stringify(done));
 assert.ok((await snapshot(owner,{session_id:id,view:'ax'})).structured.nodes.some(n=>n.role==='textbox'&&n.value==='DOM Inspector QA'));
 view=await read('inspect-2');
 const button=view.targets.find(t=>t.role==='button'&&t.label.includes('Выполнить'));
 assert.ok(button?.actions?.includes('click'),JSON.stringify(view.targets));
 done=await ask('perform',{requestId:'click-1',snapshotId:'inspect-2',ref:button.ref,operation:'click'});
 assert.equal(done.ok,true,JSON.stringify(done));
 await mirror.getByText('Результат: DOM Inspector QA · quick · нет',{exact:true}).waitFor({timeout:12000});
 console.log('PASS standard WebUI probe, site inspection, highlight, native Chromium type/click, rendered result');
 await app.locator('#display').click();
 await app.locator('#surface img[data-dom-mirror-pixel]').first().waitFor({timeout:12000});
 view=await read('inspect-pixels');
 assert.equal(view.hasEmbeddedView,true);assert.equal(view.targets.length,0);
 console.log('PASS pixel fallback reports incomplete embedded view, not toolbar targets');
 }
}finally{
 for(const ctl of streams)ctl.abort();
 if(browser)await browser.close();
 await shutdown();
 for(const s of servers){s.closeAllConnections();await new Promise(r=>s.close(r));}
}
