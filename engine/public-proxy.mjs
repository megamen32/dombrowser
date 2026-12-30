import http from 'node:http';
import net from 'node:net';
import {lookup,Resolver} from 'node:dns/promises';
import {readFile} from 'node:fs/promises';
import ipaddr from 'ipaddr.js';

// The ordinary Web mode uses the actual browser network stack (TLS, cookies,
// redirects and WebSocket), not fetch/fulfill. Resolve once, validate and dial
// the selected IP. The listener is loopback-only and lives with this process.
// Operator-trusted extra destinations, e.g. a local SNI proxy that the
// network's resolver answers with.
export function parseAllowList(raw){
  return String(raw||'').split(/[\s,]+/).filter(Boolean).map(c=>{
    const [addr,bits]=c.includes('/')?ipaddr.parseCIDR(c):[ipaddr.parse(c),ipaddr.parse(c).kind()==='ipv4'?32:128];
    return [addr,bits];
  });
}
const operatorAllow=parseAllowList(process.env.DOM_MIRROR_ALLOW_ADDRESSES);
async function networkConfig(){
  const file=process.env.DOM_MIRROR_NETWORK_CONFIG;
  if(!file)return {allow:operatorAllow,deny:[]};
  const cfg=JSON.parse(await readFile(file,'utf8'));
  const {allow,deny=[],dnsServers=[],connectTimeoutMs=10000}=cfg;
  if(!cfg||Array.isArray(cfg)||typeof cfg!=='object'||Object.keys(cfg).some(k=>!['allow','deny','dnsServers','connectTimeoutMs'].includes(k))||
    !Number.isInteger(connectTimeoutMs)||connectTimeoutMs<1||connectTimeoutMs>120000||!Array.isArray(dnsServers)||dnsServers.some(ip=>!net.isIP(ip)))throw Error('Invalid network configuration');
  const ranges=list=>list.map(value=>{
    if(typeof value!=='string'||!net.isIP(value.split('/')[0])||!/^[^/\s,]+(?:\/\d+)?$/.test(value))throw Error('Invalid network range');
    return parseAllowList(value)[0];
  });
  return {allow:allow===undefined?operatorAllow:ranges(allow),deny:ranges(deny),dnsServers,connectTimeoutMs};
}
async function configuredLookup(name,servers,timeout){
  const resolver=new Resolver({timeout,tries:2});
  resolver.setServers(servers);
  const results=await Promise.allSettled([resolver.resolve4(name),resolver.resolve6(name)]);
  return results.flatMap((r,i)=>r.status==='fulfilled'?r.value.map(address=>({address,family:i?6:4})):[]);
}
export function isPublicAddress(value,allowPrivate=false,allowList=operatorAllow) {
  try {
    const address=ipaddr.process(value);
    if(allowList.some(([net,bits])=>net.kind()===address.kind()&&address.match(net,bits)))return true;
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
// Optional upstream egress (residential/mobile proxy, corporate egress).
// Pure: parses configuration, performs no I/O.
export function parseUpstream(raw){
  if(!raw)return null;
  const u=new URL(raw);
  if(u.protocol!=='http:'||!u.hostname||u.pathname!=='/'&&u.pathname!==''||u.search)throw Error('DOM_MIRROR_UPSTREAM_PROXY must be http://[user:pass@]host:port');
  const auth=u.username?'Basic '+Buffer.from(decodeURIComponent(u.username)+':'+decodeURIComponent(u.password)).toString('base64'):undefined;
  return {host:u.hostname.replace(/^\[|\]$/g,''),port:Number(u.port||80),auth};
}
const upstream=()=>parseUpstream(process.env.DOM_MIRROR_UPSTREAM_PROXY);
export async function resolvePublic(host,lookupFn=lookup,allowPrivate=process.env.DOM_MIRROR_ALLOW_PRIVATE_NETWORKS==='1',via=upstream()) {
  const name=host.replace(/^\[|\]$/g,'');
  // With an upstream egress the upstream resolves names on its own network;
  // literal addresses are still checked here.
  if(via&&!net.isIP(name)){
    if(/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(name))throw Error('Non-public or protected address is not allowed by the browser network policy');
    return {address:name,family:0,upstream:true};
  }
  const cfg=await networkConfig();
  const literal=net.isIP(name);
  const answers=literal?[{address:name,family:literal}]:cfg.dnsServers?.length?await configuredLookup(name,cfg.dnsServers,cfg.connectTimeoutMs):await lookupFn(name,{all:true,verbatim:true});
  if(!answers.length||answers.some(a=>!permitsAnswer(cfg,a.address,literal,allowPrivate)))throw Error('Non-public or protected address is not allowed by the browser network policy');
  return cfg.connectTimeoutMs?{...answers[0],connectTimeoutMs:cfg.connectTimeoutMs}:answers[0];
}
// Pure: may one resolver answer be used? An address written in the URL itself
// (literal) never gets the allow list, and deny wins over allow.
export function permitsAnswer({allow,deny},address,literal,allowPrivate=false){
  const ip=ipaddr.process(address);
  return !deny.some(([range,bits])=>range.kind()===ip.kind()&&ip.match(range,bits))&&isPublicAddress(address,allowPrivate,literal?[]:allow);
}
// Opens a raw TCP stream to the destination, directly or as an HTTP CONNECT
// tunnel through the upstream egress.
export function dialTunnel(addr,port){
  const via=upstream();
  return new Promise((resolve,reject)=>{
    const direct=!(addr.upstream&&via);
    const socket=direct?net.connect({host:addr.address,port,family:addr.family}):net.connect({host:via.host,port:via.port});
    socket.setTimeout(addr.connectTimeoutMs??20000,()=>socket.destroy(Error('timeout')));
    socket.once('error',reject);
    socket.once('connect',()=>{
      if(direct){socket.setTimeout(0);socket.removeListener('error',reject);resolve(socket);return;}
      const target=(net.isIPv6(addr.address)?'['+addr.address+']':addr.address)+':'+port;
      socket.write('CONNECT '+target+' HTTP/1.1\r\nHost: '+target+'\r\n'+(via.auth?'Proxy-Authorization: '+via.auth+'\r\n':'')+'\r\n');
      let buf=Buffer.alloc(0);
      const onData=chunk=>{
        buf=Buffer.concat([buf,chunk]);
        const end=buf.indexOf('\r\n\r\n');
        if(end<0){if(buf.length>16384)socket.destroy(Error('Upstream header too large'));return;}
        socket.removeListener('data',onData);
        if(!/^HTTP\/1\.[01] 200/.test(buf.subarray(0,end).toString('latin1'))){socket.destroy();reject(Error('Upstream refused'));return;}
        socket.setTimeout(0);socket.removeListener('error',reject);
        const rest=buf.subarray(end+4);if(rest.length)socket.unshift(rest);
        resolve(socket);
      };
      socket.on('data',onData);
    });
  });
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
      const via=upstream();
      if(addr.upstream&&via)return {hostname:via.host,port:via.port,method:req.method,path:'http://'+u.host+u.pathname+u.search,headers:{...headers,...(via.auth?{'proxy-authorization':via.auth}:{})},agent:false};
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
        const port=Number(u.port||443);
        const upstream=await dialTunnel(addr,port);
        attach(upstream);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);client.pipe(upstream).pipe(client);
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
