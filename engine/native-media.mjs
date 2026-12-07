// Native HTTP media is a presentation optimization, not a second browser.
// Keep rrweb's existing media mutations as the authoritative playback stream.
import {resourceOrigin,resourceProxyV2} from './resources/runtime.mjs';
import {resourceURL} from './resources/proxy.mjs';

export const nativeMediaEnabled=resourceProxyV2&&process.env.DOM_MIRROR_NATIVE_MEDIA==='1';
const range=(n,min,max)=>typeof n==='number'&&Number.isFinite(n)&&n>=min&&n<=max;
export function readyMedia(tab,generation){
 if(!nativeMediaEnabled||!tab?.nativeMedia)return [];
 return [...tab.nativeMedia].filter(([,r])=>r.generation===generation).map(([id,r])=>[id,r.src]);
}
export function resetNativeMedia(tab){tab?.nativeMedia?.clear()}

export async function applyMediaAction(session,args){
 if(!nativeMediaEnabled)throw Error('Native media is disabled');
 const match=/^(\d+)\.d(\d+)$/.exec(args.target||'');
 if(!match||Number(match[1])!==session.generation)throw Error('Stale media target');
 const id=Number(match[2]),tab=session.activeTab;
 const ref=tab.frameMirror?.resolve(id)||{frame:session.page.mainFrame(),localId:id};
 const op=args.value;
 if(!['ready','fallback','play','pause','seek','rate','volume'].includes(op))throw Error('Invalid media operation');
 if(op==='seek'&&!range(args.media_time,0,1e9))throw Error('Invalid media time');
 if(op==='rate'&&!range(args.media_rate,.25,4))throw Error('Invalid media playback rate');
 if(op==='volume'&&(!range(args.media_volume,0,1)||typeof args.media_muted!=='boolean'))throw Error('Invalid media volume');
 tab.nativeMedia??=new Map();
 if(op==='fallback'){
  tab.nativeMedia.delete(id);
  return {session_id:session.id,generation:session.generation,native:false};
 }
 const state=await ref.frame.evaluate(async ({id,op,time,rate,volume,muted})=>{
  const el=rrweb.record.mirror.getNode(id);
  if(!el?.isConnected||!['VIDEO','AUDIO'].includes(el.tagName))throw Error('Media element no longer exists');
  const src=el.currentSrc;
  if(el.srcObject||!/^https?:\/\//i.test(src))return {src,native:false};
  if(op==='play'){
   let timer;
   try{await Promise.race([el.play(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Media play timeout')),3500)})])}
   finally{clearTimeout(timer)}
  }else if(op==='pause')el.pause();
  else if(op==='seek')el.currentTime=Number.isFinite(el.duration)?Math.min(time,el.duration):time;
  else if(op==='rate')el.playbackRate=rate;
  else if(op==='volume'){el.volume=volume;el.muted=muted}
  return {src,native:true,paused:el.paused,currentTime:el.currentTime,playbackRate:el.playbackRate,volume:el.volume,muted:el.muted};
 },{id:ref.localId,op,time:args.media_time,rate:args.media_rate,volume:args.media_volume,muted:args.media_muted});
 if(op==='ready'){
  if(state.native&&args.url===resourceURL(resourceOrigin,session.resourceToken,state.src)){
   if(tab.nativeMedia.size<128||tab.nativeMedia.has(id))tab.nativeMedia.set(id,{generation:session.generation,src:state.src});
   else return {session_id:session.id,generation:session.generation,native:false};
  }else return {session_id:session.id,generation:session.generation,native:false};
 }
 // Never include an upstream URL (which may have a signed query) in an ACK.
 const {src,...media}=state;
 return {session_id:session.id,generation:session.generation,...media};
}
