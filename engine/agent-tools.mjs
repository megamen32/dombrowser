// Agent-facing MCP tools: small, consistent schemas and compact text output.
// Pure functions (schemas, AX -> lines, diff, target choice, formatting) come
// first; the effects at the bottom take a session from browser.mjs.
import {act,withSession,sessionTabs} from './browser.mjs';
import {collectAX} from './ax-frames.mjs';
import {nativeAction} from './native-actions.mjs';

// ---------- schemas ----------
const str=(description,extra={})=>({type:'string',...(description?{description}:{}),...extra});
const int=(description,min,max)=>({type:'integer',minimum:min,...(max?{maximum:max}:{}),description});
const fields=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const sid=str('Session from browser_open.');
// Every element-taking tool locates the element the same way.
const locator={
  ref:str('Element ref from browser_snapshot, e.g. e123 or e45@1.'),
  find:str('Instead of ref: text of the element\'s accessible name (case-insensitive substring; exact match wins).'),
  role:str('With find: restrict to a role such as button, link, textbox.'),
};
const observe={type:'string',enum:['diff','snapshot','none'],description:'What to return after acting: diff (default, changed lines only), snapshot (first page) or none.'};

export const agentSpecs=[
  {name:'browser_click',description:'Click an element (by ref or find) or viewport point x,y. Returns what changed on the page.',
    inputSchema:fields({session_id:sid,...locator,x:{type:'number'},y:{type:'number'},button:{type:'string',enum:['left','right','middle']},double:{type:'boolean'},observe},['session_id'])},
  {name:'browser_type',description:'Type text. With ref/find the field is focused and cleared first (clear:false appends); for a <select> the option is chosen by value or label. Without a target, types into the focused element. submit:true presses Enter afterwards.',
    inputSchema:fields({session_id:sid,...locator,text:str(undefined,{maxLength:4096}),clear:{type:'boolean'},submit:{type:'boolean'},observe},['session_id','text'])},
  {name:'browser_key',description:'Press a key or chord (Enter, Escape, Tab, ArrowDown, PageDown, Control+a, Meta+Enter...). With ref/find the element is focused first.',
    inputSchema:fields({session_id:sid,...locator,key:str('Playwright key name, chords with +.'),repeat:int('Times to press, default 1.',1,50),observe},['session_id','key'])},
  {name:'browser_scroll',description:'Scroll the page or the scrollable area under ref/find. Without direction, a ref/find target is scrolled into view.',
    inputSchema:fields({session_id:sid,...locator,direction:{type:'string',enum:['down','up','left','right','top','bottom']},pages:{type:'number',minimum:0.1,maximum:20,description:'Viewport heights, default 0.8.'},observe},['session_id'])},
  {name:'browser_navigate',description:'Go to url, or back/forward/reload.',
    inputSchema:fields({session_id:sid,url:str(),go:{type:'string',enum:['back','forward','reload']},observe},['session_id'])},
  {name:'browser_read',description:'Read visible page text (or the text of one element), paginated. Cheaper than a snapshot for reading content.',
    inputSchema:fields({session_id:sid,...locator,offset:int('Character offset.',0),max_chars:int('Default 4000.',200,20000)},['session_id'])},
  {name:'browser_screenshot',description:'JPEG of the viewport, the full page, or one element. Use for charts, canvases and layout.',
    inputSchema:fields({session_id:sid,...locator,full_page:{type:'boolean'},quality:int('JPEG quality, default 60.',10,95)},['session_id'])},
  {name:'browser_wait',description:'Wait until text appears/disappears or the URL contains a string. Returns the diff since the last observation.',
    inputSchema:fields({session_id:sid,text:str(),gone:str('Text that must disappear.'),url:str('Substring the URL must contain.'),timeout_ms:int('Default 10000.',100,60000),observe},['session_id'])},
  {name:'browser_tabs',description:'List, open, switch or close tabs; close_session ends the whole browser session.',
    inputSchema:fields({session_id:sid,action:{type:'string',enum:['list','new','select','close','close_session']},tab_id:str(),url:str(),observe},['session_id'])},
  {name:'browser_eval',description:'Evaluate a JavaScript expression in the page (await allowed) and return its JSON value, truncated. Good for extracting data, e.g. chart series.',
    inputSchema:fields({session_id:sid,expression:str(),max_chars:int('Default 4000.',100,50000)},['session_id','expression'])},
].map(spec=>({...spec,annotations:{readOnlyHint:['browser_read','browser_screenshot','browser_wait'].includes(spec.name),openWorldHint:true}}));
export const agentToolNames=new Set(agentSpecs.map(s=>s.name));

