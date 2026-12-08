// Use only the private Unix mint socket; never expose mint over public HTTP.
import http from 'node:http';
const socketPath=process.env.DOM_POOL_SOCKET||'/run/dombrowser-pool/control.sock';
const data=JSON.stringify(process.argv[2]?{url:process.argv[2]}:{});
const req=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}},res=>{
 const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{process.stdout.write(Buffer.concat(chunks).toString()+'\n');if(res.statusCode!==200)process.exitCode=1;});
});
req.setTimeout(30000,()=>req.destroy(Error('Mint timed out')));req.on('error',e=>{console.error(e.message);process.exitCode=1;});req.end(data);
