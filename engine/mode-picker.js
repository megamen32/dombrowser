// Shared presentation-only browser chrome; existing mode actions are retained.
(()=>{
 const nav=document.querySelector('#nav'),tabbar=document.querySelector('#tabbar'),foot=document.querySelector('.foot');
 const items=[...nav.querySelectorAll('button[data-mode]')];
 if(items.length!==3||!document.body.hasAttribute('data-three-modes'))return;
 const body=document.body,labels={scramjet:['Локально','Scramjet'],dom:['DOM','Серверный браузер'],pixels:['Стрим','Изображение с сервера']};
 const svg=paths=>'<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+paths+'</svg>';
 const gear=svg('<path d="M9.8 3h4.4l.7 2.4 2 .9 2.2-1.1 2.2 3.8-1.8 1.7v2.3l1.8 1.7-2.2 3.8-2.2-1.1-2 .9-.7 2.4H9.8l-.7-2.4-2-.9-2.2 1.1-2.2-3.8 1.8-1.7v-2.3L2.7 9l2.2-3.8 2.2 1.1 2-.9z"/><circle cx="12" cy="12" r="3"/>');
 function button(id,label,markup){
  const el=document.createElement('button');el.type='button';el.id=id;el.title=label;el.setAttribute('aria-label',label);el.innerHTML=markup;return el;
 }
 const picker=document.createElement('div');picker.id='mode-picker';
 const toggle=button('mode-toggle','Настройки',gear);toggle.id='mode-toggle';
 toggle.setAttribute('aria-haspopup','menu');toggle.setAttribute('aria-controls','mode-menu');toggle.setAttribute('aria-expanded','false');
 const menu=document.createElement('div');menu.id='mode-menu';menu.hidden=true;menu.setAttribute('role','menu');menu.setAttribute('aria-label','Настройки браузера');
 const heading=document.createElement('div');heading.className='mode-heading';
 const settings=document.createElement('div'),modes=document.createElement('div');
 const view=button('settings-view-mode','Режим просмотра','<span class="mode-label"><span>Режим просмотра</span><small id="settings-current-mode"></small></span><span aria-hidden="true">›</span>');
 view.setAttribute('role','menuitem');view.setAttribute('aria-haspopup','menu');
 const tabs=button('settings-tabs','Показывать вкладки','<span class="mode-label">Показывать вкладки</span><span class="settings-switch" aria-hidden="true"></span>');
 tabs.setAttribute('role','menuitemcheckbox');
 const auto=button('settings-auto-fade','Автоскрытие','<span class="mode-label"><span>Автоскрытие</span><small>Через 10 секунд</small></span><span class="settings-switch" aria-hidden="true"></span>');
 auto.setAttribute('role','menuitemcheckbox');
 const multi=button('settings-multiple-tabs','Несколько вкладок','<span class="mode-label"><span>Несколько вкладок</span><small>Разрешить открытие ссылок в новых вкладках</small></span><span class="settings-switch" aria-hidden="true"></span>');
 multi.hidden=true;multi.setAttribute('role','menuitemcheckbox');
 settings.append(view,multi,tabs,auto);
 const positions=new Map([['below','Под страницей'],['bottom','Внизу страницы'],['top','Наверху страницы']]);
 const placement=document.createElement('div');placement.setAttribute('role','group');placement.setAttribute('aria-label','Адресная строка');
 placement.innerHTML='<div class="mode-heading">Адресная строка</div>';
 for(const [key,label] of positions){
  const option=button('position-'+key,label,'<span class="mode-label">'+label+'</span><span class="mode-check" aria-hidden="true">✓</span>');
  option.setAttribute('role','menuitemradio');option.onclick=()=>{change({position:key});close(true)};placement.append(option);
 }
 settings.append(placement);
 const up=button('settings-back','Назад в настройки','<span aria-hidden="true">‹</span><span class="mode-label">Настройки</span>');up.setAttribute('role','menuitem');modes.append(up);
 menu.append(heading,settings,modes);
 const hideButton=button('chrome-hide','Скрыть интерфейс','<span class="mode-label">Скрыть интерфейс</span>'+svg('<path d="M7 10l5 5 5-5M12 3v11M4 19h16"/>'));
 hideButton.setAttribute('role','menuitem');settings.append(hideButton);
 nav.insertBefore(picker,items[0]);picker.append(toggle,menu);
 const edge=button('nav-reveal','Показать адресную строку','');
 edge.hidden=true;edge.setAttribute('aria-controls','nav');body.append(edge);
 function hideNav(){clearTimeout(timer);body.dataset.chromeIdle='';edge.hidden=false}
 edge.addEventListener('pointerenter',e=>{if(e.pointerType==='mouse')wake()});
 edge.onclick=e=>{wake();if(e.detail===0)toggle.focus()};
 for(const item of items){
  const [name,description]=labels[item.dataset.mode];
  item.setAttribute('role','menuitemradio');item.setAttribute('aria-label',name);item.tabIndex=-1;
  const text=document.createElement('span');text.className='mode-label';
  const title=document.createElement('span');title.textContent=name;
  const subtitle=document.createElement('small');subtitle.textContent=description;
  const check=document.createElement('span');check.className='mode-check';check.setAttribute('aria-hidden','true');check.textContent='✓';
  text.append(title,subtitle);item.append(text,check);modes.append(item);
 }
 const restore=button('chrome-restore','Показать интерфейс',svg('<rect x="3" y="4" width="18" height="16" rx="4"/><path d="M7 15h10M9 8h6"/>'));
 restore.hidden=true;body.append(restore);
 const hideTabs=button('tabs-hide','Скрыть вкладки',svg('<path d="m7 14 5-5 5 5"/>'));tabbar.append(hideTabs);
 const switchKey='dombrowser:workspace-switch';
 function takeSwitch(){
  if(window.parent===window)return;
  try{
   const raw=sessionStorage.getItem(switchKey);
   sessionStorage.removeItem(switchKey);
   const data=JSON.parse(raw);
   if(data?.origin&&data.origin===location.ancestorOrigins?.[0])return data;
  }catch{}
 }
 const restored=takeSwitch();
 const serverTabs=body.hasAttribute('data-server-viewer')||!!restored||window.parent!==window&&body.hasAttribute('data-client-first');
 if(restored)body.setAttribute('data-workspace','');
 const tabEdge=serverTabs?button('tabs-reveal','Показать вкладки',''):null;
 if(tabEdge){tabEdge.hidden=true;tabEdge.setAttribute('aria-controls','tabbar');body.append(tabEdge);}
 let storageKey='dombrowser:chrome:v1';
 let prefs=load();
 function normalized(p){
  const coord=(n,d)=>typeof n==='number'&&Number.isFinite(n)?Math.max(0,Math.min(1,n)):d;
  return {position:positions.has(p?.position)?p.position:'below',tabs:p?.tabs!==false,fade:p?.fade??(window.parent===window),collapsed:p?.collapsed===true,x:coord(p?.x,1),y:coord(p?.y,1)};
 }
 function load(){
  try{return normalized(JSON.parse(localStorage.getItem(storageKey)||'{}'))}catch{return normalized({})}
 }
 function save(){try{localStorage.setItem(storageKey,JSON.stringify(prefs))}catch{}}
 let timer,busy=false,submenu=false,navState={back:false,forward:false,hasPage:false};
 let tabsTimer,tabsHovered=false,tabsPointer=null;
 let tabPolicy='',tabCount=0,tabPolicyAction=null,policyPending=false;
 const workspace={label:'',active:false,render:null,saveSwitch(){
  const {origin,label,active,tab}=workspace;
  if(origin)try{sessionStorage.setItem(switchKey,JSON.stringify({origin,label,active,url:tab?.url}))}catch{}
 }};
 const navigation=workspace.navigation=createTabNavigation(workspace);
 const singleOnly=()=>!workspace.label&&tabPolicy==='single'&&tabCount<=1;
 function connectWorkspace(event,initial=true){
  if(event.source!==window.parent||window.parent===window||!event.origin?.startsWith('https://')||event.data?.type!=='dombrowser.workspace')return;
  if(workspace.origin&&workspace.origin!==event.origin)return;
  const notify=type=>{
   const top=prefs.position==='top',bar=nav.getBoundingClientRect?.(),popup=menu.hidden?null:menu.getBoundingClientRect();
   const height=top&&bar?.height?Math.ceil(bar.bottom)+8:tabbar.offsetHeight;
   const bottom=!top&&bar?.height?Math.ceil(innerHeight-bar.top)+8:0;
   const cutout=popup?[popup.left,popup.top-height,popup.right,popup.bottom-height].map(Math.round):null;
   event.source.postMessage({type,height,bottom,cutout},event.origin);
  };
  if(!workspace.origin){
   workspace.origin=event.origin;
   const connections=button('settings-connections','Подключения','<span class="mode-label">Подключения</span><span aria-hidden="true">›</span>');
   connections.setAttribute('role','menuitem');connections.onclick=()=>{close(true);notify('dombrowser.connections')};
   settings.insertBefore(connections,multi);
  }
  const label=event.data.label;
  if(typeof label!=='string'||!label.trim()||label.length>80)return;
  let url;
  try{url=new URL(event.data.url||event.origin+'/app')}catch{return}
  if(url.origin!==event.origin||url.username||url.password)return;
  if(body.hasAttribute('data-client-first'))body.setAttribute('data-workspace','');
  workspace.tab={id:'app',title:label,url:url.href,can_back:event.data.can_back===true,can_forward:event.data.can_forward===true};
  workspace.execute=(action,url)=>event.source.postMessage({type:'dombrowser.navigate',action,url},event.origin);
  workspace.tool=command=>new Promise((resolve,reject)=>{
   const {port1,port2}=new MessageChannel();
   const finish=reply=>{
    clearTimeout(timer);port1.close();
    if(!reply||reply.failed||reply.id!==command.id)reject(Error('Application document unavailable'));
    else resolve(reply);
   };
   const timer=setTimeout(()=>finish(null),6500);
   port1.onmessage=e=>finish(e.data);
   event.source.postMessage({type:'dombrowser.tool',command:{...command.args,...command}},event.origin,[port2]);
  });
  if(workspace.label){workspace.render?.();navigation.paint();paintNavigation();return}
  workspace.select=active=>{
   workspace.active=active;body.toggleAttribute('data-app-active',active);
   for(const el of [foot,document.querySelector('#surface')])el.inert=active;
   nav.inert=false;
   workspace.render?.();navigation.paint(true);paintNavigation();revealTabs();wake();
   notify(active?'dombrowser.app':'dombrowser.site');
   workspace.changed?.();
  };
  storageKey+=':'+workspace.origin;
  workspace.label=label;prefs=load();apply();workspace.select(initial);
  document.querySelector('#tab-new').addEventListener('click',()=>workspace.select(false));
  const layout=()=>{if(workspace.active)notify('dombrowser.app')};
  if(window.ResizeObserver){
   const observer=new ResizeObserver(layout);
   for(const el of [tabbar,nav,menu])observer.observe(el);
   window.addEventListener('resize',layout);
   new MutationObserver(layout).observe(body,{attributes:true,attributeFilter:['data-address-position']});
  }
 }
 if(serverTabs)window.addEventListener('message',event=>connectWorkspace(event));
 function applyTabPolicy(){
  body.toggleAttribute('data-single-tab-only',singleOnly());
  multi.hidden=!serverTabs||!tabPolicy;
  multi.setAttribute('aria-checked',String(tabPolicy==='multi'));
  multi.disabled=policyPending||body.hasAttribute('data-readonly');
  document.querySelector('#tab-new')?.toggleAttribute('hidden',tabPolicy==='single');
  if(singleOnly())hideTabStrip();
  if(tabEdge){
   if(prefs.collapsed){tabEdge.hidden=false;tabEdge.setAttribute('aria-label','Показать интерфейс')}
   else{tabEdge.setAttribute('aria-label','Показать вкладки');if(singleOnly())tabEdge.hidden=true;}
  }
 }
 function setTabPolicy(mode,count,handler){
  const was=tabPolicy;
  if(mode==='single'||mode==='multi')tabPolicy=mode;
  else if(mode===null)tabPolicy='';
  tabCount=count;tabPolicyAction=handler||null;applyTabPolicy();
  if(was!==tabPolicy&&!singleOnly()&&tabPolicy)revealTabs();
 }
 multi.onclick=async()=>{
  if(policyPending||!tabPolicyAction)return;
  policyPending=true;applyTabPolicy();
  try{await tabPolicyAction(tabPolicy==='single'?'multi':'single')}catch{}finally{policyPending=false;applyTabPolicy()}
 };
 const tabsHeld=()=>tabsHovered||tabsPointer!==null||tabbar.contains(document.activeElement)||document.activeElement===tabEdge;
 function hideTabStrip(){clearTimeout(tabsTimer);body.removeAttribute('data-tabs-peek');}
 function armTabsHide(){
  clearTimeout(tabsTimer);
  if(!serverTabs||!body.hasAttribute('data-tabs-peek')||tabsHeld()||(!prefs.fade&&prefs.tabs&&!prefs.collapsed))return;
  tabsTimer=setTimeout(()=>{if(!tabsHeld())hideTabStrip()},10000);
 }
 function revealTabs(){
  if(!serverTabs||tabbar.hidden||singleOnly())return;
  tabEdge.hidden=false;body.setAttribute('data-tabs-peek','');armTabsHide();
 }
 function place(){
  const w=restore.offsetWidth||40,h=restore.offsetHeight||40,margin=10;
  restore.style.left=(margin+prefs.x*Math.max(0,innerWidth-w-2*margin))+'px';
  restore.style.top=(margin+prefs.y*Math.max(0,innerHeight-h-2*margin))+'px';
 }
 function wake(){
  delete body.dataset.chromeIdle;edge.hidden=true;clearTimeout(timer);
  if(workspace.active||!prefs.fade||busy||!menu.hidden||prefs.collapsed)return;
  timer=setTimeout(()=>{if(!busy&&menu.hidden&&prefs.fade&&!prefs.collapsed){
   const el=document.activeElement;
   if(el?.matches('#address,#tabs,#home-search')||tabbar.contains(el)){wake();return}
   hideNav();
  }},10000);
 }
 function apply(){
  body.dataset.addressPosition=prefs.position;
  for(const key of positions.keys())document.getElementById('position-'+key).setAttribute('aria-checked',String(key===prefs.position));
  body.toggleAttribute('data-tabs-hidden',!prefs.tabs);
  body.toggleAttribute('data-chrome-collapsed',prefs.collapsed);
  tabs.setAttribute('aria-checked',String(prefs.tabs));auto.setAttribute('aria-checked',String(prefs.fade));
  restore.hidden=!prefs.collapsed;applyTabPolicy();
  if(prefs.collapsed){menu.hidden=true;toggle.setAttribute('aria-expanded','false');place()}
  wake();
  armTabsHide();
 }
 const change=(patch)=>{prefs=normalized({...prefs,...patch});save();apply()};
 function close(focus=false){menu.hidden=true;toggle.setAttribute('aria-expanded','false');if(focus&&!toggle.disabled)toggle.focus();wake()}
 function page(nested,focus=true){
  submenu=nested;settings.hidden=nested;modes.hidden=!nested;
  heading.textContent=nested?'Режим просмотра':'Настройки';
  if(focus)(nested?items.find(i=>!i.hidden&&!i.disabled&&i.getAttribute('aria-pressed')==='true')||items.find(i=>!i.hidden&&!i.disabled)||up:view)?.focus();
 }
 function open(){if(toggle.disabled)return;menu.hidden=false;toggle.setAttribute('aria-expanded','true');page(false);wake()}
 function sync(){
  const current=items.find(i=>!i.hidden&&i.getAttribute('aria-pressed')==='true');
  const pending=items.some(i=>i.getAttribute('aria-busy')==='true'),changed=pending!==busy;
  busy=pending;
  const mode=(current||items.find(i=>!i.hidden)||items[0]).dataset.mode;
  toggle.dataset.mode=mode;toggle.classList.toggle('mode-active',!!current);
  toggle.title='Настройки · '+labels[mode][0];
  toggle.setAttribute('aria-busy',String(busy));view.disabled=busy;
  document.querySelector('#settings-current-mode').textContent=labels[mode][0];
  for(const item of items){
   item.setAttribute('aria-checked',String(item===current));
   item.querySelector('small').textContent=item.disabled&&!busy&&item!==current?'Сейчас недоступен':labels[item.dataset.mode][1];
  }
  if(changed)wake();
 }
 function setNavigation(back,forward,hasPage=true){
  navState={back:!!back,forward:!!forward,hasPage:!!hasPage};
  paintNavigation();
 }
 function paintNavigation(){
  const home=!workspace.active&&body.hasAttribute('data-home-open');
  const tab=workspace.active?navigation.active():null;
  for(const [id,allowed] of [['back',tab?tab.can_back:home?navState.hasPage:navState.back],['forward',tab?tab.can_forward:!home&&navState.forward]]){
   const el=document.getElementById(id);el.hidden=!allowed;el.disabled=!allowed;
  }
 }
 toggle.onclick=()=>menu.hidden?open():close(true);
 toggle.onkeydown=e=>{if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();open()}};
 view.onclick=()=>page(true);up.onclick=()=>page(false);
 tabs.onclick=()=>{const show=!prefs.tabs;change({tabs:show});if(show)revealTabs();else hideTabStrip()};auto.onclick=()=>change({fade:!prefs.fade});
 hideTabs.onclick=e=>{change({tabs:false});if(e.detail===0)(prefs.collapsed?restore:document.querySelector('#address'))?.focus();hideTabStrip()};
 hideButton.onclick=()=>{close();change({collapsed:true});hideTabStrip();restore.focus()};
 items.forEach(item=>item.addEventListener('click',()=>{if(!item.disabled)close(true)},true));
 menu.addEventListener('keydown',e=>{
  if(e.key==='Escape'){e.preventDefault();e.stopPropagation();if(submenu)page(false);else close(true);return}
  if(e.key==='ArrowLeft'&&submenu){e.preventDefault();page(false);return}
  if(e.key==='ArrowRight'&&document.activeElement===view){e.preventDefault();page(true);return}
  if(e.key==='Tab'){close();return}
  if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
  const options=[...(submenu?modes:settings).querySelectorAll('button:not(:disabled):not([hidden])')];if(!options.length)return;
  e.preventDefault();const i=options.indexOf(document.activeElement),next=e.key==='Home'?0:e.key==='End'?options.length-1:(i+(e.key==='ArrowUp'?-1:1)+options.length)%options.length;
  options[next].focus();
 });
 let drag=null,dragged=false;
 restore.addEventListener('pointerdown',e=>{
  if(e.button!==0)return;
  dragged=false;drag={id:e.pointerId,x:e.clientX,y:e.clientY,left:restore.offsetLeft,top:restore.offsetTop};
  body.setAttribute('data-chrome-dragging','');
  try{restore.setPointerCapture(e.pointerId)}catch{}
 });
 function moveDrag(e){
  if(drag?.id!==e.pointerId)return;
  const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
  if(!dragged&&Math.hypot(dx,dy)<5)return;dragged=true;
  const margin=10,rangeX=Math.max(0,innerWidth-restore.offsetWidth-2*margin),rangeY=Math.max(0,innerHeight-restore.offsetHeight-2*margin);
  prefs.x=rangeX?Math.max(0,Math.min(1,(drag.left+dx-margin)/rangeX)):0;
  prefs.y=rangeY?Math.max(0,Math.min(1,(drag.top+dy-margin)/rangeY)):0;place();
 }
 window.addEventListener('pointermove',moveDrag,true);
 function endDrag(e){
  if(drag?.id!==e.pointerId)return;
  if(e.type==='pointerup')moveDrag(e);
  drag=null;body.removeAttribute('data-chrome-dragging');save();
 }
 window.addEventListener('pointerup',endDrag,true);window.addEventListener('pointercancel',endDrag,true);
 window.addEventListener('blur',()=>{drag=null;body.removeAttribute('data-chrome-dragging')});
 restore.addEventListener('click',e=>{if(dragged&&e.detail!==0){dragged=false;return}change({collapsed:false});if(prefs.tabs)revealTabs();toggle.focus()});
 window.addEventListener('resize',()=>{if(prefs.collapsed)place()});
 for(const el of [nav,tabbar,foot])for(const event of ['pointerenter','pointermove','pointerdown','focusin','keydown','input'])el?.addEventListener(event,wake,{passive:true});
 if(tabEdge){
  tabbar.addEventListener('pointerenter',e=>{if(e.pointerType!=='touch')tabsHovered=true;revealTabs()});
  tabbar.addEventListener('pointerleave',()=>{tabsHovered=false;armTabsHide()});
  tabbar.addEventListener('pointermove',revealTabs);
  tabEdge.addEventListener('pointerenter',()=>{if(!prefs.collapsed)revealTabs()});
  tabEdge.addEventListener('click',()=>{if(prefs.collapsed){change({collapsed:false});if(prefs.tabs)revealTabs();toggle.focus()}else revealTabs()});
  for(const el of [tabbar,tabEdge]){
   el.addEventListener('pointerdown',e=>{
    if(e.button!==0||(el===tabEdge&&prefs.collapsed))return;
    // Pointer use keeps page focus; keyboard use keeps its real toolbar focus.
    if(e.target.closest?.('button'))e.preventDefault();
    tabsPointer=e.pointerId;revealTabs();
   });
   el.addEventListener('focusin',()=>{if(el!==tabEdge||!prefs.collapsed)revealTabs()});
   el.addEventListener('focusout',()=>queueMicrotask(armTabsHide));
  }
  const releaseTabs=e=>{if(tabsPointer===e.pointerId){tabsPointer=null;armTabsHide()}};
  window.addEventListener('pointerup',releaseTabs,true);window.addEventListener('pointercancel',releaseTabs,true);
  window.addEventListener('blur',()=>{tabsHovered=false;tabsPointer=null;armTabsHide()});
 }
 document.addEventListener('pointerdown',e=>{if(!menu.hidden&&!picker.contains(e.target))close()},true);
 window.addEventListener('blur',()=>close());
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!menu.hidden){e.preventDefault();if(submenu)page(false);else close(true)}});
 const observer=new MutationObserver(sync);
 for(const item of items)observer.observe(item,{attributes:true,attributeFilter:['aria-pressed','aria-busy','disabled','title','hidden']});
 globalThis.DOMBrowserModes?.subscribe(sync);
 new MutationObserver(()=>setNavigation(navState.back,navState.forward,navState.hasPage)).observe(body,{attributes:true,attributeFilter:['data-home-open']});
 globalThis.DOMBrowserChrome=Object.freeze({workspace,navigation,setNavigation,preferences:()=>({...prefs}),restorePreferences:p=>{if(p&&typeof p==='object'){prefs=normalized(p);save();apply()}},wake,revealTabs,setTabPolicy});
 page(false,false);setNavigation(false,false,false);sync();apply();
 if(restored)connectWorkspace({source:window.parent,origin:restored.origin,data:{type:'dombrowser.workspace',label:restored.label,url:restored.url}},restored.active===true);
})();