// ---------- pure: AX nodes -> lines ----------
const interactive=new Set(['button','link','textbox','searchbox','checkbox','radio','switch','combobox','listbox','option','menuitem','menuitemcheckbox','menuitemradio','slider','spinbutton','tab','treeitem','textarea']);
const skipRoles=new Set(['none','generic','InlineTextBox','LineBreak','RootWebArea','presentation','ignored']);
const flagNames=['checked','selected','expanded','disabled','pressed','required','focused'];
const clip=(s,n)=>s.length>n?s.slice(0,n-1)+'…':s;
const clean=v=>String(v??'').replace(/\s+/g,' ').trim();

// One AX node -> line object, or null when it carries nothing for an agent.
export function nodeLine(node,frameKey){
  const role=node.role?.value;
  if(node.ignored||skipRoles.has(role))return null;
  const name=clip(clean(node.name?.value),200);
  const props=Object.fromEntries((node.properties||[]).map(p=>[p.name,p.value?.value]));
  const hidden=props.protected===true;
  const value=hidden?undefined:clip(clean(node.value?.value),200)||undefined;
  const act=interactive.has(role)&&node.backendDOMNodeId&&!props.disabled;
  if(!act&&!name&&!value)return null;
  const flags=flagNames.filter(f=>props[f]===true||props[f]==='true'||props[f]==='mixed').map(f=>props[f]==='mixed'?f+'=mixed':f);
  return {ref:act?'e'+node.backendDOMNodeId+(frameKey?'@'+frameKey:''):undefined,role,name,value,level:props.level,flags};
}
// getFullAXTree is not in document order; walk childIds from the root.
export function treeOrder(nodes){
  const byId=new Map(nodes.map(n=>[n.nodeId,n]));
  if(!nodes.length||!nodes.some(n=>n.childIds?.length))return nodes;
  const childOf=new Set(nodes.flatMap(n=>n.childIds||[]));
  const roots=nodes.filter(n=>!childOf.has(n.nodeId));
  const out=[],seen=new Set(),stack=[...roots].reverse();
  while(stack.length){
    const n=stack.pop();
    if(!n||seen.has(n.nodeId))continue;
    seen.add(n.nodeId);out.push(n);
    for(const id of [...(n.childIds||[])].reverse())stack.push(byId.get(id));
  }
  return out.concat(nodes.filter(n=>!seen.has(n.nodeId)));
}
// Text that only repeats a neighbour's name or value (link text, labels,
// field contents) is noise for an agent.
export function docLines(nodes,frameKey){
  const lines=treeOrder(nodes).map(n=>nodeLine(n,frameKey)).filter(Boolean);
  const said=l=>l&&l.role!=='StaticText'?(l.name+' '+(l.value||'')):'';
  return lines.filter((l,i)=>l.role!=='StaticText'||!(said(lines[i-1]).includes(l.name)||said(lines[i+1]).includes(l.name)));
}
export function formatLine(l){
  const role=l.role==='StaticText'?'':l.role==='heading'&&l.level?'h'+l.level:l.role;
  return [l.ref,role,l.name?JSON.stringify(l.name):'',l.value!==undefined?'= '+JSON.stringify(l.value):'',...l.flags.map(f=>'['+f+']')].filter(Boolean).join(' ');
}
export function filterLines(lines,{query,role}={}){
  const q=clean(query).toLowerCase();
  return lines.filter(l=>(!role||l.role===role)&&(!q||(l.name+' '+(l.value||'')).toLowerCase().includes(q)));
}
// Pick one target for find/role. Exact name match beats substring;
// actionable beats static. Ambiguity is reported, never guessed silently.
export function chooseTarget(lines,find,role){
  const q=clean(find).toLowerCase();
  const hits=filterLines(lines,{query:find,role}).filter(l=>l.ref);
  const exact=hits.filter(l=>l.name.toLowerCase()===q);
  const pool=exact.length?exact:hits;
  if(pool.length===1)return {ref:pool[0].ref};
  if(!pool.length)return {error:'No actionable element matches find='+JSON.stringify(find)+(role?' role='+role:'')+'. Read browser_snapshot with query.'};
  return {error:'Ambiguous find='+JSON.stringify(find)+'; use a ref:\n'+pool.slice(0,8).map(formatLine).join('\n')};
}
// Multiset diff of formatted lines: cheap "what changed" after an action.
export function diffLines(before,after){
  const count=new Map();
  for(const s of before)count.set(s,(count.get(s)||0)+1);
  const added=[];
  for(const s of after){const n=count.get(s)||0;if(n)count.set(s,n-1);else added.push(s);}
  const removed=[...count.values()].reduce((a,b)=>a+b,0);
  return {added,removed};
}
export function parseRef(ref){
  const r=String(ref||'').trim();
  let m=/^e(\d+)(?:@(\d+))?$/.exec(r);
  if(m)return {node:Number(m[1]),frameKey:m[2]};
  m=/^\d+\.a(\d+)$/.exec(r);if(m)return {node:Number(m[1])};          // legacy main-frame ref
  m=/^\d+\.f([\w-]+)\.(\d+)$/.exec(r);if(m)return {node:Number(m[2]),frameId:m[1]}; // legacy frame ref
  return null;
}
export const validKey=k=>typeof k==='string'&&k.length<=40&&/^(?:(?:Control|Shift|Alt|Meta|ControlOrMeta)\+)*(?:[A-Za-z0-9]+|.)$/.test(k);
export function header(state){
  const tabs=state.tabs.length>1?' · tab '+(state.tabs.findIndex(t=>t.active)+1)+'/'+state.tabs.length:'';
  return state.url+' · '+JSON.stringify(state.title||'')+tabs;
}
export function page(lines,{offset=0,limit=150}={}){
  const slice=lines.slice(offset,offset+limit);
  const more=offset+slice.length<lines.length?'\n… '+(lines.length-offset-slice.length)+' more lines: offset='+(offset+slice.length):'';
  return slice.map(formatLine).join('\n')+more;
}
export function observation(mode,prev,next){
  const h=header(next);
  if(mode==='none')return h;
  if(mode==='snapshot'||!prev||prev.url!==next.url)return h+(prev&&prev.url!==next.url?' (navigated)':'')+'\n'+page(next.lines,{limit:80});
  const {added,removed}=diffLines(prev.lines.map(formatLine),next.lines.map(formatLine));
  if(!added.length&&!removed)return h+'\nno visible change';
  return h+'\n+'+added.length+' -'+removed+' lines'+(added.length?'\n'+added.slice(0,40).join('\n')+(added.length>40?'\n… '+(added.length-40)+' more; browser_snapshot for all':''):'');
}

