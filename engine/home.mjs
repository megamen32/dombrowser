// Recent sites, not browsing telemetry. Store only site origins and tiny icons.
export function recentSites(input){
 const byOrigin=new Map();
 for(const item of Array.isArray(input)?input.slice(0,48):[]){
  try{
   const u=new URL(item.url);
   if(!['http:','https:'].includes(u.protocol)||u.username||u.password)continue;
   const at=Number(item.at);if(!Number.isFinite(at)||at<0)continue;
   const icon=typeof item.icon==='string'&&item.icon.length<=4096&&/^data:image\/(?:png|webp|jpeg|x-icon|vnd.microsoft.icon);base64,[a-zA-Z0-9+/=]+$/.test(item.icon)?item.icon:undefined;
   const url=u.origin+'/',old=byOrigin.get(url);
   const next={url,at:Math.min(at,Date.now()),...(icon?{icon}:{})};
   if(!old||next.at>=old.at)byOrigin.set(url,{...old,...next});else if(icon&&!old.icon)old.icon=icon;
  }catch{}
 }
 return [...byOrigin.values()].sort((a,b)=>b.at-a.at).slice(0,12);
}
export function homeRuntime(clean){
 const key='dombrowser:recent-sites:v1';
 const $=(id)=>document.getElementById(id);
 const section=document.createElement('section');section.id='browser-home';section.hidden=true;section.setAttribute('aria-label','Начальная страница');
 section.innerHTML='<div class="home-center"><h1>DOMBrowser</h1><form class="home-search"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg><input id="home-search" aria-label="Поиск или адрес сайта" placeholder="Поиск или адрес сайта" autocomplete="off" spellcheck="false"><button type="submit" aria-label="Открыть">↗</button></form><p class="home-message" role="status"></p><button id="start-session" type="button" hidden>Начать новый сеанс</button><div class="home-grid"></div><p class="home-empty">Недавно открытые сайты появятся здесь</p><button type="button" class="home-clear">Очистить историю</button></div>';
 document.body.append(section);
 const grid=section.querySelector('.home-grid'),message=section.querySelector('.home-message'),search=$('home-search'),empty=section.querySelector('.home-empty'),clear=section.querySelector('.home-clear');
 let entries=[],navigate=null,available=false,notice='',opened=false;
 try{entries=clean(JSON.parse(localStorage.getItem(key)||'[]'))}catch{}
 const save=()=>{try{localStorage.setItem(key,JSON.stringify(entries))}catch{}};
 function address(raw){
  const value=String(raw||'').trim();if(!value)return '';
  if(/^https?:\/\//i.test(value))return new URL(value).href;
  if(!/\s/.test(value)&&/^[\w.-]+\.[\w-]+(?::\d+)?(?:[/?#].*)?$/u.test(value))return new URL('https://'+value).href;
  return 'https://www.google.com/search?q='+encodeURIComponent(value);
 }
 function openURL(raw){
  let url;try{url=address(raw)}catch{message.textContent='Проверь адрес сайта';return}
  if(!url)return;
  if(!available||!navigate){message.textContent=notice||'Открой действующую ссылку запуска браузера';return}
  navigate(url);
 }
 function render(){
  search.disabled=!available;section.querySelector('.home-search button').disabled=!available;
  grid.replaceChildren();
  const fallback=document.body.hasAttribute('data-server-viewer')&&globalThis.DOMBrowserBootstrap?.startURL;
  const shown=entries.length?entries:fallback?[{url:fallback,label:'Airlock Run'}]:[];
  for(const e of shown){
   const u=new URL(e.url),label=e.label||u.hostname.replace(/^www\./i,'');
   const b=document.createElement('button');b.type='button';b.className='home-site';b.disabled=!available;b.title=label;b.setAttribute('aria-label','Открыть '+label);
   const icon=document.createElement('span');icon.className='home-icon';icon.textContent=label[0]?.toUpperCase()||'?';
   if(e.icon){const image=document.createElement('img');image.alt='';image.src=e.icon;image.addEventListener('error',()=>image.remove(),{once:true});icon.append(image)}
   const name=document.createElement('span');name.className='home-site-name';name.textContent=label;
   b.append(icon,name);b.onclick=()=>openURL(e.url);grid.append(b);
  }
  empty.hidden=shown.length>0;clear.hidden=!entries.length;message.textContent=notice;
 }
 function merge(input){entries=clean([...entries,...clean(input)]);save();if(opened)render()}
 function remember(raw,icon){
  try{
   const u=new URL(raw);if(!['http:','https:'].includes(u.protocol)||u.origin===location.origin)return;
   const old=entries.find(e=>e.url===u.origin+'/');
   // Repeated mirror frames must not continuously rewrite localStorage.
   if(old&&entries[0]===old&&Date.now()-old.at<30000&&!icon)return;
   merge([{url:u.origin+'/',at:Date.now(),icon:icon||old?.icon}]);
  }catch{}
 }
 function show(text=''){opened=true;notice=text;section.hidden=false;document.body.dataset.homeOpen='';search.value='';render()}
 function hide(){opened=false;section.hidden=true;delete document.body.dataset.homeOpen;notice=''}
 function configure(fn,enabled){navigate=fn;available=enabled;if(enabled){notice='';if(opened)render()}}
 section.querySelector('form').onsubmit=e=>{e.preventDefault();openURL(search.value)};
 clear.onclick=()=>{entries=[];save();render()};
 // Resize actual favicon bytes into a tiny local thumbnail; no third-party
 // favicon service and no SVG or HTML stored in the history.
 async function thumbnail(bytes,mime){
  if(!bytes||bytes.byteLength>262144||!/^image\/(?:png|webp|jpeg|gif|x-icon|vnd.microsoft.icon)$/i.test(mime))return;
  const src=URL.createObjectURL(new Blob([bytes],{type:mime}));
  try{
   const image=new Image();image.src=src;await image.decode();
   const canvas=document.createElement('canvas');canvas.width=48;canvas.height=48;
   const ctx=canvas.getContext('2d');const size=Math.max(image.naturalWidth,image.naturalHeight);if(!size)return;
   const w=48*image.naturalWidth/size,h=48*image.naturalHeight/size;ctx.drawImage(image,(48-w)/2,(48-h)/2,w,h);
   const data=canvas.toDataURL('image/webp',.75);return data.length<=4096?data:undefined;
  }catch{}finally{URL.revokeObjectURL(src)}
 }
 return Object.freeze({show,hide,configure,remember,merge,entries:()=>entries.slice(),visible:()=>opened,address,thumbnail});
}
export function buildHomeScript(){
 return 'globalThis.DOMBrowserHome=('+homeRuntime.toString()+')('+recentSites.toString()+');\n';
}
