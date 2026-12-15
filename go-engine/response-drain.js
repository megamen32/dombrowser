// Chromium may withhold loadingFinished until somebody consumes an ignored write response.
(()=>{
 const original=globalThis.fetch;
 globalThis.fetch=function(input,init){
  const pending=original.apply(this,arguments);
  pending.then(async response=>{
   const method=init?.method??input?.method??'GET';
   if(/^(GET|HEAD|OPTIONS)$/i.test(method))return;
   const length=response.headers.get('content-length');
   if(Number(length)>65536 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type')) || !response.body)return;
   const reader=response.clone().body.getReader();
   let remaining=65536;
   while(remaining>0){
    const {done,value}=await reader.read();
    if(done)return;
    remaining-=value.byteLength;
   }
   return reader.cancel();
  }).catch(()=>{});
  return pending;
 };
})();
