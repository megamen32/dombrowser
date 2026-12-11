import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {createLauncherState} from './server-launcher-state.mjs';

const grantLifetime=30*24*60*60;
const failure=(status,code,message)=>Object.assign(Error(message),{status,code});
const unavailable=()=>failure(503,'launcher_unavailable','Server launcher is unavailable; retry with the same private grant');
const pending=()=>failure(409,'launch_pending','Server startup is pending; retry with the same private grant');
export function configuredStartURL(raw=process.env.DOMBROWSER_START_URL??'https://airlockrun.ru/'){
 if(typeof raw!=='string'||!raw||raw.length>8192)throw Error('DOMBROWSER_START_URL must be an HTTP(S) URL');
 const url=new URL(raw);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('DOMBROWSER_START_URL must be an HTTP(S) URL');
 return url.href;
}

export function createServerLauncher({key,origin,frontRoute='',directory,startURL=configuredStartURL(),allowedModes,
 prepare,open,status,link,checkURL,viewTTL=43200,now=()=>Math.floor(Date.now()/1000),state}){
 if(!Buffer.isBuffer(key)||key.length<32||new URL(origin).origin!==origin||typeof allowedModes!=='function')throw unavailable();
 const authority=createHash('sha256').update('dombrowser:launcher-store:v1\n').update(key).update('\n'+origin+'\n'+frontRoute).digest('hex');
 const store=state||(directory?createLauncherState({directory,authority}):null),flights=new Map();
 let closed=false;
 const mac=value=>createHmac('sha256',key).update('dombrowser:launcher-grant:v1\n'+value).digest();
 const bootstrap=()=>({startURL,allowedModes:allowedModes().filter(mode=>mode==='dom'||mode==='pixels')});
 function verify(token){
  if(!token)throw failure(401,'launch_grant_required','A private launcher grant is required');
  const invalid=()=>failure(401,'launch_grant_invalid','The private launcher grant is invalid');
  if(typeof token!=='string'||token.length>2048)throw invalid();
  const parts=token.split('.');
  if(parts.length!==2||!/^[-_A-Za-z0-9]+$/.test(parts[0])||!/^[-_A-Za-z0-9]{43}$/.test(parts[1]))throw invalid();
  const signature=Buffer.from(parts[1],'base64url'),expected=mac(parts[0]);
  if(signature.length!==expected.length||!timingSafeEqual(signature,expected))throw invalid();
  let claims;try{claims=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));}catch{throw invalid();}
  if(claims?.v!==1||claims.p!=='server-launch'||claims.o!==origin||claims.f!==frontRoute||!/^[a-f0-9]{32}$/.test(claims.j||'')
   ||!Number.isSafeInteger(claims.i)||claims.i>now()||claims.e!==claims.i+grantLifetime)throw invalid();
  if(claims.e<=now())throw failure(401,'launch_grant_expired','The private launcher grant has expired');
  return claims;
 }
 function bound(row,claims){
  if(!row||row.id!==claims.j||row.origin!==origin||row.issued!==claims.i||row.expires!==claims.e||row.frontRoute!==frontRoute
   ||!Number.isSafeInteger(row.revision)||!['idle','pending','active'].includes(row.phase))throw unavailable();
  return row;
 }
 async function replace(row,changes){
  const next={...row,...changes,revision:row.revision+1};
  return store.compareAndSwap(row.id,row.revision,next);
 }
 function result(row,value,reused){
  const id=row.session?.id;
  if(!id||value.session_id!==id||value.alive!==true)throw pending();
  return {url:link(id),session_id:id,mode:value.display_mode,expires_in:Math.max(0,Math.min(viewTTL,row.session.expires/1000-now())),
   server_only:true,reused,...bootstrap()};
 }
 async function run(claims,input){
  if(closed||!store)throw unavailable();
  let row=bound(await store.read(claims.j),claims);
  for(let attempts=0;attempts<6;attempts++){
   if(closed)throw unavailable();
   if(row.phase==='active'){
    let value;try{value=await status(row.session);}catch{throw unavailable();}
    if(value.closed===true){
     const saved=await replace(row,{phase:'idle',operation:null,session:null});row=bound(saved.current,claims);continue;
    }
    return result(row,value,true);
   }
   if(row.phase==='idle'){
    const url=Object.hasOwn(input,'url')?input.url:startURL;
    if(typeof url!=='string'||url.length>8192)throw failure(400,'invalid_launch_url','A valid HTTP(S) URL is required');
    const target=await checkURL(url),available=bootstrap().allowedModes;
    const mode=input.mode??(available.includes('dom')?'dom':'pixels');
    if(!['dom','pixels'].includes(mode)||!available.includes(mode))throw failure(403,'mode_disabled','Requested browser mode is disabled');
    let operation;try{operation=await prepare({url:target,mode});}catch(error){if(error.code==='mode_disabled')throw error;throw unavailable();}
    if(operation?.prepared!==true||typeof operation.launchToken!=='string'||!operation.openOperationId)throw unavailable();
    const saved=await replace(row,{phase:'pending',operation,session:null});row=bound(saved.current,claims);
    if(saved.conflict)continue;
   }
   if(row.phase!=='pending'||!row.operation?.launchToken)throw unavailable();
   let value;
   try{value=await open({launchToken:row.operation.launchToken});}
   catch(error){if(error.code==='mode_disabled')throw error;throw pending();}
   if(value.open_state==='aborted'&&value.closed===true){
    const saved=await replace(row,{phase:'idle',operation:null,session:null});row=bound(saved.current,claims);continue;
   }
   if(value.open_state!=='active'||value.alive!==true||typeof value.session_id!=='string'||!value.session_id
    ||typeof value.nativeInstanceId!=='string'||!value.nativeInstanceId||!Number.isSafeInteger(value.open_expires_at))throw pending();
   const saved=await replace(row,{phase:'active',session:{id:value.session_id,nativeInstanceId:value.nativeInstanceId,expires:value.open_expires_at}});
   row=bound(saved.current,claims);if(saved.conflict)continue;
   return result(row,value,false);
  }
  throw pending();
 }
 return Object.freeze({
  bootstrap,
  async mint(){
   if(closed||!store)throw unavailable();
   const claims={v:1,p:'server-launch',o:origin,f:frontRoute,j:randomBytes(16).toString('hex'),i:now()};claims.e=claims.i+grantLifetime;
   const encoded=Buffer.from(JSON.stringify(claims)).toString('base64url');
   const saved=await store.create({id:claims.j,origin,frontRoute,issued:claims.i,expires:claims.e,revision:0,phase:'idle',operation:null,session:null});
   if(saved.conflict)throw unavailable();
   return {launcher:true,url:origin+'/#launcher='+encoded+'.'+mac(encoded).toString('base64url'),expires_in:grantLifetime,...bootstrap()};
  },
  async start({authorization,requestOrigin,input={}}={}){
   const token=/^Launch (\S+)$/.exec(authorization||'')?.[1],claims=verify(token);
   if(requestOrigin!==undefined&&requestOrigin!==origin)throw failure(403,'launcher_origin_mismatch','Launcher origin differs');
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['url','mode'].includes(key)))throw failure(400,'invalid_launch_request','Invalid server launch request');
   const existing=flights.get(claims.j);
   if(existing)return {...await existing,reused:true};
   const operation=run(claims,input);flights.set(claims.j,operation);
   try{return await operation;}finally{if(flights.get(claims.j)===operation)flights.delete(claims.j);}
  },
  async close(){closed=true;await store?.close();}
 });
}
