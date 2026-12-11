importScripts('/controller/controller.sw.js');
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
const revivals=new Map();
async function reviveController(prefix){
 // A terminated worker loses only its in-memory routes. Ask the original
 // page for that exact controller to reconnect, preserving its frames/jar.
 // Do not repeatedly reset unrelated live MessagePorts.
 if(!revivals.has(prefix))revivals.set(prefix,(async()=>{
  for(const client of await self.clients.matchAll({type:'window',includeUncontrolled:true}))
   client.postMessage({dombrowserControllerRevive:{prefix}});
 })());
 return revivals.get(prefix);
}
async function routeAfterRevival(event,prefix){
 if(!$scramjetController.shouldRoute(event)){
  await reviveController(prefix);
  const deadline=Date.now()+5000;
  while(!$scramjetController.shouldRoute(event)&&Date.now()<deadline)
   await new Promise(resolve=>setTimeout(resolve,25));
 }
 if($scramjetController.shouldRoute(event))return $scramjetController.route(event);
 return new Response('Не удалось восстановить соединение с браузером. Перезагрузи вкладку и повтори переход.',{
  status:503,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}
 });
}
self.addEventListener('fetch',event=>{
 if($scramjetController.shouldRoute(event))event.respondWith($scramjetController.route(event));
 else{
  const path=new URL(event.request.url).pathname;
  if(path.startsWith('/~/sj/'))event.respondWith(routeAfterRevival(event,path.match(/^\/~\/sj\/[^/]+\//)?.[0]||path));
 }
});
