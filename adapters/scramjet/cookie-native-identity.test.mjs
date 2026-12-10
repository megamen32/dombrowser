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


test('native Chromium rejects ordinary Secure injection and insecure overlay on a public HTTP origin',{timeout:30000},async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  try {
    const source='cookie-source.example.test',secure='https://'+source+'/path/page',insecure='http://'+source+'/path/page';
    const cases=[
      {label:'insecure Secure injection',seed:null,attempt:'guard=changed; Secure; Path=/',expected:[]},
      {label:'exact overwrite',seed:'guard=kept; Secure; Path=/path',attempt:'guard=changed; Path=/path',expected:[['cookie-source.example.test','/path','kept',true]]},
      {label:'exact deletion',seed:'guard=kept; Secure; Path=/path',attempt:'guard=deleted; Max-Age=0; Path=/path',expected:[['cookie-source.example.test','/path','kept',true]]},
      {label:'Domain shadow of host-only',seed:'guard=kept; Secure; Path=/path',attempt:'guard=changed; Domain=cookie-source.example.test; Path=/path',expected:[['cookie-source.example.test','/path','kept',true]]},
      {label:'host-only shadow of Domain',seed:'guard=kept; Secure; Domain=example.test; Path=/path',attempt:'guard=changed; Path=/path',expected:[['.example.test','/path','kept',true]]},
      {label:'narrower shadow path',seed:'guard=kept; Secure; Path=/path',attempt:'guard=changed; Path=/path/child',expected:[['cookie-source.example.test','/path','kept',true]]},
      {label:'broader non-shadowing path',seed:'guard=kept; Secure; Path=/path',attempt:'guard=broader; Path=/',expected:[['cookie-source.example.test','/','broader',false],['cookie-source.example.test','/path','kept',true]]}
    ];
    for(const fromJs of [false,true])for(const entry of cases){
      const context=await browser.newContext(),page=await context.newPage();let header='';
      await page.route('**/*',route=>route.fulfill({contentType:'text/html',headers:header?{'Set-Cookie':header}:{},body:'<!doctype html><title>Secure cookie source fixture</title>'}));
      if(entry.seed){
        header=entry.seed;await page.goto(secure);
        assert.equal((await context.cookies()).find(c=>c.name==='guard')?.secure,true,'native HTTPS control was stored');
      }
      header=fromJs?'':entry.attempt;await page.goto(insecure);
      if(fromJs)await page.evaluate(value=>{document.cookie=value},entry.attempt);
      const actual=(await context.cookies()).filter(c=>c.name==='guard').map(c=>[c.domain,c.path,c.value,c.secure]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const expected=[...entry.expected].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      assert.deepEqual(actual,expected,entry.label+(fromJs?' via document.cookie':' via response'));
      await context.close();
    }
    console.log('NATIVE_COOKIE_SOURCE_POLICY',JSON.stringify({cases:cases.length,channels:['response','document.cookie'],upstreamRequests:0}));
  } finally {await browser.close()}
});

test('native Chromium expiry doubles and Max-Age cookies survive exact canonical transfer',{timeout:15000},async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  try {
    const context=await browser.newContext(), page=await context.newPage();
    await context.addCookies([{name:'fixed-precision',value:'synthetic',domain:'precision.cookie.test',path:'/',expires:Math.floor(Date.now()/1000)+3600.000005,httpOnly:true,secure:true,sameSite:'None'}]);
    await page.route('**/*',route=>route.fulfill({contentType:'text/html',headers:{'Set-Cookie':'native-maxage=synthetic; Secure; HttpOnly; SameSite=None; Path=/; Max-Age=3600'},body:'<!doctype html><title>Native expiry fixture</title>'}));
    await page.goto('https://precision.cookie.test/');
    const native=await context.cookies();
    assert.equal(native.length,2);
    const transferred=cookiesToStorageState(JSON.parse(JSON.stringify(cookiesFromStorageState(native))));
    assert.deepEqual(transferred,native,'native canonical values remain exact through persisted milliseconds');
    const restored=await browser.newContext();
    await restored.addCookies(transferred);
    const sort=cookies=>cookies.sort((a,b)=>a.name.localeCompare(b.name));
    assert.deepEqual(sort(await restored.cookies()),sort(native),'second native context reads identical cookie state');
    console.log('NATIVE_EXPIRY_TRANSFER',JSON.stringify({cookies:native.length,maxAgeFractional:native.find(c=>c.name==='native-maxage').expires%1!==0,exact:true,upstreamRequests:0}));
  } finally {await browser.close()}
});
