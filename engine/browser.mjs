import {capability} from './pool-worker.mjs';
import {browserCapacity} from './admission.mjs';
import {createIdleBrowser,duration,idleReturnEligible,storageCanReturn,pageCanReturn,withDeadline,rememberOrigin} from './session-lifecycle.mjs';
import {appendHistory,readEvent,resetHistory,HISTORY_LIMIT} from './mirror-history.mjs';
import {mirrorIdentity,sameMirror} from './mirror-dedup.mjs';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {nativeAction} from './native-actions.mjs';
import {collectAX,disposeFrameTarget} from './ax-frames.mjs';
import {validateProfile,profileKey,loadProfile,saveProfile,loadLast,saveLast} from './profile-store.mjs';
import {publicProxy,closePublicProxy,parseWebURL,resolvePublic} from './public-proxy.mjs';
import {captureTab,rewriteEvent,resourceCache,resourceOrigin,resourceProxyV2,registerResourceSession,releaseResourceSession,closeResourceProxy,rewriteFrameEvent} from './resources/runtime.mjs';
import {FrameMirror,frameDomEnabled} from './frame-dom.mjs';
import {nativeMediaEnabled,readyMedia,resetNativeMedia,applyMediaAction} from './native-media.mjs';
import {clientEnvironment} from './client-environment.mjs';

const here = new URL('.', import.meta.url);
const bundlePath = fileURLToPath(new URL('node_modules/rrweb/dist/rrweb.umd.min.cjs', here));
export const rrwebBundle = readFileSync(bundlePath, 'utf8');
const fixtures = new Map([
  ['/fixture', readFileSync(new URL('fixture.html', here), 'utf8')],
  ['/fixture/next', readFileSync(new URL('next.html', here), 'utf8')],
]);
// Uncompressed sizes; the wire is gzip-packed at the edges (mirror-wire.mjs).
// A heavy page (Google Trends) has a ~0.7 MB full snapshot.
const maxWireSize = 3_000_000;   // one batch, a single larger event goes alone
const maxEventBytes = HISTORY_LIMIT; // logical JSON budget before fresh snapshot
const maxResourceSize = 5_000_000;
const idleTimeout = 30 * 60 * 1000;
const lifetime = 3 * 60 * 60 * 1000;
const sessions = new Map(), profileLocks=new Map();
const MAX_TABS=8;
const browserIdleMs=duration(process.env.DOM_MIRROR_CHROME_IDLE_MS,30_000);

function siteRegistry() {
  const filename = process.env.DOM_MIRROR_SITES || new URL('sites.json', here);
  return JSON.parse(readFileSync(filename, 'utf8'));
}

function allow(service, address) {
  try {
    const url = new URL(address);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && (service.publicWeb || service.origins.includes(url.origin));
  } catch {
    return false;
  }
}

function serviceFor(name, url) {
  const registry = siteRegistry();
  if(url && (!name || name==='public')) {
    const address=parseWebURL(url);
    if(!['http:','https:'].includes(address.protocol))throw Error('Enter an HTTP(S) URL');
    return {name:'public',site:{publicWeb:true,start:address.href,origins:[]}};
  }
  name ||= 'demo';
  const site = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (!site || !Array.isArray(site.origins) || !allow(site, url || site.start)) {
    throw Error('Choose a registered site: '+Object.keys(registry).join(', ')+'. An operator can enroll additional exact origins in DOM_MIRROR_SITES.');
  }
  return {name, site};
}

// Headless Chromium announces itself as "HeadlessChrome" in the UA string
// and client hints; many sites (Google included) answer that with 429 or a
// wall. Present the ordinary desktop Chrome identity of the same version.
export function desktopIdentity(version,platform=process.platform){
  const major=String(version).split('.')[0];
  const os=platform==='darwin'?'Macintosh; Intel Mac OS X 10_15_7':platform==='win32'?'Windows NT 10.0; Win64; x64':'X11; Linux x86_64';
  const userAgent=process.env.DOM_MIRROR_USER_AGENT||'Mozilla/5.0 ('+os+') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'+major+'.0.0.0 Safari/537.36';
  const brands=[{brand:'Chromium',version:major},{brand:'Google Chrome',version:major},{brand:'Not_A Brand',version:'24'}];
  const platformName=platform==='darwin'?'macOS':platform==='win32'?'Windows':'Linux';
  return {userAgent,metadata:{brands,fullVersionList:brands.map(b=>({...b,version:b.brand==='Not_A Brand'?'24.0.0.0':String(version)})),platform:platformName,platformVersion:'',architecture:'x86',model:'',mobile:false}};
}

const browserLifecycle=createIdleBrowser({
  launch:()=>chromium.launch({
      executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
      chromiumSandbox: true,
      headless: true,
      // The page cannot make direct HTTP, HTTPS or WebSocket requests. Only the
      // allowlisted route handler below fetches upstream responses.
      proxy: {server: 'http://127.0.0.1:9', bypass: '<-loopback>'},
      // AutomationControlled sets navigator.webdriver=true, an instant bot signal.
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-blink-features=AutomationControlled'],
    }),
  hasSessions:()=>sessions.size>0,idleMs:browserIdleMs,
  onDisconnect:()=>{for(const session of sessions.values()){releaseResourceSession(session);resourceCache.releaseSession(session.id);}sessions.clear();},
  onError:()=>console.warn('Idle Chromium shutdown failed')
});
function getBrowser(){return browserLifecycle.get();}

