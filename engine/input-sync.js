// Shared optimistic state queue for the canonical DOM viewer.
// Both text and scroll use the same versioned drafts, ordered receipts,
// coalescing timer and command barrier. The original page remains authoritative.
globalThis.createDOMInputSync=function({getPlayer,getGeneration,getSession,send,fail,isDisposed=()=>false,scrollEnabled=false}){
  const drafts=new Map(),remoteScroll=new WeakMap();
  const prefix=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
  let serial=0,flushTimer,flushQueued=false,queued=Promise.resolve(),epoch=0,wheelPending=null;
  const textSelector='textarea,input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=hidden])';
  function refFor(el){
    if(!getPlayer()||!el)return null;
    const id=getPlayer().getMirror().getId(el);
    return id>0?getGeneration()+'.d'+id:null;
  }
  const keyOf=(kind,target)=>kind+':'+target;
  function selection(el){
    try{return typeof el.selectionStart==='number'?[el.selectionStart,el.selectionEnd,el.selectionDirection]:null;}catch{return null;}
  }
  function localValue(el,value,sel){
    if(!el||!el.isConnected||el.value===value)return;
    el.value=value;
    if(sel&&el.ownerDocument.activeElement===el){
      try{el.setSelectionRange(Math.min(sel[0],value.length),Math.min(sel[1],value.length),sel[2]||'none');}catch{}
    }
  }
  function nodeFor(draft){return getPlayer()?.getMirror().getNode(draft.nodeId);}
  function scrollTarget(node){return node?.nodeType===9?node.defaultView:node;}
  function coords(node){
    const t=scrollTarget(node);
    return node?.nodeType===9?{x:t?.scrollX||0,y:t?.scrollY||0}:{x:t?.scrollLeft||0,y:t?.scrollTop||0};
  }
  const same=(a,b)=>a&&b&&Math.abs(a.x-b.x)<1&&Math.abs(a.y-b.y)<1;
  function scrollNow(node,x,y){
    const t=scrollTarget(node);
    if(!t?.scrollTo)return;
    // Cancels the asynchronous animation started by rrweb's default replay.
    t.scrollTo({left:x,top:y,behavior:'instant'});
    remoteScroll.set(node,coords(node));
  }
  function restoreDrafts(){
    for(const d of drafts.values()){
      const node=nodeFor(d);if(!node)continue;
      if(d.kind==='fill')localValue(node,d.value,d.selection);
      else if(d.kind==='scroll_to'&&!same(coords(node),d))scrollNow(node,d.x,d.y);
    }
  }
  function stage(kind,node,values,delay=75){
    const target=refFor(node);if(!target)return;
    const key=keyOf(kind,target),previous=drafts.get(key);
    drafts.set(key,{kind,target,nodeId:getPlayer().getMirror().getId(node),id:prefix+'-'+(++serial),
      ...values,sent:previous?.sent,failed:false});
    if(!values.composing)scheduleFlush(delay);
  }
  function remember(el,composing=false){stage('fill',el,{value:el.value,selection:selection(el),composing,password:el.type==='password'});}
  function captureScroll(event){
    if(!scrollEnabled||!getPlayer()||!getSession()||isDisposed())return;
    const node=event.target;
    if(!node||![1,9].includes(node.nodeType))return;
    const target=refFor(node);if(!target)return;
    const pos=coords(node),echo=remoteScroll.get(node);
    if(same(pos,echo)){remoteScroll.delete(node);return;}
    if(same(pos,drafts.get(keyOf('scroll_to',target))))return;
    stage('scroll_to',node,pos,45);
  }
  function replayScroll(data){
    const node=getPlayer()?.getMirror().getNode(data.id);if(!node)return;
    const draft=drafts.get(keyOf('scroll_to',refFor(node)));
    scrollNow(node,draft?.x??data.x,draft?.y??data.y);
  }
  function acceptReceipt(event){
    if(event.type!==5)return;
    const kind=event.data?.tag==='dom-mirror-input-ack'?'fill':event.data?.tag==='dom-mirror-scroll-ack'?'scroll_to':null;
    if(!kind)return;
    const ack=event.data.payload,key=keyOf(kind,getGeneration()+'.d'+ack.id),draft=drafts.get(key);
    if(!draft||draft.id!==ack.edit_id)return;
    const node=nodeFor(draft);
    if(kind==='fill'&&ack.masked&&node?.ownerDocument.activeElement===node){draft.confirmed=true;return;}
    drafts.delete(key);
    if(kind==='fill'&&node&&typeof ack.value==='string')localValue(node,ack.value,draft.selection);
    if(kind==='scroll_to'&&node)scrollNow(node,ack.x,ack.y);
  }
  function dirty(){return wheelPending!==null||[...drafts.values()].some(d=>!d.composing&&!d.failed&&d.sent!==d.id);}
  async function flush(id,e=epoch){
    if(e!==epoch||id!==getSession())return;
    for(const [key,d] of drafts){
      if(d.composing)continue;
      if(d.failed)throw Error('Последнее изменение не подтверждено. Повтори действие.');
      if(d.sent===d.id)continue;
      d.sent=d.id;
      const params={action:d.kind,target:d.target,edit_id:d.id};
      if(d.kind==='fill')params.value=d.value;else{params.x=d.x;params.y=d.y;}
      try{await send(id,params);}catch(err){const current=drafts.get(key);if(current?.id===d.id)current.failed=true;throw err;}
      if(e!==epoch||id!==getSession())return;
    }
    if(wheelPending){const w=wheelPending;wheelPending=null;await send(id,w);}
  }
  function scheduleFlush(delay=75){
    if(flushTimer||flushQueued||getSession()==null||isDisposed())return;
    const id=getSession(),e=epoch;
    flushTimer=setTimeout(()=>{
      flushTimer=undefined;if(e!==epoch||id!==getSession()||isDisposed())return;
      flushQueued=true;
      queued=queued.then(()=>e===epoch?flush(id,e):undefined).catch(fail).finally(()=>{
        if(e!==epoch||id!==getSession())return;
        flushQueued=false;if(dirty()&&![...drafts.values()].some(d=>d.failed))scheduleFlush();
      });
    },delay);
  }
  function wheel(point,dx,dy){
    if(wheelPending){wheelPending.x=point.x;wheelPending.y=point.y;wheelPending.dx+=dx;wheelPending.dy+=dy;}
    else wheelPending={action:'wheel',...point,dx,dy,edit_id:'wheel'};
    scheduleFlush(45);
  }
  function barrier(work){
    const id=getSession(),e=epoch;clearTimeout(flushTimer);flushTimer=undefined;
    const result=queued.then(async()=>{
      if(e!==epoch||id!==getSession()||isDisposed())return;
      await flush(id,e);
      while(e===epoch&&id===getSession()&&dirty())await flush(id,e);
      if(e===epoch&&id===getSession())return work(id);
    });
    queued=result.catch(fail);return result;
  }
  function action(params){return barrier(id=>send(id,params));}
  function bind(d,listener){
    d.addEventListener('input',e=>{if(e.isTrusted&&e.target.matches(textSelector))remember(e.target,Boolean(e.isComposing));},listener);
    d.addEventListener('compositionstart',e=>{if(e.isTrusted&&e.target.matches(textSelector))remember(e.target,true);},listener);
    d.addEventListener('compositionend',e=>{if(e.isTrusted&&e.target.matches(textSelector))remember(e.target,false);},listener);
    d.addEventListener('selectionchange',()=>{
      const el=d.activeElement,entry=el&&drafts.get(keyOf('fill',refFor(el)));
      if(entry&&el.value===entry.value)entry.selection=selection(el);
    },listener);
    d.addEventListener('focusout',e=>{
      if(!e.isTrusted)return;
      const target=keyOf('fill',refFor(e.target)),entry=drafts.get(target);
      if(entry?.password&&entry.confirmed)drafts.delete(target);else if(entry&&!entry.composing)scheduleFlush();
    },listener);
    if(scrollEnabled)d.addEventListener('scroll',captureScroll,listener);
  }
  function onReplay(event){
    acceptReceipt(event);
    // rrweb's public event-cast hook runs in the same event turn after the
    // mutation is applied; no private method override is needed.
    if(scrollEnabled&&event.type===3&&event.data?.source===3)replayScroll(event.data);
    if(scrollEnabled&&event.type===2){
      const doc=getPlayer()?.iframe?.contentDocument;if(doc)remoteScroll.set(doc,coords(doc));
    }
    restoreDrafts();
  }
  function reset(){
    epoch++;clearTimeout(flushTimer);flushTimer=undefined;flushQueued=false;drafts.clear();wheelPending=null;queued=Promise.resolve();
  }
  return {bind,action,barrier,reset,restoreDrafts,onReplay,wheel,failed(){return [...drafts.values()].some(d=>d.failed);}};
};
