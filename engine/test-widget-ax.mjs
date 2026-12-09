import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

// Node filters query only in text content, whereas Go also filters nodes.
// Explicit pagination works with both structured AX response shapes.
export async function waitForAXText(initial, expectedText, readSnapshot, {timeoutMs=10000,pollMs=100}={}) {
  const hasText=page=>{
    assert.ok(Array.isArray(page?.nodes),'AX snapshot must include the original nodes array');
    return page.nodes.some(node=>typeof node?.name==='string'&&node.name.includes(expectedText));
  };
  if(hasText(initial))return initial;
  const controller=new AbortController(),signal=controller.signal;
  const timeoutError=new Error('Public page must expose WIDGET_PUBLIC_TEXT before timeout');
  const timer=setTimeout(()=>controller.abort(timeoutError),timeoutMs);
  try{
    while(!signal.aborted){
      // Start over after each complete scan: hydration can add text to a page
      // already visited during the previous scan.
      for(let offset=0;;offset+=200){
        const result=await readSnapshot({view:'ax',offset,limit:200},signal);
        signal.throwIfAborted();
        assert.ok(!result?.isError,'browser_snapshot failed while waiting for WIDGET_PUBLIC_TEXT');
        const page=result?.structuredContent;
        if(hasText(page))return page;
        assert.ok(Number.isInteger(page.total)&&page.total>=0,'AX snapshot must include the total node count');
        // Node may omit empty StaticText entries from nodes after pagination.
        // Advance by the requested page size, even if nodes is empty.
        if(offset+200>=page.total)break;
      }
      await delay(pollMs,undefined,{signal});
    }
    throw timeoutError;
  }catch(error){
    if(signal.aborted)throw timeoutError;
    throw error;
  }finally{
    clearTimeout(timer);
  }
}
