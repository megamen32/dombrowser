import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium} from 'playwright-core';
import {PNG} from 'pngjs';
import {readFileSync} from 'node:fs';
import {ResourceCache} from './cache.mjs';
import {attachCapture} from './capture.mjs';
import {rewriteMirrorEvents} from './rewrite.mjs';
import {resourceHandler} from './serve.mjs';
import {rrwebBundle} from '../browser.mjs';

async function server(handler){
 const s=http.createServer(handler);
 await new Promise(r=>s.listen(0,'127.0.0.1',r));
 return {url:'http://127.0.0.1:'+s.address().port,close:()=>new Promise(r=>s.close(r))};
}
const png=new PNG({width:20,height:20});
for(let i=0;i<png.data.length;i+=4){png.data[i]=230;png.data[i+1]=60;png.data[i+2]=20;png.data[i+3]=255}
const image=PNG.sync.write(png);
const font=readFileSync(process.env.DOM_MIRROR_TEST_FONT_FILE||'/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');

test('real two-origin browser: blocked CSSOM is replayed with captured CSS, font, image and mutation', {timeout:60000},async()=>{
 let browser,cap;const servers=[];const requests=new Map();
 try{
 const cdn=await server((req,res)=>{
  requests.set(req.url,(requests.get(req.url)||0)+1);
  if(req.url==='/main.css')res.writeHead(200,{'Content-Type':'text/css'}).end('@import url("/theme.css");@font-face{font-family:FixtureFont;src:url("/fixture.ttf")}body{margin:0;background:#f0f3f5;font-family:FixtureFont,sans-serif}.card{width:240px;padding:20px;margin:12px;background:#224466;color:white;display:flex;gap:12px}.bg{width:20px;height:20px;background:url("/pic.png")}');
  else if(req.url==='/theme.css')res.writeHead(200,{'Content-Type':'text/css'}).end('.title{font-size:23px;font-weight:400}');
  else if(req.url==='/fixture.ttf')res.writeHead(200,{'Content-Type':'font/ttf','Access-Control-Allow-Origin':'*'}).end(font);
  else if(req.url==='/pic.png'||req.url==='/next.png')res.writeHead(200,{'Content-Type':'image/png'}).end(image);
  else res.writeHead(404).end();
 });servers.push(cdn);
 const upstream=await server((req,res)=>res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><link rel="stylesheet" href="'+cdn.url+'/main.css"><div class="card"><img id="pic" src="'+cdn.url+'/pic.png" width="20" height="20"><div class="bg"></div><span class="title">Mirror</span></div>'));servers.push(upstream);
 let cache,handler;
 const assets=await server((req,res)=>{if(!handler(req,res,new URL(req.url,'http://127.0.0.1').pathname))res.writeHead(404).end()});servers.push(assets);
 cache=new ResourceCache({origin:assets.url});handler=resourceHandler(cache);
 const viewer=await server((req,res)=>{
  res.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' "+assets.url+"; img-src "+assets.url+" data:; font-src "+assets.url+"; frame-src 'self' blob: data:"}).end('<!doctype html><style>html,body{margin:0}#root iframe{border:0;display:block}</style><div id="root"></div><script>'+rrwebBundle.replace(/<\/script/gi,'<\\/script')+'</script>');
 });servers.push(viewer);
 console.log('fixture servers ready');
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
 console.log('browser launched');
 const ctx=await browser.newContext({viewport:{width:420,height:240},deviceScaleFactor:1});
 const original=await ctx.newPage(),replayed=await ctx.newPage();const events=[];
 cap=attachCapture(original,cache,'fixture:tab');
 await original.exposeBinding('__testRecord',(_,event)=>events.push(event));
 await original.addInitScript({content:rrwebBundle});
 console.log('navigating original');
 await original.goto(upstream.url,{waitUntil:'domcontentloaded',timeout:15000});
 console.log('original DOM ready');
 await original.waitForFunction(()=>document.fonts.status==='loaded',{},{timeout:8000});
 console.log('original font ready');
 await original.waitForFunction(()=>document.querySelector('#pic').naturalWidth===20,{},{timeout:8000});
 await cap.waitIdle(2000);console.log('captured',cap.stats);
 assert.equal(await original.evaluate(()=>{try{document.styleSheets[0].cssRules;return false}catch(e){return e.name==='SecurityError'}}),true);
 await original.evaluate(()=>{window.stopRecord=rrweb.record({emit:e=>__testRecord(e).catch(()=>{}),inlineStylesheet:true,inlineImages:false,recordCanvas:false,recordCrossOriginIframes:false,sampling:{mousemove:false,mouseInteraction:false,scroll:40,input:'all'}});rrweb.record.takeFullSnapshot();});
 await new Promise(r=>setTimeout(r,150));
 const start=events.map(e=>e.type).lastIndexOf(2);
 assert.ok(start>=0);
 const index=new Map(),rewrite=e=>rewriteMirrorEvents(e,{base:upstream.url,resolve:u=>cache.reference('fixture:tab',u),index});
 const init=rewrite([events.find(e=>e.type===4),...events.slice(start)].filter(Boolean));
 console.log('snapshot rewritten',init.length);
 await replayed.goto(viewer.url,{waitUntil:'domcontentloaded',timeout:15000});
 await replayed.evaluate(init=>{
  window.player=new rrweb.Replayer([],{root:document.querySelector('#root'),liveMode:true,useVirtualDom:false,mouseTail:false,showWarning:false});
  player.startLive(Date.now());for(const e of init)player.addEvent(e);
 },init);
 const frame=()=>replayed.frames().find(f=>f!==replayed.mainFrame());
 console.log('replay started');
 await replayed.waitForFunction(()=>{const d=document.querySelector('#root iframe')?.contentDocument;return d?.querySelector('#pic')?.naturalWidth===20&&d.defaultView.getComputedStyle(d.querySelector('.card')).backgroundColor==='rgb(34, 68, 102)'},{},{timeout:10000});
 console.log('replay styles and image loaded');
 await frame().waitForFunction(()=>document.fonts.status==='loaded',{},{timeout:8000});
 const measure=()=>{const el=document.querySelector('.card'),r=el.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,bg:getComputedStyle(el).backgroundColor,font:getComputedStyle(el).fontFamily,title:getComputedStyle(document.querySelector('.title')).fontSize,img:document.querySelector('#pic').naturalWidth,fontLoaded:document.fonts.check('23px FixtureFont')}};
 assert.deepEqual(await frame().evaluate(measure),await original.evaluate(measure));
 const source=PNG.sync.read(await original.screenshot()),mirror=PNG.sync.read(await replayed.locator('#root iframe').screenshot());
 assert.equal(source.width,mirror.width);assert.equal(source.height,mirror.height);
 let different=0;for(let i=0;i<source.data.length;i+=4)if([0,1,2].some(c=>Math.abs(source.data[i+c]-mirror.data[i+c])>20))different++;
 const diff=different/(source.width*source.height);
 assert.ok(diff<0.03,'pixel mismatch '+diff);
 const baseline=Object.fromEntries(requests);
 // The replay cannot fetch directly from the original CDN.
 assert.equal(requests.get('/main.css'),1);assert.equal(requests.get('/theme.css'),1);assert.equal(requests.get('/fixture.ttf'),1);assert.equal(requests.get('/pic.png'),1);
 const offset=events.length;
 await original.evaluate(url=>document.querySelector('#pic').src=url+'/next.png',cdn.url);
 await original.waitForFunction(()=>document.querySelector('#pic').complete);
 await cap.waitIdle(2000);await new Promise(r=>setTimeout(r,100));
 await replayed.evaluate(es=>{for(const e of es)player.addEvent(e)},rewrite(events.slice(offset)));
 const nextAsset=cache.reference('fixture:tab',cdn.url+'/next.png');
 await replayed.waitForFunction(url=>{const img=document.querySelector('#root iframe')?.contentDocument.querySelector('#pic');return img?.src===url&&img.naturalWidth===20},nextAsset,{timeout:8000});
 assert.equal(requests.get('/next.png'),1);
 console.log(JSON.stringify({fixture:'cross-origin',pixelDifference:diff,cache:cache.stats(),upstreamRequests:baseline}));
 }finally{cap?.close();await browser?.close();for(const s of servers.reverse())await s.close()}
});
