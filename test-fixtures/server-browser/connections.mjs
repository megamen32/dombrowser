// Opt-in test: real Rust issuer, private host approval, native MCP and Chrome.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline';

const require=createRequire(new URL('../../engine/package.json',import.meta.url));
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StreamableHTTPClientTransport}=require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const [issuer,stage,assets,cimd]=process.argv.slice(2);
assert.ok(issuer&&stage&&assets,'run from repo root: node test-fixtures/server-browser/connections.mjs ISSUER STAGE ASSETS [CLIENT.json]');
const document=cimd?JSON.parse(readFileSync(cimd,'utf8')):{client_id:'https://host.example/oauth/client-metadata.json',
  client_name:'Test host',redirect_uris:['https://host.example/callback'],grant_types:['authorization_code','refresh_token'],
  response_types:['code'],token_endpoint_auth_method:'none'};
const root=mkdtempSync(join(tmpdir(),'dbc-')),socketPath=join(root,'rpc.sock');
const origin='https://browser.example',home=process.env.CONNECTIONS_TEST_HOME||'https://www.iana.org/domains/reserved';
const connection=id=>({id,profile:'test-'+id,home});
const config={origin,client:document.client_id,grants:[
  {subject:'all',connections:[connection('work'),connection('private')]},
  {subject:'restricted',connections:[connection('work')]}]};
const processes=[],clients=[];
const sso=createServer((req,res)=>{
  const user={'qa=alice':'alice','qa=bob':'bob'}[req.headers.cookie];
  if(user)res.setHeader('X-GPTAdmin-User',user);
  res.writeHead(user?204:401).end();
});

async function launch(command,args,pattern){
  const child=spawn(resolve(command),args,{stdio:['ignore','ignore','pipe'],env:{...process.env,DOM_MIRROR_PROFILE_DIR:join(root,'profiles'),DOM_CONNECTIONS_LOGIN_FILE:join(root,'login.json')}});
  processes.push(child);
  const lines=createInterface({input:child.stderr});
  return new Promise((accept,reject)=>{
    child.on('error',reject);
    child.once('exit',code=>reject(Error(`startup failed ${code}`)));
    lines.on('line',line=>{const match=line.match(pattern);if(match)accept(match[1]);else console.error(line)});
  });
}

function approve(query,subject){
  return new Promise((accept,reject)=>{
    const req=request({socketPath,method:'POST',path:'/host/approve?'+query,headers:{'content-type':'application/json'}},res=>{
      res.resume();
      if(res.statusCode!==303)return reject(Error(`approval: ${res.statusCode}`));
      const callback=new URL(res.headers.location);
      if(callback.origin+callback.pathname!==document.redirect_uris[0])return reject(Error('wrong callback'));
      accept(callback.searchParams.get('code'));
    });
    req.on('error',reject);req.end(JSON.stringify(subject));
  });
}

