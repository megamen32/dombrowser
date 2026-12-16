import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {cookiesToStorageState, cookiesFromStorageState, createCookieBridge, createSchemefulSite} from './cookie-bridge.mjs';
import {transformCookieAsset, COOKIE_ASSET_SHA256} from './cookie-compat.mjs';

const root = new URL('./', import.meta.url);
const core = readFileSync(new URL('node_modules/@mercuryworkshop/scramjet/dist/scramjet.js', root), 'utf8');
const readTrie = name => JSON.parse(/^export default ("(?:[^"\\]|\\.)*");\s*$/.exec(readFileSync(new URL('node_modules/parse-domain/serialized-tries/' + name + '.js', root), 'utf8'))[1]);
const site = createSchemefulSite(readTrie('icann'), readTrie('private'));
const symbol = Symbol.for('scramjet client global');
const scopeA = 'session_A_0123456789', scopeB = 'session_B_0123456789';

// Execute the exact pinned cookie modules, avoiding unrelated modern CSS regexp
// syntax which this host's Node22 cannot parse. No substitute jar implementation.
function upstreamJar(source = core) {
  const cache = new Map([[5994, {mR:Date, P4:JSON.parse, Xj:JSON.stringify}]]);
  function require(id) {
    if (cache.has(id)) return cache.get(id);
    const start = source.indexOf(id + '(e,t,r){');
    assert.ok(start >= 0);
    const tail = source.slice(start), end = /},\d+\(e,t,r\)\{/.exec(tail);
    assert.ok(end);
    const text = tail.slice(tail.indexOf('{') + 1, end.index);
    const exports = {};
    cache.set(id, exports);
    Function('e','t','r', text)({}, exports, require);
    return exports;
  }
  require.d = (exports, props) => { for (const [key,get] of Object.entries(props)) Object.defineProperty(exports,key,{get}); };
  return require(6372).c;
}
function runtime({global} = {}) {
  const CookieJar = upstreamJar(transformCookieAsset('/scramjet/scramjet.js',core));
  const bridge = createCookieBridge({CookieJar,clientSymbol:symbol,siteForURL:site,...(global ? {global} : {})});
  bridge.configure({scope:scopeA});
  return {CookieJar, bridge};
}
test('a late bootstrap retains only the current child document storage hooks',()=>{
  const {bridge,CookieJar}=runtime();
  for(const navigated of [false,true]){
    const child={document:{},$scramjet:{CookieJar,SCRAMJETCLIENT:symbol}};
    const early=bridge.installRealm(child,scopeA);
    early.markStorageInstalled(scopeA,'storage');early.markStorageInstalled(scopeA,'indexedDB');
    if(navigated)child.document={};
    vm.runInNewContext(readFileSync(new URL('cookie-bridge.generated.js',root),'utf8'),child);
    child.DOMBrowserCookieBridge.configure({scope:scopeA});
    assert.equal(child.DOMBrowserCookieBridge.hasStorageActivity(scopeA),!navigated);
    assert.equal(child.DOMBrowserCookieBridge.hasStorageActivity(scopeB),false);
  }
});

test('queued animation frames stop only at terminal retirement',()=>{
  const {bridge}=runtime({global:{}}),hooks={};
  const noop=()=>{}, owner={scope:scopeA,annotate:noop,admit:noop,cancel:noop,receive:noop,cookie:noop,untracked:noop,permitsTransport:false};
  bridge.installCommittedOwner(scopeA,owner);
  bridge.installTerminalStyleSinks({config:{domBrowserStorage:{scope:scopeA}},Trap:noop,Proxy(name,hook){hooks[name]=hook}});
  const seen=[],args=[time=>seen.push(time)];
  hooks['window.requestAnimationFrame'].apply({args});
  args[0](1);owner.permitsTransport=true;args[0](2);
  assert.deepEqual(seen,[1]);
});
const url = new URL('https://cdn.example.com/path/page');
const part = (topLevelSite,hasCrossSiteAncestor=true) => ({topLevelSite,hasCrossSiteAncestor});
const A=part('https://site-a.test'), B=part('https://site-b.test'), AF=part('https://site-a.test',false);

