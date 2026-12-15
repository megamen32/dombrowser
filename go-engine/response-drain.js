// Chromium may withhold loadingFinished until somebody consumes an ignored response.
(()=>{
 const devices=globalThis.navigator?.mediaDevices;
 if(devices?.getUserMedia&&globalThis.__domBrowserDevice){
  const capture=devices.getUserMedia;
  devices.getUserMedia=function(options){
   if(options?.audio)globalThis.__domBrowserDevice('microphone');
   return capture.apply(this,arguments);
  };
 }
 const original=globalThis.fetch;
 globalThis.fetch=function(input,init){
  const pending=original.apply(this,arguments);
  pending.then(async response=>{
   const method=init?.method??input?.method??'GET';
   const type=response.headers.get('content-type');
   const image=/^image\//i.test(type);
   if(!image&&(/^(GET|HEAD|OPTIONS)$/i.test(method)||!/^application\/json(?:;|$)/i.test(type)))return;
   const length=response.headers.get('content-length');
   if(Number(length)>65536 || !response.body)return;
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
