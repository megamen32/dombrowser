// HTTP edge for the standalone live viewer (/view). Authorization is a
// per-session capability token from view-token.mjs, independent of the MCP
// bearer, so a link can be shown to a human without granting MCP access.
import {createHash} from 'node:crypto';
import {waitForDrain} from './stream-drain.mjs';
import {attachViewerSocket} from './viewer-socket.mjs';
import {snapshot,act,observeMirror,validateSession} from './browser.mjs';
import {buildLiveViewer} from './viewer-bundle.mjs';
import {resourceOrigin} from './resources/runtime.mjs';
import {packMeta,packingSend} from './mirror-wire.mjs';
import {signViewToken,verifyViewToken,viewerMayCall,viewerURL} from './view-token.mjs';

import {streamLimit as MAX_STREAMS} from './admission.mjs';
export function createLiveView({secret,owner,publicBase=process.env.DOM_MIRROR_PUBLIC_URL||'',ttlSeconds=Number(process.env.DOM_MIRROR_VIEW_TTL_S||43200),frameAncestors=process.env.DOM_MIRROR_FRAME_ANCESTORS||"'self'",now=()=>Math.floor(Date.now()/1000),threeModes=false,onReturnClient=null,onHello=null}){
  const key=createHash('sha256').update('dombrowser:view-key:v1\n'+secret).digest();
  const page=buildLiveViewer(threeModes);
  let streams=0;
  const link=(session_id,mode='control')=>{
    validateSession(owner,session_id);
    const token=signViewToken(key,{session_id,mode,exp:now()+ttlSeconds});
    return viewerURL(publicBase,token);
  };
  const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
  const claimsOf=req=>{
    const m=/^View (\S+)$/.exec(req.headers.authorization||'');
    return m?verifyViewToken(key,m[1],now()):null;
  };
  async function body(req){
    const parts=[];let size=0;
    for await(const part of req){size+=part.length;if(size>65536)throw Error('Request too large');parts.push(part);}
    const value=parts.length?JSON.parse(Buffer.concat(parts).toString('utf8')):{};
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid request');
    return value;
  }
  // Returns true when the request was a viewer route and has been answered.
  async function handle(req,res,pathname){
    if(pathname==='/view'){
      if(req.method!=='GET'){res.writeHead(405,{Allow:'GET'}).end();return true;}
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' "+(resourceOrigin||'https:')+" data:; img-src "+(resourceOrigin||'https:')+" data: blob:; font-src "+(resourceOrigin||'https:')+" data:; media-src "+(resourceOrigin||'https:')+" data: blob:; connect-src 'self'; frame-src 'self' blob: data:; child-src 'self' blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors "+frameAncestors});
      res.end(page);return true;
    }
    if(!pathname.startsWith('/view-api/'))return false;
    if(req.method!=='POST'){res.writeHead(405,{Allow:'POST'}).end();return true;}
    const claims=claimsOf(req);
    if(!claims){json(res,401,{error:'Invalid or expired viewer link'});return true;}
    const ctl=new AbortController();res.on('close',()=>ctl.abort());
    try{
      const data=await body(req);
      if(pathname==='/view-api/return-client'&&onReturnClient){
        if(claims.mode!=='control'){json(res,403,{error:'Control viewer required'});return true;}
        try{json(res,200,await onReturnClient(claims.session_id,data));}
        catch(e){json(res,409,{error:String(e.message).slice(0,300)});}
        return true;
      }
      if(pathname==='/view-api/hello'){
        const extra=onHello&&claims.mode==='control'?onHello(claims.session_id):{};
        if(!extra?.return_url)validateSession(owner,claims.session_id);
        json(res,200,{structuredContent:{session_id:claims.session_id,mode:claims.mode,url:'',...extra},content:[]});return true;
      }
      if(pathname==='/view-api/rpc'){
        const args=data.arguments||{};
        if(!viewerMayCall(claims,data.name,args)){json(res,403,{isError:true,content:[{type:'text',text:'Not allowed by this viewer link'}]});return true;}
        if(data.name==='browser_snapshot'){const r=await snapshot(owner,args);json(res,200,{structuredContent:r.structured,content:[],...(r.meta?{_meta:packMeta(r.meta)}:{})});}
        else json(res,200,{structuredContent:await act(owner,args),content:[]});
        return true;
      }
      if(pathname==='/view-api/events'){
        if(streams>=MAX_STREAMS){json(res,503,{error:'Viewer capacity reached'});return true;}
        validateSession(owner,claims.session_id);
        streams++;
        try{
          res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'});
          res.flushHeaders();
          const send=async(event,id,value)=>{
            if(ctl.signal.aborted)return;
            const line=(id?'id: '+id+'\n':'')+'event: '+event+'\ndata: '+JSON.stringify(value)+'\n\n';
            if(!res.write(line))await waitForDrain(res,ctl.signal);
          };
          try{await observeMirror(owner,claims.session_id,undefined,ctl.signal,packingSend(send));}
          catch(e){if(!ctl.signal.aborted)await send('browser-error','',{message:String(e.message).slice(0,600)});}
        }finally{streams--;res.end();}
        return true;
      }
      json(res,404,{error:'Unknown viewer route'});return true;
    }catch(e){
      if(!res.headersSent)json(res,200,{isError:true,content:[{type:'text',text:String(e.message).slice(0,600)}]});else res.end();
      return true;
    }
  }
  const attach=(server,host,localSocket)=>attachViewerSocket(server,{localSocket,
    claimsOf:token=>verifyViewToken(key,token,now()),validate:id=>validateSession(owner,id),
    observe:(id,signal,send)=>observeMirror(owner,id,undefined,signal,send),
    acquire:()=>{if(streams>=MAX_STREAMS)return false;streams++;return true;},release:()=>{streams--;},publicBase,host,now
  });
  return {link,handle,attach};
}