test('the original pinned jar overwrites partition and ordinary identities', () => {
  const Jar=upstreamJar(), jar=new Jar();
  jar.setCookies('same=plain; Path=/; Secure; SameSite=None',url);
  jar.setCookies('same=partition; Path=/; Secure; SameSite=None; Partitioned',url,A);
  assert.equal(Object.keys(JSON.parse(jar.dump())).length,1);
  assert.equal(jar.getCookies(url,false,'strict',B),'same=partition');
});

test('same-name ordinary, two top-level sites and both ancestor bits stay distinct', () => {
  const {CookieJar,bridge}=runtime(), jar=new CookieJar();
  jar.setCookies('same=plain; Path=/; Secure; SameSite=None',url);
  for(const [context,value] of [[A,'a'],[B,'b'],[AF,'first']]) {
    assert.equal(jar.setCookies('same='+value+'; Path=/; Secure; SameSite=None; Partitioned',url,context),true);
  }
  assert.equal(jar.getCookies(url,false,'strict',A),'same=plain; same=a');
  assert.equal(jar.getCookies(url,false,'strict',B),'same=plain; same=b');
  assert.equal(jar.getCookies(url,false,'strict',AF),'same=plain; same=first');
  assert.equal(Object.keys(JSON.parse(jar.dump())).length,4);
  const state=cookiesToStorageState(jar.dump()), restored=new CookieJar();
  restored.load(JSON.stringify(cookiesFromStorageState(state)));
  assert.equal(restored.getCookies(url,false,'strict',AF),'same=plain; same=first');
  assert.equal(bridge.jarScope(restored),scopeA);
});

test('partition deletion and document.cookie HttpOnly protection affect only the exact identity', () => {
  const {CookieJar}=runtime(), jar=new CookieJar();
  jar.setCookies('same=plain; Path=/; Secure',url);
  jar.setCookies('same=secret; Path=/; Secure; HttpOnly; Partitioned',url,A);
  jar.setCookies('same=other; Path=/; Secure; Partitioned',url,B);
  assert.equal(jar.getCookies(url,true,'strict',A),'same=plain');
  assert.equal(jar.setCookies('same=stolen; Path=/; Secure; Partitioned',url,A,{fromJs:true}),false);
  assert.equal(jar.setCookies('x=forbidden; Secure; HttpOnly',url,A,{fromJs:true}),false);
  jar.setCookies('same=gone; Path=/; Secure; Partitioned; Max-Age=0',url,B);
  assert.equal(jar.getCookies(url,false,'strict',B),'same=plain');
  assert.equal(jar.getCookies(url,false,'strict',A),'same=plain; same=secret');
  assert.equal(jar.setCookies('bad=x; Partitioned',url,A),false);
  assert.throws(()=>jar.setCookies('bad=x; Secure; Partitioned',url),/context/);
});

test('full cookie transfer preserves non-active domains and never flattens malformed partitions', () => {
  const cookies=[
    {name:'a',value:'one',domain:'a.test',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'None',partitionKey:'https://top.test',_crHasCrossSiteAncestor:false},
    {name:'b',value:'two',domain:'.unrelated.co.uk',path:'/path',expires:-1,httpOnly:false,secure:true,sameSite:'Lax'},
    {name:'a',value:'three',domain:'a.test',path:'/',expires:-1,httpOnly:false,secure:true,sameSite:'None'}
  ];
  assert.deepEqual(cookiesToStorageState(cookiesFromStorageState(cookies)),cookies);
  const object=cookiesFromStorageState([{...cookies[0],partitionKey:{topLevelSite:'https://top.test',hasCrossSiteAncestor:false}}]);
  assert.equal(cookiesToStorageState(object)[0]._crHasCrossSiteAncestor,false);
  assert.throws(()=>cookiesFromStorageState([{...cookies[0],partitionKey:{topLevelSite:'https://top.test',hasCrossSiteAncestor:true}}]),/Conflicting/);
  assert.throws(()=>cookiesToStorageState({x:{name:'x',value:'secret',domain:'.a.test',partitioned:true,secure:true}}),/no partition/);
  assert.throws(()=>cookiesFromStorageState([{...cookies[0],partitionKey:'opaque'}]),/Invalid/);
});

