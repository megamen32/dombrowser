(() => {
  const root=document.querySelector('#surface'),address=document.querySelector('#address');
  const state=document.querySelector('#state'),error=document.querySelector('#error');
  const pending=new Map(),bound=new WeakMap();
  const displayButton=document.querySelector('#display'),foot=document.querySelector('.foot');
  const threeModes=document.body.hasAttribute('data-three-modes'),domButton=document.querySelector('#mode-dom'),localButton=document.querySelector('#mode-scramjet');
  if(threeModes){localButton.disabled=true;localButton.title='Scramjet: вернуть управление клиенту';}
  const modePolicy=globalThis.DOMBrowserModes,modeAllowed=mode=>modePolicy?.allows(mode)!==false;
  let returningClient=false;
  const microphoneRequests=new Map();
  const startPage=threeModes?globalThis.DOMBrowserHome:null;
  let displayRequest=null,lastDisplayFrame=null,displayError='',pixelRefresh=0,domReady=false,domPresentation=null;
  let nativeMedia=false,mediaOrigin='';
  const mediaStates=new WeakMap();

  let next=0,origin,session,cursor,generation,player,timer,activeTab,disposed=false,lastPixels=[],pixelMode=false;
  const inputSync=createDOMInputSync({getPlayer:()=>player,getGeneration:()=>generation,getSession:()=>session,
    send:(id,params)=>call('browser_action',{session_id:id,ui_ack:true,...(activeTab?{expected_tab:activeTab}:{}),...params}),fail,isDisposed:()=>disposed,scrollEnabled:true});
  // One real viewport per remote tab. A visible panel sends its size on attach,
  // focus or actual ResizeObserver changes; incoming frames cannot cause a loop.
  let resizeTimer,resizeBusy=false,lastSize='',resizeEpoch=0;
  function scheduleResize(){
    if(returningClient)return;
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
  function action(params){
    if(returningClient)return;
    const navigation=globalThis.DOMBrowserNavigation;
    const ticket=['navigate','reload','back','forward'].includes(params.action)?navigation?.begin('Загрузка страницы…'):null;
    return inputSync.action(params).then(result=>{
      if(result?.structuredContent?.tabs)updateTabs(result.structuredContent);
      if(ticket!=null)navigation.finish(ticket,result===undefined?'Переход отменён':'Подключено',result===undefined);
    }).catch(e=>{if(ticket!=null)navigation.finish(ticket,'Не удалось открыть страницу. '+(e.message||'Ошибка соединения'),true)});
  }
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
  const localTransport=window.DOMBrowserTransport,embed=globalThis.DOMBrowserEmbed;
  const tabNavigation=globalThis.DOMBrowserChrome?.navigation||createTabNavigation();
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
    const debug=globalThis.DOMBrowserDebug;
    const op=name==='browser_action'?args.action:name;
    const trace=debug&&/^(click|click_at|navigate|display|tab_new|tab_select|back|forward|reload|press|focus|select|fill|media)$/.test(op);
    if(trace)debug.log(op+' sent');
    try{
      const result=localTransport?await localTransport.call(name,args):await rpc('tools/call',{name,arguments:args});
      if(result.isError)throw Error(result.content?.[0]?.text||'Ошибка браузера');
      if(trace)debug.log(op+' acknowledged');
      return result;
    }catch(e){
      const reason=/^(native element action failed|element has no native quad|element outside viewport|HTTP \d{3})$/.test(e.message)?e.message:'request failed';
      debug?.log((trace?op:'browser')+' '+reason);throw e;
    }
  }
  // Navigation completion belongs to action()'s captured ticket. An older
  // queued input failure must never finish the currently visible navigation.
  function fail(e){error.textContent=' '+(e.message||String(e));globalThis.DOMBrowserEmbed?.fail();}
  let pushMode=false,transportEpoch=0;
  function setTransport(mode){
    const value=mode==='push';if(value===pushMode)return;
    pushMode=value;transportEpoch++;clearTimeout(timer);
    if(!pushMode&&session)void poll(session);
  }
  let webTabs=[],webRegistration=null,webRegistering=false;
  function embeddedState(){
    if(!embed||!session)return;
    const tab=webTabs.find(t=>t.active);
    const mode=lastDisplayFrame?.mode==='pixels'?'screen':'dom';
    const page=tab?.url?{url:tab.url,title:tab.title}:null;
    const buttons=[localButton,domButton,displayButton];
    const allowed=buttons.filter(b=>b&&!b.hidden&&!b.disabled).map(b=>b.dataset.mode);
    embed.publish({
      tools:localTransport&&hasBrowserCore&&page&&!document.body.hasAttribute('data-readonly')?embedTools:null,
      navigate:url=>{if(!document.body.hasAttribute('data-readonly')){startPage?.hide();void action({action:'navigate',url});}},
      mode:requested=>buttons.find(button=>button?.dataset.mode===requested)?.click()
    },{page,mode,loading:!!displayRequest||returningClient||document.body.hasAttribute('data-navigation-busy'),allowed});
  }
  const webTabIds=new Map(),tabNodes=new Map();let nextWebTab=0;
  function updateTabs(batch){
    if(!Array.isArray(batch.tabs)||!batch.tabs.length)return;
    const previousIds=new Set(webTabs.map(t=>t.id)),previousActive=activeTab;
    const added=batch.tabs.filter(t=>!previousIds.has(t.id));
    const membershipChanged=added.length>0||previousIds.size!==batch.tabs.length;
    if(membershipChanged||previousActive!==batch.active_tab)globalThis.DOMBrowserDebug?.log('tabs '+batch.tabs.length+' active index '+batch.tabs.findIndex(t=>t.id===batch.active_tab));
    webTabs=batch.tabs.map(t=>{
      if(!webTabIds.has(t.id))webTabIds.set(t.id,++nextWebTab);
      return {tabId:webTabIds.get(t.id),id:t.id,url:t.url,title:t.title,active:t.id===(batch.active_tab||activeTab)};
    });
    const select=document.querySelector('#tabs'),bar=document.querySelector('#tabbar');
    if(!select||!bar)return;
    if(activeTab&&batch.active_tab&&activeTab!==batch.active_tab){
      inputSync.reset();resizeEpoch++;lastSize='';
    }
    activeTab=batch.active_tab||activeTab;
    embeddedState();
    const navigation=batch.tabs.find(t=>t.id===activeTab);
    globalThis.DOMBrowserChrome?.setNavigation(navigation?.can_back,navigation?.can_forward,!!navigation?.url&&navigation.url!=='about:blank');
    const options=batch.tabs.map((t,i)=>({id:t.id,label:(i+1)+'. '+(t.title||t.url||'Новая вкладка').slice(0,100)}));
    const key=JSON.stringify(options);
    if(select.dataset.options!==key){
      select.replaceChildren(...options.map(t=>{const o=document.createElement('option');o.value=t.id;o.textContent=t.label;return o;}));
      select.dataset.options=key;
    }
    if(document.activeElement!==select||select.value!==activeTab)select.value=activeTab;
    bar.hidden=false;
    globalThis.DOMBrowserChrome?.setTabPolicy?.(batch.tab_policy,batch.tabs.length,async value=>{
      if(!session||disposed||returningClient)return;
      const ownedSession=session;
      const result=await inputSync.action({action:'tab_policy',value});
      if(session===ownedSession&&result?.structuredContent?.tabs)updateTabs(result.structuredContent);
    });
    const list=document.querySelector('#tab-list');
    const workspace=globalThis.DOMBrowserChrome?.workspace;
    const selectSite=id=>{if(session&&activeTab!==id)return action({action:'tab_select',tab_id:id})};
    if(!workspace||!list)tabNavigation.update(batch.tabs,activeTab,selectSite);
    function renderTabs(){
      renderBrowserTabs(list,tabNodes,batch.tabs,activeTab,workspace,selectSite,
        id=>{if(session&&!document.body.hasAttribute('data-readonly'))action({action:'tab_close',tab_id:id})});
    }
    if(list){
      if(workspace)workspace.render=renderTabs;
      renderTabs();
      if(!workspace?.active&&(membershipChanged||activeTab!==previousActive)){
        globalThis.DOMBrowserChrome?.revealTabs?.();
        const visible=activeTab!==previousActive?activeTab:added.at(-1)?.id||activeTab;
        tabNodes.get(visible)?.tab.scrollIntoView({block:'nearest',inline:'nearest'});
      }
    }
  }
  async function embedRequest(payload,tab,id,signal){
    signal.throwIfAborted();
    if(!hasBrowserCore||!tab||tab!==activeTab||!id||id!==session||disposed||
       returningClient||displayRequest||document.body.hasAttribute('data-readonly')||
       document.body.hasAttribute('data-navigation-busy'))throw Error('Browser session unavailable');
    const result=await localTransport.call('browser_action',{
      action:'webmcp',session_id:id,expected_tab:tab,value:JSON.stringify(payload)
    },signal);
    signal.throwIfAborted();
    if(result.isError||tab!==activeTab||id!==session)throw Error('Browser session changed');
    return result.structuredContent;
  }
  const embedTools={
    async read(signal){
      const tab=activeTab,id=session;
      const snapshot=await embedRequest({name:'browser_snapshot',refs:true},tab,id,signal);
      return {...snapshot,tab,session:id};
    },
    write(name,args,seen,signal){
      return embedRequest({name,args,documentId:seen.documentId,revision:seen.revision},
        seen.tab,seen.session,signal);
    }
  };
  let hasBrowserCore=false;
  function installWebMCP(){
    const api=globalThis.BezBrowserWebMCP,context=document.modelContext||navigator.modelContext;
    if(!(threeModes||document.body.hasAttribute('data-webmcp'))||!api||!context||webRegistration||webRegistering||document.body.hasAttribute('data-readonly'))return;
    const ready=()=>{if(!session||disposed||returningClient||document.body.hasAttribute('data-readonly'))throw Error('Browser session is unavailable')};
    const find=id=>{ready();const t=webTabs.find(t=>t.tabId===id);if(!t)throw Error('Unknown tab');return t};
    const list=()=>{ready();return webTabs.map(({id,...t})=>t)};
    const send=async params=>{
      ready();const r=await inputSync.action(params);if(!r)throw Error('Browser session changed');
      if(r.structuredContent?.tabs)updateTabs(r.structuredContent);
      return {ok:true,...(r.structuredContent?.tabs?{tabs:list()}:{})};
    };
    async function navigate(id,url){
      const t=find(id);if(t.id!==activeTab)throw Error('Select the tab first');
      return send({action:'navigate',url});
    }
    let observed;
    async function remote(id,name,args){
      const t=find(id);if(t.id!==activeTab)throw Error('Select the tab first');
      const request=async data=>{
        const r=await inputSync.action({action:'webmcp',expected_tab:t.id,value:JSON.stringify(data)});
        if(!r?.structuredContent||activeTab!==t.id)throw Error('Browser session changed');
        return r.structuredContent;
      };
      if(name==='browser_snapshot'||!observed)observed=await request({name:'browser_snapshot'});
      if(name==='browser_snapshot')return {...observed,tabId:id};
      return request({name,args,documentId:observed.documentId,revision:observed.revision});
    }
    const driver={tabs:list,navigate,get remote(){return hasBrowserCore?remote:undefined},document:id=>{const t=find(id);if(t.id!==activeTab)throw Error('Select the tab first');if(pixelMode)throw Error('Select DOM mode to inspect elements');return root.querySelector('iframe')?.contentDocument},
      async tabAction(args){
        ready();const op=args.action||'list';if(op==='list')return list();
        if(op==='create')return send({action:'tab_new',...(args.url?{url:args.url}:{})});
        const t=find(args.tabId);
        if(op==='close')return send({action:'tab_close',tab_id:t.id});
        if(op==='update'){
          const u=args.update||{};if(Object.keys(u).some(k=>!['url','active'].includes(k)))throw Error('Unsupported tab update');
          if(t.id!==activeTab&&(u.active===true||u.url))await send({action:'tab_select',tab_id:t.id});
          if(u.url)return send({action:'navigate',url:u.url});
          return {ok:true,tabs:list()};
        }
        throw Error('Unsupported tab action');
      },
      async action(id,d,op,args,element){
        const t=find(id);if(t.id!==activeTab||pixelMode||!player)throw Error('DOM changed');
        const el=element(d,args),node=player.getMirror().getId(el),target=generation+'.d'+node;
        if(node<=0)throw Error('Stale element, read a new snapshot');
        if(op==='click'){
          if(args.button&&args.button!=='left')throw Error('Only left click is supported');
          return send({action:'click',target});
        }
        if(op==='type'){
          if(typeof args.text!=='string'||args.text.length>4096)throw Error('Invalid text');
          if(args.clear)await send({action:'fill',target,value:args.text});
          else{await send({action:'focus',target});await send({action:'type',value:args.text})}
          if(args.submit)await send({action:'press',target,key:'Enter'});
          return {ok:true};
        }
        if(op==='key')return send({action:'press',target,key:args.key});
        if(op==='scroll'){
          el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const rootId=player?.getMirror().getId(d);
          if(rootId<=0)throw Error('Stale scroll target');
          return send({action:'scroll_to',target:generation+'.d'+rootId,x:d.defaultView.scrollX,y:d.defaultView.scrollY});
        }
        throw Error('Unsupported action');
      }};
    webRegistering=true;
    void api.register(context,tabNavigation.driver(driver)).then(reg=>{webRegistration=reg;window.addEventListener('pagehide',()=>reg.dispose(),{once:true})}).catch(e=>console.warn('WebMCP registration failed:',e.message)).finally(()=>{webRegistering=false});
  }
  function connectTools(id){
    const workspace=globalThis.DOMBrowserChrome?.workspace;
    if(!workspace||!localTransport?.workspace||document.body.hasAttribute('data-readonly'))return;
    const viewer=crypto.randomUUID(),ctl=new AbortController();
    const send=body=>localTransport.workspace({viewer,...body},ctl.signal);
    const current=()=>session===id&&!disposed&&!returningClient&&!ctl.signal.aborted;
    let synced=Promise.resolve(),started=false;
    async function serve(){
      while(current()){
        try{
          await synced;
          const cmd=await send({});
          if(!current()||!cmd.id)continue;
          let reply;
          try{
            reply=await tabNavigation.command(cmd,op=>action({action:op.action==='new'?'tab_new':'tab_close',url:op.url,tab_id:op.tabId}));
          }catch{reply={failed:true}}
          await synced;
          await send({reply:{...reply,id:cmd.id}});
        }catch(e){
          if(!current()||e.message==='HTTP 409')return;
          await new Promise(resolve=>setTimeout(resolve,1500));
        }
      }
    }
    workspace.changed=()=>{
      if(!current())return;
      const {active,origin}=workspace;
      synced=synced.then(()=>send({active,origin})).catch(()=>{});
      if(!started){started=true;void serve()}
    };
    if(workspace.tab)workspace.changed();
    window.addEventListener('pagehide',()=>ctl.abort(),{once:true});
  }
  function attach(result){
    modePolicy?.restrict(result?.structuredContent?.allowedModes);
    const id=result?.structuredContent?.session_id;
    if(!id||id===session)return;
    cancelDisplay();lastDisplayFrame=null;displayError='';domReady=false;domPresentation=null;
    inputSync.reset();resizeEpoch++;lastSize='';activeTab=undefined;
    if(localTransport){releasePixelURLs();lastPixels=[];if(player)player.destroy();player=null;root.replaceChildren();surfaceKey='';surfaceVersion++;}
    session=id;cursor=undefined;generation=undefined;updateTabs(result.structuredContent);
    connectTools(id);
    tabNavigation.setURL(result.structuredContent.url||'');
    startPage?.merge(result.structuredContent.recent);
    globalThis.DOMBrowserChrome?.restorePreferences(result.structuredContent.chrome);
    if(startPage&&!document.body.hasAttribute('data-readonly')){
      startPage.configure(url=>{startPage.hide();action({action:'navigate',url})},true);
    }
    startPage?.hide();
    clearTimeout(timer);scheduleResize();installWebMCP();if(!pushMode)void poll(id);
  }
  function detachSession(){
    projectAgent(null);
    session=undefined;cursor=undefined;generation=undefined;activeTab=undefined;
    transportEpoch++;resizeEpoch++;clearTimeout(timer);clearTimeout(resizeTimer);lastSize='';
    cancelDisplay();inputSync.reset();releasePixelURLs();lastPixels=[];
    if(player)player.destroy();player=null;pixelMode=false;domReady=false;domPresentation=null;
    lastDisplayFrame=null;displayError='';surfaceKey='';surfaceVersion++;
    root.replaceChildren();root.inert=false;address.disabled=false;
    const tabs=document.querySelector('#tabbar');if(tabs){tabs.inert=false;tabs.hidden=true;}
    webTabs=[];tabNodes.clear();document.querySelector('#tab-list')?.replaceChildren();globalThis.DOMBrowserChrome?.setTabPolicy?.(null,0,null);
    const tabsReveal=document.querySelector('#tabs-reveal');if(tabsReveal)tabsReveal.hidden=true;
    document.body.removeAttribute('data-tabs-peek');
    startPage?.hide();globalThis.DOMBrowserChrome?.setNavigation(false,false,false);renderDisplayStatus();
  }
  function receive(data,e){
    if(!data||data.jsonrpc!=='2.0')return;
    if(data.id!==undefined && pending.has(data.id) && ('result' in data||'error' in data)){
      if(e&&!origin && e.origin!=='null')origin=e.origin;
      const waiter=pending.get(data.id);pending.delete(data.id);
      if(data.error)waiter.reject(Error(data.error.message));else waiter.resolve(data.result);
    }else if(data.method==='ui/notifications/tool-result'){attach(data.params);}
    else if(data.method==='dom-browser/session-unavailable'){detachSession();}
    else if(data.method==='dom-browser/transport'){setTransport(data.params?.mode);}
    else if(data.method==='dom-browser/batch'){
      if(pushMode&&data.params?.session_id===session&&!disposed)showPushed(data.params);
    }
    else if(data.method==='ui/resource-teardown'){
      disposed=true;releasePixelURLs();cancelDisplay();clearTimeout(timer);clearTimeout(resizeTimer);inputSync.reset();outbound({id:data.id,result:{}});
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
  function validRegion(doc,r){
    const el=player?.getMirror().getNode(r.nodeId),view=doc.defaultView;
    if(!el?.isConnected||el.ownerDocument!==doc||!view||el.nodeType!==1)return false;
    // In a sandbox without scripts, canvas may lose its intrinsic CSS
    // size. Restore the live element's dimensions before the original
    // geometry and occlusion checks; never relax those checks.
    if(el.tagName==='CANVAS'&&[r.layoutWidth,r.layoutHeight].every(v=>Number.isFinite(v)&&v>0&&v<=16384)){
      const style=view.getComputedStyle(el);
      if(Math.abs(parseFloat(style.width)-r.layoutWidth)>1)el.style.setProperty('width',r.layoutWidth+'px','important');
      if(Math.abs(parseFloat(style.height)-r.layoutHeight)>1)el.style.setProperty('height',r.layoutHeight+'px','important');
    }
    const b=el.getBoundingClientRect(),style=view.getComputedStyle(el);
    if(b.width<2||b.height<2||style.display==='none'||style.visibility==='hidden'||Number(style.opacity)===0)return false;
    const x=Math.max(0,Math.floor(b.left)),y=Math.max(0,Math.floor(b.top));
    const w=Math.min(view.innerWidth,Math.ceil(b.right))-x,h=Math.min(view.innerHeight,Math.ceil(b.bottom))-y;
    // A previous screenshot must never cover unrelated content after scrolling,
    // a popup closes, styles settle, or a new document is replayed.
    if(w<2||h<2||[x-r.x,y-r.y,w-r.width,h-r.height].some(d=>Math.abs(d)>4))return false;
    return [[x+w/2,y+h/2],[x+1,y+1],[x+w-1,y+h-1]].every(([cx,cy])=>{
      const top=doc.elementFromPoint(cx,cy);return top===el||el.contains(top);
    });
  }
  function releasePixelURLs(){for(const r of lastPixels)if(r.jpegURL)URL.revokeObjectURL(r.jpegURL);}
  window.addEventListener('pagehide',releasePixelURLs);
  function drawPixels(doc,container,regions,whole){
    if(!doc||!container)return;
    const old=Array.from(container.querySelectorAll('[data-dom-mirror-pixel]'));
    if(!whole){
      // Our previous overlays must not participate in the anchor hit test.
      for(const img of old)img.style.setProperty('pointer-events','none','important');
      regions=regions.filter(r=>Number.isInteger(r.nodeId)&&r.nodeId>0&&validRegion(doc,r));
    }
    for(let i=0;i<regions.length;i++){
      const r=regions[i];let img=old[i];
      if(!img){img=doc.createElement('img');img.alt=whole?'Изображение удалённой страницы':'Графический элемент удалённой страницы';img.dataset.domMirrorPixel='';img.draggable=false;container.append(img);}
      const key=[r.nodeId||0,r.x,r.y,r.width,r.height].join(':');
      if(img.dataset.rect!==key){if(img.dataset.rect){const n=img.cloneNode(false);img.replaceWith(n);img=n;}img.dataset.rect=key;pointer(img,r);}
      if(!whole)img.dataset.nodeId=String(r.nodeId);
      img.style.cssText=(whole?'display:block;width:100%;height:100%;object-fit:fill;touch-action:none;':surfaceStyle+'left:'+r.x+'px;top:'+r.y+'px;width:'+r.width+'px;height:'+r.height+'px;');
      img.style.setProperty('pointer-events','auto','important');img.style.setProperty('z-index','2147483646','important');const src=r.jpegURL||'data:image/jpeg;base64,'+r.jpeg;if(img.getAttribute('src')!==src)img.src=src;
    }
    for(let i=regions.length;i<old.length;i++)old[i].remove();
  }
  function refreshPixels(){
    if(pixelMode||disposed)return;
    const d=root.querySelector('iframe')?.contentDocument;
    if(d?.body)drawPixels(d,d.body,lastPixels,false);
  }
  function schedulePixelRefresh(){
    if(pixelRefresh)return;
    pixelRefresh=requestAnimationFrame(()=>{pixelRefresh=0;bind();refreshPixels()});
  }
  const mediaEventNames=['loadeddata','canplay','emptied','error','play','pause','seeking','seeked','ratechange','volumechange'];
  const mediaProperties=v=>({paused:v.paused,currentTime:v.currentTime,playbackRate:v.playbackRate,volume:v.volume,muted:v.muted});
  function proxiedMedia(v){
    try{const u=new URL(v.currentSrc);return nativeMedia&&u.origin===mediaOrigin&&u.pathname.startsWith('/p/')}catch{return false}
  }
  function mediaTarget(v){
    if(!player||!v?.isConnected)return null;
    const id=player.getMirror().getId(v);
    return id>0?generation+'.d'+id:null;
  }
  function mediaRPC(v,st,value,fields={}){
    const target=mediaTarget(v);
    if(!session||!target||disposed||pixelMode)return Promise.resolve(null);
    const fence={session,generation,tab:activeTab};
    return call('browser_action',{session_id:session,...(activeTab?{expected_tab:activeTab}:{}),action:'media',target,value,...fields}).then(result=>{
      if(session!==fence.session||generation!==fence.generation||activeTab!==fence.tab||mediaStates.get(v)!==st)return null;
      if(result.isError)throw Error(result.content?.[0]?.text||'Media action failed');
      return result.structuredContent||null;
    });
  }
  function mediaState(v){
    let st=mediaStates.get(v);
    const target=mediaTarget(v),src=v.currentSrc;
    if(!st||st.target!==target||st.src!==src){
      if(st?.seek)retireMediaSeek(v,st,st.seek);
      const a=player?.getMirror().getMeta(v)?.attributes||{};
      const m=mediaProperties(v);
      st={target,src,ready:false,pending:false,expected:{
        paused:a.rr_mediaState?a.rr_mediaState==='paused':m.paused,
        currentTime:typeof a.rr_mediaCurrentTime==='number'?a.rr_mediaCurrentTime:m.currentTime,
        playbackRate:typeof a.rr_mediaPlaybackRate==='number'?a.rr_mediaPlaybackRate:m.playbackRate,
        muted:typeof a.rr_mediaMuted==='boolean'?a.rr_mediaMuted:m.muted,
        volume:typeof a.rr_mediaVolume==='number'?a.rr_mediaVolume:m.volume
      },at:performance.now(),remoteAt:0};
      st.remoteExpected={...st.expected};st.remoteTime=st.at;st.remoteSeq=0;
      mediaStates.set(v,st);
    }
    return st;
  }
  const mediaTime=(m,at)=>m.currentTime+(m.paused?0:(performance.now()-at)/1000*m.playbackRate);
  function retireMediaSeek(v,st,seek,error,restore=false){
    if(st.seek!==seek)return;
    clearTimeout(seek.timer);st.seek=null;
    if(!(error||restore)||mediaStates.get(v)!==st||mediaTarget(v)!==st.target||v.currentSrc!==st.src)return;
    st.expected={...st.remoteExpected};st.at=st.remoteTime;
    try{const time=mediaTime(st.expected,st.at);if(Math.abs(v.currentTime-time)>.01)v.currentTime=time;}catch{}
    if(error)fail(error);
  }
  function confirmMediaSeek(v,st){
    const seek=st.seek,last=st.lastSeek;
    if(!seek)return;
    if(last?.seq>seek.remoteSeq&&Math.abs(last.time-seek.time)<1)seek.replayed=true;
    if(seek.acked&&seek.replayed)retireMediaSeek(v,st,seek,null,true);
  }
  function sendMediaSeek(v,st,time){
    if(st.seek)retireMediaSeek(v,st,st.seek);
    const seek={time,at:performance.now(),remoteSeq:st.remoteSeq,acked:false,timer:null};
    st.seek=seek;
    seek.timer=setTimeout(()=>retireMediaSeek(v,st,seek,Error('Не получено подтверждение перемотки')),20000);
    void mediaRPC(v,st,'seek',{media_time:time}).then(result=>{
      if(st.seek!==seek)return;
      if(!result){retireMediaSeek(v,st,seek);return;}
      if(!result.native||!Number.isFinite(result.currentTime))throw Error('Не удалось перемотать медиа');
      seek.acked=true;
      // A late receipt describes the request's time, not the current replay
      // position. Preserve elapsed playback unless the server clamped it.
      if(Math.abs(result.currentTime-seek.time)>.01){
        seek.time=result.currentTime;seek.replayed=false;
        st.expected.currentTime=mediaTime({...st.expected,currentTime:seek.time},seek.at);st.at=performance.now();
        if(Math.abs(v.currentTime-st.expected.currentTime)>.01)v.currentTime=st.expected.currentTime;
      }
      confirmMediaSeek(v,st);
    }).catch(error=>retireMediaSeek(v,st,seek,error));
  }
  function captureMediaSeek(v,st){
    if(document.body.hasAttribute('data-readonly'))return;
    const time=v.currentTime;
    if(Math.abs(time-mediaTime(st.expected,st.at))<1)return;
    st.expected.currentTime=time;st.at=performance.now();
    sendMediaSeek(v,st,time);
  }
  function mediaReport(v){
    if(!nativeMedia||!mediaTarget(v))return;
    const previous=mediaStates.get(v),st=mediaState(v);
    if(previous&&previous!==st&&previous.ready)void mediaRPC(v,st,'fallback').catch(()=>{});
    if(!proxiedMedia(v)||v.error||v.readyState===0){
      if(st.seek)retireMediaSeek(v,st,st.seek);
      if(st.ready){st.ready=false;void mediaRPC(v,st,'fallback').catch(()=>{});}
      return;
    }
    // currentTime changes before the queued native seeking event. Capture
    // that visible intent during a scan so an older replay cannot erase it.
    // HAVE_METADATA while seeking still belongs to the ready native session.
    if(st.ready){
      if(v.seeking){
        // Decoding may stall while the predicted playback clock advances.
        // Repeated scans of the same native seek position are one intent.
        if(st.scannedSeekTime!==v.currentTime){st.scannedSeekTime=v.currentTime;captureMediaSeek(v,st);}
      }else st.scannedSeekTime=undefined;
      return;
    }
    if(st.pending||v.readyState<2)return;
    st.pending=true;
    void mediaRPC(v,st,'ready',{url:v.currentSrc}).then(result=>{
      if(result?.native){
        st.ready=true;
        if(st.remoteAt===0){st.expected={paused:result.paused,currentTime:result.currentTime,playbackRate:result.playbackRate,volume:result.volume,muted:result.muted};st.at=performance.now();st.remoteExpected={...st.expected};st.remoteTime=st.at;}
        schedulePixelRefresh();
      }
    }).catch(()=>{}).finally(()=>{st.pending=false;});
  }
  function remoteMediaEvent(e){
    if(!nativeMedia||e.type!==3||e.data?.source!==7)return;
    const v=player?.getMirror().getNode(e.data.id);
    if(!v||!['VIDEO','AUDIO'].includes(v.tagName))return;
    const st=mediaState(v),d=e.data;
    const next={...st.expected};
    if(d.type===0)next.paused=false;else if(d.type===1)next.paused=true;
    for(const k of ['currentTime','playbackRate','volume','muted'])if(d[k]!==undefined)next[k]=d[k];
    // rrweb has already applied this mutation. Its playback offset may be
    // newer than the recorded timestamp, so compare native events to the
    // actual replay position instead of echoing that offset as a local seek.
    next.currentTime=v.currentTime;
    st.remoteExpected={...next};st.remoteTime=performance.now();st.remoteSeq++;
    if(d.type===2)st.lastSeek={time:d.currentTime,seq:st.remoteSeq};
    st.expected=next;st.at=st.remoteAt=st.remoteTime;
    confirmMediaSeek(v,st);
    if(st.seek){
      // A receipt can precede older queued casts. Keep the local position
      // until both that receipt and its authoritative seek mutation arrive.
      next.currentTime=mediaTime({...next,currentTime:st.seek.time},st.seek.at);
      if(Math.abs(v.currentTime-next.currentTime)>.01)v.currentTime=next.currentTime;
    }
  }
  function onNativeMedia(e){
    const v=e.target;
    if(!nativeMedia||!['VIDEO','AUDIO'].includes(v?.tagName))return;
    mediaReport(v);
    const st=mediaStates.get(v);
    if(!st?.ready||!proxiedMedia(v)||document.body.hasAttribute('data-readonly'))return;
    const m=mediaProperties(v),expected=st.expected;
    let value,fields={};
    if(e.type==='play'||e.type==='pause'){
      if(m.paused===expected.paused)return;
      value=m.paused?'pause':'play';
    }else if(e.type==='seeking'||e.type==='seeked'){
      captureMediaSeek(v,st);return;
    }else if(e.type==='ratechange'){
      if(Math.abs(m.playbackRate-expected.playbackRate)<.01)return;
      value='rate';fields.media_rate=m.playbackRate;
    }else if(e.type==='volumechange'){
      if(Math.abs(m.volume-expected.volume)<.01&&m.muted===expected.muted)return;
      value='volume';fields.media_volume=m.volume;fields.media_muted=m.muted;
    }else return;
    // rrweb's playback/seek callbacks may cause additional asynchronous
    // native events as it applies an authoritative mutation.
    if(performance.now()-st.remoteAt<100)return;
    if(value==='play'||value==='pause'){expected.paused=m.paused;expected.currentTime=m.currentTime;st.at=performance.now();}
    else if(value==='rate'){expected.playbackRate=m.playbackRate;expected.currentTime=m.currentTime;st.at=performance.now();}
    else{expected.volume=m.volume;expected.muted=m.muted;}
    void mediaRPC(v,st,value,fields).catch(fail);
  }
  function rootPoint(frame,x,y){
    const outer=root.querySelector('iframe');
    let f=frame;
    while(f&&f!==outer){
      const b=f.getBoundingClientRect(),sx=b.width/(f.offsetWidth||1),sy=b.height/(f.offsetHeight||1);
      x=b.left+(x+f.clientLeft)*sx;y=b.top+(y+f.clientTop)*sy;
      f=f.ownerDocument.defaultView?.frameElement;
    }
    return {x:Math.max(0,Math.min((outer?.clientWidth||1)-1,x)),y:Math.max(0,Math.min((outer?.clientHeight||1)-1,y))};
  }
  function bind(rebuild=false){
    const f=root.querySelector('iframe');if(!f||!f.contentDocument||!player)return;
    markSurface(f);
    f.title='Удалённая страница';f.style.pointerEvents='auto';f.removeAttribute('tabindex');
    trackAssets(f.contentDocument,rebuild);
    bindFrame(f,rebuild);
  }
  function bindFrame(f,rebuild){
    let d;try{d=f.contentDocument}catch{return}
    if(!d?.documentElement)return;
    if(nativeMedia)for(const v of [...d.querySelectorAll('video,audio')].slice(0,32))mediaReport(v);
    const previous=bound.get(d);
    if(previous){
      // rrweb can replace the document contents via document.open() while
      // retaining Document identity. That operation clears its listeners.
      if(!rebuild&&previous.element===d.documentElement){for(const nested of d.querySelectorAll('iframe'))bindFrame(nested,false);return}
      previous.controller.abort();
    }
    const controller=new AbortController();bound.set(d,{controller,element:d.documentElement});
    const listener={capture:true,signal:controller.signal};
    for(const name of mediaEventNames)d.addEventListener(name,onNativeMedia,listener);
    d.addEventListener('scroll',refreshPixels,listener);
    d.addEventListener('load',schedulePixelRefresh,listener);
    d.defaultView?.addEventListener('resize',refreshPixels,{signal:controller.signal});
    const ref=el=>{const id=player.getMirror().getId(el);return id>0?generation+'.d'+id:null;};
    d.addEventListener('click',e=>{
      if(!e.isTrusted||!e.target.closest||e.target.closest('[data-dom-mirror-pixel]'))return;
      const el=e.target.closest('a,button,input,textarea,select,label,summary,[role=button],[role=link]')||e.target;
      if(el.matches('video[controls],audio[controls]')&&mediaStates.get(el)?.ready)return;
      if(el.matches('textarea,select,input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=reset])'))return;
      e.preventDefault();const target=ref(el);
      if(globalThis.DOMBrowserDebug?.enabled){
        const kind=el.matches('button,[role=button]')?'button':el.matches('a,[role=link]')?'link':'element';
        DOMBrowserDebug.log('pointer '+kind+' '+(target?'mapped':'unmapped')+' at '+Math.round(e.clientX)+','+Math.round(e.clientY));
      }
      if(target)action({action:'click',target});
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
      wheelFallback(e,rootPoint(f,e.clientX,e.clientY));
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
    for(const nested of d.querySelectorAll('iframe'))bindFrame(nested,rebuild);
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
  function assetFailed(e){
    const el=e.target;
    if(el?.matches?.('img,link[rel="stylesheet"],source'))assetErrors.add(el);
  }
  function trackAssets(doc,rebuild=false){
    if(doc===assetDocument&&!rebuild)return;
    // rrweb calls document.open() without replacing the Document identity.
    // Reinstall the listener after a full snapshot clears document listeners.
    assetDocument?.removeEventListener('error',assetFailed,true);
    assetDocument=doc;assetRevision=-1;assetErrors.clear();
    doc.addEventListener('error',assetFailed,true);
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
        if(u.origin!==assetOrigin||!/^\/(?:r|p)\//.test(u.pathname))continue;
        u.searchParams.set('retry',String(assetRevision));el.setAttribute(attr,u.href);
        assetErrors.delete(el);
      }catch{}
    }
  }
  function cancelDisplay(){
    if(displayRequest)clearTimeout(displayRequest.timer);
    displayRequest=null;
    renderDisplayStatus();
  }
  function renderDisplayStatus(){
    const busy=Boolean(displayRequest)||returningClient||globalThis.DOMBrowserNavigation?.current()!=null;
    displayButton.disabled=busy||!modeAllowed(threeModes?'pixels':lastDisplayFrame?.mode==='pixels'?'dom':'pixels');
    displayButton.setAttribute('aria-busy',String(Boolean(displayRequest)&&(!threeModes||displayRequest.mode==='pixels')));
    if(threeModes){domButton.disabled=busy||!modeAllowed('dom');domButton.setAttribute('aria-busy',String(displayRequest?.mode==='dom'));domButton.setAttribute('aria-pressed',String(lastDisplayFrame?.mode==='dom'));}
    if(threeModes){
      localButton.disabled=busy||!modeAllowed('scramjet')||!session||!localTransport?.returnClient||document.body.hasAttribute('data-readonly');
      localButton.setAttribute('aria-busy',String(returningClient));
    }
    displayButton.setAttribute('aria-pressed',String(lastDisplayFrame?.mode==='pixels'));
    if(returningClient){if(state.textContent!=='Возвращаю в Scramjet…')state.textContent='Возвращаю в Scramjet…';}
    else if(displayRequest){
      const label=displayRequest.mode==='pixels'?'Переключаю в экран…':'Переключаю в DOM…';
      if(state.textContent!==label)state.textContent=label;
    }
    embeddedState();
    if(foot){
      const t=state.textContent;
      foot.hidden=!busy&&(t==='Подключено'||t.startsWith('Графический режим (вручную)'))&&!error.textContent.trim();
    }
  }
  function finishDisplay(message=''){
    if(!displayRequest)return;
    cancelDisplay();
    displayError=message;
    state.textContent=lastDisplayFrame?.label||'Подключено';
    if(message){error.textContent=' '+message;embed?.fail();}
    renderDisplayStatus();
  }
  function reconcileDisplay(){
    const request=displayRequest,frame=lastDisplayFrame;
    if(!request||request.revision==null||!frame||frame.revision<request.revision)return;
    if(frame.mode===request.mode)finishDisplay();
    else if(request.mode==='dom'&&frame.reason==='auto')finishDisplay('DOM недоступен, оставлен экран.');
    else if(frame.revision>request.revision)finishDisplay('Режим изменён другим запросом.');
  }
  let agentMark='';
  function projectAgent(batch){
    const api=globalThis.BezBrowserWebMCP,e=batch?.agent_cursor;
    if(!api?.paintCursor)return;
    if(!e||batch.fallback||batch.active_tab!==e.tabId||activeTab!==e.tabId||generation!==batch.generation){
      if(agentMark)api.paintCursor('clear');agentMark='';return;
    }
    const frame=root.querySelector('iframe');if(!frame?.offsetWidth||!frame.offsetHeight)return;
    const box=frame.getBoundingClientRect(),sx=box.width/frame.offsetWidth,sy=box.height/frame.offsetHeight;
    const point=api.cursorPoint(e,{left:box.left+frame.clientLeft*sx,top:box.top+frame.clientTop*sy,width:frame.clientWidth*sx,height:frame.clientHeight*sy});
    if(!point)return;
    const mark=JSON.stringify([e.tabId,e.documentId,e.seq,point.x,point.y]);
    if(mark!==agentMark&&api.paintCursor(e.action,point.x,point.y))agentMark=mark;
  }
  function presented(batch,label,mode=pixelMode?'pixels':'dom'){
    if(lastDisplayFrame&&lastDisplayFrame.revision>(batch.display_revision||0))return;
    projectAgent(batch);
    lastDisplayFrame={revision:batch.display_revision||0,mode,reason:batch.fallback_reason,label};
    if(!displayRequest)state.textContent=label;
    reconcileDisplay();renderDisplayStatus();
  }
  async function toggleDisplay(requested){
    if(!session||displayRequest||disposed||returningClient)return;
    startPage?.hide();
    const id=session,mode=requested||(lastDisplayFrame?.mode==='pixels'?'dom':'pixels');
    if(!modeAllowed(mode)){error.textContent=' Этот режим отключён в приложении';return;}
    if(requested&&lastDisplayFrame?.mode===mode)return;
    displayError='';error.textContent='';
    const request={mode,revision:null,timer:null};
    displayRequest=request;
    request.timer=setTimeout(()=>{if(displayRequest===request)finishDisplay('Не удалось получить новый кадр. Повтори переключение.');},25000);
    renderDisplayStatus();
    try{
      // This is a presentation operation: it must not wait for or be blocked
      // by unacknowledged edits in the site's input queue.
      const result=await call('browser_action',{session_id:id,...(activeTab?{expected_tab:activeTab}:{}),action:'display',value:mode});
      if(displayRequest!==request||session!==id||disposed)return;
      const revision=result.structuredContent?.display_revision;
      if(!Number.isInteger(revision))throw Error('Не получено подтверждение режима');
      request.revision=revision;
      reconcileDisplay();
      if(!pushMode){transportEpoch++;clearTimeout(timer);cursor=undefined;void poll(id);}
    }catch(e){if(displayRequest===request)finishDisplay(e.message||'Ошибка переключения режима');}
  }
  function needsDevice(previous,current){return previous!==undefined&&current>previous;}
  function show(batch){
    modePolicy?.restrict(batch.allowedModes);
    if(modeAllowed('scramjet')&&localTransport?.returnClient&&!displayRequest&&!returningClient&&!document.body.hasAttribute('data-readonly')){
      const previous=microphoneRequests.get(batch.active_tab);
      microphoneRequests.set(batch.active_tab,batch.microphone_requests||0);
      if(needsDevice(previous,batch.microphone_requests)){
        state.textContent='Для микрофона открываю страницу на устройстве…';
        void returnToClient();return;
      }
    }
    if(!modeAllowed(batch.fallback?'pixels':'dom')){fail(Error('Сервер прислал отключённый режим просмотра'));return;}
    if(lastDisplayFrame&&lastDisplayFrame.revision>(batch.display_revision||0))return;
    nativeMedia=Boolean(batch.native_media);mediaOrigin=batch.resourceOrigin||'';
    hasBrowserCore=Boolean(batch.browser_core);
    updateSurface(batch);
    updateTabs(batch);
    if(batch.url&&!document.body.hasAttribute('data-readonly'))startPage?.remember(batch.url);
    releasePixelURLs();
    lastPixels=(batch.pixels?.regions||[]).map(r=>{
      if(!r.jpegBytes)return r;
      const {jpegBytes,...rest}=r;return {...rest,jpegURL:URL.createObjectURL(new Blob([jpegBytes],{type:'image/jpeg'}))};
    });
    if(batch.fallback){
      projectAgent(null);
      if(!lastPixels.length){if(!displayRequest){error.textContent=' Не удалось получить изображение';renderDisplayStatus();}return;}
      if(!pixelMode){inputSync.reset();if(player)player.destroy();player=null;root.replaceChildren();pixelMode=true;domReady=false;domPresentation=null;}
      drawPixels(document,root,lastPixels,true);cursor=batch.cursor;generation=batch.generation;
      tabNavigation.setURL(batch.url);
      if(!displayError)error.textContent='';
      const label=batch.fallback_reason==='manual'?'Графический режим (вручную)':'Графический режим (авто: DOM ещё недоступен)';
      const img=root.querySelector('[data-dom-mirror-pixel]');
      const ready=()=>{if(!disposed&&pixelMode&&img?.isConnected&&img.complete&&img.naturalWidth>0)presented(batch,label,'pixels');};
      if(img?.complete&&img.naturalWidth>0)ready();else img?.addEventListener('load',ready,{once:true});return;
    }
    if(pixelMode){root.replaceChildren();pixelMode=false;player=null;}

    if(batch.reset||!player||generation!==batch.generation){
      if(generation!==undefined&&generation!==batch.generation){inputSync.reset();}
      if(player)player.destroy();
      root.replaceChildren();generation=batch.generation;domReady=false;
      // Live dialogs must finish their entrance even when rrweb marks the snapshot paused.
      player=new rrweb.Replayer([],{root,liveMode:true,pauseAnimation:false,useVirtualDom:false,mouseTail:false,triggerFocus:false,showWarning:false});
      const currentPlayer=player;
      player.on('fullsnapshot-rebuilded',()=>{
        if(player!==currentPlayer||pixelMode||disposed)return;
        bind(true);globalThis.DOMBrowserDebug?.watch();inputSync.restoreDrafts();refreshPixels();domReady=Boolean(root.querySelector('iframe')?.contentDocument?.body);
        if(domReady&&domPresentation)presented(domPresentation,'Подключено','dom');
      });
      // Public rrweb replay hook: restore newer drafts before a paint,
      // and release only when the corresponding fence arrives.
      player.on('event-cast',event=>{inputSync.onReplay(event);remoteMediaEvent(event);schedulePixelRefresh();});
      player.startLive(Date.now());
      player.enableInteract();
    }
    domPresentation=batch;
    for(const e of batch.events)player.addEvent(e);
    if(batch.viewport){const f=root.querySelector('iframe');if(f){f.style.width=batch.viewport.width+'px';f.style.height=batch.viewport.height+'px';}}
    cursor=batch.cursor;
    tabNavigation.setURL(batch.url);
    if(!inputSync.failed()&&!displayError&&!globalThis.DOMBrowserNavigation?.hasError())error.textContent='';
    bind();retryAssets(batch);refreshPixels();if(domReady)presented(batch,'Подключено','dom');
  }
  async function poll(id){
    if(disposed||id!==session||pushMode)return;
    if(localTransport&&document.hidden){timer=setTimeout(()=>poll(id),1000);return;}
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
  const homeButton=document.querySelector('#demo');
  if(startPage&&homeButton){homeButton.title='Домой';homeButton.setAttribute('aria-label','Домой')}
  tabNavigation.bind((name,url)=>{
    if(name==='navigate'){
      if(!session)return;
      if(startPage?.visible()){try{url=startPage.address(url)}catch{return}if(!url)return;startPage.hide()}
      return action({action:'navigate',url});
    }
    if(name!=='home'){
      if(!session)return;
      if(startPage?.visible()){startPage.hide();if(name==='back')return}
      return action({action:name});
    }
    if(localTransport?.homeURL){
      if(session&&!document.body.hasAttribute('data-readonly')){startPage?.hide();action({action:'navigate',url:localTransport.homeURL})}
      return;
    }
    if(startPage){startPage.show(session?'':'Открой действующую ссылку запуска браузера');return}
    if(session)action({action:'navigate',url:'https://demo.invalid/fixture'});
  });
  if(foot)new MutationObserver(renderDisplayStatus).observe(foot,{childList:true,subtree:true,characterData:true});
  renderDisplayStatus();
  modePolicy?.subscribe(renderDisplayStatus);
  async function returnToClient(){
    if(!modeAllowed('scramjet')||returningClient||displayRequest||!session||!localTransport?.returnClient||document.body.hasAttribute('data-readonly'))return;
    startPage?.hide();returningClient=true;root.inert=true;
    document.querySelector('#tabbar').inert=true;address.disabled=true;error.textContent='';renderDisplayStatus();
    try{
      const result=await inputSync.barrier(()=>localTransport.returnClient());
      if(!result?.viewer_url)throw Error('Сессия изменилась');
      globalThis.DOMBrowserChrome?.workspace.saveSwitch();
      location.replace(embed?.withScope(result.viewer_url)||result.viewer_url);
    }catch(e){
      returningClient=false;root.inert=false;
      document.querySelector('#tabbar').inert=false;address.disabled=false;
      state.textContent=lastDisplayFrame?.label||'Подключено';
      error.textContent=' '+e.message;renderDisplayStatus();
    }
  }
  if(embed)new MutationObserver(embeddedState).observe(document.body,{attributes:true,attributeFilter:['data-navigation-busy','data-navigation-error']});
  if(threeModes)localButton.addEventListener('click',()=>{void returnToClient();});
  displayButton.addEventListener('click',()=>{void toggleDisplay(threeModes?'pixels':undefined);});
  if(threeModes)domButton.addEventListener('click',()=>{void toggleDisplay('dom');});
  if(localTransport){startPage?.show('Подключение…');installInspectActions();setTransport('push');localTransport.start();}
  else rpc('ui/initialize',{appInfo:{name:'DOM Mirror',version:'1.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'})
    .then(result=>{if(result?.hostCapabilities?.domBrowserStream)setTransport('push');outbound({method:'ui/notifications/initialized',params:{}});}).catch(fail);
})();
