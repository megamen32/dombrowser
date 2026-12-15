import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {writeAirlockViewer} from '../adapters/airlock/viewer-src/viewer-bundle.mjs';

test('Airlock keeps bottom controls clickable and restores hidden chrome',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'air-chrome-'));
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',chromiumSandbox:true});
 try{
  const {js,style}=writeAirlockViewer(dir);
  const p=await browser.newPage({viewport:{width:375,height:660}});
  await p.route('https://viewer.test/**',r=>{
   const path=new URL(r.request().url()).pathname;
   const file=path==='/'?'index.html':[js,style].find(name=>path==='/static/'+name);
   return file?r.fulfill({path:join(dir,file)}):r.fulfill({body:''});
  });
  await p.goto('https://viewer.test/');
  assert.equal(await p.locator('#mode-toggle').count(),1);
  const box=id=>p.locator('#'+id).boundingBox();
  assert.ok((await box('surface')).height<=(await box('nav')).y);
  await p.locator('#surface').evaluate(el=>el.innerHTML='<button style="position:absolute;bottom:0;left:45%" onclick="this.textContent=1">Voice</button>');
  await p.getByText('Voice').click({timeout:2000});
  await p.click('#mode-toggle');
  for(const [position,top] of [['bottom',false],['top',true]]){
   await p.click('#position-'+position,{timeout:2000});
   assert.equal((await box('surface')).height,660);
   assert.equal((await box('nav')).y<100,top);
   await p.click('#mode-toggle');
  }
  await p.click('#chrome-hide');assert.equal(await box('nav'),null);
  await p.click('#chrome-restore');await p.reload();assert.ok((await box('nav')).y<100);
 }finally{await browser.close();rmSync(dir,{recursive:true,force:true})}
});
