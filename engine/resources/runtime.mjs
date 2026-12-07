import {ResourceCache} from './cache.mjs';
import {resourceHandler} from './serve.mjs';
import {attachCapture} from './capture.mjs';
import {rewriteMirrorEvents} from './rewrite.mjs';
import {createResourceProxy,resourceURL} from './proxy.mjs';

function configuredOrigin(){
 const raw=process.env.DOM_MIRROR_RESOURCE_ORIGIN;
 if(!raw)return '';
 const u=new URL(raw);
 if(u.origin!==raw.replace(/\/$/,'')||u.username||u.password||!(u.protocol==='https:'||(u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname))))throw Error('DOM_MIRROR_RESOURCE_ORIGIN must be a dedicated HTTPS origin');
 return u.origin;
}
export const resourceOrigin=configuredOrigin();
export const resourceCache=new ResourceCache({origin:resourceOrigin});
export const resourceProxyV2=Boolean(resourceOrigin)&&process.env.DOM_MIRROR_RESOURCE_PROXY_V2==='1';
const proxy=resourceProxyV2?createResourceProxy({origin:resourceOrigin,cache:resourceCache}):null;
const legacy=resourceHandler(resourceCache);
export const serveResource=(req,res,path)=>proxy?.handle(req,res,path)||legacy(req,res,path);
export function registerResourceSession(session){proxy?.register(session)}
export function releaseResourceSession(session){proxy?.release(session)}
export async function closeResourceProxy(){await proxy?.close()}

const gate={active:0,limit:4};
export function captureTab(session,tab,wake){
 if(!resourceOrigin)return;
 const scope=session.id+':'+tab.id;
 tab.resourceScope=scope;
 tab.resourceCapture=attachCapture(tab.page,resourceCache,scope,{gate,
  isActive:()=>!session.closing&&!tab.page.isClosed(),
  onReady:()=>{tab.resourceRevision=(tab.resourceRevision||0)+1;wake(session)}
 });
 tab.page.once('close',()=>tab.resourceCapture?.close());
}
export function rewriteFrameEvent(session,event,base,index){
 const tab=session.activeTab;
 if(!resourceOrigin||!tab?.resourceScope)return event;
 return rewriteMirrorEvents([event],{base,resolve:url=>proxy?resourceURL(resourceOrigin,session.resourceToken,url):resourceCache.reference(tab.resourceScope,url),index})[0];
}
export function rewriteEvent(session,event){
 const tab=session.activeTab;
 if(!resourceOrigin||!tab?.resourceScope)return event;
 tab.resourceIndex??=new Map();
 return rewriteFrameEvent(session,event,session.meta?.data?.href||tab.page.url(),tab.resourceIndex);
}
