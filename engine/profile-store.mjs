// Persistent browser storage is opt-in. The authenticated owner and exact
// site scope, not a caller-supplied path, determine every on-disk filename.
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,lstatSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';

const MAX_BYTES=64*1024*1024;
export function validateProfile(name){
 if(name===undefined)return undefined;
 if(typeof name!=='string'||!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name))throw Error('Invalid browser profile name');
 return name;
}
function root(){
 const dir=process.env.DOM_MIRROR_PROFILE_DIR||(process.env.STATE_DIRECTORY&&join(process.env.STATE_DIRECTORY,'profiles'));
 if(!dir)throw Error('Persistent profiles are not configured on this browser host');
 mkdirSync(dir,{recursive:true,mode:0o700});
 const stat=lstatSync(dir);
 if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0)throw Error('Browser profile directory must be private');
 return dir;
}
export function profileKey(owner,name,scope=''){
 return createHash('sha256').update(JSON.stringify([owner,name,scope])).digest('hex');
}
function file(owner,name,scope){return join(root(),profileKey(owner,name,scope)+'.json');}
function load(path){
 let stat;
 try{stat=lstatSync(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}
 if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||stat.size>MAX_BYTES)throw Error('Invalid private browser profile file');
 let value;
 try{value=JSON.parse(readFileSync(path,'utf8'));}catch{throw Error('Browser profile is unreadable; refusing to overwrite it');}
 if(value?.version!==1)throw Error('Unsupported browser profile version');
 return value;
}
function store(path,value){
 const body=JSON.stringify({version:1,...value});
 if(Buffer.byteLength(body)>MAX_BYTES)throw Error('Browser profile exceeds storage limit');
 const tmp=path+'.'+randomBytes(8).toString('hex')+'.tmp';
 try{
  writeFileSync(tmp,body,{mode:0o600,flag:'wx'});
  renameSync(tmp,path);
 }finally{try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
export function loadProfile(owner,name,scope){
 const p=load(file(owner,name,'site:'+scope));
 if(!p)return null;
 if(p.scope!==scope||!Array.isArray(p.tabs)||!p.storageState||!Array.isArray(p.storageState.cookies)||!Array.isArray(p.storageState.origins))throw Error('Invalid browser profile data');
 return p;
}
export function saveProfile(owner,name,scope,value){
 store(file(owner,name,'site:'+scope),{...value,scope});
}
export function loadLast(owner,name){return load(file(owner,name,'last'));}
export function saveLast(owner,name,scope,url){store(file(owner,name,'last'),{scope,url});}
