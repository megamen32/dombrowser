import {capabilityPattern} from '../pool-worker.mjs';
import {createHash} from 'node:crypto';
import {rewriteCss} from './rewrite.mjs';

export function resourceHandler(cache){
 return (req,res,path)=>{
  if(!path.startsWith('/r/'))return false;
  const h={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; sandbox",'Access-Control-Allow-Origin':'*','Cross-Origin-Resource-Policy':'cross-origin'};
  if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{...h,Allow:'GET, HEAD'}).end();return true}
  const id=new RegExp('^/r/('+capabilityPattern(32)+')$').exec(path)?.[1];
  const entry=id&&cache.get(id);
  if(!entry){res.writeHead(404,h).end();return true}
  if(!entry.body){res.writeHead(503,{...h,'Retry-After':'1'}).end();return true}
  // Only captured bytes. CSS is rewritten using the final response URL, not the viewer origin.
  let body=entry.body;
  if(entry.mime==='text/css')body=Buffer.from(rewriteCss(body.toString('utf8'),entry.finalUrl,url=>cache.reference(entry.scope,url)));
  const etag='"'+createHash('sha256').update(body).digest('hex')+'"';
  const headers={...h,'Cache-Control':'private, no-cache','Content-Type':entry.mime,'Content-Length':body.length,ETag:etag};
  if(req.headers['if-none-match']===etag){delete headers['Content-Length'];res.writeHead(304,headers).end();return true}
  res.writeHead(200,headers).end(req.method==='HEAD'?undefined:body);return true;
 };
}
