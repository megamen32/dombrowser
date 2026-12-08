import {poolStatus,bindAddress} from './pool-worker.mjs';
import http from 'node:http';
import {createHash, timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {ListToolsRequestSchema,CallToolRequestSchema,ListResourcesRequestSchema,ReadResourceRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {open,snapshot,act,shutdown,capacity} from './browser.mjs';
import {buildViewer} from './viewer-bundle.mjs';
import {agentSpecs,agentToolNames,callAgentTool,compactSnapshot} from './agent-tools.mjs';
import {createLiveView} from './live-view.mjs';
import {packMeta} from './mirror-wire.mjs';
import {resourceOrigin,serveResource} from './resources/runtime.mjs';

const resource='ui://dom-mirror/browser-v1.html';
const mime='text/html;profile=mcp-app';
const sitesUri='dom-mirror://sites';
const title='DOM Mirror';
const widget=buildViewer();
const registryPath=process.env.DOM_MIRROR_SITES||new URL('sites.json',import.meta.url);
const credentialFile=process.env.DOM_MIRROR_SECRET_FILE || (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY,'mcp.token'));
if(!credentialFile)throw Error('Set DOM_MIRROR_SECRET_FILE to a private per-instance credential file');
const secret=readFileSync(credentialFile,'utf8').trim();
if(secret.length<32)throw Error('Configure a dedicated MCP transport credential');
const digest=s=>createHash('sha256').update(s).digest();
const expected=digest('Bearer '+secret);
// Standalone MCP is explicitly single-tenant: authenticated clients of this
// deployment share one owner. Untrusted request metadata never sets identity.
const owner=digest('dombrowser:single-tenant:v1').toString('hex');
const live=createLiveView({secret,owner});
const text={type:'string'};
const fields=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const sid={...text,description:'Browser session returned by browser_open.'};
const appMeta={ui:{visibility:['app','model']},'openai/widgetAccessible':true};
// browser_action is the view's input channel: app-only, so it costs the model no tokens.
// Models use the agent tools (agent-tools.mjs) instead.
const specs=[
  {name:'browser_open',description:'Open an isolated Chromium browser and an interactive accessible DOM Mirror widget. Use a registered site alias or any ordinary public HTTP(S) URL. The demo opens by default. Named site-specific MCPs remain restricted to their registered origins.', inputSchema:fields({service:text,url:text,profile:{type:'string',maxLength:48},resume:{type:'boolean'}}),
    _meta:{...appMeta,ui:{...appMeta.ui,resourceUri:resource},'openai/outputTemplate':resource},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}},
  {name:'browser_snapshot',description:'Read the page as compact lines: `ref role "name" = "value" [flags]`. Refs (e123, e45@1 inside frames) feed browser_click/type/key/scroll/read/screenshot. query/role filter lines (find a button without reading the whole page); offset/limit paginate. view=visual adds a JPEG; view=dom is for the app.',
    inputSchema:fields({session_id:sid,query:{...text,description:'Case-insensitive substring of name or value.'},role:{...text,description:'Only this role, e.g. button, link, textbox, heading.'},view:{enum:['ax','dom','visual'],type:'string'},after:{type:'integer',minimum:0},frame_id:text,offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:200}},['session_id']),_meta:appMeta,annotations:{readOnlyHint:true}},
  {name:'browser_action',description:'Low-level action channel used by the interactive viewer. Agents should prefer browser_click, browser_type, browser_key, browser_scroll, browser_navigate and browser_tabs. Act on a current element ref in the same browser session. Submit text or select values, follow links, focus, press a key, navigate within this site, or close the session.',
    inputSchema:fields({session_id:sid,ui_ack:{type:'boolean',description:'Return a lightweight action receipt instead of rebuilding AX for the interactive viewer.'},action:{type:'string',enum:['click','fill','select','focus','press','navigate','close','display','media','click_at','move','down','up','wheel','key','type','resize','scroll_to','back','forward','reload','tab_new','tab_select','tab_close']},target:text,tab_id:text,expected_tab:text,value:{type:'string',maxLength:4096},key:text,url:text,media_time:{type:'number'},media_rate:{type:'number'},media_volume:{type:'number'},media_muted:{type:'boolean'},edit_id:{type:'string',maxLength:96,description:'Optional widget edit receipt; omit for agent actions.'},x:{type:'number'},y:{type:'number'},dx:{type:'number'},dy:{type:'number'},width:{type:'integer',minimum:1,maximum:3840},height:{type:'integer',minimum:1,maximum:2160}},['session_id','action']),_meta:{...appMeta,ui:{visibility:['app']}},annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true}},
  ...agentSpecs.map(spec=>({...spec,_meta:{ui:{visibility:['model']}}})),
];
const resourceDomains=resourceOrigin?[resourceOrigin]:[];
const viewMeta={ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains}},'openai/widgetPrefersBorder':true,'openai/widgetCSP':{connect_domains:[],resource_domains:resourceDomains}};
// Models read content; apps read structuredContent. Content gets the compact view.
const withText=(response,body)=>({...response,content:[{type:'text',text:body}]});
const visible=(structured,meta)=>({content:[{type:'text',text:JSON.stringify(structured)}],structuredContent:structured,...(meta?{_meta:meta}:{})});

