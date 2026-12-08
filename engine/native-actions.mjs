// AX actions use Chromium backend node IDs, independent of the recorder.
const keys=new Set(['Enter','Escape','Tab','Shift+Tab','Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Backspace','Delete']);
async function invoke(cdp,objectId,fn,args=[]){
 const r=await cdp.send('Runtime.callFunctionOn',{objectId,functionDeclaration:fn.toString(),arguments:args.map(value=>({value})),returnByValue:true,awaitPromise:true});
 if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description?.split('\n')[0]||r.exceptionDetails.text||'Native element action failed');
 return r.result.value;
}
export async function nativeAction(session,backendNodeId,args,target={}){
 const page=session.page,cdp=target.cdp||session.cdp;
 const {object}=await cdp.send('DOM.resolveNode',{backendNodeId});
 const objectId=object?.objectId;
 if(!objectId)throw Error('Native element no longer exists');
 try{
  await invoke(cdp,objectId,function(edit){
   if(this.nodeType!==1||!this.isConnected)throw Error('Element no longer exists');
   if(this.matches(':disabled')||this.closest('[inert],[aria-disabled=true]'))throw Error('Element is disabled');
   if(edit&&this.readOnly)throw Error('Element is read only');
   if(!this.getClientRects().length||getComputedStyle(this).visibility==='hidden')throw Error('Element is not visible');
  },[args.action==='fill']);
  switch(args.action){
   case 'focus':await cdp.send('DOM.focus',{objectId});break;
   case 'press':
    if(!keys.has(args.key))throw Error('Unsupported key');
    await cdp.send('DOM.focus',{objectId});await page.keyboard.press(args.key);break;
   case 'click':{
    await cdp.send('DOM.scrollIntoViewIfNeeded',{objectId});
    const point=await invoke(cdp,objectId,function(){
     const r=this.getBoundingClientRect(),v=this.ownerDocument.defaultView;
     if(v!==v.top&&!arguments[0])throw Error('Frame-specific native action requires a frame reference');
     const left=Math.max(0,r.left),right=Math.min(v.innerWidth,r.right),top=Math.max(0,r.top),bottom=Math.min(v.innerHeight,r.bottom);
     if(right-left<1||bottom-top<1)throw Error('Element is outside viewport');
     const x=(left+right)/2,y=(top+bottom)/2;
     let hit=this.ownerDocument.elementFromPoint(x,y);
     while(hit?.shadowRoot?.elementFromPoint){const n=hit.shadowRoot.elementFromPoint(x,y);if(!n||n===hit)break;hit=n;}
     for(let n=hit;n;n=n.parentNode||n.host)if(n===this)return {x,y};
     throw Error('Element is covered by another element');
    },[Boolean(target.frameId)]);
    if(target.frameId){
      const {quads}=await cdp.send('DOM.getContentQuads',{objectId});
      const q=quads?.find(q=>Array.isArray(q)&&q.length===8);
      if(!q)throw Error('Frame element has no visible native quad');
      point.x=(q[0]+q[2]+q[4]+q[6])/4;point.y=(q[1]+q[3]+q[5]+q[7])/4;
      if(target.frame){
        const owner=await target.frame.frameElement();
        try{
          // Wait for the containing frame's composited position before trusted
          // input. A newly attached OOPIF can otherwise hit its parent element.
          await owner.waitForElementState('stable',{timeout:4000});
          const box=await owner.boundingBox();
          if(!box||!box.width||!box.height)throw Error('Frame is not visible');
          // CDP target-viewport quads use the same frame-position translation
          // as Playwright; do not apply its border and scale a second time.
          point.x+=box.x;
          point.y+=box.y;
        }finally{await owner.dispose();}
        // Confirm every containing iframe is visible and not covered in its
        // parent document before sending any trusted mouse input.
        for(let frame=target.frame;frame&&frame.parentFrame();frame=frame.parentFrame()){
          const e=await frame.frameElement();
          try{
            const box=await e.boundingBox();
            if(!box||point.x<box.x||point.y<box.y||point.x>=box.x+box.width||point.y>=box.y+box.height)throw Error('Frame point is outside its visible bounds');
            const visible=await e.evaluate((el,p)=>{
              const r=el.getBoundingClientRect(),x=r.left+p.x*r.width,y=r.top+p.y*r.height;
              let hit=el.ownerDocument.elementFromPoint(x,y);
              while(hit?.shadowRoot?.elementFromPoint){const n=hit.shadowRoot.elementFromPoint(x,y);if(!n||n===hit)break;hit=n;}
              return hit===el;
            },{x:(point.x-box.x)/box.width,y:(point.y-box.y)/box.height});
            if(!visible)throw Error('Frame is covered by another element');
          }finally{await e.dispose();}
        }
      }else{
        const hit=await cdp.send('DOM.getNodeForLocation',{x:Math.floor(point.x),y:Math.floor(point.y)});
        if(hit.frameId&&hit.frameId!==target.frameId)throw Error('Frame is covered by another element');
      }
    }
    const vp=page.viewportSize();
    if(!Number.isFinite(point.x)||!Number.isFinite(point.y)||point.x<0||point.y<0||point.x>=vp.width||point.y>=vp.height)throw Error('Element point is outside the browser viewport');
    await page.mouse.click(point.x,point.y);break;
   }
   case 'fill':{
    if(typeof args.value!=='string'||args.value.length>4096)throw Error('Invalid text');
    const kind=await invoke(cdp,objectId,function(value){
     this.focus();
     if(this.isContentEditable){
      const r=this.ownerDocument.createRange();r.selectNodeContents(this);
      const selection=this.ownerDocument.getSelection();selection.removeAllRanges();selection.addRange(r);return 'text';
     }
     if(!['INPUT','TEXTAREA'].includes(this.tagName))throw Error('Element is not editable');
     if(this.tagName==='INPUT'&&['checkbox','radio','file','button','submit','reset','hidden','image','range','color'].includes(this.type))throw Error('Unsupported input type');
     if(this.tagName==='INPUT'&&['date','datetime-local','month','time','week','number'].includes(this.type)){
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(this,value);
      if(value!==''&&this.value==='')throw Error('Value is invalid for this input type');
      this.dispatchEvent(new Event('input',{bubbles:true,composed:true}));this.dispatchEvent(new Event('change',{bubbles:true}));return 'done';
     }
     this.select();return 'text';
    },[args.value]);
    if(kind==='text'){if(args.value)await page.keyboard.insertText(args.value);else await page.keyboard.press('Backspace');}
    break;
   }
   case 'select':
    if(typeof args.value!=='string')throw Error('Invalid option');
    await invoke(cdp,objectId,function(value){
     if(this.tagName!=='SELECT')throw Error('Element is not a native select');
     const option=[...this.options].find(o=>o.value===value&&!o.disabled&&!o.parentElement?.disabled);
     if(!option)throw Error('Option is not available');
     this.focus();Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(this,value);
     this.dispatchEvent(new Event('input',{bubbles:true,composed:true}));this.dispatchEvent(new Event('change',{bubbles:true}));
    },[args.value]);break;
   default:throw Error('Unsupported native action');
  }
 }finally{await cdp.send('Runtime.releaseObject',{objectId}).catch(()=>{});}
}
