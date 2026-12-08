// Shared browser-side media operation; native controls keep rrweb authoritative.
export const nativeMediaControl=async ({id,op,time,rate,volume,muted,node})=>{
  const el=node||rrweb.record.mirror.getNode(id);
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
 };
