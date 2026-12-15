import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {buildLiveViewer} from './viewer-bundle.mjs';

test('console records one click, its rejection and a subsequent dialog without copying page data',async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',chromiumSandbox:true});
 try{
  const p=await browser.newPage();p.setDefaultTimeout(3500);
  const html=process.env.VIEWER_HTML?await (await fetch(process.env.VIEWER_HTML)).text():buildLiveViewer(true);
  await p.route('https://viewer.test/',r=>r.fulfill({contentType:'text/html',body:html.replace(/<script>globalThis.DOMBrowserBootstrap=[\s\S]*?<\/script>/,`<script>
   window.commands=[];
   const tab={session_id:'qa',active_tab:'one',tabs:[{id:'one',title:'Call'}],url:'https://example.org/',generation:1,allowedModes:['dom','pixels']};
   const batch=fields=>window.emit({method:'dom-browser/batch',params:{...tab,events:[],...fields}});
   window.DOMBrowserTransport={subscribe(fn){window.emit=data=>fn({jsonrpc:'2.0',...data})},start(){
    emit({method:'ui/notifications/tool-result',params:{structuredContent:tab}});
    const el=(id,tagName,childNodes=[],attributes={})=>({id,type:2,tagName,attributes,childNodes});
    const icon={...el(6,'svg',[],{width:32,height:32}),isSVG:true};
    const node={type:0,id:1,childNodes:[el(2,'html',[el(3,'head'),el(4,'body',[el(5,'button',[icon],{'aria-label':'Call'})])])]};
    icon.attributes.style='margin-top:90px';
    batch({reset:true,viewport:{width:500,height:400},events:[{type:4,timestamp:Date.now(),data:{href:tab.url,width:500,height:400}},{type:2,timestamp:Date.now()+1,data:{node,initialOffset:{top:0,left:0}}}]});
   },async call(name,a){
    commands.push(a);
    if(a.action==='click')return {isError:true,content:[{text:'native element action failed'}]};
    return {};
   }};
  </script>`)}));
  await p.goto('https://viewer.test/',{waitUntil:'domcontentloaded'});
  await p.click('#mode-toggle');await p.click('#settings-debug');
  await p.keyboard.press('Escape');
  await p.frameLocator('#surface iframe').locator('svg').click();
  const frame=p.frameLocator('#surface iframe');
  await frame.locator('body').evaluate(el=>el.insertAdjacentHTML('beforeend',`<style>@keyframes enter {from{transform:translateY(100%)}to{transform:none}}</style>
   <div role="dialog" style="position:fixed;bottom:0;animation:enter .1s both">private-name</div>`));
  await frame.getByRole('dialog').click({trial:true});
  await p.click('#mode-toggle');await p.click('#open-console');
  await p.context().grantPermissions(['clipboard-read','clipboard-write']);
  await p.click('#copy-console');
  const log=await p.evaluate(()=>navigator.clipboard.readText());
  assert.match(log,/pointer button mapped/);assert.match(log,/click.*native element action failed/);assert.match(log,/dialog opened/);assert.doesNotMatch(log,/private-name|example.org/);
  await p.click('#clear-console');assert.equal(await p.locator('#dev-console textarea').inputValue(),'');
  await p.click('#close-console');await p.click('#mode-toggle');await p.click('#settings-debug');
  assert.ok(await p.isHidden('#open-console'));
  assert.equal(await p.evaluate(()=>commands.filter(a=>a.action==='click').length),1);
 }finally{await browser.close()}
});