async function fetchRoute(route, site) {
  const req = route.request();
  if (!allow(site, req.url())) return route.abort('blockedbyclient');
  const address = new URL(req.url());
  if (address.origin === 'https://demo.invalid') {
    const body = fixtures.get(address.pathname);
    return route.fulfill({status: body ? 200 : 404, contentType:'text/html; charset=utf-8', body:body || ''});
  }
  try {
    const headers = await req.allHeaders();
    for (const key of ['host','content-length','connection','transfer-encoding','proxy-authorization','accept-encoding']) delete headers[key];
    const response = await fetch(req.url(), {
      method:req.method(), headers, body:req.postDataBuffer() || undefined,
      redirect:'manual', signal:AbortSignal.timeout(12000),
    });
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      if (!allow(site,new URL(response.headers.get('location'), address).href)) {
        await response.body?.cancel();
        return route.abort('blockedbyclient');
      }
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body || []) {
      size += chunk.byteLength;
      if (size > maxResourceSize) throw Error('Resource too large');
      chunks.push(chunk);
    }
    const output = Object.fromEntries(response.headers);
    for (const key of ['content-encoding','content-length','transfer-encoding','connection','set-cookie']) delete output[key];
    const cookies = response.headers.getSetCookie();
    if (cookies.length) output['set-cookie'] = cookies.join('\n');
    await route.fulfill({status:response.status,headers:output,body:Buffer.concat(chunks)});
  } catch {
    await route.abort('failed').catch(() => {});
  }
}

export const recorder = rrwebBundle + `
;(() => {
  if (window.top !== window) {
    if(!${frameDomEnabled})return;
    // Same-origin descendants are already recorded by their nearest recorder.
    try{if(window.parent.document)return;}catch{}
  }
  const documentId=globalThis.crypto?.randomUUID?.()||Math.random().toString(36)+Date.now().toString(36);
  globalThis.__mirrorDocumentId=documentId;
  globalThis.__mirrorEmit=e=>__mirrorRecord(e,documentId);
  const start=()=>{
    if(document.readyState==='loading')return;
    document.removeEventListener('readystatechange',start);
    rrweb.record({
      emit: e => __mirrorEmit(e).catch(() => {}),
      maskInputOptions:{password:true}, recordCanvas:false, recordCrossOriginIframes:false,
      inlineStylesheet:true, inlineImages:false, recordAfter:'DOMContentLoaded',
      sampling:{mousemove:false,mouseInteraction:false,scroll:40,input:'all'}
    });
  };
  document.addEventListener('readystatechange',start);
  start();
})();`;

function onEvent(session,e) {
  if (e.type === 4) {
    session.meta = e;
    return;
  }
  if (e.type === 2) {
    resetNativeMedia(session.activeTab);
    session.generation++;
    resetHistory(session);
    session.oversize = false;
    if (session.meta) append(session, session.meta);
  }
  if (session.generation && !session.oversize) append(session,rewriteEvent(session,e));
  wake(session);
  if (session.bytes > maxEventBytes && !session.snapshotPending && Date.now()>=(session.snapshotRetryAt||0)) {
    session.snapshotPending = true;
    const generation=session.generation;
    session.page.evaluate(() => rrweb.record.takeFullSnapshot()).catch(() => {
      if(session.generation===generation){session.snapshotPending=false;session.snapshotRetryAt=Date.now()+1000;}
    });
  }
}

function append(session,event) {appendHistory(session,event);}

function tabInfo(session){
  return {active_tab:session.activeTab?.id,tabs:[...session.tabs.values()].map(t=>({id:t.id,url:t.page.url(),title:t.title||'',active:t===session.activeTab,can_back:!!t.canBack,can_forward:!!t.canForward})),...(session.profile?{profile:session.profile}:{})};
}
function wake(session){session.revision=(session.revision||0)+1;for(const fn of session.waiters)fn();}
// Read Chromium's own history, including same-document navigation. Only wake
// the mirror when the two availability flags change.
async function refreshNavigation(session,tab){
  if(!tab?.cdp||session.closing||tab.page.isClosed())return;
  const revision=tab.navRevision=(tab.navRevision||0)+1;
  try{
    const {currentIndex,entries}=await tab.cdp.send('Page.getNavigationHistory');
    if(tab.navRevision!==revision||session.closing)return;
    const back=currentIndex>0,forward=currentIndex+1<entries.length;
    if(back!==tab.canBack||forward!==tab.canForward){
      tab.canBack=back;tab.canForward=forward;wake(session);
    }
  }catch{}
}

