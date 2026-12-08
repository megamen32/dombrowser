// Events are immutable within a generation and identified by the cursor
// and batch length. Compare image strings directly instead of serializing
// the complete rrweb graph and JPEG data again for each subscription.
export function mirrorIdentity(frame){
  const {events,pixels,...rest}=frame;
  const regions=pixels?.regions||[];
  const metadata=JSON.stringify({...rest,eventCount:events?.length||0,pixels:pixels?{...pixels,regions:regions.map(({jpeg,...r})=>r)}:pixels});
  return {metadata,jpegs:regions.map(r=>r.jpeg)};
}
export function sameMirror(a,b){
  return Boolean(a&&b&&a.metadata===b.metadata&&a.jpegs.length===b.jpegs.length&&a.jpegs.every((v,i)=>v===b.jpegs[i]));
}
