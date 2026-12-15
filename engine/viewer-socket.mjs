// Authenticated, receive-only viewer WebSocket. No MCP or action RPC over
// this connection; existing authenticated HTTP POST remains authoritative.
import {WebSocketServer,WebSocket} from 'ws';
import {encodeViewerFrame} from './viewer-wire.mjs';

export const VIEW_PROTOCOL='dombrowser-v1';
function reject(socket,status){socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');}
export function attachViewerSocket(server,{claimsOf,validate,observe,acquire,release,publicBase,host,now,localSocket}){
  const wss=new WebSocketServer({noServer:true,maxPayload:1024,perMessageDeflate:false,
    handleProtocols:protocols=>protocols.has(VIEW_PROTOCOL)?VIEW_PROTOCOL:false});
  const expected=publicBase?new URL(publicBase).origin:null;
  server.on('upgrade',(req,socket,head)=>{
    if(localSocket&&req.headers['sec-websocket-protocol']?.startsWith('local-v1,'))return localSocket(req,socket,head);
    socket.on('error',()=>socket.destroy());
    if(req.url!=='/view-api/ws'||(host&&req.headers.host!==host))return reject(socket,'404 Not Found');
    try{
      const origin=new URL(req.headers.origin);
      if(!['http:','https:'].includes(origin.protocol)||origin.host!==req.headers.host||(expected&&origin.origin!==expected))return reject(socket,'403 Forbidden');
    }catch{return reject(socket,'403 Forbidden');}
    const protocols=String(req.headers['sec-websocket-protocol']||'').split(',').map(x=>x.trim());
    const tokens=protocols.filter(x=>x.startsWith('view.'));
    if(protocols.length!==2||!protocols.includes(VIEW_PROTOCOL)||tokens.length!==1)return reject(socket,'401 Unauthorized');
    const claims=claimsOf(tokens[0].slice(5));
    if(!claims)return reject(socket,'401 Unauthorized');
    try{validate(claims.session_id);}catch{return reject(socket,'404 Not Found');}
    if(!acquire())return reject(socket,'503 Service Unavailable');
    // Failed protocol/handshake validation must release the capacity slot.
    let accepted=false;
    const failed=()=>{if(!accepted){accepted=true;release();}};
    socket.once('close',failed);
    try{wss.handleUpgrade(req,socket,head,ws=>{
      accepted=true;socket.off('close',failed);
      const ctl=new AbortController(),signal=ctl.signal;
      const abort=()=>ctl.abort();
      ws.once('close',abort);ws.on('error',abort);ws.on('message',()=>ws.close(1008,'Receive only'));
      const expiry=setTimeout(()=>ws.terminate(),Math.max(1,Math.min(2147483647,(claims.exp-now())*1000)));expiry.unref?.();
      const send=(event,id,value)=>new Promise((resolve,reject)=>{
        if(signal.aborted||ws.readyState!==WebSocket.OPEN)return resolve();
        const frame=encodeViewerFrame(event,id,value);
        const timer=setTimeout(()=>{ws.terminate();done(Error('Viewer send timeout'));},15000);timer.unref?.();
        const onAbort=()=>done();
        function done(error){clearTimeout(timer);signal.removeEventListener('abort',onAbort);if(error)reject(error);else resolve();}
        signal.addEventListener('abort',onAbort,{once:true});
        try{ws.send(frame,{binary:Buffer.isBuffer(frame)},done);}catch(e){done(e);}
      });
      void (async()=>{
        try{await observe(claims.session_id,signal,send);}
        catch(e){if(!signal.aborted)try{await send('browser-error','',{message:String(e.message).slice(0,600)});}catch{}}
        finally{clearTimeout(expiry);abort();release();if(ws.readyState===WebSocket.OPEN)ws.close();}
      })();
    });}catch{failed();socket.destroy();}
  });
  return wss;
}