function checkpoint(session){
  if(!session.profile||!session.profileReady||!session.context||!session.tabs.size)return Promise.resolve();
  if(session.checkpoint)return session.checkpoint;
  const work=(async()=>{
    const tabs=[...session.tabs.values()].map(t=>t.page.url());
    const active=Math.max(0,[...session.tabs.values()].indexOf(session.activeTab));
    const storageState=await session.context.storageState({indexedDB:true});
    saveProfile(session.owner,session.profile,session.name,{storageState,tabs,active});
  })();
  session.checkpoint=work;
  work.finally(()=>{if(session.checkpoint===work)session.checkpoint=null;}).catch(()=>{});
  return work;
}
function scheduleCheckpoint(session){
  if(!session.profile||!session.profileReady||session.closing||session.checkpointTimer)return;
  session.checkpointTimer=setTimeout(()=>{
    session.checkpointTimer=null;
    checkpoint(session).catch(()=>console.warn('Browser profile checkpoint failed'));
  },1200);
  session.checkpointTimer.unref?.();
}
function closeSession(session){
  if(session.closePromise)return session.closePromise;
  if(sessions.get(session.id)!==session)return Promise.resolve();
  session.closing=true;releaseResourceSession(session);clearTimeout(session.checkpointTimer);wake(session);
  session.closePromise=(async()=>{
    try{
      if(session.profile){
        try{if(session.checkpoint)await session.checkpoint;await checkpoint(session);}
        catch{console.warn('Browser profile final checkpoint failed');}
      }
      await session.context?.close().catch(()=>{});
    }finally{for(const tab of session.tabs.values())tab.resourceCapture?.close();resourceCache.releaseSession(session.id);if(sessions.get(session.id)===session)sessions.delete(session.id);browserLifecycle.schedule();}
  })();
  return session.closePromise;
}
const reap=setInterval(()=>{
  const now=Date.now();
  for(const session of sessions.values()){
    if(session.closing||session.returning||session.busy)continue;
    if(!session.clientHandoff&&((!session.viewerCount&&now-session.used>idleTimeout)||(!session.profile&&now-session.created>lifetime)))void serial(session,()=>closeSession(session));
    else if(session.profile&&!session.closing)checkpoint(session).catch(()=>console.warn('Browser profile checkpoint failed'));
  }
},15000);
reap.unref();
async function waitSnapshot(session,minimum=0){
  const until=Date.now()+3000;
  while((session.generation<=minimum||session.oversize)&&!session.closing&&Date.now()<until)await new Promise(r=>setTimeout(r,25));
  if(session.generation<=minimum)session.oversize=true;
}
function registerTab(session,page){
  for(const t of session.tabs.values())if(t.page===page)return t;
  if(session.closing||session.tabs.size>=MAX_TABS){void page.close().catch(()=>{});return null;}
  const tab={id:randomBytes(12).toString('base64url'),page,title:'',cdp:null};
  session.tabs.set(tab.id,tab);
  if(session.openSockets)page.on('websocket',ws=>{session.openSockets.add(ws);ws.once('close',()=>session.openSockets.delete(ws));});
  captureTab(session,tab,wake);
  if(frameDomEnabled)tab.frameMirror=new FrameMirror({page,
    active:()=>session.activeTab===tab&&!session.closing&&!session.oversize,
    emit:e=>{append(session,e);wake(session)},
    rewrite:(e,state)=>rewriteFrameEvent(session,e,state.frame.url(),state.resourceIndex)
  });
  page.setDefaultTimeout(5000);
  page.on('frameattached',()=>{if(session.activeTab===tab){session.axEpoch++;wake(session);}});
  page.on('framedetached',frame=>{tab.frameMirror?.remove(frame);disposeFrameTarget(tab,frame);if(session.activeTab===tab){session.axEpoch++;wake(session);}});
  page.on('framenavigated',frame=>{
    if(session.clientHandoff)rememberOrigin(session,frame.url());
    if(frame!==page.mainFrame()){
      tab.frameMirror?.remove(frame);disposeFrameTarget(tab,frame);
      if(session.activeTab===tab){session.axEpoch++;wake(session);}
      return;
    }
    void refreshNavigation(session,tab);
    tab.frameMirror?.reset(null);resetNativeMedia(tab);
    if(session.activeTab===tab){
      session.axEpoch++;
      session.generation++;
      resetHistory(session);session.meta=undefined;
      session.oversize=true;session.sequence++;wake(session);
      const gen=session.generation;
      const timer=setTimeout(()=>{
        if(session.activeTab===tab&&session.generation===gen&&session.oversize&&!session.closing)
          void page.evaluate(()=>globalThis.rrweb?.record?.takeFullSnapshot?.()).catch(()=>{});
      },160);
      timer.unref?.();
    }
    scheduleCheckpoint(session);
  });
  page.on('domcontentloaded',()=>{void refreshNavigation(session,tab);void page.title().then(t=>{tab.title=t;wake(session);}).catch(()=>{});});
  page.on('close',()=>{
    for(const frame of tab.frameTargets?.keys()||[])disposeFrameTarget(tab,frame);
    session.tabs.delete(tab.id);wake(session);scheduleCheckpoint(session);
    if(session.activeTab===tab&&!session.closing)void serial(session,async()=>{
      if(session.activeTab!==tab)return;
      const next=session.tabs.values().next().value;
      if(next)await activateTab(session,next);
      else await closeSession(session);
    }).catch(()=>{});
  });
  tab.ready=session.context.newCDPSession(page).then(async cdp=>{
    tab.cdp=cdp;
    if(session.identity)await cdp.send('Emulation.setUserAgentOverride',{userAgent:session.identity.userAgent,acceptLanguage:session.identity.acceptLanguage||'en-US,en;q=0.9',...(session.identity.metadata?{userAgentMetadata:session.identity.metadata}:{})});
    await cdp.send('Accessibility.enable');await refreshNavigation(session,tab);return cdp;
  });
  tab.ready.catch(()=>{});
  wake(session);return tab;
}
async function activateTab(session,tab){
  if(!tab||tab.page.isClosed())throw Error('Unknown or closed browser tab');
  const cdp=await tab.ready;
  if(session.activeTab===tab&&session.cdp===cdp)return;
  const previous=session.page?.viewportSize();
  session.activeTab=tab;session.page=tab.page;session.cdp=cdp;
  session.axEpoch++;session.generation++;session.sequence++;
  resetHistory(session);session.meta=undefined;session.oversize=true;
  session.wasPixelFallback=false;session.hasPixels=false;session.snapshotPending=false;
  await tab.page.bringToFront().catch(()=>{});
  if(previous){const current=tab.page.viewportSize();if(current&&(current.width!==previous.width||current.height!==previous.height))await tab.page.setViewportSize(previous);}
  const floor=session.generation;
  const hasRecorder=await tab.page.evaluate(()=>{
    if(typeof globalThis.rrweb?.record?.takeFullSnapshot!=='function')return false;
    rrweb.record.takeFullSnapshot();return true;
  }).catch(()=>false);
  if(hasRecorder)await waitSnapshot(session,floor);
  wake(session);scheduleCheckpoint(session);
}
async function navigateTab(session,tab,url,commitOnly=false){
  if(url!=='about:blank'){
    if(!allow(session.site,url))throw Error('Address is outside the registered site origins');
    if(session.site.publicWeb)await resolvePublic(new URL(url).hostname);
  }
  const response=await tab.page.goto(url,{waitUntil:commitOnly?'commit':'domcontentloaded',timeout:commitOnly?20000:16000});
  if(commitOnly){
    if(response&&response.status()>=400)throw Error('Upstream navigation HTTP '+response.status());
    // The viewer receives the recorder as it becomes ready. Do not wait
    // for third-party deferred scripts or build an AX tree before handoff.
    wake(session);return;
  }
  tab.title=await tab.page.title().catch(()=>tab.title);
  if(session.activeTab===tab&&session.oversize){
    const floor=session.generation;
    const ok=await tab.page.evaluate(()=>{if(typeof globalThis.rrweb?.record?.takeFullSnapshot!=='function')return false;rrweb.record.takeFullSnapshot();return true;}).catch(()=>false);
    if(ok)await waitSnapshot(session,floor);
  }
  wake(session);scheduleCheckpoint(session);
}
async function addTab(session,url,activate=true,commitOnly=false){
  if(session.tabs.size>=MAX_TABS)throw Error('Browser tab limit reached');
  const page=await session.context.newPage();
  const tab=registerTab(session,page);
  if(!tab)throw Error('Browser tab limit reached');
  try{
    if(activate)await activateTab(session,tab);
    await navigateTab(session,tab,url,commitOnly);
    return tab;
  }catch(e){await page.close().catch(()=>{});throw e;}
}
async function openProfile(owner,args,handoff=null){
  const profile=validateProfile(args.profile);
  if(profile){
    const previous=loadLast(owner,profile);
    if(args.resume===true&&!args.url&&!args.service&&previous){
      if(previous.scope==='public'){const state=loadProfile(owner,profile,'public');const url=state?.tabs?.[state.active];args={...args,url:typeof url==='string'&&url!=='about:blank'?url:previous.url,service:'public'};}
      else args={...args,service:previous.scope};
    }
  }
  const {name,site}=serviceFor(args.service,args.url);
  if(site.publicWeb)await resolvePublic(new URL(site.start).hostname);
  const target=args.url||site.start;
  const key=profile?profileKey(owner,profile,name):undefined;
  const closing=key&&[...sessions.values()].find(s=>s.profileKey===key&&s.closing);
  if(closing?.closePromise)await closing.closePromise;
  const existing=key&&[...sessions.values()].find(s=>s.profileKey===key&&!s.closing&&s.context);
  if(existing){
    return serial(existing,async()=>{
      existing.used=Date.now();
      if(args.resume!==true&&existing.page.url()!==target)await navigateTab(existing,existing.activeTab,target);
      saveLast(owner,profile,name,existing.page.url()==='about:blank'?site.start:existing.page.url());
      return summarize(existing);
    });
  }
  if(!browserCapacity(sessions,owner).availableSlots)throw Error('Browser session capacity reached. Close an unused session or remain in local mode.');
  const saved=profile?loadProfile(owner,profile,name):null;
  const session={
    id:capability(24),owner,name,site,profile,profileKey:key,opening:true,
    created:Date.now(),used:Date.now(),generation:0,axEpoch:0,sequence:0,events:[],bytes:0,
    queue:Promise.resolve(),waiters:new Set(),tabs:new Map(),activeTab:null,oversize:true
  };
  sessions.set(session.id,session);
  try{
    const browser=await getBrowser();
    const proxy=site.publicWeb?{server:(await publicProxy()).url,bypass:'<-loopback>'}:undefined;
    const env=clientEnvironment(handoff?.environment);
    const identity={...desktopIdentity(browser.version()),...env};
    // Do not invent desktop Chrome client hints for a different client UA.
    if(env.userAgent)delete identity.metadata;
    const context=await browser.newContext({viewport:{width:920,height:650},userAgent:identity.userAgent,locale:env.locale||'en-US',...(env.timezoneId?{timezoneId:env.timezoneId}:{}),serviceWorkers:site.publicWeb?'allow':'block',acceptDownloads:false,...(proxy?{proxy}:{}),...(handoff?{storageState:handoff.storageState}:saved?{storageState:saved.storageState}:{})});
    session.context=context;registerResourceSession(session);
    if(handoff){
      session.clientHandoff=true;
      session.pendingWrites=new Set();session.openSockets=new Set();
      context.on('request',request=>{if(!['GET','HEAD','OPTIONS'].includes(request.method()))session.pendingWrites.add(request)});
      for(const event of ['requestfinished','requestfailed'])context.on(event,request=>session.pendingWrites.delete(request));
    }

    if(!site.publicWeb){
      await context.route('**/*',route=>fetchRoute(route,site));
      await context.routeWebSocket('**/*',route=>route.close());
    }
    await context.exposeBinding('__mirrorRecord',(source,e,documentId)=>{
      const tab=session.activeTab;
      if(tab?.page!==source.page)return;
      if(source.frame===source.page.mainFrame()){
        onEvent(session,e);
        if(e.type===2)tab.frameMirror?.reset(documentId);
      }else if(tab.frameMirror)return tab.frameMirror.enqueue(source.frame,e,documentId);
    });
    await context.addInitScript({content:recorder});
    session.identity=identity;
    context.on('page',page=>registerTab(session,page));
    const urls=saved?saved.tabs.filter(u=>typeof u==='string'&&(u==='about:blank'||allow(site,u))).slice(0,MAX_TABS):[];
    const index=Math.max(0,Math.min(urls.length-1,Number.isInteger(saved?.active)?saved.active:0));
    const start=args.resume===true&&urls.length?urls[index]:target;
    const first=await addTab(session,start,true,Boolean(handoff));
    if(urls.length>1){
      for(let i=0;i<urls.length&&session.tabs.size<MAX_TABS;i++){
        if(i===index)continue;
        try{await addTab(session,urls[i],false);}catch{}
      }
    }
    if(profile){session.profileReady=true;await checkpoint(session);saveLast(owner,profile,name,first.page.url()==='about:blank'?site.start:first.page.url());}
    if(handoff){
      session.forcePixels=handoff.mode==='pixels';session.displayRevision=1;
      wake(session);
      return {session_id:session.id,url:first.page.url(),generation:session.generation,...tabInfo(session)};
    }
    return summarize(session);
  }catch(error){session.profile=undefined;await closeSession(session);throw error;}finally{session.opening=false;}
}
// Internal adapter entrypoint: fresh ephemeral context, no profile on disk.
export async function openHandoff(owner,args,storageState,mode='dom',environment){
 if(!['dom','pixels'].includes(mode))throw Error('Invalid display mode');
 return openProfile(owner,{url:args.url,...(args.service?{service:args.service}:{})},{storageState,mode,environment});
}
// Serialize the inverse handoff behind already submitted browser actions.
// Never issue the client capability until the server context has closed.
export async function returnHandoff(owner,id,prepare,{idleMs=0}={}){
  const session=owned(owner,id,undefined,!idleMs);
  if(idleMs&&!idleReturnEligible(session,idleMs))throw Error('Browser session is not idle');
  const activity=session.activityVersion||0;
  if(!session.clientHandoff||session.profile)throw Error('Not a client-first session');
  if(session.returning)throw Error('Browser transfer is already in progress');
  session.returning=true;
  try{
    return await serial(session,async()=>{
      if(session.closing||sessions.get(id)!==session)throw Error('Browser session is closed');
      if(session.tabs.size!==1)throw Error('Перед возвратом оставь одну вкладку.');
      const until=Date.now()+8000;
      while(session.pendingWrites.size&&Date.now()<until)await new Promise(r=>setTimeout(r,100));
      if(session.pendingWrites.size)throw Error('Сайт ещё завершает отправку данных. Повтори переключение.');
      const url=session.page.url();
      if(idleMs&&!await pageCanReturn(session.page,session.context))throw Error('Page state is not safe to reload');
      const state=await (idleMs?withDeadline(session.context.storageState(),5000):session.context.storageState());
      if(idleMs&&(!storageCanReturn(url,state)||session.viewerCount||session.busy>1||session.multipleOrigins||session.openSockets?.size||(session.activityVersion||0)!==activity))throw Error('Browser state changed or cannot be preserved');
      if(session.page.url()!==url||session.tabs.size!==1||session.pendingWrites.size)throw Error('Страница изменилась при передаче. Повтори переключение.');
      // Validate the bounded state before relinquishing ownership.
      const payload=prepare(url,state);
      // Mark closing first so closing a page cannot schedule another tab.
      session.closing=true;
      try{await session.context.close()}
      catch(e){
        session.closing=false;
        throw e;
      }
      await closeSession(session);
      return payload;
    });
  }finally{session.returning=false}
}
export async function open(owner,args){
  const profile=validateProfile(args.profile);
  if(!profile)return openProfile(owner,args);
  const key=profileKey(owner,profile),previous=profileLocks.get(key)||Promise.resolve();
  const work=previous.catch(()=>{}).then(()=>openProfile(owner,args));
  profileLocks.set(key,work);
  try{return await work;}finally{if(profileLocks.get(key)===work)profileLocks.delete(key);}
}

