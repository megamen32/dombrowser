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
function upstreamJar() {
  const cache = new Map([[5994, {mR:Date, P4:JSON.parse, Xj:JSON.stringify}]]);
  function require(id) {
    if (cache.has(id)) return cache.get(id);
    const start = core.indexOf(id + '(e,t,r){');
    assert.ok(start >= 0);
    const tail = core.slice(start), end = /},\d+\(e,t,r\)\{/.exec(tail);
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
function runtime() {
  const CookieJar = upstreamJar();
  const bridge = createCookieBridge({CookieJar,clientSymbol:symbol,siteForURL:site});
  bridge.configure({scope:scopeA});
  return {CookieJar, bridge};
}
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
