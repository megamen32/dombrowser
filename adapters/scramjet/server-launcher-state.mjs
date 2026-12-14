import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {open,readFile,realpath,lstat,rename,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';

const self=fileURLToPath(import.meta.url),limit=8*1024*1024;
const unavailable=()=>Object.assign(Error('Private launcher state is unavailable'),{status:503,code:'launcher_unavailable'});
async function directory(path){
 if(typeof path!=='string'||!path||resolve(path)!==path||await realpath(path)!==path)throw unavailable();
 const info=await lstat(path);
 if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw unavailable();
 return path;
}
async function lockFile(path){
 const handle=await open(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
 try{const info=await handle.stat();if(!info.isFile()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw unavailable();}
 finally{await handle.close();}
}

// Each flock child exists only for a bounded file transaction. Idle frontend
// processes retain no helper child, preserving the existing deployment drain.
export function createLauncherState({directory:root,authority}){
 if(typeof authority!=='string'||!/^[a-f0-9]{64}$/.test(authority))throw unavailable();
 let closed=false;
 const pending=new Set();
 async function transaction(input){
  if(closed)throw unavailable();
  const dir=await directory(root),lock=join(dir,'launcher-state.lock');
  await lockFile(lock);
  if(closed)throw unavailable();
  const operation=new Promise((resolvePromise,reject)=>{
   const child=spawn('/usr/bin/flock',['--exclusive','--wait','3',lock,process.execPath,self,'--launcher-state-worker',dir],
    {stdio:['pipe','pipe','pipe'],detached:true});
   let output='',settled=false;
   const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(unavailable()):resolvePromise(value);};
   const timer=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{};finish(unavailable());},6000);
   child.stdout.on('data',part=>{output+=part;if(output.length>65536){try{process.kill(-child.pid,'SIGKILL');}catch{};finish(unavailable());}});
   child.stderr.resume();child.once('error',finish);
   child.once('close',code=>{
    if(code!==0)return finish(unavailable());
    try{const value=JSON.parse(output);if(value.ok!==true)return finish(unavailable());finish(null,value.value);}
    catch{finish(unavailable());}
   });
   child.stdin.on('error',()=>{});
   child.stdin.end(JSON.stringify({authority,...input}));
  });
  pending.add(operation);
  try{return await operation;}finally{pending.delete(operation);}
 }
 return Object.freeze({
  read:id=>transaction({action:'read',id}),
  create:record=>transaction({action:'create',id:record.id,record}),
  compareAndSwap:(id,revision,record)=>transaction({action:'cas',id,revision,record}),
  async close(){closed=true;await Promise.allSettled([...pending]);}
 });
}

async function worker(root){
 const dir=await directory(root),path=join(dir,'launcher-state.json');
 let raw='';for await(const chunk of process.stdin){raw+=chunk;if(raw.length>65536)throw unavailable();}
 const command=JSON.parse(raw);
 if(!/^[a-f0-9]{64}$/.test(command.authority||'')||!/^[a-f0-9]{32}$/.test(command.id||''))throw unavailable();
 let state;
 try{
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const info=await handle.stat();if(!info.isFile()||info.uid!==process.getuid()||(info.mode&0o077)!==0||info.size>limit)throw unavailable();state=JSON.parse(await handle.readFile('utf8'));}
  finally{await handle.close();}
 }catch(error){if(error.code!=='ENOENT'||command.action!=='create')throw error;state={version:1,authority:command.authority,grants:{}};}
 if(state?.version!==1||state.authority!==command.authority||!state.grants||typeof state.grants!=='object'||Array.isArray(state.grants))throw unavailable();
 const current=Object.hasOwn(state.grants,command.id)?state.grants[command.id]:null;
 if(command.action==='read')return current;
 if(command.action==='create'&&current)return {conflict:true,current};
 if(command.action==='cas'&&(!current||current.revision!==command.revision))return {conflict:true,current};
 if(!['create','cas'].includes(command.action)||command.record?.id!==command.id||!Number.isSafeInteger(command.record.revision)
  ||command.record.revision!==(current?current.revision+1:0)||!Number.isSafeInteger(command.record.expires)
  ||JSON.stringify(command.record).length>32768)throw unavailable();
 if(!current&&Object.keys(state.grants).length>=256)throw unavailable();
 state.grants[command.id]=command.record;
 const encoded=JSON.stringify(state)+'\n';if(Buffer.byteLength(encoded)>limit)throw unavailable();
 const temporary=join(dir,'launcher-state.'+process.pid+'.'+randomBytes(8).toString('hex')+'.tmp');
 let handle;
 try{
  handle=await open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
  await handle.writeFile(encoded);await handle.sync();await handle.close();handle=null;
  await rename(temporary,path);
  const parent=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{await parent.sync();}finally{await parent.close();}
 }finally{await handle?.close().catch(()=>{});await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
 return {conflict:false,current:command.record};
}

if(process.argv[1]===self&&process.argv[2]==='--launcher-state-worker'){
 try{process.stdout.write(JSON.stringify({ok:true,value:await worker(process.argv[3])}));}
 catch{process.stdout.write(JSON.stringify({ok:false,code:'launcher_unavailable'}));process.exitCode=1;}
}