function owned(owner,id,siteName,touch=true) {
  const session=sessions.get(id);
  if (!session || session.closing || session.owner!==owner || (siteName && session.name!==siteName) || !session.context) throw Error('Unknown or expired browser session');
  if(touch){session.used=Date.now();session.activityVersion=(session.activityVersion||0)+1;}
  return session;
}

function serial(session,fn) {
  session.busy=(session.busy||0)+1;
  const task=session.queue.then(fn).finally(()=>{session.busy--;});
  session.queue=task.catch(()=>{});
  return task;
}

async function summarize(session,args={}){
  const {page,generation}=session;
  let epoch,docs;
  // Initial frame attachment may race an AX query. Re-read boundedly rather
  // than returning actionable references into a superseded document.
  for(let attempt=0;attempt<5;attempt++){
    epoch=session.axEpoch;docs=await collectAX(session);
    if(epoch===session.axEpoch)break;
    await new Promise(r=>setTimeout(r,40));
  }
  const stable=epoch===session.axEpoch;
  const interactive=new Set(['button','link','heading','textbox','searchbox','checkbox','radio','switch','combobox','listbox','option','menuitem','slider','spinbutton','tab','treeitem']);
  const usable=n=>!n.ignored&&!['none','generic','InlineTextBox','LineBreak'].includes(n.role?.value);
  const all=docs.map(doc=>({...doc,nodes:doc.nodes.filter(usable)}));
  const frameInfo=all.map(doc=>({id:doc.frameId,url:doc.url,nodes:doc.nodes.length,main:doc.root}));
  const chosen=args.frame_id?all.filter(doc=>doc.frameId===args.frame_id):all;
  if(!chosen.length)throw Error('Unknown or detached accessibility frame');
  const limit=Number.isInteger(args.limit)?Math.max(1,Math.min(200,args.limit)):160;
  const offset=Number.isInteger(args.offset)?Math.max(0,args.offset):0;
  let candidates=[];
  if(args.frame_id||offset||args.limit!==undefined){
    candidates=chosen.flatMap(doc=>doc.nodes.map(node=>({doc,node}))).slice(offset,offset+limit);
  }else{
    // Reserve room for nested documents even on a large main page.
    const lists=chosen.map(doc=>doc.nodes.map(node=>({doc,node})));
    const main=lists.shift()||[];
    const reserve=lists.length?Math.min(limit-1,lists.reduce((n,v)=>n+Math.min(v.length,24),0)):0;
    candidates=main.splice(0,limit-reserve);
    while(candidates.length<limit&&lists.some(v=>v.length)){
      for(const list of lists)if(list.length&&candidates.length<limit)candidates.push(list.shift());
    }
    if(candidates.length<limit)candidates.push(...main.slice(0,limit-candidates.length));
  }
  if(session.axTargetsEpoch!==epoch){session.axTargets=new Map();session.axTargetsEpoch=epoch;}
  const lines=[];
  for(const {doc,node} of candidates){
    const role=node.role?.value,item={role,name:String(node.name?.value||'').slice(0,500)};
    if(!doc.root)item.frame_id=doc.frameId;
    if(node.value?.value!==undefined&&!node.properties?.some(p=>p.name==='protected'&&p.value?.value))item.value=String(node.value.value).slice(0,500);
    for(const prop of node.properties||[])if(['checked','selected','expanded','disabled','level'].includes(prop.name))item[prop.name]=prop.value?.value;
    if(stable&&interactive.has(role)&&node.backendDOMNodeId){
      if(doc.root)item.ref=epoch+'.a'+node.backendDOMNodeId;
      else{
        item.ref=epoch+'.f'+doc.frameId+'.'+node.backendDOMNodeId;
        if(session.axTargets.size<8192)session.axTargets.set(item.ref,{cdp:doc.cdp,frame:doc.frame,frameId:doc.frameId,backendNodeId:node.backendDOMNodeId});
        else delete item.ref;
      }
    }
    if(role!=='StaticText'||item.name)lines.push(item);
  }
  const total=chosen.reduce((n,d)=>n+d.nodes.length,0);
  return {session_id:session.id,service:session.name,url:page.url(),generation,...tabInfo(session),frames:frameInfo,nodes:lines,total,offset,truncated:!stable||offset+candidates.length<total};
}

