// Separate recorder only at an origin boundary. Child bytes go to the server
// binding; the owning website never receives a child's DOM via postMessage.
// rrweb's standard isAttachIframe event reconstructs the nested document.
import {setTimeout as delay} from 'node:timers/promises';
export const frameDomEnabled=process.env.DOM_MIRROR_FRAME_DOM==='1';
export const FRAME_ID_BASE=1_000_000_000;
const documentKey='__mirrorDocumentId';

export function remapEvent(event,state,allocate){
 const e=structuredClone(event),d=e.data;
 const nodeId=id=>typeof id==='number'&&id>0?allocate(state,id,false):id;
 const styleId=id=>typeof id==='number'&&id>0?allocate(state,id,true):id;
 const keys=(value,names,map=nodeId)=>{
  if(!value)return;
  for(const k of names)if(typeof value[k]==='number')value[k]=map(value[k]);else if(Array.isArray(value[k]))value[k]=value[k].map(map);
 };
 const node=(n,root)=>{
  if(!n)return;
  keys(n,['id','rootId']);
  const owner=n.type===0?n.id:(n.rootId||root);
  if(n.type!==0&&!n.rootId)n.rootId=owner;
  for(const child of n.childNodes||[])node(child,owner);
 };
 if(e.type===2){
  state.rootId=nodeId(d.node.id);
  node(d.node,state.rootId);
  return {type:3,timestamp:e.timestamp,data:{source:0,adds:[{parentId:state.parentNodeId,nextId:null,node:d.node}],removes:[],texts:[],attributes:[],isAttachIframe:true}};
 }
 if(e.type===5){
  if(!['dom-mirror-input-ack','dom-mirror-scroll-ack'].includes(d?.tag))return;
  keys(d.payload,['id']);return e;
 }
 if(e.type!==3||!state.rootId)return;
 switch(d.source){
  case 0:
   for(const a of d.adds||[]){keys(a,['parentId','nextId','previousId']);node(a.node,state.rootId)}
   for(const a of d.removes||[])keys(a,['parentId','id']);
   for(const a of d.attributes||[])keys(a,['id']);
   for(const a of d.texts||[])keys(a,['id']);
   break;
  case 1:case 6:case 12:for(const p of d.positions||[])keys(p,['id']);break;
  case 2:case 3:case 5:case 7:case 9:keys(d,['id']);break;
  case 8:case 13:keys(d,['id']);keys(d,['styleId'],styleId);break;
  case 14:for(const range of d.ranges||[])keys(range,['start','end']);break;
  case 15:keys(d,['id']);keys(d,['styleIds'],styleId);for(const style of d.styles||[])keys(style,['styleId'],styleId);break;
  default:return;
 }
 return e;
}
export class FrameMirror{
 constructor({page,active,emit,rewrite}){
  Object.assign(this,{page,active,emit,rewrite});
  this.epoch=0;this.rootToken=null;this.nextId=FRAME_ID_BASE;
  this.states=new Map();this.tokens=new Map();this.reverse=new Map();this.queues=new Map();
 }
 reset(token){
  this.epoch++;this.rootToken=token||null;
  this.states.clear();this.tokens.clear();this.reverse.clear();
  if(!token)return;
  const epoch=this.epoch;
  // Root checkout replaces its entire replay document. Ask each existing
  // child recorder for a fresh snapshot; newly loading children emit their own.
  const timer=setTimeout(()=>{
   if(this.epoch!==epoch||!this.active())return;
   for(const frame of this.page.frames().slice(1,16))void frame.evaluate(()=>{
    if(globalThis.__mirrorDocumentId&&globalThis.rrweb?.record?.takeFullSnapshot)rrweb.record.takeFullSnapshot();
   }).catch(()=>{});
  },100);timer.unref?.();
 }
 remove(frame){
  for(const [f,s] of [...this.states]){
   let cur=f,found=false;
   while(cur){if(cur===frame){found=true;break}cur=cur.parentFrame()}
   if(!found)continue;
   this.states.delete(f);this.tokens.delete(s.token);
   for(const global of s.nodes.values())this.reverse.delete(global);
  }
 }
 allocate(state,id,style){
  const map=style?state.styles:state.nodes;
  if(!map.has(id)){
   const global=this.nextId++;map.set(id,global);
   if(!style)this.reverse.set(global,{frame:state.frame,localId:id,state});
  }
  return map.get(id);
 }
 resolve(id){
  if(id<FRAME_ID_BASE)return {frame:this.page.mainFrame(),localId:id};
  const r=this.reverse.get(id);
  if(!r||r.state.epoch!==this.epoch||r.frame.isDetached()||this.states.get(r.frame)!==r.state)throw Error('Stale frame element. Read browser_snapshot again.');
  return r;
 }
 readyIds(){return [...this.states.values()].filter(s=>s.rootId&&s.parentToken===this.rootToken&&!s.frame.isDetached()).map(s=>s.parentNodeId)}
 async parentRef(frame){
  const handle=await frame.frameElement();
  try{return await handle.evaluate(el=>{
   let w=el.ownerDocument.defaultView;
   while(w&&!w.__mirrorDocumentId&&w!==w.parent){try{void w.parent.document;w=w.parent}catch{break}}
   return {token:w?.__mirrorDocumentId,id:w?.rrweb?.record?.mirror?.getId(el)};
  })}finally{await handle.dispose()}
 }
 enqueue(frame,event,token){
  if(typeof token!=='string'||frame===this.page.mainFrame()||frame.isDetached()||!this.active())return;
  if(![2,3,5].includes(event?.type))return;
  const epoch=this.epoch,previous=this.queues.get(frame)||Promise.resolve();
  const work=previous.catch(()=>{}).then(()=>this.accept(frame,event,token,epoch));
  this.queues.set(frame,work);
  void work.finally(()=>{if(this.queues.get(frame)===work)this.queues.delete(frame)}).catch(()=>{});
  return work;
 }
 async accept(frame,event,token,epoch){
  const current=()=>this.epoch===epoch&&this.active()&&!frame.isDetached();
  if(!current()||!this.rootToken)return;
  let state=this.states.get(frame);
  if(event.type===2){
   if(this.page.frames().indexOf(frame)>15)return;
   // Reject callbacks left over from a previous document in the same frame.
   if(await frame.evaluate(()=>globalThis.__mirrorDocumentId).catch(()=>null)!==token||!current())return;
   let parent,parentId;
   for(let i=0;i<50&&current();i++){
    parent=await this.parentRef(frame).catch(()=>null);
    if(parent?.id>0){
     if(parent.token===this.rootToken)parentId=parent.id;
     else{
      const p=this.tokens.get(parent.token);
      if(p?.rootId&&p.epoch===epoch)parentId=p.nodes.get(parent.id);
     }
    }
    if(parentId)break;
    await delay(40);
   }
   if(!parentId||!current())return;
   // A checkout of the SAME document is not navigation. Reuse its ids so
   // a snapshot refresh cannot invalidate a visible button mid-click.
   if(!state||state.token!==token||state.epoch!==epoch||state.parentNodeId!==parentId){
    this.remove(frame);
    state={frame,token,epoch,parentToken:parent.token,parentNodeId:parentId,nodes:new Map(),styles:new Map(),resourceIndex:new Map(),rootId:null};
    this.states.set(frame,state);this.tokens.set(token,state);
   }
  }
  if(!state||state.token!==token||state.epoch!==epoch||!current())return;
  const rewritten=this.rewrite(event,state);
  const out=remapEvent(rewritten,state,(s,id,style)=>this.allocate(s,id,style));
  if(out&&current())this.emit(out);
  if(event.type===2){
   // A cross-origin child may itself own cross-origin descendants.
   const descendants=this.page.frames().filter(f=>{let p=f.parentFrame();while(p){if(p===frame)return true;p=p.parentFrame()}return false});
   for(const nested of descendants.slice(0,15))void nested.evaluate(()=>{
    if(globalThis.__mirrorDocumentId&&globalThis.rrweb?.record?.takeFullSnapshot)rrweb.record.takeFullSnapshot();
   }).catch(()=>{});
  }
 }
}
