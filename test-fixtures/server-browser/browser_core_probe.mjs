import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const require=createRequire(new URL('../../engine/package.json',import.meta.url));
const {chromium}=require('playwright-core');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StreamableHTTPClientTransport}=require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const {DOMBROWSER_TEST_BINARY:bin,DOMBROWSER_TEST_ASSETS:assets,DOMBROWSER_CONTEXT_EXTENSION:ext,CHROME_BIN:chrome}=process.env;
assert.ok(bin&&assets&&ext&&chrome);
const dir=await mkdtemp(join(tmpdir(),'core-'));
const auth=randomBytes(32).toString('hex');
await writeFile(join(dir,'token'),auth,{mode:0o600});
const listener=createServer().listen(0,'127.0.0.1');await once(listener,'listening');
const addr='127.0.0.1:'+listener.address().port,base='http://'+addr;
await new Promise(r=>listener.close(r));
const proc=spawn(bin,['-listen',addr,'-preview','-chrome',chrome,'-fixture','engine/fixture.html','-next','engine/next.html',
 '-rrweb','engine/node_modules/rrweb/dist/rrweb.umd.min.cjs','-canonical-assets',assets,'-public-base',base,'-mcp-token-file',join(dir,'token')],
 {env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:dir,DOMBROWSER_CONTEXT_EXTENSION:ext},stdio:['ignore','ignore','pipe']});
let err='';proc.stderr.on('data',data=>{err=(err+data).slice(-2000)});
const exit=once(proc,'exit');
const cli=new Client({name:'browser-core-probe',version:'1'});
let browser;
async function call(name,args){
 const r=await cli.callTool({name,arguments:args});
 if(r.isError)throw Error(name+': '+r.content[0].text.slice(0,120));
 return r.structuredContent;
}
try{
 for(let i=0;i<100;i++){
  if(proc.exitCode!==null)throw Error(err);
  if(await fetch(base+'/healthz').then(r=>r.ok,()=>false))break;
  await delay(50);
 }
 await cli.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+auth}}}));
 const {session_id,viewer_url,driver}=await call('browser_open',{});assert.equal(driver,'BezBrowser');
 browser=await chromium.launch({executablePath:chrome,chromiumSandbox:true,args:['--enable-features=WebMCPTesting']});
 const page=await browser.newPage({reducedMotion:'reduce'});page.setDefaultTimeout(12000);
 page.on('pageerror',e=>console.error(e.message.slice(0,130)));
 await page.goto(viewer_url);
 const field=page.frameLocator('#surface iframe').first().locator('#search');await field.waitFor();
 const web=(name,args={})=>page.evaluate(async({name,args})=>{
   const c=document.modelContext,tool=(await c.getTools()).find(t=>t.name===name);
   const raw=await c.executeTool(tool,JSON.stringify(args));return typeof raw==='string'?JSON.parse(raw):raw;
 },{name,args});
 const snap=await web('browser_snapshot');assert.ok(snap.nodes?.some(n=>n.selector==='#search'),snap.error);
 const fill=await web('browser_type',{selector:'#search',text:'WebMCP',clear:true});assert.equal(fill.status,'verified',fill.error);
 await page.waitForFunction(()=>document.querySelector('#surface iframe')?.contentDocument?.querySelector('#search')?.value==='WebMCP');
 const command={session_id,find:'Поиск',text:'BezBrowser',operation_id:'fill-once'};
 assert.equal((await call('browser_type',command)).status,'verified');
 await page.waitForFunction(()=>document.querySelector('#surface iframe')?.contentDocument?.querySelector('#search')?.value==='BezBrowser');
 await page.waitForFunction(()=>document[Symbol.for('bezbrowser.actionCursor')]?.x>0);
 const box=await field.boundingBox();
 const [x,y]=await page.evaluate(()=>{const s=document[Symbol.for('bezbrowser.actionCursor')];return [s.x,s.y]});
 assert.ok(x>=box.x&&x<=box.x+box.width&&y>=box.y&&y<=box.y+box.height,JSON.stringify({box,x,y}));
 console.log('PASS WebMCP and Go MCP fill the same field, DOM arrow inside field');
 for(let n=0;n<6;n++){
  const screen=n%2===0;
  await page.locator('#mode-toggle').click();await page.locator('#settings-view-mode').click();
  await page.locator(screen?'#display':'#mode-dom').click();
  if(screen){
   await page.waitForFunction(()=>document.querySelector('#surface > [data-dom-mirror-pixel]')?.naturalWidth>100);
   assert.equal(await page.locator('[data-bezbrowser-cursor]').count(),0);
   if(n===0){
    const ref=await call('browser_eval',{session_id,expression:`(()=>{const e=document.querySelector('#search').getBoundingClientRect();return [e.x+e.width/2,e.y+e.height/2,document.querySelectorAll('[data-bezbrowser-cursor]').length]})()`});
    assert.equal(ref.value[2],1);
    await page.waitForFunction(([x,y])=>{
     const img=document.querySelector('#surface > [data-dom-mirror-pixel]');
     const canvas=document.createElement('canvas'),c=canvas.getContext('2d');
     c.drawImage(img,x,y,18,24,0,0,18,24);
     const data=c.getImageData(0,0,18,24).data;
     let dark=0;for(let i=0;i<data.length;i+=4)if(data[i]<60&&data[i+1]<60&&data[i+2]<60)dark++;
     return dark>65;
    },ref.value);
   }
  }else{
   await field.waitFor();await page.waitForFunction(()=>document[Symbol.for('bezbrowser.actionCursor')]?.x>0);
   assert.equal(await page.locator('[data-bezbrowser-cursor]').count(),1);assert.equal(await field.inputValue(),'BezBrowser');
  }
 }
 await page.reload();await field.waitFor();assert.equal(await field.inputValue(),'BezBrowser');
 console.log('PASS six DOM/Screen switches, native arrow in JPEG, one projection, reconnect retained form');
 await call('browser_eval',{session_id,expression:`(()=>{for(let i=0;i<510;i++){const b=document.createElement('button');b.textContent='Late '+i;document.body.append(b)}return true})()`});
 const late=await call('browser_snapshot',{session_id,query:'Late 509'});
 assert.equal(late.nodes.length,1,'controls beyond first observation page');
 await assert.rejects(call('browser_type',{...command,text:'another command'}),/operation_id/);
 assert.equal((await call('browser_type',command)).status,'verified');
 assert.equal((await call('browser_key',{session_id,find:'Поиск',key:'End'})).status,'applied');
 assert.equal((await call('browser_scroll',{session_id,ref:late.nodes[0].ref})).status,'applied');
 assert.equal((await call('browser_eval',{session_id,expression:'window.scrollY>0'})).value,true);
 const added=await call('browser_tabs',{session_id,action:'new'});
 assert.equal(added.tabs.length,2);
 await call('browser_navigate',{session_id,go:'reload'});
 await call('browser_tabs',{session_id,action:'close',tab_id:added.active_tab});
 assert.equal((await call('browser_tabs',{session_id})).tabs.length,1);
 console.log('PASS paged controls, receipt conflict, native key, scroll, tabs and navigation');
 await call('browser_tabs',{session_id,action:'close_session'});
}finally{
 await browser?.close();await cli.close();proc.kill('SIGTERM');await exit;await rm(dir,{recursive:true,force:true});
}
