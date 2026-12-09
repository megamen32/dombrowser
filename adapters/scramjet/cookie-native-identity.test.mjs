import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {cookiesFromStorageState,cookiesToStorageState} from './cookie-bridge.mjs';

test('native host-only and Domain cookies coexist and transfer without identity collapse',{timeout:15000},async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  try {
    const context=await browser.newContext();
    const common={name:'same',path:'/',secure:true,httpOnly:false,sameSite:'None',expires:-1};
    await context.addCookies([{...common,domain:'identity.cookie.test',value:'host'},{...common,domain:'.identity.cookie.test',value:'domain'}]);
    const native=await context.cookies('https://identity.cookie.test/');
    assert.equal(native.length,2,'native Chromium must first prove the identity distinction');
    assert.deepEqual(native.map(c=>[c.domain,c.value]).sort(),[['.identity.cookie.test','domain'],['identity.cookie.test','host']]);
    const transferred=cookiesToStorageState(cookiesFromStorageState(native));
    assert.deepEqual(transferred,native);
    const restored=await browser.newContext();
    await restored.addCookies(transferred);
    assert.deepEqual((await restored.cookies('https://identity.cookie.test/')).map(c=>[c.domain,c.value]).sort(),[['.identity.cookie.test','domain'],['identity.cookie.test','host']]);
    assert.deepEqual((await restored.cookies('https://sub.identity.cookie.test/')).map(c=>c.value),['domain']);
  } finally {await browser.close()}
});
