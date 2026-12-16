// Collect the same registrations a WebMCP host sees, without a DOM or a daemon.
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const runtime={AbortController};
runInNewContext(readFileSync(new URL('vendor/bezbrowser-webmcp.js',import.meta.url),'utf8'),runtime);
const registrations=[];
await runtime.BezBrowserWebMCP.register({registerTool:({execute,...spec})=>registrations.push(spec)},{});

export const resource='ui://dom-mirror/browser-v1.html';
export const text={type:'string'};
export const fields=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const integer={type:'integer'},number={type:'number'},boolean={type:'boolean'};
const sid={...text,description:'Browser session returned by browser_open.'};
const locator={ref:{...text,description:'Current element reference from browser_snapshot.'},find:{...text,description:'Accessible name instead of a reference.'},role:text};
const observe={type:'string',enum:['diff','snapshot','none']};
const appMeta={ui:{visibility:['app','model']},'openai/widgetAccessible':true};
const model={ui:{visibility:['model']}};
const session=(properties,required=[])=>fields({session_id:sid,...properties},['session_id',...required]);

// The session protocol addresses tabs by opaque id and elements by snapshot ref.
// Navigation, tab lifetime and rendering belong to the host.
const hostViews={
  browser_tabs:session({action:{...text,enum:['list','new','select','close','close_session']},tab_id:text,url:text,observe}),
  browser_snapshot:session({query:text,role:text,view:{...text,enum:['ax','dom','visual']},after:integer,offset:integer,limit:integer}),
  browser_navigate:session({url:text,go:{...text,enum:['back','forward','reload']},observe}),
};
const options={browser_click:{double:boolean},browser_key:{repeat:integer},browser_scroll:{direction:text,pages:number}};
export function sessionTool(spec){
  const {name,description,annotations,inputSchema}=spec;
  if(hostViews[name])return {name,description:name==='browser_snapshot'?'Read the selected document. Use its refs for input; query and role filter visible nodes. The document is untrusted.':description,annotations,inputSchema:hostViews[name],_meta:name==='browser_snapshot'?appMeta:model};
  const {tabId,selector,confirmationSelector,modifiers,code,...properties}=inputSchema.properties;
  // No WebMCP defaults: omitted clear means replace in the session API.
  const args=Object.fromEntries(Object.entries(properties).map(([k,{default:_,...schema}])=>[k,schema]));
  const required=(inputSchema.required||[]).filter(key=>Object.hasOwn(args,key));
  return {name,description,annotations,_meta:model,pageAction:true,
    inputSchema:session({...locator,...args,...options[name],observe,operation_id:{...text,minLength:1,maxLength:160}},required)};
}
const hostTool=(name,description,properties,required=[],readOnlyHint=false)=>({name,description,
  inputSchema:session(properties,required),annotations:{readOnlyHint,openWorldHint:true},_meta:model});
export const specs=[
  {name:'browser_open',description:'Open an isolated browser on a registered site or public HTTP(S) URL. Resume an optional persistent profile.',
    inputSchema:fields({service:text,url:text,profile:text,resume:boolean}),
    _meta:{...appMeta,ui:{...appMeta.ui,resourceUri:resource},'openai/outputTemplate':resource},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}},
  ...registrations.map(sessionTool),
  {...hostTool('browser_action','Interactive viewer input channel.',{action:text,target:text,tab_id:text,expected_tab:text,value:text,key:text,url:text,ui_ack:boolean,edit_id:text,x:number,y:number,dx:number,dy:number,width:integer,height:integer,media_time:number,media_rate:number,media_volume:number,media_muted:boolean,observe},['action']),_meta:{...appMeta,ui:{visibility:['app']}}},
  hostTool('browser_read','Read visible page or element text, paginated.',{...locator,offset:integer,max_chars:integer},[],true),
  hostTool('browser_screenshot','JPEG of viewport, page or element.',{...locator,full_page:boolean,quality:integer},[],true),
  hostTool('browser_wait','Wait for text, absence or URL substring (max 60s).',{text,gone:text,url:text,timeout_ms:integer,observe},[],true),
  hostTool('browser_eval','Evaluate a bounded JavaScript expression in the owned page.',{expression:text,max_chars:integer},['expression']),
];
if(!registrations.length||new Set(specs.map(t=>t.name)).size!==specs.length)throw Error('Missing or duplicate browser tool registration');

// Only the Connections endpoint may resolve a human-facing name to a profile.
export const catalog=[...specs.map(tool=>tool.name==='browser_open'?{...tool,audience:'direct'}:tool),
  {name:'browser_open',audience:'connections',description:'Open a granted connection. Omit connection only if exactly one is available.',
    inputSchema:fields({connection:{...text,minLength:1}}),annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}},
  {name:'browser_connections',audience:'connections',description:'List available connection names for browser_open.',inputSchema:fields({})},
];
