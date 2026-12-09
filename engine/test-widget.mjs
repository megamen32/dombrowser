import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {waitForAXText} from './test-widget-ax.mjs';
import {chromium} from 'playwright-core';

const endpoint=process.env.DOM_MIRROR_MCP_URL||'http://127.0.0.1:37863/mcp';
const publicURL=new URL(process.env.WIDGET_PUBLIC_URL||'https://example.com/');
const publicText=(process.env.WIDGET_PUBLIC_TEXT??(process.env.WIDGET_PUBLIC_URL?'':'Example Domain')).trim();
if(!publicText)throw Error('Set non-empty WIDGET_PUBLIC_TEXT when overriding WIDGET_PUBLIC_URL');
if(!['http:','https:'].includes(publicURL.protocol)||publicURL.username||publicURL.password)throw Error('WIDGET_PUBLIC_URL must be an ordinary HTTP(S) URL');

const secretFile=process.env.DOM_MIRROR_SECRET_FILE||(process.env.CREDENTIALS_DIRECTORY&&join(process.env.CREDENTIALS_DIRECTORY,'mcp.token'));
if(!secretFile)throw Error('Set DOM_MIRROR_SECRET_FILE for the isolated test server');
const auth=readFileSync(secretFile,'utf8').trim();
const owner=randomBytes(32).toString('hex'),second=randomBytes(32).toString('hex');
let id=0;
async function request(method,params,authorized=true,url=endpoint,signal){
  const res=await fetch(url,{method:'POST',signal,headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',...(authorized?{Authorization:'Bearer '+auth}:{})},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})});
  if(!res.ok)throw Error('MCP HTTP '+res.status);
  const body=await res.json();if(body.error)throw Error(body.error.message);return body.result;
}
const call=(name,args,subject=owner,signal)=>request('tools/call',{name,arguments:args,_meta:{'dombrowser/test-owner':subject}},true,endpoint,signal);
const resource='ui://dom-mirror/browser-v1.html';
const opened=[];
let browser;
try{
  await assert.rejects(request('tools/list',{},false),/401/);
  const list=await request('tools/list',{});
  assert.equal(list.tools.find(t=>t.name==='browser_open')._meta.ui.resourceUri,resource);
  const html=(await request('resources/read',{uri:resource})).contents[0];
  assert.equal(html.mimeType,'text/html;profile=mcp-app');
  const result=await request('tools/call',{name:'browser_open',arguments:{service:'demo'}});assert.ok(!result.isError,JSON.stringify(result.content));
  const sid=result.structuredContent.session_id;opened.push([owner,sid]);
  assert.ok(!(await call('browser_snapshot',{session_id:sid},second)).isError,'client metadata must not change authenticated owner');
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const ctx=await browser.newContext();
  const page=await ctx.newPage();
  const calls=[];let lag=false;const sentEdits=[];const delay=ms=>new Promise(r=>setTimeout(r,ms));
  await page.exposeBinding('forwardTool',async(_,params)=>{
    const edit=lag&&params.name==='browser_action'&&params.arguments.action==='fill';
    if(edit){sentEdits.push(params.arguments.value);await delay(240);}
    const result=await call(params.name,params.arguments);
    if(edit)await delay(240);
    if(params.name==='browser_action')calls.push({action:params.arguments.action,target:params.arguments.target,error:result.isError?result.content[0].text:undefined});return result;
  });
  await page.exposeBinding('initialResult',()=>result);
  await ctx.route('https://widget-test.invalid/**',route=>{
    if(new URL(route.request().url()).pathname==='/widget')return route.fulfill({contentType:'text/html',body:html.text});
    return route.fulfill({contentType:'text/html',body:`<style>html,body{margin:0;overflow:hidden}iframe{width:100vw;height:100vh;border:0;display:block}</style><iframe title="Widget" src="/widget"></iframe><script>
      addEventListener('message',async e=>{
        const m=e.data;if(e.source!==frames[0]||!m||m.jsonrpc!=='2.0')return;
        const send=v=>e.source.postMessage({jsonrpc:'2.0',...v},e.origin);
        if(m.method==='ui/initialize')send({id:m.id,result:{protocolVersion:m.params.protocolVersion,hostInfo:{name:'Widget test',version:'1'},hostCapabilities:{}}});
        else if(m.method==='ui/notifications/initialized')send({method:'ui/notifications/tool-result',params:await initialResult()});
        else if(m.method==='tools/call'){try{send({id:m.id,result:await forwardTool(m.params)})}catch(err){send({id:m.id,error:{code:-32000,message:err.message}})}}
      });</script>`});
  });
  await page.goto('https://widget-test.invalid/');
  const mirror=page.frameLocator('iframe').frameLocator('#surface iframe');

  const viewport=()=>page.evaluate(()=>{
    const d=document.querySelector('iframe').contentDocument, root=d.querySelector('#surface'), f=root.querySelector('iframe');
    return {w:root.clientWidth,h:root.clientHeight,iw:f?.clientWidth,ih:f?.clientHeight};
  });
  const waitFit=()=>page.waitForFunction(()=>{
    const d=document.querySelector('iframe')?.contentDocument,r=d?.querySelector('#surface'),f=r?.querySelector('iframe');
    return f&&Math.abs(r.clientWidth-f.clientWidth)<=1&&Math.abs(r.clientHeight-f.clientHeight)<=1;
  },{},{timeout:15000});
  await waitFit();
  console.log('PASS viewport fits widget:',await viewport());
  await page.setViewportSize({width:760,height:760});
  await waitFit();
  const size=await viewport();
  assert.equal(size.w,760);
  assert.equal(size.iw,size.w);
  assert.equal(size.ih,size.h);
  console.log('PASS viewport resizes with panel:',size);
  const canvasPixels=mirror.locator('[data-dom-mirror-pixel]').first();
  await canvasPixels.waitFor({timeout:18000});
  await canvasPixels.click();
  await mirror.getByText('Canvas clicks: 1',{exact:true}).waitFor({timeout:12000});
  console.log('PASS: interactive canvas image in real widget iframe');
  const field=mirror.getByRole('textbox',{name:'Поиск'});
  await field.focus();lag=true;
  await page.evaluate(()=>{
    const el=document.querySelector('iframe').contentDocument.querySelector('#surface iframe').contentDocument.querySelector('#search');
    window.inputFrames=[];window.trackInput=true;
    const capture=()=>{if(!window.trackInput)return;const value=el.value;if(window.inputFrames.at(-1)!==value)window.inputFrames.push(value);requestAnimationFrame(capture);};
    capture();
  });
  let expected='';
  for(const ch of 'привет'){
    await page.keyboard.insertText(ch);expected+=ch;
    assert.equal(await field.inputValue(),expected,'Local typing must be immediate');
    await delay(105);
  }
  // No wait for the last network receipt: submit must flush pending edits.
  await mirror.getByRole('button',{name:'Выполнить'}).click();
  await mirror.getByText('Результат: привет · quick · нет',{exact:true}).waitFor({timeout:16000});
  await delay(850);
  const frames=await page.evaluate(()=>{window.trackInput=false;return window.inputFrames;});
  let last=0;for(const v of frames){assert.ok('привет'.startsWith(v)&&v.length>=last,'Visible rollback: '+JSON.stringify(frames));last=v.length;}
  assert.equal(frames.at(-1),'привет');
  assert.ok(sentEdits.length<6&&sentEdits.length>=2,'Expected overlapping, coalesced RPCs: '+JSON.stringify(sentEdits));
  console.log('PASS: delayed input, monotonic Cyrillic typing, coalesced fills '+sentEdits.length+'/6, submit barrier');
  // Native root scrolling and nested scroll containers both propagate to the remote page.
  const scrollView=()=>page.evaluate(()=>{
    const d=document.querySelector('iframe').contentDocument.querySelector('#surface iframe').contentDocument;
    return {root:d.defaultView.scrollY,nested:d.querySelector('#scroll-test').scrollTop};
  });
  await mirror.locator('#scroll-test').scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const before=await scrollView();
  await mirror.locator('#scroll-test').hover();
  await page.mouse.wheel(0,360);
  await page.waitForFunction(()=>{
    const d=document.querySelector('iframe')?.contentDocument.querySelector('#surface iframe')?.contentDocument;
    return d?.querySelector('#scroll-test')?.scrollTop>=200;
  },{},{timeout:1800});
  await page.waitForTimeout(900);
  const after=await scrollView();
  assert.ok(after.nested>=200,JSON.stringify({before,after}));
  const snap=await call('browser_snapshot',{session_id:sid});
  assert.ok(snap.structuredContent.nodes.some(n=>n.name==='Позиция: '+Math.round(after.nested)),JSON.stringify(snap.structuredContent.nodes));
  // Dragging the real local scrollbar and keyboard scroll use the same DOM path.
  await mirror.locator('#scroll-test').evaluate(el=>{el.scrollTop=620;});
  await page.waitForTimeout(900);
  const nested=await scrollView();
  assert.ok(nested.nested>=600);
  const s2=await call('browser_snapshot',{session_id:sid});
  assert.ok(s2.structuredContent.nodes.some(n=>n.name==='Позиция: '+Math.round(nested.nested)));
  await mirror.locator('h1').hover({position:{x:4,y:4}});
  await page.mouse.wheel(0,520);
  await page.waitForTimeout(900);
  const rootScroll=await scrollView();
  assert.ok(rootScroll.root>50,JSON.stringify(rootScroll));
  console.log('PASS: native nested and page scrolling, synchronized with Chromium',rootScroll);

  lag=false;
  await field.fill('same tab');
  await mirror.getByRole('button',{name:'Выполнить'}).click();
  try{await mirror.getByText('Результат: same tab · quick · нет',{exact:true}).waitFor({timeout:10000});}catch(e){const trace=(await call('browser_snapshot',{session_id:sid})).structuredContent;console.log('Widget actions',calls,'form',trace.nodes.filter(n=>['textbox','status'].includes(n.role)), 'screen',await mirror.locator('#result').innerText());throw e;}
  const ax=(await call('browser_snapshot',{session_id:sid})).structuredContent;
  assert.ok(ax.nodes.some(n=>n.role==='textbox'&&n.value==='same tab'));
  const input=ax.nodes.find(n=>n.role==='textbox'&&n.name==='Поиск').ref;
  assert.ok(!(await call('browser_action',{session_id:sid,action:'fill',target:input,value:'model input'})).isError);
  await page.waitForFunction(()=>document.querySelector('iframe').contentDocument.querySelector('#surface iframe').contentDocument.querySelector('input[type="text"]')?.value==='model input',null,{timeout:8000});
  const real=await call('browser_open',{service:'public',url:publicURL.href},second);
  assert.ok(!real.isError,JSON.stringify(real.content));opened.push([second,real.structuredContent.session_id]);
  const publicPage=real.structuredContent;
  assert.equal(publicPage.service,'public');
  assert.equal(publicPage.public,true);
  assert.ok(['http:','https:'].includes(new URL(publicPage.url).protocol),'Public page must finish at an HTTP(S) URL');
  assert.ok(Array.isArray(publicPage.nodes),'Public page must return the original AX nodes array');
  await waitForAXText(publicPage,publicText,(args,signal)=>call('browser_snapshot',{session_id:publicPage.session_id,...args},second,signal));
  const bySite=(site,name,args)=>request('tools/call',{name,arguments:args,_meta:{'dombrowser/test-owner':owner}},true,new URL('/sites/'+site+'/mcp',endpoint));
  const catalog=JSON.parse((await request('resources/read',{uri:'dom-mirror://sites'})).contents[0].text);
  for(const alias of ['demo','example'])assert.ok(catalog.sites.some(s=>s.alias===alias));
  const scoped=await bySite('demo','browser_open',{});assert.equal(scoped.structuredContent.service,'demo');
  opened.push([owner,scoped.structuredContent.session_id]);
  assert.ok((await bySite('demo','browser_open',{service:'example'})).isError);
  assert.ok((await bySite('demo','browser_open',{url:'https://example.com/'})).isError);
  assert.ok((await bySite('example','browser_snapshot',{session_id:sid})).isError);
  assert.ok((await bySite('example','browser_action',{session_id:sid,action:'close'})).isError);
  assert.ok(!(await bySite('demo','browser_snapshot',{session_id:sid})).isError);
  console.log('PASS: authenticated MCP Apps resource, two-way interactive HTML and AX, server-owned identity, real public page '+publicURL.href+', site-scoped MCPs');
}finally{
  if(browser)await browser.close();
  for(const [subject,sid] of opened)await call('browser_action',{session_id:sid,action:'close'},subject).catch(()=>{});
}
