import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {buildClientViewer,buildLiveViewer} from '../../engine/viewer-bundle.mjs';

test('shared mode picker has one button, accessible choices and acknowledged state',{timeout:25000},async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
 try{
  const page=await browser.newPage({viewport:{width:920,height:650}});
  // Exercise the exact generated UI without starting the actual executors.
  for(const html of [buildClientViewer(),buildLiveViewer(true)]){
   const fixture=html.replace(/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/g,tag=>tag.includes("toggle.id='mode-toggle'")?tag:'');
   await page.setContent(fixture);
   const toggle=page.locator('#mode-toggle'),menu=page.locator('#mode-menu');
   await page.evaluate(()=>{const items=[...document.querySelectorAll('#mode-menu button')];for(const el of items){el.disabled=false;el.setAttribute('aria-busy','false');el.setAttribute('aria-pressed',String(el.dataset.mode==='scramjet'));el.onclick=()=>{for(const b of items)b.setAttribute('aria-pressed',String(b===el))}}});
   await toggle.waitFor();assert.equal(await toggle.getAttribute('data-mode'),'scramjet');
   assert.equal(await menu.isVisible(),false);
   assert.equal(await page.locator('#nav button[data-mode]:visible').count(),1);
   await toggle.click();
   assert.equal(await menu.isVisible(),true);
   assert.equal(await menu.getByRole('menuitemradio').count(),3);
   assert.equal(await menu.locator('[aria-checked=true]').count(),1);
   assert.equal(await menu.locator('#mode-scramjet').getAttribute('aria-checked'),'true');
   await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
   await page.waitForFunction(()=>document.querySelector('#mode-toggle').dataset.mode==='dom');
   assert.equal(await menu.isVisible(),false);
   await toggle.click();await page.keyboard.press('Escape');
   assert.equal(await menu.isVisible(),false);
   await toggle.click();await page.locator('#address').click();
   assert.equal(await menu.isVisible(),false);
   await page.evaluate(()=>document.querySelector('#display').setAttribute('aria-busy','true'));
   await page.waitForFunction(()=>document.querySelector('#mode-toggle').disabled);
   assert.equal(await toggle.getAttribute('aria-busy'),'true');
   assert.equal(await toggle.getAttribute('data-mode'),'dom');
   await page.evaluate(()=>{document.querySelector('#display').setAttribute('aria-busy','false');document.querySelector('#display').disabled=true});
   await toggle.click();assert.equal(await menu.locator('#display').isDisabled(),true);
   await page.keyboard.press('Escape');
   await page.setViewportSize({width:360,height:640});
   await toggle.click();
   const rect=await menu.boundingBox();
   assert.ok(rect.x>=0&&rect.x+rect.width<=360&&rect.y>=0,'mobile popover must fit the viewport');
   await page.keyboard.press('Escape');
   await page.setViewportSize({width:920,height:650});
  }
 }finally{await browser.close()}
});
