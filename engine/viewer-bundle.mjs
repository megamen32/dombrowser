import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {dirname,resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildHomeScript} from './home.mjs';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const escapeScript=s=>s.replace(/<\/script/gi,'<\\/script');
// All hosts consume this same generated viewer.
function modeShell(html,bodyAttrs){
 return html.replace('<body>','<body '+bodyAttrs+' data-three-modes>')
  .replace(/(<button[^>]+id="mode-(?:scramjet|dom)"[^>]+) hidden>/g,'$1>')
  .replace('title="DOM / экран" aria-label="Переключить DOM и изображение"','title="Экран" aria-label="Экран"');
}
const navigationScript=()=>'<script>'+escapeScript(read('navigation-feedback.js'))+'</script>';
const homeScript=()=>'<script>'+escapeScript(buildHomeScript())+'</script>';
const modePickerScript=()=>'<script>'+escapeScript(read('mode-picker.js'))+'</script>';
const webmcpScript=()=>'<script>'+escapeScript(read('vendor/bezbrowser-webmcp.js'))+'</script>';
function assemble(host,threeModes=false){
 return (threeModes?modeShell(read('widget.html'),'data-server-viewer'):read('widget.html'))
 .replace('/* VIEWER_STYLE */',()=>read('viewer-style.css'))
 .replace('/* RRWEB_BUNDLE */',()=>escapeScript(read('node_modules/rrweb/dist/rrweb.umd.min.cjs')))
 .replace('/* DOM_INPUT_SYNC */',()=>escapeScript(read('input-sync.js')))
 .replace('<script>/* DOM_MIRROR_VIEW */</script>',()=> navigationScript()+(threeModes?homeScript()+modePickerScript()+webmcpScript():'')+'<script>'+escapeScript(read('widget.js'))+'</script>')
 .replace('<script>/* DOM_LIVE_HOST */</script>',()=>host?'<script>'+escapeScript(host)+'</script>':'');
}
export function buildViewer(){return assemble('');}
// The client-side executor uses the identical navigation shell. It replaces
// only the runtime scripts, never the canonical chrome or stylesheet.
export function buildClientViewer(){
 return modeShell(read('widget.html'),'data-client-first')
  .replace('/* VIEWER_STYLE */',()=>read('viewer-style.css'))
  .replace('<script>/* RRWEB_BUNDLE */</script>','<script src="/scramjet/scramjet.js"></script><script src="/controller/controller.api.js"></script>')
  .replace('<script>/* DOM_INPUT_SYNC */</script>','')
  .replace('<script>/* DOM_LIVE_HOST */</script>','')
  .replace('<script>/* DOM_MIRROR_VIEW */</script>',()=>navigationScript()+homeScript()+modePickerScript()+webmcpScript()+'<script src="/viewer.js"></script>');
}

// The standalone /view page: same viewer, plus the live HTTP/SSE transport
// installed before the view script subscribes to it.
export function buildLiveViewer(threeModes=false){
 return assemble(read('live-host.js'),threeModes);
}
export function writeAirlockViewer(dir){
  mkdirSync(dir,{recursive:true});
  const script=['node_modules/rrweb/dist/rrweb.umd.min.cjs','input-sync.js','navigation-feedback.js','widget.js'].map(read).join('\n;\n');
  const css=read('viewer-style.css');
  const asset=(kind,data)=>'viewer-'+createHash('sha256').update(data).digest('hex').slice(0,16)+'.'+kind;
  const js=asset('js',script),style=asset('css',css);
  writeFileSync(join(dir,js),script);writeFileSync(join(dir,style),css);
  const html=read('widget.html').replace('<style>/* VIEWER_STYLE */</style>','<link rel="stylesheet" href="/static/'+style+'">')
   .replace('<script>/* RRWEB_BUNDLE */</script>','<script src="/static/'+js+'"></script>')
   .replace('<script>/* DOM_INPUT_SYNC */</script>','').replace('<script>/* DOM_LIVE_HOST */</script>','').replace('<script>/* DOM_MIRROR_VIEW */</script>','');
  writeFileSync(join(dir,'viewer.html'),html);
  writeFileSync(join(dir,'viewer-manifest.json'),JSON.stringify({js,style},null,2)+'\n');
  return {js,style};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const out=process.argv[2];if(!out)throw Error('Usage: node viewer-bundle.mjs OUTPUT.html | --airlock DIR');
 if(out==='--airlock'){console.log(writeAirlockViewer(process.argv[3]));process.exit(0);}
 mkdirSync(dirname(resolve(out)),{recursive:true});writeFileSync(out,buildViewer());console.log('Generated canonical DOMBrowser viewer: '+out);
}
