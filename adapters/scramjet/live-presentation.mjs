export function presentationRoute(mode,connected){
 return mode==='scramjet'?'source':connected?'mirror':'transfer';
}

export function fitLine(width,height,measured,size){
 return Math.min(size,height/1.15,measured>0?size*width/measured:size);
}

// The original live iframe sits directly below both presentations. Cut out
// media locally so even protected images and video need no second download.
export function mediaMask(rects){
 const holes=rects.filter(r=>[r.left,r.top,r.width,r.height].every(Number.isFinite))
  .map(r=>`<rect x="${r.left}" y="${r.top}" width="${r.width}" height="${r.height}"/>`).join('');
 if(!holes)return 'none';
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><mask id="m"><rect width="100%" height="100%" fill="white"/>${holes}</mask><rect width="100%" height="100%" mask="url(#m)"/></svg>`;
 return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

// Keep the original WebRTC peer on the device. Send only visible layout,
// never page scripts, form values, URLs or browser storage.
const controlSelector='button,a,[role=button]';
function controlState(el,{left,top,width,height}){
 return {left,top,width,height,label:el.ariaLabel||el.title||el.innerText,href:el.getAttribute('href')};
}
export function sameControl(before,now){
 return !!before&&before.left===now.left&&before.top===now.top&&before.width===now.width&&before.height===now.height&&before.label===now.label&&before.href===now.href;
}
function paintList(doc,media,controls){
 const nodes=[],range=doc.createRange(),win=doc.defaultView;
 const ctx=document.createElement('canvas').getContext('2d');
 const visible=r=>r.width>0&&r.height>0&&r.right>0&&r.bottom>0&&r.left<win.innerWidth&&r.top<win.innerHeight;
 function add(r,style,text=''){
  if(nodes.length>=1500)throw Error('Layout too large');
  nodes.push({x:r.left,y:r.top,w:r.width,h:r.height,...style,text});
 }
 function walk(el){
  const s=win.getComputedStyle(el);
  if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0'||el.matches('script,style,noscript,template,textarea,input,[contenteditable=true]'))return;
  const r=el.getBoundingClientRect();
  if(visible(r)){
   if(el.matches(controlSelector))controls.set(el,controlState(el,r));
   if(el.matches('img,svg,video,canvas')||s.backgroundImage.includes('url('))media.push(r);
   const border=s.borderTopStyle==='solid'?parseFloat(s.borderTopWidth):0;
   if(s.backgroundColor!=='rgba(0, 0, 0, 0)'||border)add(r,{bg:s.backgroundColor,border,stroke:s.borderTopColor,radius:parseFloat(s.borderTopLeftRadius)||0});
   const label=el.ariaLabel||el.title;
   if(typeof label==='string'&&label.trim()&&!el.innerText?.trim()&&el.matches('button,[role=button]')&&!el.querySelector('svg,img')){
    const words=label.trim().slice(0,80).split(/\s+/);
    ctx.font='500 12px system-ui';
    const widths=words.map(word=>ctx.measureText(word).width);
    const size=fitLine(r.width-2,r.height/words.length,Math.max(...widths),12);
    const line=size*1.15;
    words.forEach((word,i)=>{
     const w=widths[i]*size/12+2;
     add({left:r.left+(r.width-w)/2,top:r.top+(r.height-words.length*line)/2+i*line,width:w,height:line+1},{color:s.color,size,weight:500},word);
    });
   }
  }
  for(const child of el.childNodes){
   if(child.nodeType===1)walk(child);
   else if(child.nodeType===3&&child.textContent.trim()){
    range.selectNodeContents(child);const box=range.getBoundingClientRect();
    if(visible(box)){
     const text=child.textContent.trim().slice(0,2048),weight=parseInt(s.fontWeight)||400;
     let size=parseFloat(s.fontSize);
     if(range.getClientRects().length===1){
      ctx.font=`${weight} ${size}px system-ui`;
      size=fitLine(box.width,box.height,ctx.measureText(text).width+1,size);
     }
     add(box,{color:s.color,size,weight},text);
    }
   }
  }
 }
 walk(doc.documentElement);return nodes;
}

export function startPresentation({source,root,mode,request,ready,failed}){
 const doc=source.contentDocument,layer=document.createElement('div');
 layer.dataset.liveView=mode;
 layer.style.cssText='position:absolute;inset:0;overflow:hidden;background:white;visibility:hidden';
 root.append(layer);
 const ctl=new AbortController();let timer,previous='',started=false,shown=new WeakMap();
 const stop=()=>{ctl.abort();clearTimeout(timer);layer.remove()};
 layer.onclick=e=>{
  if(source.contentDocument!==doc||source.hidden)return;
  const r=layer.getBoundingClientRect(),el=doc.elementFromPoint(e.clientX-r.left,e.clientY-r.top)?.closest(controlSelector);
  if(el&&!el.matches(':disabled,[aria-disabled=true]')&&sameControl(shown.get(el),controlState(el,el.getBoundingClientRect())))el.click();
 };
 layer.onwheel=e=>{
  const r=layer.getBoundingClientRect();let el=doc.elementFromPoint(e.clientX-r.left,e.clientY-r.top);
  while(el&&(el.scrollHeight<=el.clientHeight||!['auto','scroll'].includes(doc.defaultView.getComputedStyle(el).overflowY)))el=el.parentElement;
  (el||doc.scrollingElement)?.scrollBy(e.deltaX,e.deltaY);
 };
 async function update(){
  if(source.contentDocument!==doc||source.hidden||!source.isConnected){failed();return}
  try{
   const width=source.clientWidth,height=source.clientHeight;
   const media=[],controls=new WeakMap(),nodes=paintList(doc,media,controls),raw=JSON.stringify(nodes);
   if(raw!==previous){
    const result=await(await request('/live-view',{mode,width,height,nodes},ctl.signal)).json();
    if(ctl.signal.aborted)return;
    if(mode==='pixels'){
     const image=new Image();image.src='data:image/jpeg;base64,'+result.jpeg;await image.decode();layer.replaceChildren(image);
    }else{
     layer.replaceChildren(...result.nodes.map(({text,style})=>{const el=document.createElement('div');el.style.cssText=style;el.textContent=text;return el}));
    }
    layer.style.visibility='visible';previous=raw;
    if(!started){started=true;ready()}
   }
   shown=controls;layer.style.maskImage=mediaMask(media);
   if(!ctl.signal.aborted)timer=setTimeout(update,240);
  }catch{if(!ctl.signal.aborted)failed()}
 }
 void update();return stop;
}
