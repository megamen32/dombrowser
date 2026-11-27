import http from 'node:http';
import net from 'node:net';
import {lookup} from 'node:dns/promises';
import ipaddr from 'ipaddr.js';

// The ordinary Web mode uses the actual browser network stack (TLS, cookies,
// redirects and WebSocket), not fetch/fulfill. Resolve once, validate and dial
// the selected IP. The listener is loopback-only and lives with this process.
export function isPublicAddress(value,allowPrivate=false) {
  try {
    const address=ipaddr.process(value);
    const range=address.range();
    if(address.kind()==='ipv4'&&['168.63.129.16','172.17.0.1'].includes(address.toString()))return false;
    if(address.kind()==='ipv6'&&address.toNormalizedString()===ipaddr.parse('fd00:ec2::254').toNormalizedString())return false;
    if(allowPrivate&&['private','carrierGradeNat','uniqueLocal'].includes(range))return true;
    if(range!=='unicast')return false;
    if(address.kind()==='ipv4')return true;
    return address.match(ipaddr.parse('2000::'),3);
  }catch{return false;}
}
export function parseWebURL(raw) {
  const u=new URL(raw);
  if(!['http:','https:','ws:','wss:'].includes(u.protocol)||!u.hostname||u.username||u.password)throw Error('Expected HTTP(S) destination');
  return u;
}
export async function resolvePublic(host,lookupFn=lookup,allowPrivate=process.env.DOM_MIRROR_ALLOW_PRIVATE_NETWORKS==='1') {
  const name=host.replace(/^\[|\]$/g,'');
  const answers=net.isIP(name)?[{address:name,family:net.isIP(name)}]:await lookupFn(name,{all:true,verbatim:true});
  if(!answers.length||answers.some(a=>!isPublicAddress(a.address,allowPrivate)))throw Error('Non-public or protected address is not allowed by the browser network policy');
  return answers[0];
}
let serverPromise;
export async function publicProxy() {
  if(serverPromise)return serverPromise;
  serverPromise=new Promise((resolve,reject)=>{
    const server=http.createServer();
    const sockets=new Set();
    const attach=socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});};
    server.on('connection',attach);
    server.on('clientError',(_,s)=>s.destroy());
    async function target(req) {
      const u=parseWebURL(req.url);
      if(!['http:','ws:'].includes(u.protocol))throw Error('Use CONNECT for TLS');
      const addr=await resolvePublic(u.hostname);
      const headers={...req.headers,host:u.host};
      delete headers['proxy-authorization'];delete headers['proxy-connection'];
      return {hostname:addr.address,family:addr.family,port:Number(u.port||80),method:req.method,path:u.pathname+u.search,headers,agent:false};
    }
    server.on('request',async(req,res)=>{
      try{
        const opts=await target(req);
        const out=http.request(opts,r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
        out.setTimeout(60000,()=>out.destroy());out.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.on('aborted',()=>out.destroy());req.pipe(out);
      }catch{res.writeHead(403).end('Destination unavailable in public browser mode');}
    });
    server.on('connect',async(req,client,head)=>{
      try{
        const u=parseWebURL('https://'+req.url);
        if(u.pathname!=='/'||u.search||u.hash)throw Error('Invalid CONNECT target');
        const addr=await resolvePublic(u.hostname);
        const upstream=net.connect({host:addr.address,port:Number(u.port||443),family:addr.family});
        attach(upstream);
        upstream.setTimeout(20000,()=>upstream.destroy());
        upstream.once('connect',()=>{upstream.setTimeout(0);client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);client.pipe(upstream).pipe(client);});
        upstream.on('error',()=>client.destroy());client.on('close',()=>upstream.destroy());upstream.on('close',()=>client.destroy());
      }catch{client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
    });
    server.on('upgrade',async(req,client,head)=>{
      try{
        const out=http.request(await target(req));
        out.once('upgrade',(res,upstream,buffer)=>{
          attach(upstream);
          client.write('HTTP/1.1 '+res.statusCode+' '+res.statusMessage+'\r\n'+res.rawHeaders.reduce((s,v,i,a)=>i%2?s:s+v+': '+a[i+1]+'\r\n','')+'\r\n');
          if(buffer.length)client.write(buffer);if(head.length)upstream.write(head);
          client.pipe(upstream).pipe(client);client.on('close',()=>upstream.destroy());upstream.on('close',()=>client.destroy());
        });
        out.on('response',r=>{r.resume();client.destroy();});out.on('error',()=>client.destroy());out.end();
      }catch{client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
    });
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>resolve({url:'http://127.0.0.1:'+server.address().port,close:()=>{for(const s of sockets)s.destroy();server.close();}}));
  }).catch(e=>{serverPromise=undefined;throw e;});
  return serverPromise;
}
export async function closePublicProxy(){if(serverPromise){(await serverPromise).close();serverPromise=undefined;}}
