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
 let active=null,last='',connected=false,epoch=0,observation=null,pending=null;
 const requestID=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/.test(value);
 function cancel(){
  pending?.controller.abort();pending=null;observation=null;
 }
 const writeDecision=(message,seen)=>{
  const {name,snapshot,target,text}=message;
  const op=name==='browser_click'?'click':name==='browser_type'?'type':'';
  const node=Number.isInteger(target)?seen?.nodes[target-1]:null;
  if(!op||!seen||seen.id!==snapshot||!node?.actions.includes(op)||
     op==='type'&&(typeof text!=='string'||text.length>4096))return null;
  const args={ref:seen.result.nodes[target-1].ref,...(op==='type'?{text,clear:true}:{})};
  return {name,args};
 };
 async function tool(message){
  const {id,name}=message;
  if(!requestID(id))return;
  if(pending){if(pending.id!==id)send('tool-result',{id,error:true});return;}
  const controller=new AbortController(),{signal}=controller,run={id,controller};
  pending=run;
  try{
   if(!active?.tools)throw Error();
   let value;
   if(name==='browser_snapshot'){
    observation=null;
    const stamp=epoch;
    const result=await active.tools.read(signal);
    signal.throwIfAborted();
    if(stamp!==epoch||!Array.isArray(result.nodes)||!result.documentId||!Number.isInteger(result.revision))throw Error();
    const nodes=result.nodes.slice(0,200).map(({ref,role,name,actions},i)=>({
     target:i+1,role:String(role||'').slice(0,40),name:String(name||'').slice(0,200),
     actions:ref&&Array.isArray(actions)?actions.filter(a=>a==='click'||a==='type'):[]
    }));
    observation={id,result,nodes};
    value={snapshot:id,nodes,truncated:Boolean(result.truncated||result.nextOffset!=null||result.nodes.length>200)};
   }else{
    const seen=observation,decision=writeDecision(message,seen);
    if(!decision)throw Error();
    observation=null;
    const receipt=await active.tools.write(decision.name,decision.args,seen.result,signal);
    signal.throwIfAborted();
    if(receipt?.status!=='applied'&&receipt?.status!=='verified')throw Error();
    value={status:receipt.status};
   }
   send('tool-result',{id,value});
  }catch{
   if(!signal.aborted)send('tool-result',{id,error:true});
  }finally{if(pending===run)pending=null;}
 }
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
   if(url){cancel();active.navigate(url.href);}
  }else if(message.type==='tool'){
   if(!requestID(message.id))return;
   if(pending){if(pending.id!==message.id)send('tool-result',{id:message.id,error:true});return;}
   void tool(message);
  }else if(message.type==='tool-cancel'){
   if(pending?.id===message.id)cancel();
  }else if(message.type==='mode'&&Object.hasOwn(modes,message.mode)){
   cancel();active.mode(modes[message.mode]);
  }
 });
 window.addEventListener('pagehide',cancel);
 globalThis.DOMBrowserEmbed=Object.freeze({
  key:name=>name+':'+host+':'+instance,
  withScope,focus,writeDecision,
  fail:()=>{cancel();send('error');},
  publish(handlers,{page,mode,loading,allowed}){
   active=handlers;
   if(!connected){connected=true;send('ready');}
   const state={page:checkedURL(page?.url)?page:null,mode,loading,tools:!!handlers.tools,modes:Object.keys(modes).filter(key=>allowed.includes(modes[key]))};
   const stamp=JSON.stringify(state);
   if(stamp!==last){epoch++;observation=null;last=stamp;send('state',state);}
  }
 });
})();
