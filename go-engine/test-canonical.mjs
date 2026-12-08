// Regression test of the existing generated viewer, not a second UI.
import {chromium} from '../engine/node_modules/playwright-core/index.mjs';
const base=process.env.STAGE_URL||'http://127.0.0.1:18479';
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
const page=await browser.newPage({viewport:{width:1250,height:950}});
const errors=[],sockets=[],requests=[];
page.on('pageerror',e=>errors.push(String(e.message).slice(0,200)));
page.on('websocket',s=>sockets.push(new URL(s.url()).pathname));
page.on('response',r=>{if(new URL(r.url()).pathname.startsWith('/p/'))requests.push({status:r.status(),mime:r.headers()['content-type']||''})});
try{
 await page.goto(base+'/?demo=1',{timeout:30000});
 await page.waitForURL(/\/view(?:#.*)?$/,{timeout:30000});
 await page.waitForFunction(()=>document.querySelector('#surface iframe')?.contentDocument?.querySelector('#search'),null,{timeout:30000});
 console.log('Original viewer demo DOM PASS');
 const frame=page.frameLocator('#surface iframe').first();
 await frame.locator('#search').fill('canonical go');
 await frame.locator('#run').click();
 await frame.locator('#result').filter({hasText:'canonical go'}).waitFor({timeout:25000});
 console.log('Original viewer native DOM input + mutation PASS');
 // The canvas must be a live regional image over the rrweb DOM, not a
 // full-screen pixel fallback. A click on that region must reach Chromium.
 const canvasOverlay=frame.locator('img[data-dom-mirror-pixel]').first();
 await canvasOverlay.waitFor({state:'visible',timeout:20000});
 await page.waitForFunction(()=>{const d=document.querySelector('#surface iframe')?.contentDocument;return [...(d?.querySelectorAll('img[data-dom-mirror-pixel]')||[])].some(n=>n.complete&&n.naturalWidth>0)},null,{timeout:20000});
 await canvasOverlay.click();
 await frame.locator('#canvas-out').filter({hasText:'Canvas clicks: 1'}).waitFor({timeout:20000});
 console.log('Canvas regional JPEG + click, DOM preserved PASS');

 if(process.env.PUBLIC_WEB_TEST==='1'){
  await page.goto(base+'/?url='+encodeURIComponent('https://www.iana.org/domains/reserved'),{timeout:30000});
  await page.waitForURL(/\/view(?:#.*)?$/,{timeout:30000});
  await page.waitForFunction(()=>{const d=document.querySelector('#surface iframe')?.contentDocument;return d?.body?.innerText?.includes('Example Domains')||d?.body?.innerText?.includes('IANA-managed Reserved Domains')||d?.body?.innerText?.includes('Reserved Domains')},null,{timeout:45000});
  console.log('Public site DOM replay PASS',await page.evaluate(()=>document.querySelector('#surface iframe')?.contentDocument?.title||''));
  await page.waitForFunction(()=>{const d=document.querySelector('#surface iframe')?.contentDocument;return [...(d?.styleSheets||[])].some(s=>s.cssRules?.length>0)},null,{timeout:15000});
  console.log('Public replay stylesheet PASS');
  const until=Date.now()+15000;
  while(!requests.some(r=>r.status===200)&&Date.now()<until)await new Promise(r=>setTimeout(r,100));
  console.log('Asset proxy responses',JSON.stringify(requests.slice(0,15)));
  if(!requests.some(r=>r.status===200))throw Error('No successful proxied assets');
 }
 if(!sockets.includes('/view-api/ws'))throw Error('canonical websocket not used');
 if(errors.length)throw Error('viewer script errors: '+JSON.stringify(errors.slice(0,5)));
 console.log('Canonical WebSocket PASS');
}catch(e){
 console.log('FAIL:',String(e));
 console.log('State',await page.locator('#state').textContent({timeout:1000}).catch(()=>''),'Error',await page.locator('#error').textContent({timeout:1000}).catch(()=>''),'Body',await page.locator('body').innerText({timeout:1000}).catch(()=>''));
 console.log('Frames',await Promise.all(page.frames().slice(0,5).map(f=>f.locator('body').innerText({timeout:1000}).then(s=>s.slice(0,220)).catch(()=>''))));
 console.log('Asset proxy responses',JSON.stringify(requests.slice(0,15)));
 console.log('Errors',JSON.stringify(errors.slice(0,5)));
 process.exitCode=1;
}finally{
 await page.request.post(base+'/api/action',{headers:{'X-DOMBrowser-Stage':'1'},data:{kind:'end'}}).catch(()=>{});
 await browser.close()
}