test('schemeful sites use ICANN, private, wildcard, exception, IP and scheme boundaries', () => {
  assert.equal(site('https://sub.foo.co.uk:9443/a'),'https://foo.co.uk');
  assert.equal(site('https://a.foo.github.io'),'https://foo.github.io');
  assert.equal(site('https://a.foo.blogspot.com'),'https://foo.blogspot.com');
  assert.equal(site('https://a.city.kawasaki.jp'),'https://city.kawasaki.jp');
  assert.equal(site('https://a.b.ck'),'https://a.b.ck');
  assert.equal(site('https://a.www.ck'),'https://www.ck');
  assert.equal(site('https://alpha.storage.test'),'https://storage.test');
  assert.equal(site('http://127.0.0.1:8123'),'http://127.0.0.1');
  assert.equal(site('https://[::1]:8443'),'https://[::1]');
  assert.notEqual(site('http://a.example.com'),site('https://b.example.com'));
});

function virtualClient(href,parent=null) {
  const realm={document:{},frames:[]}, client={global:realm,url:new URL(href),context:{}};
  realm.window=realm; realm.parent=parent?.global??realm; realm.opener=null; realm[symbol]=client;
  client.descriptors={get(name,g){return g[name.slice(7)]}};
  return client;
}
test('real virtual ancestor chains preserve A-B-A while first-party storage omits partition', () => {
  const {bridge}=runtime();
  const a=virtualClient('https://a.example.com/'), b=virtualClient('https://b.other.test/',a), back=virtualClient('https://z.example.com/',b);
  assert.deepEqual(bridge.documentContext(a),part('https://example.com',false));
  assert.deepEqual(bridge.documentContext(back),part('https://example.com',true));
  assert.deepEqual(bridge.storageContext(a),{origin:'https://a.example.com'});
  assert.deepEqual(bridge.storageContext(back),{origin:'https://z.example.com',partition:part('https://example.com',true)});
  assert.deepEqual(bridge.storageContext(virtualClient('about:blank',a)),{origin:'https://a.example.com'});
  assert.throws(()=>bridge.storageContext(virtualClient('data:text/html,test')),/Opaque/);
});

test('request metadata retains initiator ancestry across cross-site subresources and redirects', () => {
  const {bridge}=runtime();
  const request={}, page={url:new URL('https://top.example.com/'),destination:'iframe',isIframe:false,meta:{}};
  bridge.prepareRequest(request,page);
  assert.deepEqual(request.cookieContext,part('https://example.com',false));
  const encoded=bridge.encodeContext(page.meta,{},{}), resource={url,destination:'style',isIframe:false,meta:{}}, sub={};
  bridge.prepareRequest(sub,resource,encoded);
  assert.deepEqual(sub.cookieContext,part('https://example.com',false));
  const foreign={url:new URL('https://cdn.other.test/x.css'),destination:'style',meta:{}};
  bridge.prepareRequest({},foreign,encoded);
  assert.equal(foreign.meta.domBrowserCookieContext.hasCrossSiteAncestor,false);
  const child={url:new URL('https://embed.other.test/'),destination:'iframe',isIframe:true,meta:{}};
  const childRequest={};
  bridge.prepareRequest(childRequest,child,bridge.encodeContext(page.meta,{}, {isIframe:'1'}));
  assert.deepEqual(childRequest.cookieContext,part('https://example.com',true));
  const redirected={url:new URL('https://back.example.com/'),destination:'iframe',isIframe:false,meta:{}};
  bridge.prepareRequest({},redirected,bridge.encodeContext(child.meta,{},{}));
  assert.equal(redirected.meta.domBrowserCookieContext.hasCrossSiteAncestor,false);
  assert.equal(redirected.isIframe,true);
});

