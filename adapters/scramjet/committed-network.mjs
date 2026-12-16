// Native requests keep their original browser dispatch. An internal proxy-URL
// token connects synchronous source admission to the parent-owned request and
// cookie-persistence pipeline. Tokens are removed before URL parsing/dispatch.
export const COMMITTED_ADMISSION_PARAMETER = '$dba';
const pending = reason => Object.assign(new Error('Committed transfer has an unresolved terminal outcome: ' + reason),
  {code: 'committed_transfer_pending', reason});

export function createCommittedNetworkOwner({scope, prefix, applyCookies, randomUUID = () => crypto.randomUUID(), persistTail = null}) {
  const route = new URL(prefix), admissions = new Map(), cookies = new Map(), uncovered = new Set();
  const connection = new AbortController();
  const producers = new Set();
  let terminal = false, retired = false, nextCookie = 0;
  function snapshot() {
    return {version:1,scope,terminal,retired,uncovered:[...uncovered,...producers],
      admissions:[...admissions.values()].map(({id,kind,state,cleanURL,redirect})=>({id,kind,state,cleanURL,redirect})),
      cookies:[...cookies.values()].map(({id,state,payload})=>({id,state,payload:structuredClone(payload)}))};
  }
  function checkpoint() {
    if(!terminal||typeof persistTail!=='function')return;
    try{persistTail(snapshot());}
    catch{uncovered.add('terminal journal write failed');}
  }
  const isOwned = url => url.origin === route.origin && url.pathname.startsWith(route.pathname);
  function annotate(rawURL, kind, {reserved = false, redirect = 'follow'} = {}) {
    const url = new URL(rawURL, route);
    if (!isOwned(url)) { if (terminal && ['http:', 'https:'].includes(url.protocol)) {uncovered.add(kind + ': non-proxy URL');checkpoint();} return {url: url.href}; }
    if (retired) throw pending('new request after source retirement');
    if (url.searchParams.has(COMMITTED_ADMISSION_PARAMETER)) throw pending('duplicate private request admission');
    const id = randomUUID();
    if (admissions.has(id)) throw pending('duplicate native admission identity');
    let resolve;
    const settled = new Promise(yes => { resolve = yes; });
    const identity = new URL(url); identity.hash = '';
    admissions.set(id, {id, kind, redirect, redirects: 0, state: reserved ? 'reserved' : 'admitted', cleanURL: identity.href, settled, resolve});
    // URLSearchParams.set/delete would reserialize unrelated query bytes.
    // Preserve the exact pinned proxy metadata while adding our private field.
    url.search += (url.search ? '&' : '?') + COMMITTED_ADMISSION_PARAMETER + '=' + encodeURIComponent(id);
    checkpoint(); return {id, url: url.href};
  }
  function admit(id) {
    const entry = admissions.get(id);
    if (!entry || entry.state !== 'reserved') return false;
    if (retired) throw pending('new request after source retirement');
    entry.state = 'admitted'; checkpoint(); return true;
  }
  function cancel(id) {
    const entry = admissions.get(id);
    if (entry?.state === 'admitted') { entry.state = 'cancelled'; checkpoint(); entry.resolve(); }
  }
  function untracked(reason) {
    if (!terminal) return;
    if (/^terminal (native |cached |adopted )/.test(reason) || reason === 'fetch Request object' || reason === 'XHR without synchronous admission') {
      if (!connection.signal.aborted) producers.add(reason);
    } else uncovered.add(reason);
    checkpoint();
  }
  function clean(raw) {
    if (!raw) return raw;
    const url = new URL(raw, route);
    const kept = url.search.slice(1).split('&').filter(part => {
      try { return decodeURIComponent(part.split('=', 1)[0].replace(/\+/g, ' ')) !== COMMITTED_ADMISSION_PARAMETER; }
      catch { return true; }
    });
    url.search = kept.join('&'); return url;
  }
  function receive(request, run) {
    connection.signal.throwIfAborted();
    const url = new URL(request.rawUrl), id = url.searchParams.get(COMMITTED_ADMISSION_PARAMETER);
    // The parser treats unknown query fields as real upstream URL parameters.
    // Remove this private field on every path, including malformed/foreign IDs.
    request.rawUrl = clean(request.rawUrl);
    if (request.rawClientUrl) request.rawClientUrl = clean(request.rawClientUrl);
    let entry = id && admissions.get(id);
    if (entry && (entry.cleanURL !== request.rawUrl.href || entry.state !== 'admitted')) {
      uncovered.add('mismatched or repeated request admission'); entry = undefined;
    }
    if (!entry) {
      if (terminal) producers.add('uncovered native ' + String(request.rawDestination || request.destination || 'request'));
      const key = 'parent-' + randomUUID();
      let resolve;
      const settled = new Promise(yes => { resolve = yes; });
      entry = {id: key, kind: 'parent', redirect: 'follow', redirects: 0, state: 'admitted', settled, resolve};
      admissions.set(key, entry);
    }
    entry.state = 'received'; checkpoint();
    let result;
    try { result = run(); }
    catch (error) { entry.state = 'unknown'; checkpoint(); entry.resolve(); throw error; }
    // This callback is created by the parent, and run() must be the parent's
    // complete fetch handler (including all response-cookie persistence).
    return Promise.resolve(result).then(value => {
      if (!connection.signal.aborted && [301, 302, 303, 307, 308].includes(value?.status) && entry.redirect === 'follow') {
        const location = value.headers?.get?.('location');
        let target;
        try { target = new URL(location, request.rawUrl); } catch {}
        if (!location || !target || !isOwned(target) || ++entry.redirects > 20 || typeof value.headers?.set !== 'function') {
          entry.state = 'unknown'; checkpoint(); entry.resolve(); return value;
        }
        // The pinned handler uses redirect:'manual' for upstream requests;
        // the browser follows this rewritten Location in a later fetch event.
        // Keep the original admission unresolved across the whole chain.
        target = clean(target); target.hash = '';
        entry.cleanURL = target.href;
        target.search += (target.search ? '&' : '?') + COMMITTED_ADMISSION_PARAMETER + '=' + encodeURIComponent(entry.id);
        value.headers.set('location', target.href);
        entry.state = 'admitted'; checkpoint(); return value;
      }
      entry.state = 'settled'; checkpoint(); entry.resolve(); return value;
    }, error => {
      entry.state = connection.signal.aborted ? 'interrupted' : 'unknown'; checkpoint(); entry.resolve(); throw error;
    });
  }
  function cookie(payload) {
    if (retired) throw pending('cookie mutation after source retirement');
    const id = 'cookie-' + ++nextCookie, entry = {id, payload: structuredClone(payload), state: 'admitted'};
    cookies.set(id, entry); checkpoint();
    let result;
    // applyCookies mutates the parent jar synchronously before its first await;
    // no guest Promise or guest event is required to preserve the cookie tail.
    try { result = applyCookies(entry.payload, id); }
    catch (error) { entry.state = 'unknown'; checkpoint(); throw error; }
    entry.settled = Promise.resolve(result).then(() => { entry.state = 'settled'; checkpoint(); }, error => {
      entry.state = 'unknown'; checkpoint(); throw error;
    });
    entry.settled.catch(() => {});
    return entry.settled;
  }
  return Object.freeze({
    scope, annotate, admit, cancel, receive, cookie, untracked, signal:connection.signal,
    beginTerminal(writer) {
      if(writer!==undefined){if(typeof writer!=='function')throw new TypeError('Terminal journal writer is required');persistTail=writer;}
      if(!terminal){
        for(const [id,entry]of admissions)if(['settled','cancelled'].includes(entry.state))admissions.delete(id);
        for(const [id,entry]of cookies)if(entry.state==='settled')cookies.delete(id);
      }
      terminal=true;checkpoint();
    },
    retire(sourceRetired, {disconnect = false} = {}) {
      if (!terminal || sourceRetired !== true) throw pending('exact source retirement is not confirmed');
      retired = true;
      if (disconnect) {
        connection.abort();
        // The detached realm can no longer turn resource/style changes into
        // new fetches. Keep journal, storage and identity failures blocking.
        producers.clear();
        // No late fetch can reach transport. An interrupted write may have
        // reached the site already; it is never dispatched again.
        for (const entry of admissions.values()) {
          if (entry.state === 'admitted' || entry.state === 'unknown') {
            entry.state = 'interrupted'; entry.resolve();
          }
        }
      }
      checkpoint();
    },
    get permitsTransport() { return terminal && !connection.signal.aborted; },
    async drain({timeoutMs = 30000} = {}) {
      if (!retired) throw pending('source has not retired');
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new TypeError('Invalid terminal outcome deadline');
      if (uncovered.size || producers.size) throw pending([...uncovered,...producers].join('; '));
      // Reserved XHR.open calls did not dispatch any native request.
      const active = [...admissions.values()].filter(entry => entry.state !== 'reserved');
      let timer;
      try {
        await Promise.race([
          Promise.all([...active.map(entry => entry.settled), ...[...cookies.values()].map(entry => entry.settled).filter(Boolean)]),
          new Promise((_, reject) => {timer = setTimeout(() => reject(pending('an admitted request has not reached a confirmed parent outcome')), timeoutMs);})
        ]);
      } catch (error) { throw error?.code === 'committed_transfer_pending' ? error : pending('parent cookie persistence failed'); }
      finally { clearTimeout(timer); }
      if (uncovered.size || producers.size) throw pending([...uncovered,...producers].join('; '));
      if ([...admissions.values()].some(entry => !['settled', 'cancelled', 'reserved', 'interrupted'].includes(entry.state)) ||
          [...cookies.values()].some(entry => entry.state !== 'settled')) throw pending('an admitted request or cookie mutation has no confirmed outcome');
    },
    snapshot
  });
}


