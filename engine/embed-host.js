// Standalone viewer integration. The embedding HTTP response still enforces
// frame-ancestors. This channel accepts requests only from the named parent.
(() => {
 const protocol='dombrowser.embed.v1', query=new URLSearchParams(location.search);
 const host=query.get('embed'),instance=query.get('instance');
 const checkedURL=(input,base)=>{
  if(typeof input!=='string'||input.length>4096)return null;
  try {
   const url=new URL(input,base);
   return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?url:null;
  }catch{return null;}
 };
 if(window.parent===window||checkedURL(host)?.origin!==host||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(instance||''))return;
 document.body.dataset.embedHost='';
 const modes={local:'scramjet',dom:'dom',screen:'pixels'};
 let active=null,last='',connected=false;
 const send=(type,fields)=>window.parent.postMessage({protocol,instance,type,...fields},host);
 const withScope=(target,changingDocument=true)=>{
  const url=checkedURL(target,location.href);
  if(!url)return target;
  url.searchParams.set('embed',host);url.searchParams.set('instance',instance);
  if(changingDocument)send('origin',{origin:url.origin});
  return url.href;
 };
 const focus=()=>send('focus');
 window.addEventListener('pointerdown',focus,true);
 window.addEventListener('focus',focus);
 window.addEventListener('message',event=>{
  if(event.source!==window.parent||event.origin!==host||!active)return;
  const message=event.data;
  if(!message||message.protocol!==protocol||message.instance!==instance)return;
  if(message.type==='navigate'){
   const url=checkedURL(message.url);
   if(url)active.navigate(url.href);
  }else if(message.type==='mode'&&Object.hasOwn(modes,message.mode)){
   active.mode(modes[message.mode]);
  }
 });
 globalThis.DOMBrowserEmbed=Object.freeze({
  key:name=>name+':'+host+':'+instance,
  withScope,focus,
  fail:()=>send('error'),
  publish(handlers,{page,mode,loading,allowed}){
   active=handlers;
   if(!connected){connected=true;send('ready');}
   const state={page:checkedURL(page?.url)?page:null,mode,loading,modes:Object.keys(modes).filter(key=>allowed.includes(modes[key]))};
   const stamp=JSON.stringify(state);
   if(stamp!==last){last=stamp;send('state',state);}
  }
 });
})();