// Coordinates are CSS pixels in the real Chromium viewport, never client pixels.
async function pixelRegions(session,full=false){
  const page=session.page;
  const geometry=await page.evaluate(({whole,resourceMode,frameMode,semanticIds,nativeMedia})=>{
    const nativeSources=new Map(nativeMedia);
    const W=innerWidth,H=innerHeight;
    const bounds=el=>{
      const r=el.getBoundingClientRect();
      const x=Math.max(0,Math.floor(r.left)),y=Math.max(0,Math.floor(r.top));
      const width=Math.min(W,Math.ceil(r.right))-x,height=Math.min(H,Math.ceil(r.bottom))-y;
      const style=getComputedStyle(el);
      if(width<2||height<2||style.visibility==='hidden'||Number(style.opacity)===0||style.display==='none')return null;
      // Ignore transparent/offscreen/covered embeds. The old count-only
      // fallback converted complex news sites to a full screenshot.
      const nodeId=globalThis.rrweb?.record?.mirror?.getId(el);
      if(el.tagName==='VIDEO'&&nativeSources.has(nodeId)&&nativeSources.get(nodeId)===el.currentSrc&&!el.srcObject)return null;
      if(frameMode&&el.tagName==='IFRAME'){
        if(semanticIds.includes(nodeId))return null;
        try{if(el.contentDocument&&rrweb.record.mirror.getId(el.contentDocument)>0)return null}catch{}
      }
      if(!resourceMode)return {x,y,width,height,nodeId};
      if(!Number.isInteger(nodeId)||nodeId<=0)return null;
      const visible=[[x+width/2,y+height/2],[x+1,y+1],[x+width-1,y+height-1]].some(([cx,cy])=>{
        const top=document.elementFromPoint(cx,cy);return top===el||el.contains(top);
      });
      return visible?{x,y,width,height,nodeId}:null;
    };
    let regions=whole?[{x:0,y:0,width:W,height:H}]:[...document.querySelectorAll('canvas,video,iframe,object,embed')].map(bounds).filter(Boolean);
    if(resourceMode)regions=regions.sort((a,b)=>b.width*b.height-a.width*a.height).slice(0,8);
    else if(regions.length>8)regions=[{x:0,y:0,width:W,height:H}];
    return {regions,W,H,scrollX,scrollY};
  },{whole:full,resourceMode:Boolean(resourceOrigin),frameMode:frameDomEnabled,semanticIds:session.activeTab?.frameMirror?.readyIds()||[],nativeMedia:readyMedia(session.activeTab,session.generation)});
  session.hasPixels=geometry.regions.length>0;
  let remaining=full?520000:300000;
  const result=[];
  for(const rect of geometry.regions){
    if(remaining<4000)break;
    try {
      const clip={x:geometry.scrollX+rect.x,y:geometry.scrollY+rect.y,width:rect.width,height:rect.height,scale:1};
      let shot=await session.cdp.send('Page.captureScreenshot',{format:'jpeg',quality:60,fromSurface:true,captureBeyondViewport:false,clip});
      if(shot.data.length>remaining)shot=await session.cdp.send('Page.captureScreenshot',{format:'jpeg',quality:35,fromSurface:true,captureBeyondViewport:false,clip:{...clip,scale:0.65}});
      if(shot.data.length>remaining)continue;
      remaining-=shot.data.length;
      result.push({...rect,jpeg:shot.data});
    }catch{}
  }
  return {regions:result,viewport:{width:geometry.W,height:geometry.H},full:full||(!resourceOrigin&&geometry.regions.some(r=>r.width===geometry.W&&r.height===geometry.H))};
}

