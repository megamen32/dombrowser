import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createGoBackend} from './go-backend.mjs';
import {signViewToken} from '../../engine/view-token.mjs';

test('ordinary hello reports native about:blank and subsequent native URL instead of an empty or cached frontend URL',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-hello-url-')),tokenFile=join(directory,'engine.token');
 const secret='hello-url-owned-fixture-secret-'.repeat(3),sessionId='hello-url-owned-native';
 await writeFile(tokenFile,secret,{mode:0o600});
 let nativeURL='about:blank',extraURL,statusCalls=0,api;
 const engine=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks).toString()||'{}');
  assert.equal(req.headers.authorization,'Engine '+secret);
  const reply=value=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
  if(req.url==='/internal/client/capacity')return reply({availableContexts:1,nativeInstanceId:'hello-url-instance',serverOpenVersion:1,allowedModes:['dom','pixels']});
  if(req.url==='/internal/client/status'){
   statusCalls++;assert.equal(body.session_id,sessionId);
   return reply({session_id:sessionId,server_only:true,alive:true,closed:false,url:nativeURL,
    nativeInstanceId:'hello-url-instance',display_mode:'dom',allowedModes:['dom','pixels']});
  }
  res.writeHead(404).end();
 });
 const front=http.createServer(async(req,res)=>{if(!await api.live.handle(req,res,new URL(req.url,'http://localhost').pathname))res.writeHead(404).end();});
 engine.listen(0,'127.0.0.1');front.listen(0,'127.0.0.1');await Promise.all([once(engine,'listening'),once(front,'listening')]);
 const origin='http://127.0.0.1:'+front.address().port;
 t.after(async()=>{await api?.shutdown();front.closeAllConnections();engine.closeAllConnections();await Promise.all([new Promise(r=>front.close(r)),new Promise(r=>engine.close(r))]);await rm(directory,{recursive:true,force:true});});
 api=await createGoBackend({url:'http://127.0.0.1:'+engine.address().port,tokenFile,publicBase:origin,canonicalRoot:true,
  launcherStateDir:'',allowedModes:['dom','pixels'],onHello:()=>extraURL?{url:extraURL}: {}});
 const key=createHash('sha256').update('dombrowser:view-key:v1\n'+secret).digest();
 const token=signViewToken(key,{session_id:sessionId,mode:'control',exp:Math.floor(Date.now()/1000)+60});
 const hello=async()=>{
  const response=await fetch(origin+'/view-api/hello',{method:'POST',headers:{Authorization:'View '+token,'Content-Type':'application/json'},body:'{}'});
  assert.equal(response.status,200);return (await response.json()).structuredContent;
 };
 assert.equal((await hello()).url,'about:blank','A newly adopted blank server session must preserve Home');
 nativeURL='https://native.example/current-page';extraURL='https://stale-frontend.example/';
 assert.equal((await hello()).url,nativeURL,'Native current URL wins over stale frontend metadata');
 assert.equal(statusCalls,2);
});
