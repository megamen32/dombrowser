import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';

const lifetime=12*60*60*1000;
const invalid=()=>Object.assign(Error('Invalid private server launch preparation'),{status:400,code:'invalid_server_launch'});
const operation=/^op-(\d{13})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const instance=value=>typeof value==='string'&&(value===''||/^[\x21-\x7e]{1,256}$/.test(value));

// The private caller receives this proof before any native allocation. Its
// original worker incarnation survives an adapter restart without rediscovery.
export function createServerLaunchTokens({key,backendOrigin,frontRoute='',now=()=>Math.floor(Date.now()/1000)}){
 if(!Buffer.isBuffer(key)||key.length<32)throw Error('A stable private server launch key is required');
 const mac=value=>createHmac('sha256',key).update('dombrowser:server-launch:v1\n'+value).digest();
 function prepare({url='',mode,nativeInstanceId=''}={}){
  if(typeof url!=='string'||url.length>8192||!['dom','pixels'].includes(mode)||!instance(nativeInstanceId))throw invalid();
  const issued=now()*1000,id=`op-${issued}-${randomUUID()}`;
  const encoded=Buffer.from(JSON.stringify({v:1,o:id,u:url,m:mode,i:nativeInstanceId,b:backendOrigin,f:frontRoute,e:issued+lifetime})).toString('base64url');
  return {prepared:true,launchToken:encoded+'.'+mac(encoded).toString('base64url'),openOperationId:id,targetURL:url,mode,
   ...(nativeInstanceId?{nativeInstanceId}:{})};
 }
 function verify(token){
  if(token===undefined||token===null||token==='')throw Object.assign(Error('Private server launch preparation is required'),{status:400,code:'server_launch_preparation_required'});
  if(typeof token!=='string'||token.length>16384)throw invalid();
  const parts=token.split('.');
  if(parts.length!==2||!/^[-_A-Za-z0-9]+$/.test(parts[0])||!/^[-_A-Za-z0-9]{43}$/.test(parts[1]))throw invalid();
  const signature=Buffer.from(parts[1],'base64url'),expected=mac(parts[0]);
  if(signature.length!==expected.length||!timingSafeEqual(signature,expected))throw invalid();
  let value;try{value=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));}catch{throw invalid();}
  const match=typeof value?.o==='string'&&operation.exec(value.o),issued=match?Number(match[1]):NaN;
  if(value?.v!==1||value.b!==backendOrigin||value.f!==frontRoute||!match||issued>now()*1000||
   value.e!==issued+lifetime||typeof value.u!=='string'||value.u.length>8192||!['dom','pixels'].includes(value.m)||!instance(value.i))throw invalid();
  if(value.e<=now()*1000)throw Object.assign(Error('Private server launch preparation expired'),{status:410,code:'server_launch_expired'});
  return {id:value.o,url:value.u,mode:value.m,instance:value.i,expires:value.e};
 }
 return Object.freeze({prepare,verify});
}