// ---------- effects ----------
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function settle(page){
  await delay(120);
  await page.waitForLoadState('domcontentloaded',{timeout:4000}).catch(()=>{});
  await delay(80);
}
async function readState(session){
  const docs=await collectAX(session);
  session.agentFrames??={byKey:new Map(),byId:new Map(),next:1};
  const fr=session.agentFrames;
  const lines=docs.flatMap(doc=>{
    if(doc.root)return docLines(doc.nodes);
    let key=fr.byId.get(doc.frameId);
    if(!key){key=String(fr.next++);fr.byId.set(doc.frameId,key);}
    fr.byKey.set(key,{cdp:doc.cdp,frame:doc.frame,frameId:doc.frameId});
    return docLines(doc.nodes,key);
  });
  const tabs=sessionTabs(session);
  const title=await session.page.title().catch(()=>'');
  return {url:session.page.url(),title,tabs:tabs.tabs,lines};
}
async function observeAfter(session,mode,prev){
  const next=await readState(session);
  session.agentLast=next;
  return observation(mode||'diff',prev,next);
}
// Resolve ref|find to a native target for nativeAction / CDP calls.
async function resolveTarget(session,args){
  let ref=args.ref;
  if(!ref&&args.find){
    const state=await readState(session);
    const pick=chooseTarget(state.lines,args.find,args.role);
    if(pick.error)throw Error(pick.error);
    ref=pick.ref;
  }
  if(!ref)return null;
  const p=parseRef(ref);
  if(!p)throw Error('Bad ref '+JSON.stringify(ref)+'; expected e123 or e123@1 from browser_snapshot');
  let frame={};
  if(p.frameKey||p.frameId){
    const fr=session.agentFrames;
    frame=p.frameKey?fr?.byKey.get(p.frameKey):[...(fr?.byKey.values()||[])].find(f=>f.frameId===p.frameId);
    if(!frame)throw Error('Unknown frame in ref '+ref+'; read browser_snapshot again');
  }
  return {node:p.node,target:frame,cdp:frame.cdp||session.cdp};
}
async function callOn(t,fn,args=[]){
  const {object}=await t.cdp.send('DOM.resolveNode',{backendNodeId:t.node}).catch(()=>({}));
  if(!object?.objectId)throw Error('Element is gone (page changed); read browser_snapshot again');
  try{
    const r=await t.cdp.send('Runtime.callFunctionOn',{objectId:object.objectId,functionDeclaration:fn.toString(),arguments:args.map(value=>({value})),returnByValue:true,awaitPromise:true});
    if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description?.split('\n')[0]||'Element call failed');
    return r.result.value;
  }finally{await t.cdp.send('Runtime.releaseObject',{objectId:object.objectId}).catch(()=>{});}
}
const native=(session,t,args)=>nativeAction(session,t.node,args,t.target).catch(e=>{
  throw /no longer exists|No node with given id|Could not find node|does not belong to the document/i.test(e.message)?Error('Element is gone (page changed); read browser_snapshot again'):e;
});
// Run an action inside the session queue and report the change.
const acting=(owner,args,site,fn)=>withSession(owner,args.session_id,site,async session=>{
  const prev=session.agentLast&&session.agentLast.url===session.page.url()?session.agentLast:await readState(session);
  const note=await fn(session);
  await settle(session.page);
  return (note?note+'\n':'')+await observeAfter(session,args.observe,prev);
});
const text=s=>({content:[{type:'text',text:s}]});

