import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {buildLiveViewer} from './viewer-bundle.mjs';

test('Home uses the configured app in an iframe and the browser start page standalone',async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',chromiumSandbox:true});
 try{
  const page=await browser.newPage();page.setDefaultTimeout(4000);
  const actions=[];
  const parent='https://yc44-lexisvoice.aifence.bezrabotnyi.com',viewer='https://dombrowser.bezrabotnyi.com/view#fixture&home='+encodeURIComponent('https://app.lexisvoice.ru/dashboard/home');
  await page.route('**/*',route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin===parent)return route.fulfill({contentType:'text/html',body:`<iframe src="${viewer}" referrerpolicy="no-referrer"></iframe>`});
   if(u.pathname==='/view')return route.fulfill({contentType:'text/html',body:buildLiveViewer(true)});
   if(u.pathname==='/view-api/hello')return route.fulfill({status:req.headers().authorization==='View fixture'?200:401,json:{structuredContent:{session_id:'fixture',mode:'control',allowedModes:['dom','pixels'],url:'https://example.org/other'}}});
   if(u.pathname==='/view-api/rpc')actions.push(req.postDataJSON().arguments);
   return route.fulfill({json:{structuredContent:{}}});
  });
  await page.routeWebSocket('**/*',()=>{});
  for(const embedded of [true,false]){
   await page.goto(embedded?parent:viewer);
   const frame=embedded?page.frames()[1]:page.mainFrame();
   await frame.waitForFunction(()=>document.querySelector('#address').value.includes('example.org'));
   assert.ok(await frame.isVisible('#mode-toggle'),'settings survive server-only policy');
   await frame.click('#mode-toggle');
   assert.ok(await frame.isVisible('#settings-auto-fade'));
   assert.ok(await frame.isVisible('#position-below'));
   await frame.click('#settings-view-mode');
   assert.ok(await frame.isHidden('#mode-scramjet'));
   assert.ok(await frame.isVisible('#mode-dom'));
   await frame.click('#settings-back');
   await frame.click('#chrome-hide');
   assert.equal(await frame.isVisible('#nav'),false);
   await frame.click('#chrome-restore');
   const navigation=embedded?page.waitForRequest(r=>r.url().endsWith('/view-api/rpc')&&r.postDataJSON().arguments.action==='navigate'):null;
   await frame.click('#demo');
   await navigation;
   assert.equal(await frame.locator('#browser-home').isVisible(),!embedded);
  }
  assert.deepEqual(actions.filter(a=>a.action==='navigate').map(a=>[a.session_id,a.url]),[['fixture','https://app.lexisvoice.ru/dashboard/home']]);
 }finally{await browser.close()}
});