function makeServer(siteName){
  const server=new Server({name:siteName?'browser-'+siteName:'dom-mirror',version:'1.0.0'},{capabilities:{tools:{},resources:{}}});
  server.setRequestHandler(ListToolsRequestSchema,()=>({tools:specs.map(tool=>{
    if(!siteName||tool.name!=='browser_open')return tool;
    return {...tool,description:'Open an isolated browser session for '+siteName+'.',
      inputSchema:fields({service:{type:'string',enum:[siteName]},url:text})};
  })}));
  server.setRequestHandler(ListResourcesRequestSchema,()=>({resources:[{uri:resource,name:title,mimeType:mime,_meta:viewMeta},...(siteName?[]:[{uri:sitesUri,name:'Registered browser sites',mimeType:'application/json'}])]}));
  server.setRequestHandler(ReadResourceRequestSchema,req=>{
    if(req.params.uri===sitesUri&&!siteName){
      const registry=JSON.parse(readFileSync(registryPath,'utf8'));
      const sites=Object.keys(registry).filter(name=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name))
        .map(alias=>({alias,server:'browser-'+alias,mcp:'/sites/'+alias+'/mcp'}));
      return {contents:[{uri:sitesUri,mimeType:'application/json',text:JSON.stringify({sites})}]};
    }
    if(req.params.uri!==resource)throw Error('Unknown UI resource');
    return {contents:[{uri:resource,mimeType:mime,text:widget,_meta:viewMeta}]};
  });
  server.setRequestHandler(CallToolRequestSchema,async req=>{
    try{
      const args=req.params.arguments||{};
      switch(req.params.name){
        case 'browser_open': {
          if(siteName && args.service!==undefined && args.service!==siteName)throw Error('This MCP is bound to site '+siteName);
          const opened=await open(owner,siteName?{...args,service:siteName}:args);
          // A link a human can open in any browser to watch and take over.
          const result={...opened,viewer_url:live.link(opened.session_id,'control'),watch_url:live.link(opened.session_id,'watch')};
          const sites=JSON.parse(readFileSync(registryPath,'utf8'));
          return withText(visible(result,{services:Object.entries(sites).filter(([id])=>!siteName||id===siteName).map(([id,v])=>({id,start:v.start}))}),'session_id='+result.session_id+'\n'+await compactSnapshot(owner,result.session_id,siteName,{limit:80})+(/^https?:/.test(result.viewer_url)?'\nviewer_url='+result.viewer_url+' (give this link to the human: live view, they can watch and take over)':''));
        }
        case 'browser_snapshot': {
          const {query,role,...rest}=args;
          const result=await snapshot(owner,rest,siteName);
          let response=visible(result.structured,packMeta(result.meta));
          if(rest.view!=='dom')response=withText(response,await compactSnapshot(owner,rest.session_id,siteName,{query,role,offset:rest.offset,limit:rest.limit}));
          if(result.image)response.content.push({type:'image',data:result.image,mimeType:'image/jpeg'});
          return response;
        }
        case 'browser_action': return visible(await act(owner,args,siteName));
        default:
          if(agentToolNames.has(req.params.name))return await callAgentTool(req.params.name,owner,args,siteName);
          throw Error('Unknown browser tool');
      }
    }catch(error){
      return {isError:true,content:[{type:'text',text:String(error.message).slice(0,600)}]};
    }
  });
  return server;
}

export const listener=http.createServer(async(req,res)=>{
  if(req.url==='/health' && req.method==='GET'){
    res.writeHead(200,{'Content-Type':'application/json'}).end('{"ready":true}');return;
  }
  const pathname=new URL(req.url,'http://127.0.0.1').pathname;
  if(poolStatus(req,res,pathname,()=>({kind:'mcp',...capacity(owner)})))return;
  if(resourceOrigin&&serveResource(req,res,pathname))return;
  if(await live.handle(req,res,pathname))return;
  const siteMatch=/^\/sites\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/mcp$/.exec(pathname);
  if(pathname!=='/mcp' && !siteMatch){res.writeHead(404).end();return;}
  if(!timingSafeEqual(expected,digest(req.headers.authorization||''))){res.writeHead(401).end();return;}
  const siteName=siteMatch?.[1];
  if(siteName){
    let sites;
    try{sites=JSON.parse(readFileSync(registryPath,'utf8'));}catch{res.writeHead(503).end();return;}
    if(!Object.hasOwn(sites,siteName)){res.writeHead(404).end();return;}
  }
  if(req.method!=='POST'){res.writeHead(405,{Allow:'POST'}).end();return;}
  const chunks=[];
  let bytes=0;
  try{
    for await(const chunk of req){
      bytes+=chunk.length;if(bytes>65536){res.writeHead(413).end();return;}chunks.push(chunk);
    }
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    const server=makeServer(siteName);
    res.on('close',()=>{void transport.close();void server.close();});
    await server.connect(transport);
    await transport.handleRequest(req,res,body);
  }catch{
    if(!res.headersSent)res.writeHead(400,{'Content-Type':'application/json'});
    res.end();
  }
});
live.attach(listener);
listener.listen(Number(process.env.PORT||37863),bindAddress);
process.on('SIGTERM',async()=>{listener.close();await shutdown();process.exit(0);});
