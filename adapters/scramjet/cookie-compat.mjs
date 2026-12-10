// Exact-fragment transforms for the installed Scramjet/controller release.
// Check COOKIE_ASSET_SHA256 on the original asset before composing this with
// the independent IndexedDB/localStorage transform.
import {readFileSync} from 'node:fs';
export const COOKIE_ASSET_SHA256 = Object.freeze({
  '/scramjet/scramjet.js': '5c4d7c2b2ac778ee3821623cec9a7909091fa537327c6f6fd12312524b3d38b7',
  '/controller/controller.api.js': '7b517399cd6df20ef6d8089adb4c72cb08e53894e34d6a39aead093563478ea4',
  '/controller/controller.inject.js': '8cc89fce200c20c79f5e3fb9608555fcc9e0c2f53eccad79cc97855b4296ab1f',
  '/controller/controller.sw.js': '805309725993d31a8e540c20c575dcc176a86e7fdfc6b9d69ccf4ee8f94c736d'
});
const bridge = readFileSync(new URL('./cookie-bridge.generated.js', import.meta.url), 'utf8');
const call = 'globalThis.DOMBrowserCookieBridge.';
function once(source, before, after) {
  const at = source.indexOf(before);
  if (at < 0 || source.indexOf(before, at + before.length) !== -1) throw new Error('Pinned cookie asset fragment changed: '+before.slice(0,100));
  return source.slice(0, at) + after + source.slice(at + before.length);
}
export function transformCookieAsset(assetPath, rawSource) {
  let source = String(rawSource);
  const replace = (before, after) => { source = once(source, before, after); };
  if (assetPath === '/scramjet/scramjet.js') {
    // Expose the pinned parser and let the private writer consume its result
    // without parsing a second time after the authorization check.
    replace('class o{cookies={};byDomain=new Map;defaultPath(e){',
      'class o{static parseCookies(e){return(0,n.Ay)(e)}cookies={};byDomain=new Map;defaultPath(e){');
    replace('setCookies(e,t){for(let r of(0,n.Ay)(e)){',
      'setCookies(e,t){for(let r of(Array.isArray(e)?e:(0,n.Ay)(e))){');
    replace('getCookies(e,t,r="strict"){let n=i.mR.now()',
      'getCookies(e,t,r="strict"){const domBrowserSecureTransport=e.protocol==="https:"||e.protocol==="wss:";let n=i.mR.now()');
    replace('if(void 0!==i.expires&&i.expires<n||i.hostOnly&&A!==o||i.httpOnly&&t||!this.pathMatches(s,i.path))continue;',
      'if(void 0!==i.expires&&i.expires<n||i.secure&&!domBrowserSecureTransport||i.hostOnly&&A!==o||i.httpOnly&&t||!this.pathMatches(s,i.path))continue;');
    replace('this.meta={get origin(){return r.url},get base()',
      'this.meta={get domBrowserCookieContext(){return ' + call + 'metaContext(r)},get origin(){return r.url},get base()');
    replace('fakeDataURL:"$fakedataurl"},A=',
      'fakeDataURL:"$fakedataurl",cookieContext:"$cp"},A=');
    replace('return e.rawClientUrl&&(w.clientUrl=new i.xP((0,n.v2)(e.rawClientUrl,t.context))),w}}',
      'return e.rawClientUrl&&(w.clientUrl=new i.xP((0,n.v2)(e.rawClientUrl,t.context))),' + call + 'prepareRequest(e,w,l.cookieContext),w}}');
    replace('r.origin.origin!==t.prefix.origin&&c.set(n.QP.initiatorOrigin,r.origin.origin);let g="";',
      'r.origin.origin!==t.prefix.origin&&c.set(n.QP.initiatorOrigin,r.origin.origin);let C=' + call + 'encodeContext(r,t,s);C&&c.set(n.QP.cookieContext,C);let g="";');
    replace('get:()=>e.context.cookieJar.getCookies(e.url,!0),set(t,r){e.context.cookieJar.setCookies(r,e.url),e.init.sendSetCookie([{url:e.url,cookie:r}])}',
      'get:()=>e.context.cookieJar.getCookies(e.url,!0,"strict",' + call + 'documentContext(e)),set(t,r){const p=' + call + 'documentContext(e);e.context.cookieJar.setCookies(r,e.url,p,{fromJs:true})&&e.init.sendSetCookie([{url:e.url,cookie:r,cookieContext:p,fromJs:true}],{cookieScope:' + call + 'scope})}');
    replace('e.context.cookieJar.getCookies(e.url,!1)',
      'e.context.cookieJar.getCookies(new URL(a),!1,"strict",(()=>{const p=' + call + 'documentContext(e);return {...p,hasCrossSiteAncestor:p.hasCrossSiteAncestor||' + call + 'siteForURL(a)!==p.topLevelSite}})())');
    replace('g=t.context.cookieJar.getCookies(r.url,!1,l);return g.length&&s.set("Cookie",g)',
      'g=t.context.cookieJar.getCookies(r.url,!1,l,e.cookieContext);return s.delete("Cookie"),g.length&&s.set("Cookie",g)');
    replace('e.context.cookieJar.setCookies(o,r.url),n.push({url:r.url,cookie:o})',
      'e.context.cookieJar.setCookies(o,r.url,r.cookieContext),n.push({url:r.url,cookie:o,cookieContext:r.cookieContext})');
    replace('await e.sendSetCookie(n,{destination:r.destination})',
      'await e.sendSetCookie(n,{destination:r.destination,cookieScope:' + call + 'jarScope(e.context.cookieJar)})');
    replace('async handleFetch(e){return(0,o.A4)(this,e)}','async handleFetch(e){return '+call+'receiveNativeRequest('+call+'jarScope(this.context.cookieJar),e,()=>'+call+'track((async()=>{await '+call+'beforeRequest(this.context.cookieJar);return(0,o.A4)(this,e)})(),'+call+'jarScope(this.context.cookieJar)))}');
    replace('e.Proxy("fetch",{apply(t){if(e.box.instanceof(t.args[0],"Request"))return;let r=(0,n.Qf)(t.args[0]);t.args[0]=e.rewriteUrl(r,o(t.args[1]))}})',
      'e.Proxy("fetch",{apply(t){if(e.box.instanceof(t.args[0],"Request")){'+call+'untrackedNativeRequest('+call+'scope,"fetch Request object");return}let r=(0,n.Qf)(t.args[0]);t.args[0]='+call+'rewriteAdmittedRequest(e,r,o(t.args[1]));'+call+'dispatchNativeRequest('+call+'scope,t,0,"fetch")}})');
    replace('t.args[1]&&(t.args[1]=e.rewriteUrl(t.args[1])),void 0===t.args[2]&&(t.args[2]=!0),t.this[i]=t.args',
      't.args[1]&&(t.args[1]='+call+'rewriteAdmittedRequest(e,t.args[1])),void 0===t.args[2]&&(t.args[2]=!0),'+call+'prepareNativeXHR('+call+'scope,t),t.this[i]=t.args');
    replace('let o=t.this[i];if(!o||o[2])return;if(!e.getFlag("syncxhr"))',
      'let o=t.this[i];if(!o||o[2]){'+call+'dispatchNativeXHR('+call+'scope,t);return}if(!e.getFlag("syncxhr"))');
    replace('e.Proxy("Navigator.prototype.sendBeacon",{apply(t){let r=(0,i.Qf)(t.args[0]);t.args[0]=e.rewriteUrl(r)}})',
      'e.Proxy("Navigator.prototype.sendBeacon",{apply(t){let r=(0,i.Qf)(t.args[0]);t.args[0]='+call+'rewriteAdmittedRequest(e,r);'+call+'dispatchNativeRequest('+call+'scope,t,0,"beacon")}})');
    replace('e.Proxy(\"CSSStyleSheet.prototype.insertRule\",{apply(t){',
      call+'installTerminalStyleSinks(e),e.Proxy(\"CSSStyleSheet.prototype.insertRule\",{apply(t){');
    replace('function o(e,t,r){return a(\"rewrite\",e,t,r)}',
      'function o(e,t,r){'+call+'noteNativeRewrite(t,undefined,\"CSS\");return a(\"rewrite\",e,t,r)}');
    replace('function c(e,t,r,s){if(e=(0,o.Qf)(e),(0,o.Yl)(e,\"javascript:\"))',
      'function c(e,t,r,s){if(e=(0,o.Qf)(e),'+call+'noteNativeRewrite(t,s),(0,o.Yl)(e,\"javascript:\"))');
    return source + '\n' + bridge;
  }
  if (assetPath === '/controller/controller.api.js') {
    replace('let d="state",p="cookies",E=null;',
      'let d="state",p="cookies",E=new Map;');
    replace('function R(){return E||(E=new Promise((e,t)=>{let r=indexedDB.open("__scramjet_controller",1);r.onupgradeneeded=()=>{let e=r.result;e.objectStoreNames.contains(d)||e.createObjectStore(d)},r.onsuccess=()=>e(r.result),r.onerror=()=>t(r.error??Error("Failed to open cookie database"))}))}',
      'function R(scope){let cached=E.get(scope);if(!cached){cached=new Promise((e,t)=>{let r=indexedDB.open(' + call + 'scopedName("__scramjet_controller",scope),1);r.onupgradeneeded=()=>{let e=r.result;e.objectStoreNames.contains(d)||e.createObjectStore(d)},r.onsuccess=()=>e(r.result),r.onerror=()=>t(r.error??Error("Failed to open cookie database"))});E.set(scope,cached)}return cached}');
    replace('async function I(){try{let e=(await R()).transaction',
      'async function I(scope){try{let e=(await R(scope)).transaction');
    replace('async function y(e,t){try{let r=(await R()).transaction',
      'async function y(e,t,scope){try{let r=(await R(scope)).transaction');
    replace('catch(e){return console.error("Failed to persist controller cookies:",e),t}}',
      'catch(e){throw e}}');
    replace('let e=await I();',
      'let e=await I(this.cookieScope);');
    replace('await y(this.cookieJar.dump(),this.cookieUpdatedAt)',
      'await y(this.cookieJar.dump(),this.cookieUpdatedAt,this.cookieScope)');
    replace('async persistCookies(){let e=await y(this.cookieJar.dump(),this.cookieUpdatedAt,this.cookieScope);e<=this.cookieUpdatedAt||(this.cookieUpdatedAt=e,this.cookieSyncDirty=!1,this.cookieSyncChannel.postMessage({updatedAt:e}))}',
      'async persistCookies(){return ' + call + 'persist(this,async()=>{let e=await y(this.cookieJar.dump(),this.cookieUpdatedAt,this.cookieScope);e<=this.cookieUpdatedAt||(this.cookieUpdatedAt=e,this.cookieSyncDirty=!1,this.cookieSyncChannel.postMessage({updatedAt:e}))})}');
    replace('cookieJar=new i.cP;frames=[];',
      'cookieScope=' + call + 'scope;cookieJar=' + call + 'createScopedJar(this.cookieScope);frames=[];');
    replace('new BroadcastChannel("__scramjet_controller_channel")',
      'new BroadcastChannel(' + call + 'scopedName("__scramjet_controller_channel",this.cookieScope))');
    replace('this.cookieJar.setCookies(t.cookie,new URL(t.url))',
      'this.cookieJar.setCookies(t.cookie,new URL(t.url),t.cookieContext,{fromJs:t.fromJs===true})');
    replace('async propagateCookieSync(e,t={}){this.port&&',
      'async propagateCookieSync(e,t={}){t={...t,cookieScope:this.cookieScope};this.port&&');
    replace('t.map(({url:e,cookie:t})=>({url:e.href,cookie:t}))',
      't.map(({url:e,cookie:t,cookieContext:p,fromJs:j})=>({url:e.href,cookie:t,cookieContext:p,fromJs:j}))');
    replace('if(e.data?.$controller$setCookie&&"object"==typeof e.data.$controller$setCookie){let t=e.data.$controller$setCookie;',
      'if(e.data?.$controller$setCookie&&"object"==typeof e.data.$controller$setCookie){let t=e.data.$controller$setCookie;if(t.options?.cookieScope!==this.cookieScope)return;');
    replace('sendSetCookie:async({cookies:e,options:t})=>{await this.loadSavedCookies(!0)',
      'sendSetCookie:async({cookies:e,options:t})=>{if(t?.cookieScope!==this.cookieScope)throw Error("Cookie session scope mismatch");await this.loadSavedCookies(!0)');
    replace('cookies: ${JSON.stringify(s.dump())},',
      'cookies: ${JSON.stringify(s.dump())},cookieScope: ${JSON.stringify(globalThis.DOMBrowserCookieBridge.jarScope(s))},');
    replace('const context = {\n\t\t\t\t\t\t\tconfig: sjconfig,',
      'globalThis.DOMBrowserCookieBridge.configure({scope:${JSON.stringify(this.controller.cookieScope)}});\n\t\t\t\t\t\tconst context = {\n\t\t\t\t\t\t\tdomBrowserCookieContext:${JSON.stringify(e.domBrowserCookieContext)},\n\t\t\t\t\t\t\tconfig: sjconfig,');
    return source;
  }
  if (assetPath === '/controller/controller.inject.js') {
    replace('await this.rpc.call("sendSetCookie",{cookies:e.map(', 'const p={cookies:e.map(');
    replace('options:t})}}let c=', 'options:t};await '+call+'submitCookieMutation('+call+'scope,p,()=>'+call+'trackWrite(this.rpc.call("sendSetCookie",p),'+call+'scope))}}let c=');
    replace('function l(e){if(i.pX in globalThis)',
      'function l(e){' + call + 'configure({scope:e.cookieScope});if(i.pX in globalThis)');
    replace('this.global=e,this.init=t;const o=new MessageChannel;',
      'this.global=e,this.init=t;' + call + 'configure({scope:t.cookieScope});const o=new MessageChannel;');
    replace('hookSubcontext:e=>new h(e,{...this.init,cookies:this.cookieJar.dump()}).client',
      'hookSubcontext:e=>{' + call + 'installRealm(e,this.init.cookieScope);return new h(e,{...this.init,cookies:this.cookieJar.dump()}).client}');
    replace('this.cookieJar.setCookies(e.cookie,new URL(e.url))',
      'this.cookieJar.setCookies(e.cookie,new URL(e.url),e.cookieContext,{fromJs:e.fromJs===true})');
    replace('let t=e.data.$controller$setCookie;if(t.options?.clear',
      'let t=e.data.$controller$setCookie;if(t.options?.cookieScope!==' + call + 'scope)return;if(t.options?.clear');
    replace('cookies:e.map(({url:e,cookie:t})=>({url:e.href,cookie:t})),options:t',
      'cookies:e.map(({url:e,cookie:t,cookieContext:p,fromJs:j})=>({url:e.href,cookie:t,cookieContext:p,fromJs:j})),options:{...t,cookieScope:' + call + 'scope}');
    return source;
  }
  if (assetPath === '/controller/controller.sw.js') {
    replace('for(let a of o){let o=Math.random()',
      'for(let a of o){const u=new URL(a.url);if(u.origin!==self.location.origin||!u.pathname.startsWith(new URL(this.prefix,self.location.href).pathname))continue;let o=Math.random()');
    return source;
  }
  return source;
}
