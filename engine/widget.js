(() => {
  const root=document.querySelector('#surface'),address=document.querySelector('#address');
  const state=document.querySelector('#state'),error=document.querySelector('#error');
  const pending=new Map(),bound=new WeakMap();
  let next=0,origin,session,cursor,generation,player,timer,activeTab,disposed=false,lastPixels=[],pixelMode=false;
  const inputSync=createDOMInputSync({getPlayer:()=>player,getGeneration:()=>generation,getSession:()=>session,
    send:(id,params)=>call('browser_action',{session_id:id,...(activeTab?{expected_tab:activeTab}:{}),...params}),fail,isDisposed:()=>disposed,scrollEnabled:true});
  // One real viewport per remote tab. A visible panel sends its size on attach,
  // focus or actual ResizeObserver changes; incoming frames cannot cause a loop.
  let resizeTimer,resizeBusy=false,lastSize='',resizeEpoch=0;
  function scheduleResize(){
    if(!session||disposed||document.hidden)return;
    clearTimeout(resizeTimer);resizeTimer=setTimeout(resizeViewport,80);
  }
  async function resizeViewport(){
    if(!session||disposed||document.hidden||resizeBusy||document.body.hasAttribute('data-readonly'))return;
    const width=Math.min(3840,Math.floor(root.clientWidth)),height=Math.min(2160,Math.floor(root.clientHeight));
    if(width<1||height<1)return;
    const key=width+'x'+height;if(key===lastSize)return;
    const id=session,e=resizeEpoch;resizeBusy=true;
    try{await inputSync.action({action:'resize',width,height});if(id===session&&e===resizeEpoch)lastSize=key;}
    catch(e){fail(e);}
    finally{resizeBusy=false;if(session&&!disposed&&(id!==session||e!==resizeEpoch||width!==Math.floor(root.clientWidth)||height!==Math.floor(root.clientHeight)))scheduleResize();}
  }
  new ResizeObserver(scheduleResize).observe(root);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){lastSize='';scheduleResize();}});
  window.addEventListener('focus',()=>{lastSize='';scheduleResize();});
  // Ordinary DOM scrolls locally. Graphics-only surfaces send coalesced
  // wheel input through the same optimistic state queue as text.
  function action(params){void inputSync.action(params).catch(()=>{});}
  function wheelFallback(e,point){
    const mult=e.deltaMode===1?16:e.deltaMode===2?root.clientHeight:1;
    inputSync.wheel(point,e.deltaX*mult,e.deltaY*mult);
  }
  function nativeScrollable(node,e){
    if(!node)return false;
    const d=node.ownerDocument,view=d?.defaultView;
    for(let n=node;n&&n.nodeType===1;n=n.parentElement){
      const st=view.getComputedStyle(n);
      if((e.deltaY&&/(auto|scroll|overlay)/.test(st.overflowY)&&n.scrollHeight>n.clientHeight+1)||
         (e.deltaX&&/(auto|scroll|overlay)/.test(st.overflowX)&&n.scrollWidth>n.clientWidth+1))return true;
    }
    const sc=d?.scrollingElement;
    if(!sc)return false;
    const st=view.getComputedStyle(sc);
    return Boolean(e.deltaY&&!/(hidden|clip)/.test(st.overflowY)&&sc.scrollHeight>sc.clientHeight+1||
      e.deltaX&&!/(hidden|clip)/.test(st.overflowX)&&sc.scrollWidth>sc.clientWidth+1);
  }
  // The host's standard WebUI inspector selects this marked iframe. Its
  // refs remain the SDK's own; only the execution of actions is adapted.
  const localTransport=window.DOMBrowserTransport;
  let surfaceVersion=0,displayURL='',surfaceKey='';
  function markSurface(f){
    if(!localTransport||!f)return;
    f.setAttribute('data-airlock-view','');
    f.setAttribute('data-airlock-view-version',String(surfaceVersion));
    f.setAttribute('data-airlock-view-url',displayURL);
  }
  function updateSurface(batch){
    if(!localTransport)return;
    const key=JSON.stringify([batch.session_id,batch.active_tab,batch.generation,batch.url,Boolean(batch.fallback)]);
    if(key!==surfaceKey||batch.reset){surfaceKey=key;surfaceVersion++;}
    try{const u=new URL(batch.url);displayURL=/^https?:$/.test(u.protocol)&&!u.username&&!u.password?u.origin+u.pathname:'';}catch{displayURL='';}
  }
  function installInspectActions(){
    const sdk=window.AirlockUIActions;
    if(!localTransport||!sdk||!sdk.actions||!sdk.perform)return;
    const supported=new Set(['click','type','key','select','scroll','hover','highlight']);
    const mirrorNode=el=>!!player&&!pixelMode&&el?.ownerDocument===root.querySelector('iframe')?.contentDocument;
    const mirrorRef=el=>{const id=player?.getMirror().getId(el);return id>0?generation+'.d'+id:null;};
    function actions(el){
      if(!mirrorNode(el))return [];
      const list=sdk.actions(el).filter(op=>supported.has(op));
      if(el===el.ownerDocument.documentElement||el===el.ownerDocument.body)return list.filter(op=>['scroll','highlight'].includes(op));
      return mirrorRef(el)?list:[];
    }
    function point(el){
      const b=el.getBoundingClientRect(),v=el.ownerDocument.defaultView;
      const left=Math.max(0,b.left),right=Math.min(v.innerWidth,b.right),top=Math.max(0,b.top),bottom=Math.min(v.innerHeight,b.bottom);
      if(right<=left||bottom<=top)return null;
      return {x:(left+right)/2,y:(top+bottom)/2};
    }
    async function perform(el,op,data={}){
      try{
        const current=()=>mirrorNode(el)&&el.isConnected&&(!data.isCurrent||data.isCurrent());
        if(!current())return {ok:false,error:'stale'};
        if(!actions(el).includes(op))return {ok:false,error:'unsupported'};
        if(op==='highlight')return sdk.perform(el,op,data);
        let params;const target=mirrorRef(el),tab=activeTab;
        if(op==='click')params={action:'click',target};
        else if(op==='type'){
          if(typeof data.text!=='string'||data.text.length>4096||(el.maxLength>=0&&data.text.length>el.maxLength))return {ok:false,error:'invalid'};
          params={action:'fill',target,value:data.text};
        }else if(op==='key'){
          if(!['Enter','Escape','Tab'].includes(data.key))return {ok:false,error:'invalid'};
          params={action:'press',target,key:data.key};
        }else if(op==='select'){
          if(!sdk.options(el).includes(data.option))return {ok:false,error:'invalid'};
          const options=[...el.options].filter(o=>o.label.trim()===data.option&&!o.matches(':disabled')&&!o.closest('[hidden],[data-airlock-private]'));
          if(options.length!==1)return {ok:false,error:'invalid'};
          params={action:'select',target,value:options[0].value};
        }else if(op==='hover'||op==='scroll'){
          const p=point(el);if(!p)return {ok:false,error:'unavailable'};
          if(op==='hover')params={action:'move',...p};
          else if(data.direction===undefined){
            // Inspection lists visible elements; an already visible element
            // needs no scroll. Preserve the standard visual feedback.
            return sdk.perform(el,'highlight',data);
          }else{
            if(!['up','down'].includes(data.direction))return {ok:false,error:'invalid'};
            params={action:'wheel',...p,dx:0,dy:Math.round(el.ownerDocument.defaultView.innerHeight*.8)*(data.direction==='down'?1:-1)};
          }
        }
        if(!params)return {ok:false,error:'unsupported'};
        if(!window.AirlockUIFeedback?.show(el,op))return {ok:false,error:'unavailable'};
        if(!current())return {ok:false,error:'stale'};
        const result=await inputSync.action({...params,...(tab?{expected_tab:tab}:{})});
        if(!result)return {ok:false,error:'stale'};
        return {ok:true};
      }catch(e){return {ok:false,error:/stale|changed|expired/i.test(e?.message||'')?'stale':'unavailable'};}
    }
    window.AirlockUIActions=Object.freeze({actions,options:el=>mirrorNode(el)?sdk.options(el):[],perform});
  }
  function outbound(message) {window.parent.postMessage({jsonrpc:'2.0',...message},origin||'*');}
  function rpc(method,params) {
    return new Promise((resolve,reject)=>{
      const id=++next;
      const timeout=setTimeout(()=>{pending.delete(id);reject(Error('Связь с приложением прервана'));},20000);
      pending.set(id,{resolve:r=>{clearTimeout(timeout);resolve(r);},reject:e=>{clearTimeout(timeout);reject(e);}});
      outbound({id,method,params});
    });
  }
  async function call(name,args){
    const result=localTransport?await localTransport.call(name,args):await rpc('tools/call',{name,arguments:args});
    if(result.isError)throw Error(result.content?.[0]?.text||'Ошибка браузера');
    return result;
  }
  function fail(e){error.textContent=' '+(e.message||String(e));}
  let pushMode=false,transportEpoch=0;
  function setTransport(mode){
    const value=mode==='push';if(value===pushMode)return;
    pushMode=value;transportEpoch++;clearTimeout(timer);
    if(!pushMode&&session)void poll(session);
  }
  function updateTabs(batch){
    if(!Array.isArray(batch.tabs)||!batch.tabs.length)return;
    const select=document.querySelector('#tabs'),bar=document.querySelector('#tabbar');
    if(!select||!bar)return;
    if(activeTab&&batch.active_tab&&activeTab!==batch.active_tab){
      inputSync.reset();resizeEpoch++;lastSize='';
    }
    activeTab=batch.active_tab||activeTab;
    const options=batch.tabs.map((t,i)=>({id:t.id,label:(i+1)+'. '+(t.title||t.url||'Новая вкладка').slice(0,100)}));
    const key=JSON.stringify(options);
    if(select.dataset.options!==key){
      select.replaceChildren(...options.map(t=>{const o=document.createElement('option');o.value=t.id;o.textContent=t.label;return o;}));
      select.dataset.options=key;
    }
    if(document.activeElement!==select||select.value!==activeTab)select.value=activeTab;
    bar.hidden=false;
  }
  function attach(result){
    const id=result?.structuredContent?.session_id;
    if(!id||id===session)return;
    inputSync.reset();resizeEpoch++;lastSize='';activeTab=undefined;
    if(localTransport){if(player)player.destroy();player=null;root.replaceChildren();surfaceKey='';surfaceVersion++;}
    session=id;cursor=undefined;generation=undefined;updateTabs(result.structuredContent);
    address.value=result.structuredContent.url||'';
    clearTimeout(timer);scheduleResize();if(!pushMode)void poll(id);
  }
  function receive(data,e){
    if(!data||data.jsonrpc!=='2.0')return;
    if(data.id!==undefined && pending.has(data.id) && ('result' in data||'error' in data)){
      if(e&&!origin && e.origin!=='null')origin=e.origin;
      const waiter=pending.get(data.id);pending.delete(data.id);
      if(data.error)waiter.reject(Error(data.error.message));else waiter.resolve(data.result);
    }else if(data.method==='ui/notifications/tool-result'){attach(data.params);}
    else if(data.method==='dom-browser/transport'){setTransport(data.params?.mode);}
    else if(data.method==='dom-browser/batch'){
      if(pushMode&&data.params?.session_id===session&&!disposed)showPushed(data.params);
    }
    else if(data.method==='ui/resource-teardown'){
      disposed=true;clearTimeout(timer);clearTimeout(resizeTimer);inputSync.reset();outbound({id:data.id,result:{}});
    }
  }
  if(localTransport)localTransport.subscribe(data=>receive(data));
  else window.addEventListener('message',e=>{if(e.source===window.parent&&(!origin||e.origin===origin))receive(e.data,e);});
  const surfaceStyle='position:fixed;z-index:2147483646;pointer-events:auto;object-fit:fill;margin:0;border:0;touch-action:none;';
  function pointer(el,rect){
    el.tabIndex=0;
    const point=e=>{const box=el.getBoundingClientRect();return {x:Math.max(0,Math.min(rect.x+rect.width-0.5,rect.x+(e.clientX-box.left)*rect.width/box.width)),y:Math.max(0,Math.min(rect.y+rect.height-0.5,rect.y+(e.clientY-box.top)*rect.height/box.height))};};
    el.addEventListener('pointerdown',e=>{e.preventDefault();e.stopPropagation();el.focus();el.setPointerCapture?.(e.pointerId);action({action:'down',...point(e)});});
    el.addEventListener('pointerup',e=>{e.preventDefault();e.stopPropagation();action({action:'up',...point(e)});});
    let stamp=0;el.addEventListener('pointermove',e=>{if(Date.now()-stamp<125)return;stamp=Date.now();action({action:'move',...point(e)});});
    el.addEventListener('wheel',e=>{e.preventDefault();e.stopPropagation();wheelFallback(e,point(e));},{passive:false});
    el.addEventListener('keydown',e=>{if(e.ctrlKey||e.metaKey||e.altKey)return;e.preventDefault();e.stopPropagation();if(e.key.length===1&&e.key!==' ')action({action:'type',value:e.key});else action({action:'key',key:e.key===' '?'Space':e.key});});
  }
  function drawPixels(doc,container,regions,whole){
    if(!doc||!container)return;
    const old=Array.from(container.querySelectorAll('[data-dom-mirror-pixel]'));
    for(let i=0;i<regions.length;i++){
      const r=regions[i];let img=old[i];
      if(!img){img=doc.createElement('img');img.alt=whole?'Изображение удалённой страницы':'Графический элемент удалённой страницы';img.dataset.domMirrorPixel='';img.draggable=false;container.append(img);}
      const key=[r.x,r.y,r.width,r.height].join(':');
      if(img.dataset.rect!==key){if(img.dataset.rect){const n=img.cloneNode(false);img.replaceWith(n);img=n;}img.dataset.rect=key;pointer(img,r);}
      img.style.cssText=(whole?'display:block;width:100%;height:100%;object-fit:fill;touch-action:none;':surfaceStyle+'left:'+r.x+'px;top:'+r.y+'px;width:'+r.width+'px;height:'+r.height+'px;');
      img.style.setProperty('pointer-events','auto','important');img.style.setProperty('z-index','2147483646','important');img.src='data:image/jpeg;base64,'+r.jpeg;
    }
    for(let i=regions.length;i<old.length;i++)old[i].remove();
  }
  function bind(rebuild=false){
    const f=root.querySelector('iframe');if(!f||!f.contentDocument)return;
    markSurface(f);
    f.title='Удалённая страница';f.style.pointerEvents='auto';f.removeAttribute('tabindex');
    const d=f.contentDocument;
    trackAssets(d);
    if(bound.has(d)){
      if(!rebuild)return;
      bound.get(d).abort();
    }
    const controller=new AbortController();bound.set(d,controller);
    const listener={capture:true,signal:controller.signal};
    const ref=el=>{const id=player.getMirror().getId(el);return id>0?generation+'.d'+id:null;};
    d.addEventListener('click',e=>{
      if(!e.isTrusted||!e.target.closest||e.target.closest('[data-dom-mirror-pixel]'))return;
      const el=e.target.closest('a,button,input,textarea,select,label,summary,[role=button],[role=link]')||e.target;
      if(el.matches('textarea,select,input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=reset])'))return;
      e.preventDefault();const target=ref(el);if(target)action({action:'click',target});
    },listener);
    inputSync.bind(d,listener);
    d.addEventListener('change',e=>{
      if(!e.target.matches('select'))return;
      const target=ref(e.target);if(target)action({action:'select',target,value:e.target.value});
    },listener);
    d.addEventListener('wheel',e=>{
      if(!e.isTrusted||e.target.closest?.('[data-dom-mirror-pixel]'))return;
      if(nativeScrollable(e.target,e))return;
      e.preventDefault();
      wheelFallback(e,{x:Math.max(0,Math.min(f.clientWidth-1,e.clientX)),y:Math.max(0,Math.min(f.clientHeight-1,e.clientY))});
    },{...listener,passive:false});
    d.addEventListener('submit',e=>e.preventDefault(),listener);
    d.addEventListener('keydown',e=>{
      if(!e.isTrusted||e.isComposing||e.target.closest?.('[data-dom-mirror-pixel]')||!['Enter','Escape'].includes(e.key))return;
      const target=ref(e.target);if(target){e.preventDefault();action({action:'press',target,key:e.key});}
    },listener);
    d.addEventListener('focusin',e=>{
      if(!e.isTrusted||e.target.closest?.('[data-dom-mirror-pixel]'))return;
      const target=ref(e.target);if(target)action({action:'focus',target});
    },listener);
  }
  // Large batches arrive gzip+base64 (events_gz); inflate in order.
  async function unpack(batch){
    if(!batch?.events_gz)return batch;
    const bin=Uint8Array.from(atob(batch.events_gz),c=>c.charCodeAt(0));
    const text=await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    const {events_gz,...rest}=batch;return {...rest,events:JSON.parse(text)};
  }
  let pushQueue=Promise.resolve();
  function showPushed(batch){
    pushQueue=pushQueue.then(()=>unpack(batch)).then(b=>{if(pushMode&&b.session_id===session&&!disposed)show(b);}).catch(fail);
  }
  let assetRevision=-1,assetOrigin='',assetDocument=null;
  const assetErrors=new Set();
  function trackAssets(doc){
    if(doc===assetDocument)return;
    assetDocument=doc;assetRevision=-1;assetErrors.clear();
    doc.addEventListener('error',e=>{
      const el=e.target;
      if(el?.matches?.('img,link[rel="stylesheet"],source'))assetErrors.add(el);
    },true);
  }
  function retryAssets(batch){
    if(!batch.resourceOrigin)return;
    const d=root.querySelector('iframe')?.contentDocument;if(!d)return;
    trackAssets(d);
    if(assetOrigin===batch.resourceOrigin&&assetRevision===batch.resourceRevision)return;
    assetOrigin=batch.resourceOrigin;assetRevision=batch.resourceRevision;
    for(const el of assetErrors){
      if(!el.isConnected||el.ownerDocument!==d){assetErrors.delete(el);continue;}
      // Restrict retry to captured capabilities. Never fetch the original website.
      const attr=el.tagName==='LINK'?'href':'src';
      try{
        const u=new URL(el.getAttribute(attr),d.baseURI);
        if(u.origin!==assetOrigin||!u.pathname.startsWith('/r/'))continue;
        u.searchParams.set('retry',String(assetRevision));el.setAttribute(attr,u.href);
        assetErrors.delete(el);
      }catch{}
    }
  }
  function show(batch){
    updateSurface(batch);
    updateTabs(batch);
    lastPixels=batch.pixels?.regions||[];
    if(batch.fallback){
      if(!pixelMode){inputSync.reset();if(player)player.destroy();player=null;root.replaceChildren();pixelMode=true;}
      drawPixels(document,root,lastPixels,true);cursor=batch.cursor;generation=batch.generation;
      if(document.activeElement!==address)address.value=batch.url;
      state.textContent=batch.fallback_reason==='manual'?'Графический режим (вручную) · кнопка справа вернёт DOM':'Графический режим (авто: страница слишком тяжёлая для DOM) · кнопка справа повторит DOM';error.textContent='';return;
    }
    if(pixelMode){root.replaceChildren();pixelMode=false;player=null;}

    if(batch.reset||!player||generation!==batch.generation){
      if(generation!==undefined&&generation!==batch.generation){inputSync.reset();}
      if(player)player.destroy();
      root.replaceChildren();generation=batch.generation;
      player=new rrweb.Replayer([],{root,liveMode:true,useVirtualDom:false,mouseTail:false,triggerFocus:false,showWarning:false});
      player.on('fullsnapshot-rebuilded',()=>{bind(true);inputSync.restoreDrafts();const d=root.querySelector('iframe')?.contentDocument;if(d?.body)drawPixels(d,d.body,lastPixels,false);});
      // Public rrweb replay hook: restore newer drafts before a paint,
      // and release only when the corresponding fence arrives.
      player.on('event-cast',inputSync.onReplay);
      player.startLive(Date.now());
      player.enableInteract();
    }
    for(const e of batch.events)player.addEvent(e);
    if(batch.viewport){const f=root.querySelector('iframe');if(f){f.style.width=batch.viewport.width+'px';f.style.height=batch.viewport.height+'px';}}
    cursor=batch.cursor;
    if(document.activeElement!==address)address.value=batch.url;
    state.textContent='Подключено';if(!inputSync.failed())error.textContent='';
    bind();retryAssets(batch);const d=root.querySelector('iframe')?.contentDocument;if(d?.body)drawPixels(d,d.body,lastPixels,false);
  }
  async function poll(id){
    if(disposed||id!==session||pushMode)return;
    const epoch=transportEpoch;let delay=80;
    try{
      const result=await call('browser_snapshot',{session_id:id,view:'dom',...(cursor!==undefined?{after:cursor}:{})});
      if(session!==id||disposed||epoch!==transportEpoch||pushMode)return;
      if(!result._meta?.mirror)throw Error('Интерфейс не получил данные страницы');
      const mirror=await unpack(result._meta.mirror);
      if(session!==id||disposed||epoch!==transportEpoch||pushMode)return;
      show(mirror);if(result._meta.mirror.more)delay=0;else if(result._meta.mirror.pixels?.regions?.length)delay=180;
    }catch(e){fail(e);delay=4000;}
    if(!disposed&&id===session&&!pushMode&&epoch===transportEpoch)timer=setTimeout(()=>poll(id),document.hidden?Math.max(4500,delay):delay);
  }
  document.querySelector('#tabs')?.addEventListener('change',e=>{if(session&&e.target.value!==activeTab)action({action:'tab_select',tab_id:e.target.value});});
  document.querySelector('#tab-new')?.addEventListener('click',()=>{if(session)action({action:'tab_new'});});
  document.querySelector('#tab-close')?.addEventListener('click',()=>{if(session&&activeTab)action({action:'tab_close',tab_id:activeTab});});
  document.querySelector('#nav').addEventListener('submit',e=>{e.preventDefault();if(session)action({action:'navigate',url:address.value});});
  document.querySelector('#demo')?.addEventListener('click',()=>{if(session)action({action:'navigate',url:'https://demo.invalid/fixture'});});
  for(const name of ['back','forward','reload'])document.querySelector('#'+name)?.addEventListener('click',()=>{if(session)action({action:name});});
  const foot=document.querySelector('.foot');
  if(foot){
    const status=()=>{const t=state.textContent;const pixels=t.startsWith('Графический режим');foot.hidden=(t==='Подключено'||t.startsWith('Графический режим (вручную)'))&&!error.textContent.trim();document.querySelector('#display').setAttribute('aria-pressed',String(pixels));};
    new MutationObserver(status).observe(foot,{childList:true,subtree:true,characterData:true});status();
  }
  document.querySelector('#display').addEventListener('click',()=>{if(session)action({action:'display',value:pixelMode?'dom':'pixels'});});
  if(localTransport){installInspectActions();setTransport('push');localTransport.start();}
  else rpc('ui/initialize',{appInfo:{name:'DOM Mirror',version:'1.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'})
    .then(result=>{if(result?.hostCapabilities?.domBrowserStream)setTransport('push');outbound({method:'ui/notifications/initialized',params:{}});}).catch(fail);
})();
