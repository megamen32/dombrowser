// Keep the logical JSON byte budget, not the compressed size. Compact backing
// buffers avoid retaining a zlib output slab or a large JS object graph.
import {gzipSync,gunzipSync} from 'node:zlib';

export const HISTORY_LIMIT=16_000_000;
export const EVENT_LIMIT=8_000_000;
const COMPRESS_MIN=4096;
export function compactEvent(event,limit=EVENT_LIMIT){
  const json=JSON.stringify(event),bytes=Buffer.byteLength(json);
  if(bytes>limit)return null;
  const raw=Buffer.from(json);
  const compressed=bytes>=COMPRESS_MIN?gzipSync(raw,{level:1}):null;
  const gzip=Boolean(compressed&&compressed.length<raw.length);
  const source=gzip?compressed:raw;
  const data=Buffer.allocUnsafeSlow(source.length);source.copy(data);
  return {bytes,data,gzip};
}
export function readEvent(entry){
  return JSON.parse((entry.gzip?gunzipSync(entry.data):entry.data).toString('utf8'));
}
// During an outstanding fresh-snapshot request, allow at most one extra
// maximum-sized event. Fall back to pixels rather than replay a partial history.
export function appendHistory(session,event,{eventLimit=EVENT_LIMIT,historyLimit=HISTORY_LIMIT}={}){
  const entry=compactEvent(event,eventLimit);
  if(!entry||session.bytes+entry.bytes>historyLimit+eventLimit){
    session.oversize=true;
    session.historyOverflow=Boolean(entry);
    session.events=[];
    session.bytes=session.historyOverflow?historyLimit+eventLimit:0;
    return false;
  }
  session.events.push({...entry,seq:++session.sequence});
  session.bytes+=entry.bytes;
  return true;
}
export function resetHistory(session){
  session.events=[];session.bytes=0;session.historyOverflow=false;
  session.snapshotPending=false;session.snapshotRetryAt=0;
}