test('existing jar scopes survive configure, clear, load, and the explicit async flush barrier', async () => {
  const {bridge}=runtime(), old=bridge.createScopedJar();
  bridge.configure({scope:scopeB});
  const fresh=bridge.createScopedJar();
  old.clear(); old.load('{}');
  assert.equal(bridge.jarScope(old),scopeA);
  assert.equal(bridge.jarScope(fresh),scopeB);
  let release,done=false;
  bridge.track(new Promise(resolve=>release=resolve),scopeA);
  const flush=bridge.flush({cookieScope:scopeA,cookieJar:old,frames:[]}).then(()=>done=true);
  await Promise.resolve();
  assert.equal(done,false);
  release(); await flush;
  assert.equal(done,true);
});

test('pinned asset transforms compose and parse, including the scoped SW sync route', () => {
  for(const [path,hash] of Object.entries(COOKIE_ASSET_SHA256)) {
    const file=path.startsWith('/scramjet/')?'node_modules/@mercuryworkshop/scramjet/dist/scramjet.js':'node_modules/@mercuryworkshop/scramjet-controller/dist/'+path.split('/').pop();
    const raw=readFileSync(new URL(file,root),'utf8');
    assert.equal(createHash('sha256').update(raw).digest('hex'),hash);
    const transformed=transformCookieAsset(path,raw);
    assert.notEqual(transformed,raw);
    if(!path.startsWith('/scramjet/')) new vm.Script(transformed);
    else {
      assert.match(transformed,/prepareRequest\(e,w,l\.cookieContext\)/);
      assert.match(transformed,/cookieContext:p,fromJs:true/);
    }
  }
  new vm.Script(readFileSync(new URL('cookie-bridge.generated.js',root),'utf8'));
  assert.throws(()=>transformCookieAsset('/scramjet/scramjet.js','wrong bundle'),/fragment changed/);
});

test('iframe replacement and redirects recompute from the parent while a new child retains its ancestors', () => {
  const {bridge}=runtime(), top=virtualClient('https://a.example.com/'), middle=virtualClient('https://frame.other.test/',top);
  const target={url:new URL('https://a.example.com/back'),destination:'iframe',isIframe:false,meta:{}}, request={};
  bridge.prepareRequest(request,target,bridge.encodeContext({domBrowserCookieContext:bridge.metaContext(middle)}, {}, {}));
  assert.equal(request.cookieContext.hasCrossSiteAncestor,false,'replaced iframe must discard its previous own-site bit');
  const nestedRequest={}, nested={url:new URL('https://a.example.com/nested'),destination:'iframe',isIframe:true,meta:{}};
  bridge.prepareRequest(nestedRequest,nested,bridge.encodeContext({domBrowserCookieContext:bridge.metaContext(middle)}, {}, {isIframe:'1'}));
  assert.equal(nestedRequest.cookieContext.hasCrossSiteAncestor,true,'new grandchild must retain the middle ancestor');
  const redirected={}, final={url:new URL('https://a.example.com/redirected'),destination:'iframe',isIframe:true,meta:{}};
  bridge.prepareRequest(redirected,final,bridge.encodeContext(target.meta,{},{}));
  assert.equal(redirected.cookieContext.hasCrossSiteAncestor,false,'redirect metadata must retain the real parent chain');
});

test('fractional native expiry survives full and runtime jar round trips', () => {
  const expires=2051222400.125;
  const canonical=[{name:'fractional',value:'preserved',domain:'cdn.example.com',path:'/',expires,httpOnly:true,secure:true,sameSite:'None',partitionKey:A.topLevelSite,_crHasCrossSiteAncestor:A.hasCrossSiteAncestor}];
  const encoded=cookiesFromStorageState(canonical);
  const {CookieJar}=runtime(), jar=new CookieJar();
  jar.load(JSON.stringify(encoded));
  const actual={direct:cookiesToStorageState(encoded)[0].expires,runtime:cookiesToStorageState(jar.dump())[0].expires};
  assert.deepEqual(actual,{direct:expires,runtime:expires});
});

