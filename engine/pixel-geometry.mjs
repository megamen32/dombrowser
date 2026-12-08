// Shared browser-side geometry. Coordinates are CSS pixels.
export const pixelGeometry=({whole,resourceMode,frameMode,semanticIds,nativeMedia,fallbackIds=[]})=>{
    const nativeSources=new Map(nativeMedia);
    // Same-origin descendants share their nearest recorder's ID namespace.
    const mirror=(()=>{let w=globalThis;while(!w.__mirrorDocumentId&&w!==w.parent){try{void w.parent.document;w=w.parent}catch{break}}return w.rrweb?.record?.mirror})();
    const W=innerWidth,H=innerHeight;
    const bounds=el=>{
      const r=el.getBoundingClientRect();
      const x=Math.max(0,Math.floor(r.left)),y=Math.max(0,Math.floor(r.top));
      const width=Math.min(W,Math.ceil(r.right))-x,height=Math.min(H,Math.ceil(r.bottom))-y;
      const style=getComputedStyle(el);
      if(width<2||height<2||style.visibility==='hidden'||Number(style.opacity)===0||style.display==='none')return null;
      // Ignore transparent/offscreen/covered embeds. The old count-only
      // fallback converted complex news sites to a full screenshot.
      const nodeId=mirror?.getId(el);
      if(el.tagName==='VIDEO'&&nativeSources.has(nodeId)&&nativeSources.get(nodeId)===el.currentSrc&&!el.srcObject)return null;
      if(frameMode&&el.tagName==='IFRAME'&&!fallbackIds.includes(nodeId)){
        if(semanticIds.includes(nodeId))return null;
        try{if(el.contentDocument&&mirror?.getId(el.contentDocument)>0)return null}catch{}
      }
      if(!resourceMode)return {x,y,width,height,nodeId};
      if(!Number.isInteger(nodeId)||nodeId<=0)return null;
      const visible=[[x+width/2,y+height/2],[x+1,y+1],[x+width-1,y+height-1]].some(([cx,cy])=>{
        const top=document.elementFromPoint(cx,cy);return top===el||el.contains(top);
      });
      // Canvas is a replaced element in the live document, but a
      // script-disabled replay iframe can render it as a block with auto
      // width. Send its actual CSS dimensions, independent of clipping.
      const canvasLayout=el.tagName==='CANVAS'?{layoutWidth:parseFloat(style.width),layoutHeight:parseFloat(style.height)}:{};
      return visible?{x,y,width,height,nodeId,...canvasLayout}:null;
    };
    let regions=whole?[{x:0,y:0,width:W,height:H}]:[...document.querySelectorAll('canvas,video,iframe,object,embed')].map(bounds).filter(Boolean);
    if(resourceMode)regions=regions.sort((a,b)=>b.width*b.height-a.width*a.height).slice(0,8);
    else if(regions.length>8)regions=[{x:0,y:0,width:W,height:H}];
    return {regions,W,H,scrollX,scrollY};
  };
