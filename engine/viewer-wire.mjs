// WebSocket frames use a 4-byte big-endian JSON-header length followed by
// UTF-8 metadata and concatenated raw JPEG regions. DOM-only messages are
// ordinary JSON, with the existing compressed rrweb wire representation.
import {packMirror} from './mirror-wire.mjs';
export function encodeViewerFrame(event,id,value){
  if(event!=='mirror')return JSON.stringify({event,id,value});
  const packed=packMirror(value),regions=packed.pixels?.regions||[];
  if(!regions.some(r=>typeof r.jpeg==='string'))return JSON.stringify({event,id,value:packed});
  const images=[];
  const metadata=regions.map(({jpeg,...r})=>{
    if(typeof jpeg!=='string')throw Error('Missing JPEG region');
    const bytes=Buffer.from(jpeg,'base64');images.push(bytes);
    return {...r,jpeg_size:bytes.length};
  });
  const header=Buffer.from(JSON.stringify({event,id,value:{...packed,pixels:{...packed.pixels,regions:metadata}}}));
  const size=Buffer.alloc(4);size.writeUInt32BE(header.length);
  return Buffer.concat([size,header,...images]);
}