test('response cookies preserve the upstream host-only default for an empty Domain', () => {
  const Base=upstreamJar(), original=new Base();
  original.setCookies('empty=preserved; Domain=; Path=/; Secure',url);
  const native=Object.values(JSON.parse(original.dump()));
  assert.equal(native.length,1);assert.equal(native[0].hostOnly,true);
  const {CookieJar}=runtime(), jar=new CookieJar();
  assert.equal(jar.setCookies('empty=preserved; Domain=; Path=/; Secure',url),true);
  assert.equal(jar.getCookies(url,false,'strict'),'empty=preserved');
  assert.equal(cookiesToStorageState(jar.dump())[0].domain,url.hostname);
});

test('document.cookie cannot bypass HttpOnly by changing the parser effective Path', () => {
  const Base=upstreamJar(), original=new Base();
  original.setCookies('secret=before; Path=/path; Secure; HttpOnly',url);
  original.setCookies('secret=after; Path= /ignored; Secure',url);
  const changed=Object.values(JSON.parse(original.dump())).find(c=>c.name==='secret'&&c.path==='/path');
  assert.equal(changed.value,'after','control proves the pinned writer defaults the untrimmed Path');
  for(const suffix of ['', '; Partitioned']){
    const {CookieJar}=runtime(), jar=new CookieJar();
    jar.setCookies('secret=before; Path=/path; Secure; HttpOnly'+suffix,url,A);
    assert.equal(jar.setCookies('secret=after; Path= /ignored; Secure'+suffix,url,A,{fromJs:true}),false);
    assert.equal(jar.getCookies(url,false,'strict',A),'secret=before');
  }
});

test('ordinary Secure cookies stay off HTTP headers and document.cookie', () => {
  const http=new URL(url.href.replace('https:','http:'));
  const cookies=[
    {name:'hostSecure',value:'secret-host',domain:url.hostname,path:'/',expires:-1,httpOnly:false,secure:true,sameSite:'None'},
    {name:'domainSecure',value:'secret-domain',domain:'.example.com',path:'/',expires:-1,httpOnly:false,secure:true,sameSite:'None'},
    {name:'plain',value:'allowed',domain:url.hostname,path:'/',expires:-1,httpOnly:false,secure:false,sameSite:'Lax'}
  ];
  const Base=upstreamJar(), original=new Base();original.load(JSON.stringify(cookiesFromStorageState(cookies)));
  assert.match(original.getCookies(http,false,'strict'),/secret-/,'control proves upstream ignores Secure');
  const {CookieJar}=runtime(), jar=new CookieJar();jar.load(JSON.stringify(cookiesFromStorageState(cookies)));
  assert.equal(jar.getCookies(http,false,'strict'),'plain=allowed');
  assert.equal(jar.getCookies(http,true,'strict'),'plain=allowed');
  const https=jar.getCookies(url,false,'strict').split('; ').sort();
  assert.deepEqual(https,['domainSecure=secret-domain','hostSecure=secret-host','plain=allowed'].sort());
  assert.equal(cookiesToStorageState(jar.dump()).length,3,'HTTP filtering does not erase HTTPS cookies');
});


test('ordinary Secure cookie writes require a secure source', () => {
  const {CookieJar}=runtime(), jar=new CookieJar(), insecure=new URL('http://cookie-source.example.test/path/page');
  for(const options of [{},{fromJs:true}]){
    assert.equal(jar.setCookies('injected=bad; Secure; Path=/',insecure,undefined,options),false);
  }
  assert.equal(Object.keys(JSON.parse(jar.dump())).length,0);
  assert.equal(jar.setCookies('plain=allowed; Path=/',insecure),true,'ordinary HTTP cookie remains valid');
  assert.equal(jar.getCookies(insecure,false,'strict'),'plain=allowed');
});

