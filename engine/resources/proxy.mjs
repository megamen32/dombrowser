import {createHash} from 'node:crypto';
import {capability,capabilityPattern} from '../pool-worker.mjs';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {createGunzip,createInflate,createBrotliDecompress} from 'node:zlib';
import {request,ProxyAgent} from 'undici';
import {publicProxy} from '../public-proxy.mjs';
import {allowedMime} from './cache.mjs';
import {sniffFont} from './capture.mjs';
import {rewriteCss} from './rewrite.mjs';

const baseHeaders={'Cache-Control':'private, no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; sandbox",'Access-Control-Allow-Origin':'*','Cross-Origin-Resource-Policy':'cross-origin'};
const header=(h,k)=>Array.isArray(h[k])?h[k].join(', '):String(h[k]||'');
const mimeOf=h=>header(h,'content-type').split(';')[0].trim().toLowerCase();
const etagFor=body=>'"'+createHash('sha256').update(body).digest('hex')+'"';
const webURL=raw=>{const url=new URL(raw);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid resource URL');return url};
export function resourceURL(origin,token,raw){
 try{const url=webURL(raw),fragment=url.hash;url.hash='';return origin+'/p/'+token+'/'+Buffer.from(url.href).toString('base64url')+fragment}catch{return 'about:blank'}
}
function permitted(session,url){return session.site.publicWeb||session.site.origins.includes(url.origin)}
function cachePolicy(headers){
 const control=header(headers,'cache-control'),vary=header(headers,'vary').toLowerCase().split(',').map(s=>s.trim()).filter(Boolean);
 const noStore=/\bno-store\b/i.test(control);
 const noCache=/\bno-cache\b/i.test(control);
 const maxAge=/(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(control);
 return {noStore,reusable:!noStore&&!noCache&&vary.every(x=>x==='accept-encoding'),until:maxAge?Date.now()+Math.min(Number(maxAge[1]),86400)*1000:undefined};
}
function lookup(cache,scope,url){
 if(!scope)return;
 const e=cache.entry(scope,url,false);
 if(!e||e.proxyReusable===false||(e.proxyUntil!==undefined&&e.proxyUntil<Date.now()))return;
 const value=cache.get(e.id);return value?.body?value:undefined;
}
function writeBuffer(req,res,body,mime,extra={}){
 const etag=etagFor(body),headers={...baseHeaders,...extra,'Content-Type':mime,'Content-Length':body.length,ETag:etag};
 if(req.headers['if-none-match']===etag){delete headers['Content-Length'];res.writeHead(304,headers).end();return}
 res.writeHead(200,headers).end(req.method==='HEAD'?undefined:body);
}
async function readSmall(body,limit,encoding){
 let stream=body;
 const decoders={gzip:createGunzip,deflate:createInflate,br:createBrotliDecompress};
 if(encoding&&encoding!=='identity'){
  if(!decoders[encoding])throw Error('Unsupported resource encoding');
  stream=body.pipe(decoders[encoding]());
 }
 const chunks=[];let size=0;
 try{for await(const chunk of stream){size+=chunk.length;if(size>limit)throw Error('Resource exceeds transformation budget');chunks.push(chunk)}}
 catch(e){body.destroy();stream.destroy();throw e}
 return Buffer.concat(chunks,size);
}
const responseHeaders=h=>{
 const out={...baseHeaders};
 for(const key of ['content-type','content-length','content-encoding','content-range','accept-ranges','etag','last-modified'])if(h[key]!==undefined)out[key]=h[key];
 if(/\bno-store\b/i.test(header(h,'cache-control')))out['Cache-Control']='no-store';
 return out;
};
const passive=mime=>allowedMime(mime)||mime==='image/svg+xml'||mime==='text/vtt'||/^(video|audio)\/[a-z0-9.+-]+$/.test(mime)||mime==='application/octet-stream';

// One token and one HTTP streaming path per browser session. No per-URL grants.
export function createResourceProxy({origin,cache}){
 const sessions=new Map();let publicDispatcher;
 const register=session=>{
  if(session.resourceToken&&sessions.get(session.resourceToken)?.session===session)return session.resourceToken;
  const token=capability(24);
  session.resourceToken=token;sessions.set(token,{session,requests:new Set()});return token;
 };
 const release=session=>{
  const token=session.resourceToken,entry=sessions.get(token);
  if(entry?.session===session){sessions.delete(token);for(const controller of entry.requests)controller.abort();}
  delete session.resourceToken;
 };
 async function dispatcherFor(session){
  if(!session.site.publicWeb)return undefined;
  publicDispatcher??=(async()=>new ProxyAgent({uri:(await publicProxy()).url,connections:8}))();
  return publicDispatcher;
 }
 async function fetchUpstream(session,initial,req,signal){
  let url=initial;const dispatcher=await dispatcherFor(session);
  for(let i=0;i<=8;i++){
   if(!permitted(session,url))return {blocked:true};
   const cookies=await session.context.cookies([url.href]);
   const headers={'accept-encoding':'identity',accept:header(req.headers,'accept')||'*/*'};
   if(session.identity?.userAgent)headers['user-agent']=session.identity.userAgent;
   if(cookies.length)headers.cookie=cookies.map(c=>c.name+'='+c.value).join('; ');
   try{const ref=webURL(session.activeTab?.page.url());ref.hash='';headers.referer=ref.origin===url.origin?ref.href:ref.origin+'/';}catch{}
   for(const key of ['range','if-range','if-none-match','if-modified-since','accept-language'])if(req.headers[key]!==undefined)headers[key]=req.headers[key];
   if(session.identity?.acceptLanguageHeader)headers['accept-language']=session.identity.acceptLanguageHeader;
   const response=await request(url,{method:req.method,headers,dispatcher,signal,headersTimeout:15000,bodyTimeout:15000});
   response.body.on('error',()=>{}); // Cancellation/redirect may destroy an unread stream.
   const location=header(response.headers,'location');
   if([301,302,303,307,308].includes(response.statusCode)&&location){
    response.body.destroy();url=webURL(new URL(location,url).href);url.hash='';continue;
   }
   return {...response,url:url.href};
  }
  throw Error('Resource redirect limit');
 }
 async function serve(req,res,path){
  const reject=status=>{if(!res.headersSent)res.writeHead(status,{...baseHeaders,'Cache-Control':'no-store'});res.end()};
  if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{...baseHeaders,Allow:'GET, HEAD'}).end();return}
  const match=new RegExp('^/p/('+capabilityPattern(32)+')/([A-Za-z0-9_-]{1,32768})$').exec(path);
  const entry=match&&sessions.get(match[1]);
  if(!entry||entry.session.closing)return reject(404);
  let url;try{url=webURL(Buffer.from(match[2],'base64url').toString('utf8'));url.hash=''}catch{return reject(400)}
  const {session}=entry;
  if(!permitted(session,url))return reject(403);
  const scope=session.activeTab?.resourceScope;
  const resolve=raw=>resourceURL(origin,match[1],raw);
  if(!req.headers.range&&!req.headers['if-range']&&!req.headers['if-modified-since']){
   const found=lookup(cache,scope,url.href);
   if(found){
    const css=found.mime==='text/css';
    const body=css?Buffer.from(rewriteCss(found.body.toString('utf8'),found.finalUrl,resolve)):found.body;
    return writeBuffer(req,res,body,css?'text/css; charset=utf-8':found.mime);
   }
  }
  if(entry.requests.size>=32)return reject(503);
  const controller=new AbortController();entry.requests.add(controller);
  const abort=()=>{if(!res.writableFinished)controller.abort()};
  res.once('close',abort);
  let upstream;
  try{
   upstream=await fetchUpstream(session,url,req,controller.signal);
   if(upstream.blocked)return reject(403);
   const {statusCode:status,headers:h,body}=upstream;
   const mime=mimeOf(h),policy=cachePolicy(h),encoding=header(h,'content-encoding');
   if(status===304||status===416){body.destroy();const out=responseHeaders(h);delete out['content-length'];delete out['content-encoding'];res.writeHead(status,out).end();return}
   if(status<200||status>=300){body.destroy();return reject(status)}
   if(!passive(mime)){body.destroy();return reject(415)}
   const isCss=mime==='text/css',genericFont=mime==='application/octet-stream'&&/\.woff2?$/i.test(new URL(upstream.url).pathname);
   if(req.method==='HEAD'){body.destroy();const out=responseHeaders(h);if(isCss){delete out['content-length'];delete out['content-encoding'];delete out.etag;out['content-type']='text/css; charset=utf-8'}res.writeHead(status,out).end();return}
   if((isCss||genericFont)&&status===206){body.destroy();return reject(416)}
   const size=Number(header(h,'content-length')||NaN);
   const storeSmall=Boolean(scope&&status===200&&!req.headers.range&&policy.reusable&&policy.until>Date.now()&&allowedMime(mime)&&!encoding&&(!Number.isFinite(size)||size<=cache.maxResourceBytes));
   if(isCss||genericFont){
    const raw=await readSmall(body,cache.maxResourceBytes,encoding);
    const effective=genericFont?sniffFont(raw):mime;
    if(!effective)return reject(415);
    if(scope&&policy.reusable&&policy.until>Date.now()&&sessions.get(match[1])===entry&&!session.closing){
     cache.put(scope,url.href,effective,raw,upstream.url,{proxyReusable:true,proxyUntil:policy.until});
    }
    const data=isCss?Buffer.from(rewriteCss(raw.toString('utf8'),upstream.url,resolve)):raw;
    return writeBuffer(req,res,data,isCss?'text/css; charset=utf-8':effective,policy.noStore?{'Cache-Control':'no-store'}:{});
   }
   res.writeHead(status,responseHeaders(h));
   if(storeSmall){
    // Stream to the viewer immediately; retain at most the ordinary asset budget.
    // Unknown-length/chunked responses are cached only if they finish within it.
    let chunks=[],size=0;
    const tee=new Transform({
     transform(chunk,enc,done){
      if(chunks){size+=chunk.length;if(size>cache.maxResourceBytes)chunks=null;else chunks.push(chunk)}
      done(null,chunk);
     },
     flush(done){
      if(chunks&&sessions.get(match[1])===entry&&!session.closing)cache.put(scope,url.href,mime,Buffer.concat(chunks,size),upstream.url,{proxyReusable:true,proxyUntil:policy.until});
      chunks=null;done();
     }
    });
    await pipeline(body,tee,res,{signal:controller.signal});
   }else await pipeline(body,res,{signal:controller.signal});
  }catch{
   if(!res.destroyed){if(res.headersSent)res.destroy();else reject(502)}
  }finally{
   if(upstream?.body&&!upstream.body.destroyed)upstream.body.destroy();
   res.off('close',abort);entry.requests.delete(controller);
  }
 }
 return {
  register,release,
  handle(req,res,path){if(!path.startsWith('/p/'))return false;void serve(req,res,path).catch(()=>{if(!res.headersSent)res.writeHead(502,baseHeaders);res.end()});return true},
  async close(){for(const {session} of [...sessions.values()])release(session);if(publicDispatcher)await (await publicDispatcher).destroy();}
 };
}
