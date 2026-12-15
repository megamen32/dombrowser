import tls from 'node:tls';
import net from 'node:net';
import {createRequire} from 'node:module';
import {parseWebURL,resolvePublic,dialTunnel} from '../../engine/public-proxy.mjs';
const {WebSocket,WebSocketServer}=createRequire(new URL('../../engine/package.json',import.meta.url))('ws');
const limit=8*1024*1024;

export function socketRequest(data){
 const url=parseWebURL(data.url),headers={};
 if(!['ws:','wss:'].includes(url.protocol)||url.hash)throw Error('Invalid WebSocket destination');
 const protocols=data.protocols??[];
 if(!Array.isArray(protocols)||!protocols.every(value=>typeof value==='string'))throw Error('Invalid subprotocols');
 for(const [key,value] of data.headers){
  const name=key.toLowerCase();
  if(['origin','cookie','user-agent'].includes(name)&&typeof value==='string')headers[name]=value;
 }
 return {url,headers,protocols};
}
function forward(to,data,binary){
 if(to.readyState!==WebSocket.OPEN||to.bufferedAmount>limit)return to.terminate();
 to.send(data,{binary});
}
function finish(peer,code,reason){
 if(!peer)return;
 if(peer.readyState===WebSocket.CONNECTING||code===1006)return peer.terminate();
 if(peer.readyState===WebSocket.OPEN)peer.close(code===1005?undefined:code,reason);
}
export function socketBridge({origin,host,sessions,resolve=resolvePublic}){
 const gateway=new WebSocketServer({noServer:true,maxPayload:limit,clientTracking:false});
 return (req,socket,head)=>{
  socket.on('error',()=>socket.destroy());
  const [protocol,cap,owner,...extra]=String(req.headers['sec-websocket-protocol']).split(/,\s*/);
  const token=cap?.slice(7),s=sessions.get(token);
  const current=()=>s&&sessions.get(token)===s&&s.expires>Date.now()&&s.instance&&owner==='instance.'+s.instance&&s.phase==='client'&&!s.handoff;
  if(req.url!=='/view-api/ws'||req.headers.host!==host||req.headers.origin!==origin||protocol!=='local-v1'||!cap?.startsWith('client.')||extra.length||!current()||s.inFlight>=48||(s.sockets?.size||0)>=16)
   return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  gateway.handleUpgrade(req,socket,head,client=>{
   (s.sockets??=new Set()).add(client);
   let upstream,started=false;
   const deadline=setTimeout(()=>client.terminate(),25000);
   const check=setInterval(()=>{if(!current())client.close(1001)},1000);
   client.on('error',()=>client.terminate());
   client.on('close',(code,reason)=>{clearTimeout(deadline);clearInterval(check);s.sockets.delete(client);finish(upstream,code,reason)});
   client.on('message',async(data,binary)=>{
    if(!current())return client.close(1001);
    if(started)return upstream?.readyState===WebSocket.OPEN?forward(upstream,data,binary):client.close(1002);
    started=true;
    let raw;
    try{
     if(binary||data.length>65536)throw Error('Invalid handshake');
     const {url,headers,protocols}=socketRequest(JSON.parse(data));
     const secure=url.protocol==='wss:',hostname=url.hostname.replace(/^\[|\]$/g,'');
     raw=await dialTunnel(await resolve(hostname),Number(url.port||(secure?443:80)));
     if(!current()||client.readyState!==WebSocket.OPEN)return raw.destroy();
     upstream=new WebSocket(url,protocols,{headers,handshakeTimeout:15000,maxPayload:limit,perMessageDeflate:false,
      createConnection:()=>secure?tls.connect({socket:raw,host:hostname,servername:net.isIP(hostname)?undefined:hostname}):raw});
     upstream.on('error',()=>client.close(1011));
     upstream.on('open',()=>{clearTimeout(deadline);if(!current()||client.readyState!==WebSocket.OPEN)return upstream.terminate();client.send(JSON.stringify({protocol:upstream.protocol}))});
     upstream.on('message',(msg,bin)=>current()?forward(client,msg,bin):client.close(1001));
     upstream.on('close',(code,reason)=>finish(client,code,reason));
    }catch{raw?.destroy();client.close(1011)}
   });
  });
 };
}