const handlers={
  browser_click:(owner,a,site)=>acting(owner,a,site,async s=>{
    const t=await resolveTarget(s,a);
    if(t&&!a.button&&!a.double)return void await native(s,t,{action:'click'});
    let x=a.x,y=a.y;
    if(t){
      await t.cdp.send('DOM.scrollIntoViewIfNeeded',{backendNodeId:t.node}).catch(()=>{});
      const {quads}=await t.cdp.send('DOM.getContentQuads',{backendNodeId:t.node});
      const q=quads?.[0];if(!q)throw Error('Element has no visible box');
      x=(q[0]+q[2]+q[4]+q[6])/4;y=(q[1]+q[3]+q[5]+q[7])/4;
      if(t.target.frame)throw Error('Right/double click inside a frame: use x,y from browser_screenshot');
    }
    if(!Number.isFinite(x)||!Number.isFinite(y))throw Error('Give ref, find, or x and y');
    await s.page.mouse.click(x,y,{button:a.button||'left',clickCount:a.double?2:1});
  }),
  browser_type:(owner,a,site)=>acting(owner,a,site,async s=>{
    const t=await resolveTarget(s,a);
    if(t){
      const tag=await callOn(t,function(){return this.tagName;});
      if(tag==='SELECT'){
        const chosen=await callOn(t,function(want){
          const o=[...this.options].find(o=>!o.disabled&&(o.value===want||o.label.trim()===want))||[...this.options].find(o=>!o.disabled&&o.label.toLowerCase().includes(want.toLowerCase()));
          if(!o)throw Error('No option '+JSON.stringify(want)+'; options: '+[...this.options].map(o=>o.label.trim()).slice(0,20).join(' | '));
          this.focus();Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(this,o.value);
          this.dispatchEvent(new Event('input',{bubbles:true,composed:true}));this.dispatchEvent(new Event('change',{bubbles:true}));
          return o.label.trim();
        },[a.text]);
        return 'selected '+JSON.stringify(chosen);
      }
      if(a.clear===false){await native(s,t,{action:'focus'});await s.page.keyboard.press('End');await s.page.keyboard.insertText(a.text);}
      else await native(s,t,{action:'fill',value:a.text});
    }else await s.page.keyboard.insertText(a.text);
    if(a.submit)await s.page.keyboard.press('Enter');
  }),
  browser_key:(owner,a,site)=>acting(owner,a,site,async s=>{
    if(!validKey(a.key))throw Error('Bad key '+JSON.stringify(a.key)+'; use names like Enter, ArrowDown, Control+a');
    const t=await resolveTarget(s,a);
    if(t)await native(s,t,{action:'focus'});
    for(let i=0;i<(a.repeat||1);i++)await s.page.keyboard.press(a.key);
  }),
  browser_scroll:(owner,a,site)=>acting(owner,a,site,async s=>{
    const t=await resolveTarget(s,a);
    if(t&&!a.direction){await t.cdp.send('DOM.scrollIntoViewIfNeeded',{backendNodeId:t.node});return 'scrolled into view';}
    const dir=a.direction||'down',pages=a.pages||0.8;
    const pos=await (t?callOn(t,scrollFn,[dir,pages]):s.page.evaluate('('+scrollFn+')('+JSON.stringify(dir)+','+Number(pages)+')'));
    return 'scroll '+JSON.stringify(pos);
  }),
  browser_navigate:async(owner,a,site)=>{
    if(!a.url&&!a.go)throw Error('Give url or go');
    const prev=await withSession(owner,a.session_id,site,s=>s.agentLast||readState(s));
    await act(owner,a.url?{session_id:a.session_id,action:'navigate',url:a.url}:{session_id:a.session_id,action:a.go},site);
    return withSession(owner,a.session_id,site,async s=>{await settle(s.page);return observeAfter(s,a.observe,prev);});
  },
  browser_read:(owner,a,site)=>withSession(owner,a.session_id,site,async s=>{
    const t=await resolveTarget(s,a);
    const raw=t?await callOn(t,function(){return this.innerText||this.textContent||'';}):await s.page.evaluate(()=>document.body?.innerText||'');
    const all=raw.replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
    const off=a.offset||0,max=a.max_chars||4000,part=all.slice(off,off+max);
    const rest=all.length-off-part.length;
    return header(await readHead(s))+'\n'+part+(rest>0?'\n… '+rest+' more chars: offset='+(off+part.length):'');
  }),
  browser_screenshot:(owner,a,site)=>withSession(owner,a.session_id,site,async s=>{
    const quality=a.quality||60;
    const t=await resolveTarget(s,a);
    let data;
    if(t){
      if(t.target.frame)throw Error('Element screenshots inside frames are not supported; take a viewport screenshot');
      await s.cdp.send('DOM.scrollIntoViewIfNeeded',{backendNodeId:t.node}).catch(()=>{});
      const {model}=await s.cdp.send('DOM.getBoxModel',{backendNodeId:t.node});
      const q=model.border,xs=[q[0],q[2],q[4],q[6]],ys=[q[1],q[3],q[5],q[7]];
      const sc=await s.page.evaluate(()=>[scrollX,scrollY]);
      const clipBox={x:Math.max(0,Math.min(...xs))+sc[0],y:Math.max(0,Math.min(...ys))+sc[1],width:Math.max(1,Math.max(...xs)-Math.min(...xs)),height:Math.max(1,Math.max(...ys)-Math.min(...ys)),scale:1};
      data=(await s.cdp.send('Page.captureScreenshot',{format:'jpeg',quality,clip:clipBox})).data;
    }else data=(await s.page.screenshot({type:'jpeg',quality,fullPage:Boolean(a.full_page),scale:'css',timeout:15000})).toString('base64');
    return {content:[{type:'text',text:header(await readHead(s))},{type:'image',data,mimeType:'image/jpeg'}]};
  }),
  browser_wait:async(owner,a,site)=>{
    if(!a.text&&!a.gone&&!a.url)throw Error('Give text, gone or url');
    const until=Date.now()+(a.timeout_ms||10000);
    let ok=false;
    while(!ok&&Date.now()<until){
      ok=await withSession(owner,a.session_id,site,async s=>{
        const body=await s.page.evaluate(()=>document.body?.innerText||'').catch(()=>'');
        return (!a.text||body.includes(a.text))&&(!a.gone||!body.includes(a.gone))&&(!a.url||s.page.url().includes(a.url));
      });
      if(!ok)await delay(250);
    }
    return withSession(owner,a.session_id,site,async s=>(ok?'':'timeout: condition not met\n')+await observeAfter(s,a.observe,s.agentLast));
  },
  browser_tabs:async(owner,a,site)=>{
    const action=a.action||'list';
    if(action==='close_session'){await act(owner,{session_id:a.session_id,action:'close'},site);return 'session closed';}
    if(action==='list')return withSession(owner,a.session_id,site,async s=>sessionTabs(s).tabs.map(t=>(t.active?'* ':'  ')+t.id+' '+t.url+' '+JSON.stringify(t.title)).join('\n'));
    const map={new:'tab_new',select:'tab_select',close:'tab_close'};
    await act(owner,{session_id:a.session_id,action:map[action],...(a.tab_id?{tab_id:a.tab_id}:{}),...(a.url?{url:a.url}:{})},site);
    return withSession(owner,a.session_id,site,async s=>{await settle(s.page);return sessionTabs(s).tabs.map(t=>(t.active?'* ':'  ')+t.id+' '+t.url).join('\n')+'\n'+await observeAfter(s,a.observe||'snapshot',null);});
  },
  browser_eval:(owner,a,site)=>withSession(owner,a.session_id,site,async s=>{
    // Runtime.evaluate is not subject to page CSP; statements fall back to a body.
    const run=src=>s.page.evaluate(src);
    const value=await run('(async()=>('+a.expression+'\n))()').catch(e=>{
      if(!/SyntaxError|Unexpected/.test(e.message))throw e;
      return run('(async()=>{'+a.expression+'\n})()');
    });
    const json=value===undefined?'undefined':JSON.stringify(value)??String(value);
    const max=a.max_chars||4000;
    return json.length>max?json.slice(0,max)+'… ('+json.length+' chars)':json;
  }),
};
// Page/element scroll; returns the resulting position. Serialized into the page.
function scrollFn(dir,pages){
  const el=this&&this.nodeType===1?this:null;
  const box=el||document.scrollingElement||document.documentElement;
  const h=(el?el.clientHeight:innerHeight)*pages,w=(el?el.clientWidth:innerWidth)*pages;
  const by={down:[0,h],up:[0,-h],right:[w,0],left:[-w,0]}[dir];
  if(dir==='top')box.scrollTo({top:0,behavior:'instant'});
  else if(dir==='bottom')box.scrollTo({top:box.scrollHeight,behavior:'instant'});
  else box.scrollBy({left:by[0],top:by[1],behavior:'instant'});
  return {x:Math.round(box.scrollLeft),y:Math.round(box.scrollTop),max_y:box.scrollHeight-box.clientHeight};
}
async function readHead(s){return {url:s.page.url(),title:await s.page.title().catch(()=>''),tabs:sessionTabs(s).tabs};}

export async function callAgentTool(name,owner,args,siteName){
  const out=await handlers[name](owner,args||{},siteName);
  return typeof out==='string'?text(out):out;
}

// Compact text view used for browser_open / browser_snapshot content.
export function compactSnapshot(owner,sessionId,siteName,{query,role,offset,limit}={}){
  return withSession(owner,sessionId,siteName,async s=>{
    const state=await readState(s);
    s.agentLast=state;
    const lines=query||role?filterLines(state.lines,{query,role}):state.lines;
    const count=query||role?' · '+lines.length+' matches':' · '+lines.length+' lines';
    return header(state)+count+'\n'+page(lines,{offset:offset||0,limit:limit||150});
  });
}
