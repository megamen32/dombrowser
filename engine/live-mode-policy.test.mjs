import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
function fixture(hello){
 const error={textContent:''},calls=[],redirects=[],notifications=[],buttons=['scramjet','dom','pixels'].map(mode=>({dataset:{mode},hidden:false,disabled:false}));
 const context={document:{body:{dataset:{allowedModes:'dom pixels'},hasAttribute:name=>name==='data-three-modes'},hidden:true,
  querySelector:selector=>selector==='#error'?error:null,querySelectorAll:()=>buttons,addEventListener(){}},location:{hash:'#test-token',pathname:'/',replace:url=>redirects.push(url)},
  history:{replaceState(){}},sessionStorage:{setItem(){},getItem(){return null;}},setTimeout,clearTimeout,AbortController,
  fetch:async(path,options)=>{calls.push({path,options});return{status:200,ok:true,json:async()=>hello};},addEventListener(){}};
 context.window=context;vm.createContext(context);
 for(const name of ['mode-policy-client.js','live-host.js'])vm.runInContext(readFileSync(new URL(name,import.meta.url),'utf8'),context);
 context.DOMBrowserTransport.subscribe(message=>notifications.push(message));
 return{context,calls,redirects,notifications,buttons,error};
}
test('server-only live transport refuses a Local redirect even when stale hello contains one',async()=>{
 const f=fixture({structuredContent:{session_id:'native-one',return_url:'https://local.invalid/#old',allowedModes:['dom','pixels']}});
 f.context.DOMBrowserTransport.start();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(f.redirects,[]);assert.ok(f.error.textContent.includes('отключ'));
 await assert.rejects(f.context.DOMBrowserTransport.returnClient(),/отключ/);
 assert.equal(f.calls.length,1);
});
test('native hello narrows the browser mode list without replacing its source session',async()=>{
 const f=fixture({structuredContent:{session_id:'native-one',mode:'control',allowedModes:['pixels']}});
 f.context.DOMBrowserTransport.start();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(Array.from(f.context.DOMBrowserModes.allowed()),['pixels']);
 assert.equal(f.buttons[1].hidden,true);
 assert.equal(f.notifications[0].params.structuredContent.session_id,'native-one');
});
