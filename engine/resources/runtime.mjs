import {ResourceCache} from './cache.mjs';
import {resourceHandler} from './serve.mjs';
import {attachCapture} from './capture.mjs';
import {rewriteMirrorEvents} from './rewrite.mjs';

function configuredOrigin(){
 const raw=process.env.DOM_MIRROR_RESOURCE_ORIGIN;
 if(!raw)return '';
 const u=new URL(raw);
 if(u.origin!==raw.replace(/\/$/,'')||u.username||u.password||!(u.protocol==='https:'||(u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname))))throw Error('DOM_MIRROR_RESOURCE_ORIGIN must be a dedicated HTTPS origin');
 return u.origin;
}
export const resourceOrigin=configuredOrigin();
export const resourceCache=new ResourceCache({origin:resourceOrigin});
export const serveResource=resourceHandler(resourceCache);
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
export function rewriteEvent(session,event){
 const tab=session.activeTab;
 if(!resourceOrigin||!tab?.resourceScope)return event;
 tab.resourceIndex??=new Map();
 return rewriteMirrorEvents([event],{base:session.meta?.data?.href||tab.page.url(),resolve:url=>resourceCache.reference(tab.resourceScope,url),index:tab.resourceIndex})[0];
}
