// Private native Airlock transport. This server has no dependency on an administration platform
// or MCP.
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {packMeta,packingSend} from './mirror-wire.mjs';
import {resourceOrigin,serveResource} from './resources/runtime.mjs';
import {open,snapshot,act,observeMirror,validateSession,shutdown} from './browser.mjs';
const credentials=process.env.CREDENTIALS_DIRECTORY||process.env.DOM_BROWSER_CREDENTIALS;
if(!credentials)throw Error('Missing private browser service credentials');
const read=name=>readFileSync(join(credentials,name));
const expected=createHash('sha256').update('Bearer '+read('engine.token').toString().trim()).digest();
const hash=value=>createHash('sha256').update(value).digest();
const ownerPattern=/^[a-f0-9]{64}$/;
const reply=(structured,meta,image)=>({
 structuredContent:structured,
 content:[...(image?[{type:'image',data:image,mimeType:'image/jpeg'}]:[])],
 ...(meta?{_meta:meta}:{})
});
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
async function body(req){
 const parts=[];let size=0;
 for await(const part of req){size+=part.length;if(size>65536)throw Error('Request too large');parts.push(part);}
 const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
 if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid request');
 return data;
}
let streams=0;
const server=https.createServer({key:read('engine.key'),cert:read('engine.crt'),minVersion:'TLSv1.2'},async(req,res)=>{
 const path=new URL(req.url,'https://worker.invalid').pathname;
 if(resourceOrigin&&serveResource(req,res,path))return;
 if(!timingSafeEqual(expected,hash(req.headers.authorization||''))){json(res,401,{error:'Unauthorized'});return;}
 if(path==='/health'&&req.method==='GET'){json(res,200,{ready:true,transport:'native-airlock'});return;}
 if(req.method!=='POST'||!['/rpc','/events'].includes(path)){json(res,404,{error:'Unknown route'});return;}
 const ctl=new AbortController();res.on('close',()=>ctl.abort());
 try{
  const data=await body(req);
  if(!ownerPattern.test(data.owner||''))throw Error('Trusted Airlock owner required');
  if(path==='/rpc'){
   const a=data.args||{};
   if(data.name==='browser_open'){
    if(a.service!==undefined&&!['demo','public'].includes(a.service))throw Error('Unknown browser mode');
    const result=await open(data.owner,{...a,profile:'airlock'});
    json(res,200,reply(result));return;
   }
   if(data.name==='browser_snapshot'){
    const result=await snapshot(data.owner,a);
    json(res,200,reply(result.structured,packMeta(result.meta),result.image));return;
   }
   if(data.name==='browser_action'){
    json(res,200,reply(await act(data.owner,a)));return;
   }
   throw Error('Unknown browser command');
  }
  if(streams>=16){json(res,503,{error:'Browser stream capacity reached'});return;}
  if(typeof data.session_id!=='string'||data.after!==undefined&&(!Number.isSafeInteger(data.after)||data.after<0))throw Error('Invalid event cursor');
  // Validate ownership before any event bytes can be emitted.
  validateSession(data.owner,data.session_id);
  streams++;
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no','Referrer-Policy':'no-referrer'});
  res.flushHeaders();
  const send=async(event,id,value)=>{
   if(ctl.signal.aborted)return;
   const line=(id?'id: '+id+'\n':'')+'event: '+event+'\ndata: '+JSON.stringify(value)+'\n\n';
   if(!res.write(line))await Promise.race([once(res,'drain'),once(res,'close')]);
  };
  try{await observeMirror(data.owner,data.session_id,data.after,ctl.signal,packingSend(send));}
  catch(e){if(!ctl.signal.aborted)await send('browser-error','',{message:String(e.message).slice(0,600)});}
  finally{streams--;res.end();}
 }catch(e){
  if(!res.headersSent)json(res,200,{isError:true,content:[{type:'text',text:String(e.message).slice(0,600)}]});
  else res.end();
 }
});
const bind=process.env.DOM_BROWSER_BIND||'127.0.0.1';
const port=Number(process.env.DOM_BROWSER_PORT||37865);
server.listen(port,bind,()=>console.log('Native Airlock browser service ready'));
let stopping=false;
process.on('SIGTERM',async()=>{
 if(stopping)return;stopping=true;
 server.close();server.closeAllConnections();
 try{await shutdown();}finally{process.exit(0);}
});
