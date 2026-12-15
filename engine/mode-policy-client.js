// Browser-side presentation of the startup policy. Authorization remains on
// the server; a native capability advertisement may only narrow this set.
(()=>{
 const names=['scramjet','dom','pixels'];
 const configured=(document.body.dataset.allowedModes||names.join(' ')).split(' ').filter(Boolean);
 if(!configured.length||configured.some(mode=>!names.includes(mode))||new Set(configured).size!==configured.length)throw Error('Invalid browser mode policy');
 let allowed=names.filter(mode=>configured.includes(mode));
 const subscribers=new Set();
 function apply(){
  for(const button of document.querySelectorAll('button[data-mode][aria-pressed]'))if(!allowed.includes(button.dataset.mode)){button.hidden=true;button.disabled=true;}
 }
 function restrict(value){
  if(value===undefined)return;
  if(!Array.isArray(value)||value.some(mode=>!names.includes(mode))||new Set(value).size!==value.length)throw Error('Invalid native mode policy');
  const next=allowed.filter(mode=>value.includes(mode));
  if(next.join(' ')===allowed.join(' '))return;
  allowed=next;apply();
  for(const subscriber of subscribers)subscriber([...allowed]);
 }
 Object.defineProperty(globalThis,'DOMBrowserModes',{value:Object.freeze({
  allowed:()=>Object.freeze([...allowed]),allows:mode=>allowed.includes(mode),restrict,
  subscribe(callback){subscribers.add(callback);return()=>subscribers.delete(callback);}
 }),writable:false,configurable:false});
 apply();
})();
