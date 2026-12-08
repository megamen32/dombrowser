// Resource-aware admission is opt-in (implicitly enabled for pool workers).
import {readFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {workerEnabled} from './pool-worker.mjs';

export const MiB=1048576;
function integer(name,fallback,min,max){
 const raw=process.env[name];if(raw===undefined||raw==='')return fallback;
 const v=Number(raw);if(!Number.isSafeInteger(v)||v<min||v>max)throw Error('Invalid '+name);return v;
}
export const sessionLimit=integer('DOM_MIRROR_MAX_SESSIONS',16,1,1000);
export const ownerLimit=integer('DOM_MIRROR_MAX_SESSIONS_PER_OWNER',5,1,1000);
export const streamLimit=integer('DOM_MIRROR_MAX_STREAMS',16,1,2000);
export const clientLimit=integer('CLIENT_FIRST_MAX_SESSIONS',4,1,1000);
export const admissionEnabled=workerEnabled||process.env.DOM_MIRROR_ADMISSION==='1';
const contextCost=integer('DOM_MIRROR_CONTEXT_MIB',256,64,8192)*MiB;
const hostReserve=integer('DOM_MIRROR_HOST_RESERVE_MIB',2048,0,1048576)*MiB;
const cgroupReserve=integer('DOM_MIRROR_CGROUP_RESERVE_MIB',512,0,1048576)*MiB;
const read=p=>{try{return readFileSync(p,'utf8').trim();}catch{return '';}};
export function memoryHeadroom(reader=read){
 const m=/^MemAvailable:\s+(\d+)\s+kB/m.exec(reader('/proc/meminfo'));
 const host=m?Number(m[1])*1024:null;
 // cgroup v2, or v1 memory controller. Inspect all accessible ancestors.
 const membership=reader('/proc/self/cgroup');
 const v2=/^0::(.*)$/m.exec(membership)?.[1];
 const v1=membership.split('\n').map(l=>/^\d+:([^:]+):(.*)$/.exec(l)).find(m=>m&&m[1].split(',').includes('memory'))?.[2];
 const root=v2!==undefined?'/sys/fs/cgroup':'/sys/fs/cgroup/memory';
 const maxName=v2!==undefined?'memory.max':'memory.limit_in_bytes',currentName=v2!==undefined?'memory.current':'memory.usage_in_bytes';
 let path=resolve(root,'.'+(v2??v1??'/')),limited=Infinity,known=false;
 if(path!==root&&!path.startsWith(root+'/'))path=root;
 if(!reader(path+'/'+currentName))path=root;
 for(;;){
   const max=reader(path+'/'+maxName),cur=reader(path+'/'+currentName);
   if(/^\d+$/.test(cur)&&(max==='max'||/^\d+$/.test(max))){
     known=true;
     if(/^\d+$/.test(max)&&Number(max)<2**60)limited=Math.min(limited,Math.max(0,Number(max)-Number(cur)));
   }
   if(path===root)break;path=dirname(path);
 }
 if(!known)limited=0; // Admission must fail closed if the controller cannot be inspected.

 return {hostAvailableBytes:host,cgroupAvailableBytes:Number.isFinite(limited)?limited:null};
}
export function slotsFor({sessions,owned,pending=0,headroom,enabled=admissionEnabled,cost=contextCost,hostMargin=hostReserve,cgroupMargin=cgroupReserve,totalLimit=sessionLimit,perOwnerLimit=ownerLimit}){
 let slots=Math.max(0,Math.min(totalLimit-sessions,perOwnerLimit-owned));
 if(!enabled)return slots;
 if(headroom.hostAvailableBytes===null)return 0;
 const host=Math.floor((headroom.hostAvailableBytes-hostMargin)/cost);
 const group=headroom.cgroupAvailableBytes===null?Infinity:Math.floor((headroom.cgroupAvailableBytes-cgroupMargin)/cost);
 return Math.max(0,Math.min(slots,host-pending,group-pending));
}
export function browserCapacity(sessions,owner){
 const all=[...sessions.values()],headroom=admissionEnabled?memoryHeadroom():{hostAvailableBytes:null,cgroupAvailableBytes:null};
 const pending=all.filter(s=>s.opening).length,owned=all.filter(s=>s.owner===owner).length;
 return {...headroom,sessions:all.length,pending,availableSlots:slotsFor({sessions:all.length,owned,pending,headroom}),sessionLimit,ownerLimit};
}