try {
  writeFileSync(join(root,'host.json'),JSON.stringify(config));
  writeFileSync(join(root,'client.json'),JSON.stringify(document));
  const state=join(root,'state');mkdirSync(state,{mode:0o700});
  const startIssuer=async()=>{
    await launch(issuer,[join(root,'host.json'),join(root,'client.json'),socketPath,state],/DOMBrowser Connections ready/);
    return processes.at(-1);
  };
  const expectRefusal=reason=>{
    const attempt=spawnSync(resolve(issuer),[join(root,'host.json'),join(root,'client.json'),join(root,'other.sock'),state],{timeout:5000});
    assert.equal(attempt.status,1,reason);
  };
  const first=await startIssuer();
  expectRefusal('two writers must not share one catalog');
  sso.listen(0,'127.0.0.1');await once(sso,'listening');
  writeFileSync(join(root,'login.json'),JSON.stringify({check:`http://127.0.0.1:${sso.address().port}/check`,
    login:'https://auth.example/login',cookie:'qa',subjects:{alice:'all'}}));
  const addr=await launch(stage,['--connections-socket',socketPath,'--listen','127.0.0.1:0','--public-web',
    '--public-base',origin,
    '--chrome',process.env.CHROME_BIN||'/usr/bin/google-chrome',
    '--canonical-assets',resolve(assets),'--fixture','engine/fixture.html','--next','engine/next.html',
    '--rrweb','engine/node_modules/rrweb/dist/rrweb.umd.min.cjs'],/listening on (127\.0\.0\.1:\d+)/);
  const worker='http://'+addr,endpoint=worker+'/connections/mcp';
  const unauth=await fetch(endpoint);
  assert.equal(unauth.status,401);
  const metadataURL=unauth.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  const resource=await (await fetch(worker+new URL(metadataURL).pathname)).json();
  assert.equal(resource.resource,origin+'/connections/mcp');
  const meta=await (await fetch(worker+'/.well-known/oauth-authorization-server'+new URL(resource.authorization_servers[0]).pathname)).json();
  assert.ok(meta.client_id_metadata_document_supported);
  assert.equal(meta.authorization_endpoint,origin+'/connections/authorize');
  assert.equal(meta.token_endpoint,origin+'/connections/token');
  assert.ok([403,404].includes((await fetch(worker+'/host/approve',{method:'POST'})).status));
  assert.equal((await fetch(worker+'/connections/authorize',{method:'POST'})).status,404);
  async function connect(subject){
    const verifier=randomBytes(32).toString('base64url');
    const common={client_id:document.client_id,redirect_uri:document.redirect_uris[0],resource:resource.resource};
    const query=new URLSearchParams({...common,response_type:'code',scope:'browser:control',state:'a&b=+%',
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
    let code;
    if(subject==='all'){
      const authorize=cookie=>fetch(worker+'/connections/authorize?'+query,{redirect:'manual',headers:{Cookie:cookie,'X-GPTAdmin-User':'alice'}});
      const unauthenticated=await authorize('qa=invalid');
      assert.equal(new URL(unauthenticated.headers.get('location')).searchParams.get('rd'),meta.authorization_endpoint+'?'+query);
      assert.equal((await authorize('qa=bob')).status,403);
      const response=await authorize('qa=alice');
      assert.equal(response.status,303);
      const callback=new URL(response.headers.get('location'));
      assert.equal(callback.origin+callback.pathname,common.redirect_uri);
      assert.equal(callback.searchParams.get('state'),query.get('state'));
      code=callback.searchParams.get('code');
    }else code=await approve(query,subject);
    const exchange=await fetch(worker+new URL(meta.token_endpoint).pathname,{method:'POST',
      body:new URLSearchParams({...common,grant_type:'authorization_code',code_verifier:verifier,code})});
    assert.equal(exchange.status,200);
    const {access_token,refresh_token}=await exchange.json();
    const client=new Client({name:'connections-smoke',version:'1'});
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint),{
      requestInit:{headers:{Authorization:'Bearer '+access_token}}}));
    const tools=await client.listTools({});
    assert.deepEqual(Object.keys(tools.tools.find(t=>t.name==='browser_open').inputSchema.properties),['connection']);
    const call=async(name,args,deny=false)=>{
      const r=await client.callTool({name,arguments:args});
      assert.equal(Boolean(r.isError),deny,`${name}: ${r.isError?r.content?.[0]?.text:'unexpected success'}`);
      return r.structuredContent;
    };
    call.revoke=async()=>{
      const response=await fetch(worker+new URL(meta.revocation_endpoint).pathname,{method:'POST',
        body:new URLSearchParams({client_id:document.client_id,token:access_token,token_type_hint:'access_token'})});
      assert.equal(response.status,200);
      assert.equal((await fetch(endpoint,{headers:{Authorization:'Bearer '+access_token}})).status,401);
    };
    call.refresh=async(reuse=false)=>{
      assert.ok(refresh_token);
      const response=await fetch(worker+new URL(meta.token_endpoint).pathname,{method:'POST',
        body:new URLSearchParams({client_id:document.client_id,resource:resource.resource,grant_type:'refresh_token',refresh_token})});
      if(reuse){
        assert.equal(response.status,400);
        assert.equal((await response.json()).error,'invalid_grant');
        return;
      }
      assert.equal(response.status,200);
      const next=await response.json();
      assert.ok(next.access_token&&next.access_token!==access_token&&next.refresh_token&&next.refresh_token!==refresh_token);
      return next.access_token;
    };
    return call;
  }
  const all=await connect('all'),restricted=await connect('restricted');
  assert.deepEqual((await restricted('browser_connections',{})).connections,['work']);
  await restricted('browser_open',{connection:'private'},true);
  await all('browser_open',{},true);
  const work=await restricted('browser_open',{}),personal=await all('browser_open',{connection:'private'});
  assert.notEqual(work.session_id,personal.session_id);
  await restricted('browser_snapshot',{session_id:personal.session_id},true);
  const evaluate=async(session,expression)=>(await all('browser_eval',{session_id:session.session_id,expression})).value;
  const close=session=>all('browser_tabs',{session_id:session.session_id,action:'close_session'});
  const marker='localStorage.getItem("connections-qa")';
  assert.equal(await evaluate(work,'location.origin'),new URL(home).origin);
  assert.equal(await evaluate(work,`(localStorage.setItem("connections-qa","work"),${marker})`),'work');
  assert.equal(await evaluate(personal,marker),null);
  await close(work);
  const reopened=await restricted('browser_open',{});
  assert.equal(await evaluate(reopened,marker),'work');
  assert.equal(await evaluate(personal,marker),null);
  const hello=async url=>(await fetch(worker+'/view-api/hello',{method:'POST',headers:{Authorization:'View '+new URL(url,worker).hash.slice(1)}})).status;
  assert.equal(await hello(reopened.viewer_url),200);
  await restricted.revoke();
  assert.equal(await hello(reopened.viewer_url),404,'revoked viewer must stop');
  assert.equal(await hello(personal.viewer_url),200);
  assert.deepEqual((await all('browser_connections',{})).connections,['work','private']);
  const changed=await connect('restricted');
  const shared=await changed('browser_open',{});
  assert.equal(shared.session_id,reopened.session_id);
  const replace=grants=>new Promise((accept,reject)=>{
    const req=request({socketPath,method:'PUT',path:'/host/grants',headers:{'content-type':'application/json'}},res=>{
      res.resume();accept(res.statusCode);
    });
    req.on('error',reject);req.end(JSON.stringify(grants));
  });
  assert.equal(await replace([config.grants[0],config.grants[0]]),400);
  mkdirSync(join(state,'issuer.next'));
  assert.equal(await replace([]),503,'failed write must not change the active catalog');
  rmSync(join(state,'issuer.next'),{recursive:true});
  assert.equal(await hello(shared.viewer_url),200);
  assert.equal(await replace([config.grants[0],{subject:'restricted',connections:[connection('private')]}]),204);
  assert.equal(await hello(shared.viewer_url),404);
  await assert.rejects(changed('browser_connections',{}),{code:403});
  const updated=await connect('restricted');
  assert.deepEqual((await updated('browser_connections',{})).connections,['private']);
  const stopped=once(first,'exit');first.kill();await stopped;
  writeFileSync(join(root,'host.json'),JSON.stringify({...config,grants:[]}));
  expectRefusal('changed bootstrap must not overwrite saved grants');
  writeFileSync(join(root,'host.json'),JSON.stringify(config));
  const second=await startIssuer();
  assert.equal(await hello(personal.viewer_url),200,'existing viewer must survive issuer restart');
  assert.equal(await hello(reopened.viewer_url),404,'revoked link must stay revoked');
  await assert.rejects(changed('browser_connections',{}),{code:403});
  assert.deepEqual((await updated('browser_connections',{})).connections,['private']);
  await close(reopened);await close(personal);
  const renewed=await all.refresh();
  const done=once(second,'exit');second.kill();await done;
  await startIssuer();
  await all.refresh(true);
  assert.equal((await fetch(endpoint,{headers:{Authorization:'Bearer '+renewed}})).status,401,'reuse must revoke the renewed family');
  console.log('PASS: PKCE → MCP → Chrome; profile isolation, viewer, revocation, failed writes, restart, rotation and reuse');
} finally {
  sso.close();
  await Promise.allSettled(clients.map(c=>c.close()));
  for(const child of processes.reverse())if(child.exitCode===null && child.signalCode===null){
    const done=once(child,'exit');child.kill();await done;
  }
  rmSync(root,{recursive:true,force:true});
}
