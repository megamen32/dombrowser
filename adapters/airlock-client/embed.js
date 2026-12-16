function fromEngine(frame, event) {
  return event.source === frame.contentWindow && event.origin === new URL(frame.src).origin;
}

// The app document sits between the native tabs and address bar. Leave a
// hole for the settings menu so its buttons receive pointer events too.
function menuClip(rect) {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isSafeInteger)) return '';
  const [x,y,right,bottom] = rect.map(n => `${n}px`);
  return `polygon(evenodd, 0 0,100% 0,100% 100%,0 100%,0 0,${x} ${y},${right} ${y},${right} ${bottom},${x} ${bottom},${x} ${y})`;
}

const host = window.frameElement;
const app = host?.parentElement.querySelector('[data-workspace-app]');
const fallback = host?.parentElement.querySelector('[data-workspace-fallback]');
const frame = document.getElementById('engine');

let observation;
async function localTool(command) {
  const doc = app.contentDocument;
  if (app.hidden || !doc?.body || doc.location.origin !== location.origin) throw Error('Inactive tab');
  const page = BezBrowserWebMCP.connect({document:doc, sessionId:'workspace', tabId:'app',storage:sessionStorage});
  const {name,id} = command;
  if (name === 'browser_read') return {id,text:BezBrowserWebMCP.snapshot(doc).text};
  if (name === 'browser_snapshot') {
    observation = page.snapshot({limit:500});
    const nodes = observation.nodes.map(({role,name,flags,ref,actions})=>({role,name,flags,...(actions.length?{ref}:{})}));
    const text = BezBrowserWebMCP.snapshot(doc).text;
    for (const name of text.split('\n').filter(Boolean)) nodes.push({role:'StaticText',name});
    return {id,url:doc.location.href,title:doc.title,nodes,truncated:observation.nextOffset!=null};
  }
  const scope = command.ref ? observation : page.snapshot();
  if (!scope) throw Error('Read the tab first');
  const result = await page.execute({...scope,name,operationId:command.operationId||id,args:{...command,name:command.find}});
  return {id,status:result.status};
}

function publishTab() {
  if (!frame) return;
  const win = app?.contentWindow;
  if (win && win.location.origin !== location.origin) return;
  const nav = win?.navigation;
  frame.contentWindow.postMessage({type:'dombrowser.workspace', label:app?.dataset.workspaceApp,
    url:win?.location.href, can_back:nav?.canGoBack, can_forward:nav?.canGoForward}, new URL(frame.src).origin);
}

function appLoaded() {
  const win = app?.contentWindow;
  if (!win || win.location.origin !== location.origin) return;
  const site = new URL(win.location.href).searchParams.get('site');
  if (site && site !== new URL(location.href).searchParams.get('site')) {
    location.replace('/browser?site=' + encodeURIComponent(site));
    return;
  }
  win.navigation?.addEventListener('currententrychange', publishTab);
  publishTab();
}

function navigate(win, {action, url}) {
  if (action === 'reload') return win.location.reload();
  if (action === 'back' && win.navigation?.canGoBack) return win.navigation.back();
  if (action === 'forward' && win.navigation?.canGoForward) return win.navigation.forward();
  if (action !== 'navigate' && action !== 'home') return;
  let target;
  try { target = new URL(action === 'home' ? app.src : url); } catch { return; }
  if (target.origin !== location.origin || target.username || target.password || target.pathname === '/browser') return;
  if (target.pathname === '/') target.pathname = '/app';
  win.location.href = target.href;
}

addEventListener('message', event => {
  if (!frame || !fromEngine(frame, event)) return;
  if (app?.contentWindow && event.data?.type === 'dombrowser.tool' && event.ports[0]) {
    const port = event.ports[0], command = event.data.command;
    localTool(command).then(reply=>port.postMessage(reply),()=>port.postMessage({id:command.id,failed:true})).finally(()=>port.close());
  } else if (app?.contentWindow && event.data?.type === 'dombrowser.navigate') {
    navigate(app.contentWindow, event.data);
  } else if (event.data?.type === 'dombrowser.connections') {
    const dialog = document.getElementById('connections');
    if (app) {
      app.style.visibility = 'hidden';
      dialog.onclose = () => { app.style.visibility = ''; };
    }
    dialog.showModal();
  } else if (app && event.data?.type === 'dombrowser.app') {
    const {height, bottom = 0, cutout} = event.data;
    if (!Number.isInteger(height) || height < 1 || height > 160) return;
    if (!Number.isInteger(bottom) || bottom < 0 || bottom > 160) return;
    app.style.top = height + 'px';
    app.style.bottom = bottom + 'px';
    app.style.height = `calc(100% - ${height + bottom}px)`;
    app.style.clipPath = menuClip(cutout);
    app.hidden = false;
    if (fallback) fallback.hidden = true;
  } else if (app && event.data?.type === 'dombrowser.site') {
    app.hidden = true;
  }
});

addEventListener('load', () => {
  if (app) app.style.visibility = '';
  if (!frame) {
    if (fallback) {
      fallback.hidden = false;
      fallback.onclick = () => location.reload();
    }
    return;
  }
  if (fallback) fallback.onclick = null;
  if (app?.contentWindow) appLoaded(); else publishTab();
});
app?.addEventListener('load', appLoaded);
frame?.addEventListener?.('load', publishTab);
