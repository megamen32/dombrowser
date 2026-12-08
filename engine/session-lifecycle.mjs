// One shared Chromium per engine. Do not keep an empty process tree alive.
export function createIdleBrowser({launch,hasSessions,onDisconnect,idleMs,onError=()=>{}}){
  let current,closing,timer,stopping=false;
  function cancel(){clearTimeout(timer);timer=undefined;}
  async function get(){
    cancel();
    if(closing)await closing;
    if(stopping)throw Error('Browser engine is stopping');
    if(!current){
      const pending=Promise.resolve().then(launch).then(browser=>{
        browser.on('disconnected',()=>{
          if(current!==pending)return;
          current=undefined;cancel();onDisconnect();
        });
        return browser;
      }).catch(error=>{if(current===pending)current=undefined;throw error;});
      current=pending;
    }
    return current;
  }
  function close(){
    cancel();
    if(closing)return closing;
    const pending=current;
    if(!pending)return Promise.resolve();
    current=undefined;
    closing=pending.then(browser=>browser.close()).catch(onError).finally(()=>{closing=undefined;});
    return closing;
  }
  function schedule(){
    if(stopping||hasSessions()||!current||timer||closing)return;
    timer=setTimeout(()=>{timer=undefined;if(!hasSessions())void close();},idleMs);
    timer.unref?.();
  }
  async function shutdown(){stopping=true;cancel();await close();}
  return {get,schedule,shutdown};
}
export function duration(value,fallback,{min=0,max=86_400_000}={}){
  if(value===undefined||value==='')return fallback;
  const n=Number(value);
  if(!Number.isSafeInteger(n)||n<min||n>max)throw Error('Invalid lifecycle duration');
  return n;
}
export function idleReturnEligible(s,idleMs,now=Date.now()){
  return idleMs>0&&s.clientHandoff&&!s.profile&&!s.closing&&!s.returning&&
    !s.viewerCount&&!s.busy&&!s.multipleOrigins&&s.context&&s.tabs.size===1&&!s.pendingWrites?.size&&
    !s.openSockets?.size&&now-s.used>=idleMs;
}
// Once a handoff has visited another origin, we cannot inspect all of its
// previous JS/storage state through the currently active page.
export function rememberOrigin(session,url){
  if(url==='about:blank'||url==='about:srcdoc')return;
  try{
    const origin=new URL(url).origin;
    if(origin==='null'||(session.firstOrigin&&origin!==session.firstOrigin))session.multipleOrigins=true;
    else session.firstOrigin=origin;
  }catch{session.multipleOrigins=true;}
}
// Fail closed on features the existing inverse handoff cannot preserve.
export function storageCanReturn(url,state){
  const u=new URL(url);
  if(!['http:','https:'].includes(u.protocol))return false;
  return (state.origins||[]).every(o=>o.origin===u.origin||!o.localStorage?.length)&&
    (state.cookies||[]).every(c=>{
      if(c.expires>0&&c.expires*1000<=Date.now())return true;
      const domain=c.domain.startsWith('.')?c.domain.slice(1):c.domain;
      return !c.partitionKey&&(u.hostname===domain||(c.domain.startsWith('.')&&u.hostname.endsWith('.'+domain)));
    });
}
export async function withDeadline(work,ms){
  let timer;
  try{return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Idle state check timed out')),ms);})]);}
  finally{clearTimeout(timer);}
}
export async function pageCanReturn(page,context){
  if(!page||page.isClosed()||page.frames().length!==1||context.serviceWorkers().length)return false;
  // Run in the page to check visible state; any exception means keep Chromium.
  try{
    return await withDeadline(page.evaluate(async()=>{
      if(document.readyState!=='complete'||sessionStorage.length)return false;
      if(typeof indexedDB.databases!=='function'||(await indexedDB.databases()).length)return false;
      if(document.querySelector('iframe,frame,canvas,[contenteditable]:not([contenteditable="false"])'))return false;
      if([...document.querySelectorAll('audio,video')].some(m=>!m.paused&&!m.ended))return false;
      for(const el of document.querySelectorAll('input,textarea,select')){
        if(el.type==='file'&&el.files?.length)return false;
        if(el.type==='checkbox'||el.type==='radio'){if(el.checked!==el.defaultChecked)return false;}
        else if(el.tagName==='SELECT'){
          if([...el.options].some(o=>o.selected!==o.defaultSelected)&&
             (el.multiple||[...el.options].some(o=>o.defaultSelected)||el.selectedIndex!==0))return false;
        }else if(el.value!==el.defaultValue)return false;
      }
      return true;
    }),5000);
  }catch{return false;}
}
