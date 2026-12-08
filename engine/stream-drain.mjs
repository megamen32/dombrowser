// Wait for a single backpressure cycle. Remove losing listeners on every exit.
export function waitForDrain(stream,signal){
  if(signal?.aborted||stream.destroyed||stream.writableEnded||!stream.writableNeedDrain)return Promise.resolve();
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{
      stream.off('drain',done);stream.off('close',done);stream.off('error',failed);
      signal?.removeEventListener('abort',done);
    };
    const done=()=>{cleanup();resolve();};
    const failed=err=>{cleanup();reject(err);};
    stream.once('drain',done);stream.once('close',done);stream.once('error',failed);
    signal?.addEventListener('abort',done,{once:true});
    if(signal?.aborted||stream.destroyed||stream.writableEnded||!stream.writableNeedDrain)done();
  });
}
