import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {buildClientViewer,buildLiveViewer} from '../../engine/viewer-bundle.mjs';

test('shared settings, nested modes, edge auto-hide, collapsible draggable chrome and tab visibility',{timeout:45000},async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
 try{
  const page=await browser.newPage({viewport:{width:920,height:650}});
  await page.clock.install();
  for(const html of [buildClientViewer(),buildLiveViewer(true)]){
   const fixture=html.replace(/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/g,tag=>tag.includes("toggle.id='mode-toggle'")?tag:'');
   await page.setContent(fixture);
   const toggle=page.locator('#mode-toggle'),menu=page.locator('#mode-menu'),nav=page.locator('#nav'),bar=page.locator('#tabbar'),restore=page.locator('#chrome-restore');
   await page.evaluate(()=>{
    DOMBrowserChrome.restorePreferences({tabs:true,fade:true,collapsed:false,x:1,y:1});
    document.querySelector('#tabbar').hidden=false;
    const items=[...document.querySelectorAll('#mode-menu button[data-mode]')];
    for(const el of items){el.disabled=false;el.setAttribute('aria-busy','false');el.setAttribute('aria-pressed',String(el.dataset.mode==='scramjet'));el.onclick=()=>{for(const b of items)b.setAttribute('aria-pressed',String(b===el))}}
   });
   await toggle.waitFor();
   assert.equal(await toggle.getAttribute('aria-label'),'Настройки');
   assert.equal(await menu.isVisible(),false);
   assert.equal(await page.locator('#forward').isVisible(),false);
   await page.evaluate(()=>DOMBrowserChrome.setNavigation(true,true,true));
   assert.equal(await page.locator('#back').isVisible(),true);
   assert.equal(await page.locator('#forward').isVisible(),true);
   await page.evaluate(()=>DOMBrowserChrome.setNavigation(true,false,true));
   assert.equal(await page.locator('#forward').isVisible(),false);
   await toggle.click();
   assert.equal(await menu.isVisible(),true);
   assert.equal(await menu.locator('[data-mode]:visible').count(),0);
   assert.equal(await menu.getByRole('group',{name:'Адресная строка'}).getByRole('menuitemradio').count(),3);
   await page.locator('#settings-view-mode').click();
   assert.equal(await menu.getByRole('menuitemradio').count(),3);
   assert.equal(await menu.locator('#mode-scramjet').getAttribute('aria-checked'),'true');
   await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
   await page.waitForFunction(()=>document.querySelector('#mode-toggle').dataset.mode==='dom');
   assert.equal(await menu.isVisible(),false);
   await toggle.click();await page.locator('#settings-view-mode').click();
   await page.keyboard.press('Escape');
   assert.equal(await page.locator('#settings-view-mode').isVisible(),true);
   await page.keyboard.press('Escape');
   assert.equal(await menu.isVisible(),false);
   await toggle.click();await page.locator('#address').click();
   assert.equal(await menu.isVisible(),false);
   await page.evaluate(()=>document.activeElement.blur());
   // Timer follows UI activity, not remote page mutations.
   await page.mouse.move(80,80);await page.clock.fastForward(10300);
   assert.equal(await page.locator('body').getAttribute('data-chrome-idle'),'');
   assert.equal(await nav.isVisible(),false);
   assert.equal(await page.locator('.foot').isVisible(),false);
   assert.equal((await page.locator('#surface').boundingBox()).height,650);
   await page.mouse.move(460,648);
   await page.waitForFunction(()=>!document.body.hasAttribute('data-chrome-idle'));
   await toggle.click();await page.locator('#settings-tabs').click();
   assert.equal(await bar.isVisible(),false);
   await page.locator('#settings-tabs').click();
   assert.equal(await bar.isVisible(),true);
   await page.keyboard.press('Escape');
   await page.locator('#tabs-hide').press('Enter');
   assert.equal(await bar.isVisible(),false);
   await toggle.click();await page.locator('#chrome-hide').click();
   assert.equal(await nav.isVisible(),false);assert.equal(await restore.isVisible(),true);
   const start=await restore.boundingBox();
   assert.ok(start.x+start.width>890&&start.y+start.height>620);
   await page.mouse.move(start.x+20,start.y+20);await page.mouse.down();
   await page.mouse.move(175,220,{steps:5});await page.mouse.up();
   assert.equal(await restore.isVisible(),true);
   const moved=await restore.boundingBox();assert.ok(moved.x<200&&moved.y<250,JSON.stringify({start,moved,prefs:await page.evaluate(()=>DOMBrowserChrome.preferences())}));
   await restore.click();assert.equal(await nav.isVisible(),true);assert.equal(await bar.isVisible(),false);
   await toggle.click();await page.locator('#settings-tabs').click();await page.locator('#settings-auto-fade').click();
   await page.keyboard.press('Escape');
   await page.evaluate(()=>document.activeElement.blur());await page.clock.fastForward(11000);
   assert.equal(await page.locator('body').getAttribute('data-chrome-idle'),null);
   await page.evaluate(()=>document.querySelector('#display').setAttribute('aria-busy','true'));
   await page.waitForFunction(()=>document.querySelector('#settings-view-mode').disabled);
   await toggle.click();assert.ok(await page.locator('#settings-tabs').isEnabled());
   await page.keyboard.press('Escape');
   assert.equal(await toggle.getAttribute('aria-busy'),'true');
   assert.equal(await toggle.getAttribute('data-mode'),'dom');
   await page.evaluate(()=>{document.querySelector('#display').setAttribute('aria-busy','false');document.querySelector('#display').disabled=true});
   await page.setViewportSize({width:360,height:640});
   await toggle.click();await page.locator('#settings-view-mode').click();
   assert.equal(await menu.locator('#display').isDisabled(),true);
   const rect=await menu.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=360&&rect.y>=0,'mobile menu must fit');
   await page.keyboard.press('Escape');await page.keyboard.press('Escape');
   await page.setViewportSize({width:920,height:650});
  }
 }finally{await browser.close()}
});
