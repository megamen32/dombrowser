const fail=(status,code,message)=>Object.assign(Error(message),{status,code});
const json=(res,status,value,headers={})=>{res.writeHead(status,{'Cache-Control':'no-store','Content-Type':'application/json; charset=utf-8','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',...headers});res.end(JSON.stringify(value));};

export function configuredPublicLaunch(raw=process.env.DOMBROWSER_PUBLIC_LAUNCH){
 if(raw===undefined)return false;
 if(typeof raw==='string'&&/^(true|false|1|0)$/i.test(raw.trim()))return /^(true|1)$/i.test(raw.trim());
 throw Error('DOMBROWSER_PUBLIC_LAUNCH must be true, false, 1 or 0');
}

// Only this opt-in entry is public. Native allocation still uses the existing
// signed grant, durable prepared operation and native capacity admission.
// A signed-in owner is answered before that opt-in: their window is their own session.
export function createPublicLauncher({origin,enabled=false,launcher,local,owner=null,now=()=>Date.now()}){
 if(new URL(origin).origin!==origin||typeof enabled!=='boolean'||owner!==null&&typeof owner!=='function')throw Error('Invalid public launcher configuration');
 let window=now(),issued=0;
 return Object.freeze({enabled,async handle(req,res){
  try{
   if(req.method!=='POST')return json(res,405,{error:'POST required',code:'method_not_allowed'},{Allow:'POST'});
   if(req.headers.origin!==origin||(req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin'))
    throw fail(403,'launcher_origin_mismatch','Browser startup requires the canonical same origin');
   let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>16384)throw fail(400,'invalid_launch_request','Invalid launcher bootstrap request');}
   let input;try{input=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_launch_request','Invalid launcher bootstrap request');}
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>key!=='url'))throw fail(400,'invalid_launch_request','Invalid launcher bootstrap request');
   // The window's first page; each entry validates it against its own policy.
   const address=typeof input.url==='string'?input.url:'';
   if(!launcher&&!local&&!owner)throw fail(503,'launcher_unavailable','Server startup is temporarily unavailable');
   const current=now();if(current-window>=60_000){window=current;issued=0;}
   if(issued>=30)return json(res,429,{error:'Browser startup is busy; retry shortly',code:'public_launch_rate_limited'},{'Retry-After':'60'});
   issued++;
   // The signed-in owner's window is their own session; everyone else needs the opt-in.
   const ownerURL=owner?await owner(req,address):null;
   if(ownerURL?.owner_unavailable===true){if(local){const minted=await local(address);return json(res,200,{client_token:new URL(minted.url).hash.slice(1),expires_in:minted.expires_in});}throw fail(503,'launcher_unavailable','Server startup is temporarily unavailable');}
   if(ownerURL)return json(res,200,{owner_url:ownerURL});
   if(!enabled)throw fail(403,'public_launch_disabled','Public browser startup is disabled');
   if(local){
    const minted=await local(address);
    return json(res,200,{client_token:new URL(minted.url).hash.slice(1),expires_in:minted.expires_in});
   }
   const minted=await launcher.mint(),url=new URL(minted.url),token=url.hash.slice('#launcher='.length);
   if(url.origin!==origin||!url.hash.startsWith('#launcher=')||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]{43}$/.test(token)
    ||!Number.isSafeInteger(minted.expires_in)||minted.expires_in<=0)throw fail(503,'launcher_unavailable','Server startup is temporarily unavailable');
   return json(res,200,{launcher_token:token,expires_in:minted.expires_in,...launcher.bootstrap()});
  }catch(error){
   const safe=[400,403].includes(error.status)&&['invalid_launch_request','public_launch_disabled','launcher_origin_mismatch'].includes(error.code);
   return json(res,safe?error.status:503,{error:safe?error.message:'Server startup is temporarily unavailable',code:safe?error.code:'launcher_unavailable'});
  }
 }});
}
