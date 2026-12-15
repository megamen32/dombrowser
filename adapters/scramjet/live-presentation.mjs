export function presentationRoute(mode,connected){
 return mode==='scramjet'?'source':connected?'mirror':'transfer';
}

// Keep the original WebRTC peer on the device. Send only visible layout,
// never page scripts, form values, URLs or browser storage.
function paintList(doc){
 const nodes=[],range=doc.createRange(),win=doc.defaultView;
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
   const border=s.borderTopStyle==='solid'?parseFloat(s.borderTopWidth):0;
   if(s.backgroundColor!=='rgba(0, 0, 0, 0)'||border)add(r,{bg:s.backgroundColor,border,stroke:s.borderTopColor,radius:parseFloat(s.borderTopLeftRadius)||0});
   if(el.ariaLabel&&!el.innerText?.trim()&&el.matches('button,[role=button]'))add(r,{color:s.color,size:11,weight:500},el.ariaLabel.slice(0,80));
  }
  for(const child of el.childNodes){
   if(child.nodeType===1)walk(child);
   else if(child.nodeType===3&&child.textContent.trim()){
    range.selectNodeContents(child);const box=range.getBoundingClientRect();
    if(visible(box))add(box,{color:s.color,size:parseFloat(s.fontSize),weight:parseInt(s.fontWeight)||400},child.textContent.trim().slice(0,2048));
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
 const ctl=new AbortController();let timer,previous='',started=false;
 const stop=()=>{ctl.abort();clearTimeout(timer);layer.remove()};
 layer.onclick=e=>{
  if(previous!==JSON.stringify(paintList(doc)))return;
  const r=layer.getBoundingClientRect(),el=doc.elementFromPoint(e.clientX-r.left,e.clientY-r.top)?.closest('button,a,[role=button]');
  if(el&&!el.matches(':disabled,[aria-disabled=true]'))el.click();
 };
 layer.onwheel=e=>{
  const r=layer.getBoundingClientRect();let el=doc.elementFromPoint(e.clientX-r.left,e.clientY-r.top);
  while(el&&el.scrollHeight<=el.clientHeight)el=el.parentElement;
  (el||doc.scrollingElement)?.scrollBy(e.deltaX,e.deltaY);
 };
 async function update(){
  if(source.contentDocument!==doc||source.hidden||!source.isConnected){failed();return}
  try{
   const width=source.clientWidth,height=source.clientHeight;
   const nodes=paintList(doc),raw=JSON.stringify(nodes);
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
   if(!ctl.signal.aborted)timer=setTimeout(update,240);
  }catch{if(!ctl.signal.aborted)failed()}
 }
 void update();return stop;
}
