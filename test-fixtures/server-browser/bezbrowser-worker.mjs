// Run with BEZBROWSER_ROOT pointing to an installed, independently versioned BezBrowser checkout.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {randomBytes,createHash,X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {cpSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const root=process.env.BEZBROWSER_ROOT;
const url='https://example.org/owned';
if(process.argv[2]==='probe') {
  const {createBrowser}=await import(join(root,'src/browser-sdk.mjs'));
  let id=0;
  const browser=createBrowser({callTool:async(name,args)=>{
    const version='2026-07-28';
    const res=await fetch(process.env.QA_MCP,{method:'POST',signal:AbortSignal.timeout(15000),headers:{
      'x-dombrowser-session':process.env.QA_OWNER,
      authorization:'Bearer '+process.env.QA_BEARER,'content-type':'application/json',accept:'application/json, text/event-stream',
      'mcp-protocol-version':version,'mcp-method':'tools/call','mcp-name':name,'x-bezbrowser-client-id':'dom-worker-qa'},
      body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args,_meta:{
        'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}})});
    const text=await res.text();
    const msg=JSON.parse(text.startsWith('{')?text:text.split('\n').find(l=>l.startsWith('data:')).slice(5));
    assert.ok(!msg.error,name+': '+msg.error?.message);return msg.result;
  }});
  const limit=Date.now()+15000;
  let profile;
  while(!profile && Date.now()<limit){
    const status=await browser.call('browser_status',{});
    assert.ok(status.browsers.length<=1,'unexpected second profile');
    profile=status.browsers[0];if(!profile)await delay(100);
  }
  assert.ok(profile,'isolated extension did not connect');
  const browserId=profile.browserId;
  assert.ok(browserId);
  assert.notEqual(browserId,process.env.QA_PREVIOUS_PROFILE,'profile reused');
  const {tabs}=await browser.call('browser_tabs',{browserId,action:'list'});
  const tab=tabs.find(t=>t.url===url);assert.ok(tab,'Go tab missing from extension');
  const tabId=tab.tabId??tab.id;
  const lease=await browser.call('browser_tab_claim',{browserId,tabId});
  const own={browserId,tabId,leaseId:lease.leaseId??lease.lease?.leaseId};
  const registry=await browser.call('browser_webmcp',{...own,action:'discover'});
  const tool=registry.tools.find(t=>t.name==='proof');assert.ok(tool,'site WebMCP tool missing');
  const result=await browser.call('browser_webmcp',{...own,action:'invoke',generation:registry.generation,toolId:tool.id,arguments:{}});
  assert.equal(result.output.ok,true);
  process.stdout.write(browserId);
} else {
  assert.ok(process.env.BEZBROWSER_CHROME && process.env.REWRITE_BUNDLE,'set BEZBROWSER_CHROME and REWRITE_BUNDLE');
  const {startServer}=await import(join(root,'src/server.mjs'));
  const dir=mkdtempSync(join(tmpdir(),'dom-bez-'));
  const extension=join(dir,'extension');
  const config={host:'127.0.0.1',port:0,stateDir:join(dir,'state'),deviceKey:randomBytes(32).toString('hex'),bearerToken:randomBytes(32).toString('hex')};
  const server=await startServer(config);
  const key=join(dir,'key'),cert=join(dir,'cert');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=example.org','-keyout',key,'-out',cert],{stdio:'ignore'});
  const pin=createHash('sha256').update(new X509Certificate(readFileSync(cert)).publicKey.export({type:'spki',format:'der'})).digest('base64');
  const site=https.createServer({key:readFileSync(key),cert:readFileSync(cert)},(req,res)=>{
    res.writeHead(200,{'content-type':'text/html'}).end(`<title>owned</title><script>document.modelContext.registerTool({name:'proof',description:'QA',inputSchema:{type:'object',properties:{}},execute:async()=>{document.title='from BezBrowser';return {ok:true}}})</script>`);
  });
  const proxy=http.createServer((req,res)=>res.writeHead(403).end());
  proxy.on('connect',(req,socket,head)=>{
    const port=req.url==='example.org:443'?site.address().port:req.url==='127.0.0.1:'+server.address.port?server.address.port:null;
    if(!port)return socket.destroy();
    const upstream=net.connect(port,'127.0.0.1',()=>{
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');upstream.write(head);upstream.pipe(socket);socket.pipe(upstream);
    });
    socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());
  });
  try{
    site.listen(0,'127.0.0.1');await once(site,'listening');
    const chrome=join(dir,'chrome');
    writeFileSync(chrome,`#!/bin/sh
for arg do case "$arg" in --load-extension=*) printf %s "\${arg#*=}" > "$0.loaded";; esac; done
exec "$QA_CHROME" --ignore-certificate-errors-spki-list=${pin} "$@"\n`,{mode:0o700});
    proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
    cpSync(join(root,'extension'),extension,{recursive:true});
    writeFileSync(join(extension,'bootstrap.json'),JSON.stringify({serverUrl:`ws://127.0.0.1:${server.address.port}/bridge`,deviceKey:config.deviceKey,browserLabel:'worker-qa'}),{mode:0o600});
    cpSync(extension,extension+'-next',{recursive:true});
    const manifest=join(extension+'-next','manifest.json');
    writeFileSync(manifest,JSON.stringify({...JSON.parse(readFileSync(manifest)),version:'999.1'}));
    const child=spawn('go',['-C','go-engine','test','.','-run','^TestBezBrowserWorker','-count=1','-v'],{stdio:'inherit',env:{...process.env,
      QA_CHROME:process.env.BEZBROWSER_CHROME,BEZBROWSER_CHROME:chrome,BEZBROWSER_TEST_EXTENSION:extension,BEZBROWSER_TEST_PROXY:'http://127.0.0.1:'+proxy.address().port,
      QA_MCP:`http://127.0.0.1:${server.address.port}/mcp`,QA_BEARER:config.bearerToken}});
    const [code]=await once(child,'exit');assert.equal(code,0);
  }finally{site.close();proxy.close();await server.close();rmSync(dir,{recursive:true,force:true})}
}
