// AX trees are queried in each real Chromium document/target. No rrweb
// IDs are involved. A frame target is scoped to the current native epoch.
function flatten(tree){return [tree.frame,...(tree.childFrames||[]).flatMap(flatten)];}
export function disposeFrameTarget(tab,frame){
 const value=tab.frameTargets?.get(frame);tab.frameTargets?.delete(frame);
 if(value)void value.then(c=>c?.detach().catch(()=>{})).catch(()=>{});
}
function targetFor(session,frame){
 const tab=session.activeTab;tab.frameTargets??=new Map();
 if(!tab.frameTargets.has(frame)){
  const promise=session.context.newCDPSession(frame).then(async c=>{
   await c.send('Accessibility.enable');return c;
  }).catch(()=>null);
  tab.frameTargets.set(frame,promise);
 }
 return tab.frameTargets.get(frame);
}
export async function collectAX(session){
 const page=session.page,root=session.cdp;
 const children=page.frames().filter(f=>f!==page.mainFrame()).slice(0,15);
 const extra=await Promise.all(children.map(async frame=>({frame,cdp:await targetFor(session,frame)})));
 const targets=[{cdp:root,frame:null},...extra.filter(t=>t.cdp)];
 const seen=new Set(),docs=[];
 for(const target of targets){
  let frames;
  try{frames=flatten((await target.cdp.send('Page.getFrameTree')).frameTree);}catch{continue;}
  for(const frame of frames){
   if(seen.has(frame.id)||docs.length>=16)continue;
   seen.add(frame.id);
   try{
    const tree=await target.cdp.send('Accessibility.getFullAXTree',{frameId:frame.id});
    docs.push({...target,frameId:frame.id,url:frame.url,root:target.cdp===root&&frame===frames[0],nodes:tree.nodes});
   }catch{}
  }
 }
 if(!docs.length){const tree=await root.send('Accessibility.getFullAXTree');docs.push({cdp:root,frame:null,frameId:'main',url:page.url(),root:true,nodes:tree.nodes});}
 return docs;
}
