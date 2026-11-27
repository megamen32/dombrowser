import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {open,act,snapshot,shutdown} from './browser.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function listen(host,handler){
 const server=http.createServer(handler);
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,host,resolve);});
 return {server,origin:'http://'+host+':'+server.address().port};
}
test('native AX actions reach same-origin and out-of-process frames',async()=>{
 const framePage=name=>'<html><body><label>Frame input '+name+' <input id="f"></label><button id="submit">Frame submit '+name+'</button><output role="status">'+name+' waiting</output><script>document.querySelector("#submit").onclick=()=>document.querySelector("output").textContent="'+name+' result: "+document.querySelector("#f").value</script></body></html>';
 const foreign=await listen('127.0.0.2',(req,res)=>{res.writeHead(200,{'Content-Type':'text/html'}).end(framePage('foreign'));});
 const parent=await listen('127.0.0.1',(req,res)=>{
  res.writeHead(200,{'Content-Type':'text/html'});
  res.end(req.url==='/frame'?framePage('local'):'<html><body><h1>Frame host</h1><iframe style="width:360px;height:180px;border:3px solid;margin:10px" src="/frame"></iframe><iframe style="width:360px;height:180px;border:4px solid;margin:10px" src="'+foreign.origin+'/frame"></iframe></body></html>');
 });
 const dir=await mkdtemp(join(tmpdir(),'dom-browser-frame-')),prev=process.env.DOM_MIRROR_SITES;
 try{
  const path=join(dir,'sites.json');await writeFile(path,JSON.stringify({frames:{start:parent.origin+'/',origins:[parent.origin,foreign.origin]}}));process.env.DOM_MIRROR_SITES=path;
  const owner='frame-owner';
  let s=await open(owner,{service:'frames'});
  for(let i=0;i<30&&(s.frames.length<3||!['local','foreign'].every(name=>s.nodes.some(n=>n.role==='textbox'&&n.name==='Frame input '+name&&n.ref)));i++){await delay(100);s=(await snapshot(owner,{session_id:s.session_id})).structured;}
  assert.equal(s.frames.length,3,JSON.stringify(s.frames));
  for(const name of ['local','foreign']){
   const n=s.nodes.find(n=>n.role==='textbox'&&n.name==='Frame input '+name);
   assert.ok(n?.ref&&n.frame_id,JSON.stringify(s.nodes));
   const paged=(await snapshot(owner,{session_id:s.session_id,frame_id:n.frame_id,limit:2})).structured;
   assert.equal(paged.frames.length,3);assert.ok(paged.total>=2);assert.ok(paged.nodes.every(x=>x.frame_id===n.frame_id));
   const a=await act(owner,{session_id:s.session_id,action:'fill',target:n.ref,value:'native-'+name});
   const b=a.nodes.find(x=>x.role==='button'&&x.name==='Frame submit '+name);
   assert.ok(b?.ref);s=await act(owner,{session_id:s.session_id,action:'click',target:b.ref});
   assert.ok(s.nodes.some(x=>x.name===name+' result: native-'+name),JSON.stringify(s.nodes));
  }
  console.log('PASS native same-origin frame and separate cross-origin CDP target');
 }finally{
  await shutdown();
  if(prev===undefined)delete process.env.DOM_MIRROR_SITES;else process.env.DOM_MIRROR_SITES=prev;
  for(const {server} of [foreign,parent]){server.closeAllConnections();await new Promise(r=>server.close(r));}
  await rm(dir,{recursive:true,force:true});
 }
});
