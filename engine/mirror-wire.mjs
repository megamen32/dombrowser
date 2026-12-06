// Wire encoding of mirror batches. Large rrweb batches (full snapshots of
// heavy pages are ~0.7 MB JSON) travel gzip+base64 (~10x smaller); the viewer
// inflates them with DecompressionStream. Pure apart from zlib.
import {gzipSync,gunzipSync} from 'node:zlib';

export const PACK_THRESHOLD=Number(process.env.DOM_MIRROR_PACK_THRESHOLD||16384);
export function packMirror(mirror,threshold=PACK_THRESHOLD){
  if(!mirror||!Array.isArray(mirror.events)||!mirror.events.length)return mirror;
  const json=JSON.stringify(mirror.events);
  if(json.length<threshold)return mirror;
  return {...mirror,events:[],events_gz:gzipSync(json,{level:6}).toString('base64')};
}
export function unpackMirror(mirror){
  if(!mirror?.events_gz)return mirror;
  const {events_gz,...rest}=mirror;
  return {...rest,events:JSON.parse(gunzipSync(Buffer.from(events_gz,'base64')).toString('utf8'))};
}
// Applies packMirror to an MCP-style {_meta:{mirror}} envelope.
export function packMeta(meta){return meta?.mirror?{...meta,mirror:packMirror(meta.mirror)}:meta;}
// Wraps an SSE send(event,id,value) so mirror frames are packed.
export const packingSend=send=>(event,id,value)=>send(event,id,event==='mirror'?packMirror(value):value);