test('HTTP cannot overwrite, delete, or shadow an existing ordinary Secure cookie', () => {
  const secure=new URL('https://cookie-source.example.test/path/page'), insecure=new URL(secure.href.replace('https:','http:'));
  const cases=[
    {seed:'guard=kept; Secure; Path=/path',attempt:'guard=changed; Path=/path'},
    {seed:'guard=kept; Secure; Path=/path',attempt:'guard=deleted; Max-Age=0; Path=/path'},
    {seed:'guard=kept; Secure; Path=/path',attempt:'guard=changed; Domain=cookie-source.example.test; Path=/path'},
    {seed:'guard=kept; Secure; Domain=example.test; Path=/path',attempt:'guard=changed; Path=/path'},
    {seed:'guard=kept; Secure; Path=/path',attempt:'guard=changed; Path=/path/child'}
  ];
  for(const options of [{},{fromJs:true}])for(const entry of cases){
    const {CookieJar}=runtime(), jar=new CookieJar();jar.setCookies(entry.seed,secure);
    const before=jar.dump();
    assert.equal(jar.setCookies(entry.attempt,insecure,undefined,options),false,entry.attempt);
    assert.equal(jar.dump(),before,'protected Secure state must remain byte-identical');
  }
  const {CookieJar}=runtime(), jar=new CookieJar();jar.setCookies('guard=kept; Secure; Path=/path',secure);
  assert.equal(jar.setCookies('guard=broader; Path=/',insecure),true,'a broader non-shadowing path remains allowed');
  assert.equal(jar.setCookies('guard=updated; Path=/path',secure),true,'an HTTPS source can deliberately replace its own Secure cookie');
});

test('native microsecond expiry remains bit-exact after persistence and pinned runtime load', () => {
  const values=[1797120000.000005,2051222400.000005,2051222400.125];
  for(const expires of values) {
    const canonical=[{name:'native-precision',value:'synthetic',domain:'cdn.example.com',path:'/',expires,httpOnly:true,secure:true,sameSite:'None',partitionKey:A.topLevelSite,_crHasCrossSiteAncestor:A.hasCrossSiteAncestor}];
    const encoded=cookiesFromStorageState(canonical,{now:0});
    assert.deepEqual(cookiesToStorageState(encoded,{now:0}),canonical,'direct canonical round trip');
    const {CookieJar}=runtime(), first=new CookieJar(), restored=new CookieJar();
    first.load(JSON.stringify(encoded));
    restored.load(first.dump());
    assert.deepEqual(cookiesToStorageState(restored.dump(),{now:0}),canonical,'persisted pinned-runtime round trip');
  }
});

test('native expiry precision is retired by response and document.cookie replacement or deletion', () => {
  const expires=1797120000.000005, later=Date.UTC(2035,0,1)/1000;
  for(const options of [{},{fromJs:true}]) {
    const {CookieJar}=runtime(), jar=new CookieJar();
    const canonical=[{name:'native-precision',value:'synthetic',domain:'cdn.example.com',path:'/',expires,httpOnly:false,secure:true,sameSite:'None'}];
    const reset=()=>jar.load(JSON.stringify(cookiesFromStorageState(canonical,{now:0})));
    reset();
    assert.equal(jar.setCookies('native-precision=synthetic; Secure; SameSite=None; Path=/; Expires=Mon, 01 Jan 2035 00:00:00 GMT',url,undefined,options),true);
    assert.equal(cookiesToStorageState(jar.dump(),{now:0})[0].expires,later);
    assert.equal(Object.values(JSON.parse(jar.dump()))[0]._domBrowserNativeExpires,undefined,'ordinary replacement retires native metadata');
    reset();
    jar.setCookies('native-precision=session; Secure; SameSite=None; Path=/',url,undefined,options);
    assert.equal(cookiesToStorageState(jar.dump(),{now:0})[0].expires,-1);
    reset();
    jar.setCookies('native-precision=deleted; Secure; SameSite=None; Path=/; Max-Age=0',url,undefined,options);
    assert.deepEqual(cookiesToStorageState(jar.dump(),{now:0}),[]);
  }
});

