// Presentation only: the existing mode buttons remain the executors.
// Both viewers use this picker and derive state from acknowledged modes.
(()=>{
 const nav=document.querySelector('#nav'),items=[...nav.querySelectorAll('button[data-mode]')];
 if(items.length!==3||!document.body.hasAttribute('data-three-modes'))return;
 const labels={scramjet:['Scramjet','Локальный браузер'],dom:['DOM','Серверный браузер'],pixels:['Экран','Изображение с сервера']};
 const picker=document.createElement('div');picker.id='mode-picker';
 const toggle=document.createElement('button');toggle.type='button';toggle.id='mode-toggle';
 toggle.setAttribute('aria-haspopup','menu');toggle.setAttribute('aria-controls','mode-menu');toggle.setAttribute('aria-expanded','false');
 const menu=document.createElement('div');menu.id='mode-menu';menu.hidden=true;menu.setAttribute('role','menu');menu.setAttribute('aria-label','Режим браузера');
 const heading=document.createElement('div');heading.className='mode-heading';heading.textContent='Режим браузера';menu.append(heading);
 nav.insertBefore(picker,items[0]);picker.append(toggle,menu);
 for(const item of items){
  const [name,description]=labels[item.dataset.mode];
  item.setAttribute('role','menuitemradio');item.setAttribute('aria-label',name);item.tabIndex=-1;
  const text=document.createElement('span');text.className='mode-label';
  const title=document.createElement('span');title.textContent=name;
  const subtitle=document.createElement('small');subtitle.textContent=description;
  const check=document.createElement('span');check.className='mode-check';check.setAttribute('aria-hidden','true');check.textContent='✓';
  text.append(title,subtitle);item.append(text,check);menu.append(item);
 }
 let iconMode;
 function close(focus=false){menu.hidden=true;toggle.setAttribute('aria-expanded','false');if(focus&&!toggle.disabled)toggle.focus()}
 const available=()=>items.filter(item=>!item.disabled);
 function open(last=false){
  if(toggle.disabled)return;
  menu.hidden=false;toggle.setAttribute('aria-expanded','true');
  const options=available();(last?options.at(-1):options.find(i=>i.getAttribute('aria-pressed')==='true')||options[0])?.focus();
 }
 function sync(){
  const current=items.find(item=>item.getAttribute('aria-pressed')==='true');
  const busy=items.find(item=>item.getAttribute('aria-busy')==='true');
  const selected=current||items[0],mode=selected.dataset.mode;
  if(iconMode!==mode){iconMode=mode;toggle.replaceChildren(selected.querySelector('svg').cloneNode(true));}
  toggle.dataset.mode=mode;
  toggle.classList.toggle('mode-active',!!current);
  toggle.setAttribute('aria-label','Режим браузера: '+labels[mode][0]);
  toggle.title='Режим браузера: '+labels[mode][0];
  toggle.setAttribute('aria-busy',String(!!busy));
  toggle.disabled=!!busy||!available().length;
  if(toggle.disabled)close();
  for(const item of items){
   item.setAttribute('aria-checked',String(item===current));
   const subtitle=item.querySelector('small');
   subtitle.textContent=item.disabled&&!busy&&item!==current?'Сейчас недоступен':labels[item.dataset.mode][1];
  }
 }
 toggle.addEventListener('click',()=>{if(menu.hidden)open();else close(true)});
 toggle.addEventListener('keydown',e=>{if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();open(e.key==='ArrowUp')}});
 menu.addEventListener('click',e=>{if(e.target.closest('button')&&!e.target.closest('button').disabled)close(true)},true);
 menu.addEventListener('keydown',e=>{
  if(e.key==='Escape'){e.preventDefault();close(true);return}
  if(e.key==='Tab'){close();return}
  if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
  const options=available();if(!options.length)return;
  e.preventDefault();const i=options.indexOf(document.activeElement);
  const next=e.key==='Home'?0:e.key==='End'?options.length-1:(i+(e.key==='ArrowUp'?-1:1)+options.length)%options.length;
  options[next].focus();
 });
 document.addEventListener('pointerdown',e=>{if(!menu.hidden&&!picker.contains(e.target))close()},true);
 window.addEventListener('blur',()=>close());
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!menu.hidden){e.preventDefault();close(true)}});
 const observer=new MutationObserver(sync);
 for(const item of items)observer.observe(item,{attributes:true,attributeFilter:['aria-pressed','aria-busy','disabled','title']});
 sync();
})();
