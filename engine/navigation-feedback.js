// Shared navigation feedback for Local, DOM and Screen.
(()=>{
 const nav=document.querySelector('#nav'),surface=document.querySelector('#surface'),progress=document.querySelector('#navigation-progress');
 const state=document.querySelector('#state'),error=document.querySelector('#error'),foot=document.querySelector('.foot');
 let sequence=0,active=null,timer;
 function finish(ticket,message='',failed=false){
  if(ticket!==active)return false;
  clearTimeout(timer);active=null;
  nav?.setAttribute('aria-busy','false');surface?.setAttribute('aria-busy','false');
  if(progress)progress.hidden=true;
  delete document.body.dataset.navigationBusy;
  if(failed){
   document.body.dataset.navigationError='';
   if(error)error.textContent=message;
   if(state)state.textContent='';
   if(foot)foot.hidden=false;
  }else if(message&&state)state.textContent=message;
  return true;
 }
 function begin(message='Загрузка страницы…'){
  const ticket=++sequence;active=ticket;clearTimeout(timer);
  delete document.body.dataset.navigationError;document.body.dataset.navigationBusy='';
  nav?.setAttribute('aria-busy','true');surface?.setAttribute('aria-busy','true');
  if(progress)progress.hidden=false;
  if(error)error.textContent='';if(state)state.textContent=message;if(foot)foot.hidden=false;
  timer=setTimeout(()=>finish(ticket,'Сайт долго не отвечает. Повтори переход или открой другой адрес.',true),65000);
  return ticket;
 }
 nav?.setAttribute('aria-busy','false');
 globalThis.DOMBrowserNavigation=Object.freeze({begin,finish,current:()=>active,hasError:()=>Object.hasOwn(document.body.dataset,'navigationError')});
})();