export function assertRecoverableCommittedTail(value, scope) {
  if(value?.version!==1||value.scope!==scope||value.terminal!==true||value.retired!==true||
    !Array.isArray(value.uncovered)||value.uncovered.length||!Array.isArray(value.admissions)||value.admissions.length>4096||
    !Array.isArray(value.cookies)||value.cookies.length>4096||
    value.admissions.some(entry=>!entry||typeof entry.id!=='string'||!['settled','cancelled','reserved','interrupted'].includes(entry.state))||
    value.cookies.some(entry=>!entry||typeof entry.id!=='string'||entry.state!=='settled'))
    throw pending('the durable terminal journal has an unresolved outcome');
  return true;
}

// Observer callbacks and takeRecords belong to the surviving parent realm.
// This is an uncertainty fence for cached native resources/style activation,
// not a claim that a service-worker message queue is empty or settled.
export function createCommittedDOMFence({frames,owner,MutationObserver=globalThis.MutationObserver,
  documentPrototype=globalThis.Document?.prototype,shadowRootPrototype=globalThis.ShadowRoot?.prototype,styleSheetPrototype=globalThis.StyleSheet?.prototype}){
  if(!Array.isArray(frames)||!frames.length||typeof MutationObserver!=='function')throw pending('native DOM producer observation is unavailable');
  const observers=[],documents=new Set(),styles=[],adopted=[];
  const resources=new Set(['img','iframe','frame','script','link','audio','video','source','track','object','embed','image','use']);
  const resourceAttributes=new Set(['src','srcset','href','data','poster','action','formaction','ping']);
  const adoptedGetter=Object.getOwnPropertyDescriptor(documentPrototype||{},'adoptedStyleSheets')?.get;
  const sheetsGetter=Object.getOwnPropertyDescriptor(documentPrototype||{},'styleSheets')?.get;
  const disabledGetter=Object.getOwnPropertyDescriptor(styleSheetPrototype||{},'disabled')?.get;
  const mark=reason=>owner.untracked(reason);
  const inspectElement=node=>{
    if(!node||node.nodeType!==1)return;
    const tag=String(node.localName||'').toLowerCase();
    if(resources.has(tag)||tag==='style')mark('terminal native resource/style insertion: '+tag);
    else if(node.hasAttribute?.('class')||node.hasAttribute?.('style'))mark('terminal native style activation by inserted element');
  };
  const checkNode=node=>{inspectElement(node);for(const child of node?.querySelectorAll?.('img,iframe,frame,script,link,audio,video,source,track,object,embed,image,use,style,[class],[style]')||[])inspectElement(child);};
  const observe=win=>{
    const document=win.document;if(documents.has(document))return;
    if(documents.size>=128)throw pending('native DOM producer inventory exceeds the transfer budget');
    documents.add(document);
    const fontProducer=Boolean(document.fonts?.size);
    const inspect=records=>{
      for(const record of records){
        if(record.type==='attributes'){
          const tag=String(record.target.localName||'').toLowerCase(),name=String(record.attributeName||'').toLowerCase();
          if((resources.has(tag)&&resourceAttributes.has(name))||['style','class','disabled','media','rel'].includes(name))
            mark('terminal native resource/style attribute: '+tag+'.'+name);
        }else if(record.type==='childList')for(const node of record.addedNodes)checkNode(node);
        else if(record.type==='characterData'&&(record.target.parentElement?.localName==='style'||fontProducer))
          mark('terminal native CSS/font text activation');
      }
    };
    const observer=new MutationObserver(inspect),options={subtree:true,attributes:true,childList:true,characterData:true};observer.observe(document,options);observers.push({observer,inspect});
    if(adoptedGetter)adopted.push({document,getter:adoptedGetter,values:Array.from(adoptedGetter.call(document))});
    const inspectShadow=root=>{for(const element of root.querySelectorAll?.('*')||[])if(element.shadowRoot){observer.observe(element.shadowRoot,options);const getter=Object.getOwnPropertyDescriptor(shadowRootPrototype||{},'adoptedStyleSheets')?.get;if(getter)adopted.push({document:element.shadowRoot,getter,values:Array.from(getter.call(element.shadowRoot))});inspectShadow(element.shadowRoot);}};inspectShadow(document);
    if(sheetsGetter&&disabledGetter)for(const sheet of sheetsGetter.call(document))styles.push({sheet,disabled:disabledGetter.call(sheet)});
    for(let i=0;i<win.frames.length;i++)observe(win.frames[i]);
  };
  try{for(const frame of frames){const element=frame?.element??frame;if(!element?.isConnected||!element.contentWindow)throw pending('native source frame is unavailable');observe(element.contentWindow);}}
  catch(error){for(const {observer}of observers)observer.disconnect();throw error;}
  return Object.freeze({settle(){
    for(const {observer,inspect}of observers){inspect(observer.takeRecords());observer.disconnect();}
    for(const entry of styles)try{if(disabledGetter.call(entry.sheet)!==entry.disabled)mark('terminal cached native stylesheet activation');}catch{mark('terminal native stylesheet state is unavailable');}
    for(const entry of adopted)try{const current=Array.from(entry.getter.call(entry.document));if(current.length!==entry.values.length||current.some((sheet,index)=>sheet!==entry.values[index]))mark('terminal adopted native stylesheet activation');}catch{mark('terminal adopted stylesheet state is unavailable');}
  }});
}