test('changed or invalid native-expiry metadata never overrides the stored millisecond expiry', () => {
  const canonical=[{name:'native-precision',value:'synthetic',domain:'cdn.example.com',path:'/',expires:1797120000.000005,httpOnly:false,secure:true,sameSite:'None'}];
  for(const metadata of [undefined,null,'1797120000.000005',Infinity,NaN,-1,2051222400]) {
    const jar=cookiesFromStorageState(canonical,{now:0}), stored=Object.values(jar)[0];
    stored._domBrowserNativeExpires=metadata;
    assert.equal(cookiesToStorageState(jar,{now:0})[0].expires,stored.expires/1000);
  }
  const jar=cookiesFromStorageState(canonical,{now:0}),stored=Object.values(jar)[0];
  stored.expires=Date.UTC(2035,0,1);
  assert.equal(cookiesToStorageState(jar,{now:0})[0].expires,Date.UTC(2035,0,1)/1000);
});


function activityStorage() {
  const values = new Map();
  return {values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value))};
}

test('untracked source activity persists across configure and a new native realm', () => {
  const localStorage = activityStorage(), global = {localStorage};
  const first = runtime({global}).bridge;
  assert.equal(first.activity(scopeA).untracked, 0);
  first.markUntrackedActivity(scopeA);
  assert.ok(first.activity(scopeA).untracked > 0);
  first.configure({scope: scopeB});
  const next = runtime({global}).bridge;
  assert.ok(next.activity(scopeA).untracked > 0, 'reload must not erase a surviving worker or popup');
  assert.equal(next.activity(scopeB).untracked, 0, 'unrelated local sessions have independent latches');
  const jar = next.createScopedJar(scopeA); jar.clear(); jar.load('{}');
  assert.ok(next.activity(scopeA).untracked > 0, 'cookie lifecycle cannot clear native executor ownership');
  assert.equal(Object.isFrozen(next.activity(scopeA)), true);
});

test('untracked constructors cannot proceed when their native latch cannot persist', () => {
  const localStorage = activityStorage(), bridge = runtime({global: {localStorage}}).bridge;
  localStorage.setItem = () => { throw new Error('native quota'); };
  let started = false;
  assert.throws(() => { bridge.markUntrackedActivity(scopeA); started = true; }, /native quota/);
  assert.equal(started, false);
  assert.ok(bridge.activity(scopeA).untracked > 0, 'persistence failure also keeps the live source conservative');
  localStorage.getItem = () => { throw new Error('native read blocked'); };
  assert.throws(() => bridge.activity(scopeA), /native read blocked/);
});


test('a rejected guest cookie RPC keeps a sticky refusal after its pending Promise is gone', async () => {
  const localStorage = activityStorage(), global = {localStorage}, bridge = runtime({global}).bridge;
  const jar = bridge.createScopedJar(scopeA);
  jar.setCookies('accepted=only-in-guest; Path=/; Secure', url);
  await assert.rejects(bridge.trackWrite(Promise.reject(new Error('pre-controller RPC failure')), scopeA), /pre-controller/);
  await Promise.resolve();
  const after = bridge.activity(scopeA);
  assert.equal(after.pending, 0);
  assert.ok(after.untracked > 0, 'settled RPC failure must not look like a complete controller snapshot');
  assert.ok(runtime({global}).bridge.activity(scopeA).untracked > 0, 'failed accepted write remains unsafe after reload');
  localStorage.setItem = () => { throw new Error('native quota'); };
  await assert.rejects(bridge.trackWrite(Promise.reject(new Error('another lost write')), scopeB), /another lost/);
  await Promise.resolve();
  assert.ok(bridge.activity(scopeB).untracked > 0, 'quota cannot erase in-memory failure accounting');
});
