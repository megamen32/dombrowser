import test from 'node:test';
import assert from 'node:assert/strict';
import {isPublicAddress,resolvePublic,parseWebURL,publicProxy,closePublicProxy} from './public-proxy.mjs';
import http from 'node:http';
import net from 'node:net';
test('public IPs only and DNS pinning',async()=>{
 for(const ip of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111'])assert.ok(isPublicAddress(ip),ip);
 for(const ip of ['127.0.0.1','10.1.2.3','192.168.0.1','172.16.0.1','100.64.0.1','169.254.169.254','168.63.129.16','0.0.0.0','::1','::ffff:127.0.0.1','fd00::1','fe80::1','64:ff9b::a9fe:a9fe','224.0.0.1','240.0.0.1'])assert.equal(isPublicAddress(ip),false,ip);
 for(const ip of ['192.168.2.100','10.0.0.1','172.16.0.1','100.64.0.1','fd7a:115c:a1e0::1'])assert.ok(isPublicAddress(ip,true),ip);
 for(const ip of ['127.0.0.1','169.254.169.254','::1','fd00:ec2::254','168.63.129.16'])assert.equal(isPublicAddress(ip,true),false,ip);
 await assert.rejects(resolvePublic('mixed.example',async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]));
 assert.deepEqual(await resolvePublic('public.example',async()=>[{address:'8.8.8.8',family:4}]),{address:'8.8.8.8',family:4});
 assert.throws(()=>parseWebURL('file:///etc/passwd'));assert.throws(()=>parseWebURL('https://x:y@example.com'));
});
test('proxy refuses HTTP and CONNECT to private address',async()=>{
 const proxy=await publicProxy();
 try{
  const u=new URL(proxy.url);
  const status=await new Promise((resolve,reject)=>http.get({hostname:u.hostname,port:u.port,path:'http://127.0.0.1:37863/health'},r=>{r.resume();resolve(r.statusCode);}).on('error',reject));
  assert.equal(status,403);
  const result=await new Promise((resolve,reject)=>{const s=net.connect({host:u.hostname,port:Number(u.port)},()=>s.write('CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n'));s.once('data',b=>{resolve(b.toString());s.destroy();});s.on('error',reject);});
  assert.match(result,/403 Forbidden/);
 }finally{await closePublicProxy();}
});