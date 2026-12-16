// Build the Airlock application viewer from the canonical sources. Pass the
// rrweb 2.2.2 UMD bundle explicitly when building outside the engine repository.
import {readFileSync,writeFileSync,mkdirSync,readdirSync,unlinkSync} from 'node:fs';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {modeShell} from '../../../engine/viewer-bundle.mjs';
const here=dirname(fileURLToPath(import.meta.url));
const engine=resolve(here,'../../../engine');
const read=name=>readFileSync(join(name==='airlock-host.js'?here:engine,name),'utf8');
export function writeAirlockViewer(dir,rrwebFile=join(engine,'node_modules/rrweb/dist/rrweb.umd.min.cjs')){
 mkdirSync(dir,{recursive:true});
 const script=[readFileSync(rrwebFile,'utf8'),read('input-sync.js'),read('mode-policy-client.js'),read('navigation-feedback.js'),read('tab-strip.js'),read('mode-picker.js'),read('dev-console.js'),read('vendor/bezbrowser-webmcp.js'),read('widget.js')].join('\n;\n');
 const asset=(prefix,ext,data)=>{
  const name=prefix+'-'+createHash('sha256').update(data).digest('hex').slice(0,16)+ext;
  writeFileSync(join(dir,name),data);return name;
 };
 const js=asset('viewer','.js',script),style=asset('viewer','.css',read('viewer-style.css')),host=asset('host','.js',read('airlock-host.js'));
 let html=modeShell(read('widget.html'),'data-server-viewer data-webmcp data-allowed-modes="dom pixels"').replace('<style>/* VIEWER_STYLE */</style>','<link rel="stylesheet" href="/static/'+style+'">')
  .replace('</head>','<script src="/__air/assets/web-ui-v1.js" data-airlock-context-only="true" defer></script><script src="/static/'+host+'" defer></script><script src="/static/'+js+'" defer></script></head>');
 for(const marker of ['/* RRWEB_BUNDLE */','/* DOM_INPUT_SYNC */','/* DOM_MIRROR_VIEW */'])html=html.replace('<script>'+marker+'</script>','');
 for(const name of ['index.html','viewer.html'])writeFileSync(join(dir,name),html);
 writeFileSync(join(dir,'viewer-manifest.json'),JSON.stringify({js,style,host},null,2)+'\n');
 for(const name of readdirSync(dir))if(/^(?:viewer|host)-(?:[a-f0-9]{16}|v\d+)\.(?:js|css)$/.test(name)&&![js,style,host].includes(name))unlinkSync(join(dir,name));
 return {js,style,host};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const dir=process.argv[2];if(!dir)throw Error('Usage: node viewer-bundle.mjs OUTPUT_DIR [RRWEB_UMD_BUNDLE]');
 console.log(writeAirlockViewer(dir,process.argv[3]));
}
