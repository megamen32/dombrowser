function fromEngine(frame, event) {
  return event.source === frame.contentWindow && event.origin === new URL(frame.src).origin;
}

// The original form sits between the native tabs and address bar. Leave a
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

addEventListener('message', event => {
  if (!frame || !fromEngine(frame, event)) return;
  if (event.data?.type === 'dombrowser.connections') {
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
  frame.contentWindow.postMessage({type:'dombrowser.workspace', label:app?.dataset.workspaceApp}, new URL(frame.src).origin);
});
