// Optional routing identity. Standalone IDs and bind addresses are unchanged.
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';

const routePattern='[a-z0-9][a-z0-9-]{0,62}';
export const routeId=process.env.DOM_MIRROR_ROUTE_ID||'';
if(routeId&&!new RegExp('^'+routePattern+'$').test(routeId))throw Error('Invalid DOM_MIRROR_ROUTE_ID');
const secretFile=process.env.DOM_POOL_SECRET_FILE;
const secret=secretFile?readFileSync(secretFile,'utf8').trim():'';
if(routeId&&secret.length<32)throw Error('Pool worker requires DOM_POOL_SECRET_FILE');
export const workerEnabled=Boolean(routeId);
export const bindAddress=process.env.DOM_MIRROR_BIND||'127.0.0.1';
if(bindAddress!=='127.0.0.1'&&!workerEnabled)throw Error('Non-loopback bind requires explicit pool worker identity');
export function capability(bytes){const random=randomBytes(bytes).toString('base64url');return routeId?routeId+'~'+random:random;}
export function capabilityPattern(length){return '(?:'+routePattern+'~)?[A-Za-z0-9_-]{'+length+'}';}
export function authorizedPool(req){
 const got=Buffer.from(req.headers.authorization||''),want=Buffer.from('Pool '+secret);
 return workerEnabled&&got.length===want.length&&timingSafeEqual(got,want);
}
export function poolStatus(req,res,path,status){
 if(!workerEnabled||path!=='/internal/pool/status')return false;
 res.setHeader('Cache-Control','no-store');
 if(!authorizedPool(req)){res.writeHead(401).end();return true;}
 if(req.method!=='GET'){res.writeHead(405).end();return true;}
 res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({version:1,routeId,...status()}));return true;
}
