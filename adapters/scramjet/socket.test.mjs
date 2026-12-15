import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {socketBridge,socketRequest} from './socket.mjs';
const {WebSocket,WebSocketServer}=createRequire(new URL('../../engine/package.json',import.meta.url))('ws');
test('only web sockets and site headers reach the destination',()=>{
 for(const url of ['https://example.com','ws://a:b@example.com','ws://example.com/#x','ws+unix:///tmp/socket'])assert.throws(()=>socketRequest({url,headers:[]}));
 assert.throws(()=>socketRequest({url:'wss://example.com',headers:[],protocols:{followRedirects:true}}));
 const {headers}=socketRequest({url:'wss://example.com',headers:[['Origin','https://example.com'],['Cookie','a=b'],['Authorization','Client secret'],['Host','other']]});
 assert.deepEqual(headers,{origin:'https://example.com',cookie:'a=b'});
});
test('authenticated relay preserves protocol, text, binary and close',async t=>{
 const server=http.createServer(),echo=new WebSocketServer({noServer:true});
 const session={instance:'owner',phase:'client',inFlight:0,expires:Date.now()+60000};
 const relay=socketBridge({origin:'https://viewer.example',host:'mirror.example',sessions:new Map([['key',session]]),resolve:async()=>({address:'127.0.0.1',family:4})});
 server.on('upgrade',(req,s,h)=>{if(req.url==='/echo')echo.handleUpgrade(req,s,h,peer=>peer.on('message',(data,binary)=>peer.send(data,{binary})));else relay(req,s,h)});
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const base=`ws://127.0.0.1:${server.address().port}`;
 const open=owner=>new WebSocket(base+'/view-api/ws',['local-v1','client.key','instance.'+owner],{origin:'https://viewer.example',headers:{Host:'mirror.example'}});
 const denied=open('other');assert.match((await once(denied,'error'))[0].message,/403/);
 const ws=open('owner');t.after(()=>ws.terminate());await once(ws,'open');
 ws.send(JSON.stringify({url:base+'/echo',protocols:['chat'],headers:[]}));
 assert.equal(JSON.parse((await once(ws,'message'))[0]).protocol,'chat');
 for(const msg of ['hello',Buffer.from([0,255,1])]){ws.send(msg);const [data,binary]=await once(ws,'message');assert.equal(binary,Buffer.isBuffer(msg));assert.deepEqual(data,Buffer.from(msg))}
 ws.close(1000);await once(ws,'close');
});