function changes(session,after) {
  if(session.oversize)return {session_id:session.id,generation:session.generation,url:session.page.url(),cursor:session.sequence,reset:true,more:false,events:[],fallback:true};
  const events=session.events;
  const reset=after===undefined||!events.length||after<events[0].seq||after>session.sequence;
  const start=reset?0:events.findIndex(e=>e.seq>after);
  const batch=[];
  let bytes=0;
  let cursor=reset?0:after;
  if(start>=0)for(let i=start;i<events.length;i++){
    const entry=events[i];
    if(batch.length && bytes+entry.bytes>maxWireSize)break;
    batch.push(readEvent(entry));bytes+=entry.bytes;cursor=entry.seq;
  }
  return {session_id:session.id, generation:session.generation, url:session.page.url(),
    cursor,reset,more:cursor<session.sequence,events:batch};
}

export async function snapshot(owner,args,siteName){
  const session=owned(owner,args.session_id,siteName);
  if(args.view!=='dom')return readSnapshot(owner,args,siteName,session);
  session.domReads??=new Map();
  const key=session.activeTab?.id+':'+String(args.after)+':'+Boolean(args.immediate);
  const existing=session.domReads.get(key);if(existing)return existing;
  const work=readSnapshot(owner,args,siteName,session);
  session.domReads.set(key,work);
  try{return await work;}finally{if(session.domReads.get(key)===work)session.domReads.delete(key);}
}
async function readSnapshot(owner,args,siteName,session){
  if(!args.immediate && args.view==='dom' && !session.hasPixels && !session.oversize && !session.forcePixels && args.after===session.sequence && session.waiters.size<2) {
    // Long-poll outside the action queue so an idle viewer never blocks input.
    await new Promise(resolve=>{
      const wake=()=>{clearTimeout(timer);session.waiters.delete(wake);resolve();};
      const timer=setTimeout(wake,5000);
      session.waiters.add(wake);
    });
    owned(owner,args.session_id,siteName);
  }
  return serial(session,async()=>{
    if(args.view==='dom'){
      // V2 serves missing assets lazily; capture is only an optimization.
      if(resourceOrigin&&!resourceProxyV2&&(args.after===undefined||args.after!==session.sequence))await session.activeTab?.resourceCapture?.waitIdle(800);
      const batch=changes(session,args.after);
      const pixels=await pixelRegions(session,Boolean(batch.fallback||session.forcePixels));
      if(pixels.full){batch.fallback=true;batch.events=[];batch.reset=true;batch.fallback_reason=session.forcePixels?'manual':'auto';}
      else if(session.wasPixelFallback){Object.assign(batch,changes(session,undefined));}
      session.wasPixelFallback=Boolean(batch.fallback);
      return {structured:{session_id:session.id,generation:session.generation,...tabInfo(session)},meta:{mirror:{...batch,...tabInfo(session),viewport:session.page.viewportSize(),pixels,display_revision:session.displayRevision||0,...(nativeMediaEnabled?{native_media:true}:{}),...(resourceOrigin?{resourceOrigin,resourceRevision:session.activeTab?.resourceRevision||0}:{})}}};
    }
    if(args.view==='visual'){
      const pixels=await pixelRegions(session,true);
      return {structured:await summarize(session),image:pixels.regions[0]?.jpeg};
    }
    return {structured:await summarize(session,args)};
  });
}

