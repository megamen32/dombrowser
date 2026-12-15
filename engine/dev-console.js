// Viewer diagnostics only. Never serialize page text, RPC arguments, URLs or credentials.
(()=>{
 const settings=document.querySelector('#settings-auto-fade')?.parentElement;
 if(!settings)return;
 const key='dombrowser:debug',lines=[];
 const control=(id,text)=>{
  const el=document.createElement('button');el.type='button';el.id=id;el.textContent=text;return el;
 };
 const toggle=control('settings-debug','Диагностика'),open=control('open-console','Открыть консоль');
 toggle.setAttribute('role','menuitemcheckbox');toggle.append(Object.assign(document.createElement('span'),{className:'settings-switch'}));
 open.setAttribute('role','menuitem');settings.append(toggle,open);
 const panel=document.createElement('dialog');panel.id='dev-console';panel.setAttribute('aria-label','Консоль DOMBrowser');
 const output=document.createElement('textarea');output.readOnly=true;output.setAttribute('aria-label','Журнал DOMBrowser');
 const copy=control('copy-console','Скопировать всё'),clear=control('clear-console','Очистить'),close=control('close-console','Закрыть');
 panel.append('Консоль DOMBrowser',output,copy,clear,close);document.body.append(panel);
 let enabled=false,observer;
 function render(){output.value=lines.join('\n');output.scrollTop=output.scrollHeight}
 function log(event){
  if(!enabled)return;
  lines.push(new Date().toISOString()+' '+event);if(lines.length>500)lines.shift();
  if(panel.open)render();
 }
 function watch(){
  observer?.disconnect();
  if(!enabled)return;
  const doc=document.querySelector('#surface iframe')?.contentDocument;
  if(!doc?.body)return;
  const count=()=>[...doc.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],[popover]:popover-open')].filter(el=>el.getClientRects().length).length;
  let previous=count();
  log('DOM attached, dialogs '+previous);
  observer=new MutationObserver(()=>{
   const n=count();if(n!==previous)log(n>previous?'dialog opened':'dialog closed');previous=n;
  });
  observer.observe(doc.body,{childList:true,subtree:true,attributes:true,attributeFilter:['open','role','aria-modal','hidden','data-state','aria-hidden']});
 }
 function configure(value){
  enabled=value;toggle.setAttribute('aria-checked',String(enabled));open.hidden=!enabled;
  lines.length=0;render();watch();
  if(enabled)log('viewer '+document.querySelector('#mode-toggle').dataset.mode+' '+innerWidth+'x'+innerHeight);
 }
 toggle.onclick=()=>{configure(!enabled);try{sessionStorage.setItem(key,enabled?'1':'0')}catch{}};
 open.onclick=()=>{document.querySelector('#mode-toggle').click();copy.textContent='Скопировать всё';panel.showModal();render()};
 close.onclick=()=>panel.close();clear.onclick=()=>{lines.length=0;render();copy.textContent='Скопировать всё'};
 copy.onclick=async()=>{
  try{await navigator.clipboard.writeText(output.value);copy.textContent='Скопировано'}
  catch{output.focus();output.select();copy.textContent='Выделено — скопируйте вручную';try{if(document.execCommand('copy'))copy.textContent='Скопировано'}catch{}}
 };
 window.addEventListener('error',e=>log('viewer JS error line '+e.lineno+':'+e.colno));
 window.addEventListener('unhandledrejection',()=>log('viewer unhandled rejection'));
 for(const event of ['online','offline'])window.addEventListener(event,()=>log(event));
 const status=document.querySelector('#mode-toggle');
 new MutationObserver(records=>{if(records.some(r=>r.oldValue!==status.dataset.mode))log('mode '+status.dataset.mode)}).observe(status,{attributes:true,attributeOldValue:true,attributeFilter:['data-mode']});
 globalThis.DOMBrowserDebug={log,watch,get enabled(){return enabled}};
 try{configure(sessionStorage.getItem(key)==='1')}catch{configure(false)}
})();