// Long-lived subscription to the actual recorder. No request-per-frame
// transport. Only graphical content needs a bounded sampling cadence.
function waitForMirror(session,revision,signal,ms){
  if(signal.aborted||session.revision!==revision||session.closing)return Promise.resolve();
  return new Promise(resolve=>{
    let timer;
    const finish=()=>{clearTimeout(timer);session.waiters.delete(finish);signal.removeEventListener('abort',finish);resolve();};
    timer=setTimeout(finish,ms);session.waiters.add(finish);signal.addEventListener('abort',finish,{once:true});
    if(signal.aborted||session.revision!==revision||session.closing)finish();
  });
}
export function capacity(owner){return browserCapacity(sessions,owner);}
export function validateSession(owner,id){owned(owner,id);}
export function idleHandoff(owner,id,idleMs){const s=sessions.get(id);return Boolean(s&&s.owner===owner&&idleReturnEligible(s,idleMs));}
export async function expireHandoff(owner,id){const s=sessions.get(id);if(s&&s.owner===owner&&s.clientHandoff&&!s.returning)await serial(s,()=>closeSession(s));}
export async function observeMirror(owner,id,after,signal,send){
  const session=owned(owner,id);
  session.viewerCount=(session.viewerCount||0)+1;
  let cursor=after,previous=null,lastWrite=Date.now();
  try{while(!signal.aborted){
    owned(owner,id);
    const revision=session.revision;
    const result=await snapshot(owner,{session_id:id,view:'dom',after:cursor,immediate:true});
    const frame=result.meta.mirror;
    cursor=frame.cursor;
    const value=mirrorIdentity(frame);
    if(!sameMirror(value,previous)){await send('mirror',id+':'+cursor,frame);previous=value;lastWrite=Date.now();}
    else if(Date.now()-lastWrite>=10000){await send('heartbeat','',{});lastWrite=Date.now();}
    if(frame.more)continue;
    await waitForMirror(session,revision,signal,session.hasPixels||session.forcePixels||session.oversize?180:10000);
  }}finally{session.viewerCount--;session.used=Date.now();session.activityVersion=(session.activityVersion||0)+1;}
}
export async function act(owner,args,siteName) {
  const session=owned(owner,args.session_id,siteName);
  if(session.returning)throw Error('Browser ownership is being transferred');
  // The viewer already receives the authoritative DOM stream. Its input
  // receipt must not rebuild the accessibility tree on every pointer event.
  // Preserve full summaries for existing consumers unless they opt in.
  const reply=()=>args.ui_ack===true?{ok:true,session_id:session.id,generation:session.generation,...tabInfo(session)}:summarize(session);
  return serial(session,async()=>{
    if(args.expected_tab&&args.expected_tab!==session.activeTab?.id)throw Error('Active browser tab changed; read browser_snapshot again');
    if(args.action==='tab_new'){
      await addTab(session,args.url||(session.site.publicWeb?'about:blank':session.site.start),true);
      return reply();
    }
    if(args.action==='tab_select'){
      const tab=session.tabs.get(args.tab_id);
      if(!tab)throw Error('Unknown browser tab');
      await activateTab(session,tab);return reply();
    }
    if(args.action==='tab_close'){
      const tab=session.tabs.get(args.tab_id||session.activeTab?.id);
      if(!tab)throw Error('Unknown browser tab');
      if(session.tabs.size===1){
        await navigateTab(session,tab,session.site.publicWeb?'about:blank':session.site.start);
      }else{
        if(tab===session.activeTab)await activateTab(session,[...session.tabs.values()].find(t=>t!==tab));
        await tab.page.close();
      }
      scheduleCheckpoint(session);return reply();
    }
    if(args.action==='close'){
      await closeSession(session);
      return {session_id:session.id,closed:true};
    }
    if(args.action==='media')return applyMediaAction(session,args);
    if(args.action==='display'){
      resetNativeMedia(session.activeTab);
      if(!['dom','pixels'].includes(args.value))throw Error('Invalid display mode');
      session.forcePixels=args.value==='pixels';
      session.displayRevision=(session.displayRevision||0)+1;
      // Manual switch back to DOM: retry a full snapshot even after an
      // automatic (oversize) fallback.
      if(!session.forcePixels&&session.oversize){
        const floor=session.generation;
        const ok=await session.page.evaluate(()=>{if(typeof globalThis.rrweb?.record?.takeFullSnapshot!=='function')return false;rrweb.record.takeFullSnapshot();return true;}).catch(()=>false);
        if(ok)await waitSnapshot(session,floor);
      }
      // Presentation changes do not need an accessibility-tree round trip.
      wake(session);return {session_id:session.id,generation:session.generation,...tabInfo(session),display_mode:args.value,display_revision:session.displayRevision};
    }
    if(args.action==='resize'){
      const {width,height}=args;
      if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>3840||height>2160)throw Error('Invalid viewport dimensions');
      const old=session.page.viewportSize();
      if(old.width!==width||old.height!==height)await session.page.setViewportSize({width,height});
      return {session_id:session.id,generation:session.generation,viewport:session.page.viewportSize()};
    }
    if(args.action==='scroll_to'){
      const match=/^(\d+)\.d(\d+)$/.exec(args.target||'');
      if(!match||Number(match[1])!==session.generation)throw Error('Stale scroll target');
      const x=Number(args.x),y=Number(args.y);
      if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(x)>10000000||Math.abs(y)>10000000)throw Error('Invalid scroll position');
      const id=Number(match[2]),edit_id=String(args.edit_id||'').slice(0,96);
      const nodeRef=session.activeTab?.frameMirror?.resolve(id)||{frame:session.page.mainFrame(),localId:id};
      const result=await nodeRef.frame.evaluate(async ({id,x,y,edit_id})=>{
        const node=rrweb.record.mirror.getNode(id);
        if(!node)throw Error('Scroll target no longer exists');
        const target=node.nodeType===9?node.defaultView:node;
        if(typeof target?.scrollTo!=='function')throw Error('Node cannot scroll');
        target.scrollTo({left:x,top:y,behavior:'instant'});
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const actual={id,x:node.nodeType===9?target.scrollX:target.scrollLeft,y:node.nodeType===9?target.scrollY:target.scrollTop,edit_id};
        if(edit_id)await globalThis.__mirrorEmit({type:5,timestamp:Date.now(),data:{tag:'dom-mirror-scroll-ack',payload:actual}});
        return actual;
      },{id:nodeRef.localId,x,y,edit_id});
      return {session_id:session.id,generation:session.generation,scroll:{...result,id}};
    }

    if(['click_at','move','down','up','wheel'].includes(args.action)){
      const vp=session.page.viewportSize();
      const x=Number(args.x),y=Number(args.y);
      if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0||x>=vp.width||y>=vp.height)throw Error('Coordinates outside current viewport');
      if(args.action==='click_at')await session.page.mouse.click(x,y);
      else if(args.action==='move')await session.page.mouse.move(x,y);
      else if(args.action==='down'){await session.page.mouse.move(x,y);await session.page.mouse.down();}
      else if(args.action==='up'){await session.page.mouse.move(x,y);await session.page.mouse.up();}
      else {await session.page.mouse.move(x,y);await session.page.mouse.wheel(Math.max(-2000,Math.min(2000,Number(args.dx)||0)),Math.max(-2000,Math.min(2000,Number(args.dy)||0)));}
      if(args.action==='wheel'&&args.edit_id)return {session_id:session.id,generation:session.generation};
      return reply();
    }
    if(args.action==='key'){
      if(!['Enter','Escape','Tab','Shift+Tab','Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Backspace','Delete'].includes(args.key))throw Error('Unsupported key');
      await session.page.keyboard.press(args.key);return reply();
    }
    if(args.action==='type'){await session.page.keyboard.insertText(String(args.value||'').slice(0,4096));return reply();}
    if(['back','forward','reload'].includes(args.action)){
      const opt={waitUntil:'domcontentloaded',timeout:16000};
      if(args.action==='back')await session.page.goBack(opt);
      else if(args.action==='forward')await session.page.goForward(opt);
      else await session.page.reload(opt);
      await refreshNavigation(session,session.activeTab);
    }else if(args.action==='navigate'){
      await navigateTab(session,session.activeTab,args.url);
      await refreshNavigation(session,session.activeTab);
    }else{
      if(/^\d+\.f[\w-]+\.\d+$/.test(args.target||'')){
        const frameTarget=session.axTargets?.get(args.target);
        if(!frameTarget||session.axTargetsEpoch!==session.axEpoch)throw Error('Stale frame element. Read browser_snapshot again.');
        await nativeAction(session,frameTarget.backendNodeId,args,frameTarget);
        return reply();
      }
      const match=/^(\d+)\.([ad])(\d+)$/.exec(args.target||'');
      if(!match||Number(match[1])!==(match[2]==='a'?session.axEpoch:session.generation))throw Error('Stale element. Read browser_snapshot again.');
      const rrid=Number(match[3]);
      if(match[2]==='a'){
        await nativeAction(session,rrid,args);
        return reply();
      }
      const nodeRef=session.activeTab?.frameMirror?.resolve(rrid)||{frame:session.page.mainFrame(),localId:rrid};
      const handle=await nodeRef.frame.evaluateHandle(id=>rrweb.record.mirror.getNode(id),nodeRef.localId);
      try{
        const el=handle.asElement();
        if(!el)throw Error('Element no longer exists');
        switch(args.action){
          case 'click': await el.click({timeout:4000});break;
          case 'fill': {
            await el.fill(args.value,{timeout:4000});
            if(args.edit_id){
              // The recorder observes setters on a zero-delay timer. Place
              // the receipt after them, in the same ordered event stream.
              await nodeRef.frame.evaluate(async ({id,edit_id})=>{
                await new Promise(resolve=>setTimeout(resolve,0));
                const node=rrweb.record.mirror.getNode(id);
                if(!node)return;
                const password=node.tagName==='INPUT'&&node.type==='password';
                const value=String(node.value??node.textContent??'');
                await globalThis.__mirrorEmit({type:5,timestamp:Date.now(),data:{
                  tag:'dom-mirror-input-ack',payload:{id,edit_id,...(password?{masked:true}:{value})}
                }});
              },{id:nodeRef.localId,edit_id:args.edit_id});
              return {session_id:session.id,generation:session.generation,edit_id:args.edit_id};
            }
            break;
          }
          case 'select': await el.selectOption(args.value,{timeout:4000});break;
          case 'focus': await el.focus();break;
          case 'press': if(!['Enter','Escape','Tab','Shift+Tab','Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End'].includes(args.key))throw Error('Unsupported key');await el.press(args.key,{timeout:4000});break;
          default:throw Error('Unsupported action');
        }
      }finally{await handle.dispose();}
    }
    return reply();
  }).finally(()=>{scheduleCheckpoint(session);wake(session);});
}

export async function shutdown() {
  clearInterval(reap);
  await Promise.all([...sessions.values()].map(closeSession));
  await browserLifecycle.shutdown();
  await closeResourceProxy();
  await closePublicProxy();
}

// Agent-tool port (agent-tools.mjs). Runs fn in the session's action queue
// with the same checkpoint/wake discipline as act(); the widget path is untouched.
export function withSession(owner,id,siteName,fn){
  const session=owned(owner,id,siteName);
  return serial(session,()=>fn(session)).finally(()=>{scheduleCheckpoint(session);wake(session);});
}
export function sessionTabs(session){return tabInfo(session);}
