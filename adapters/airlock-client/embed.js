// Airlock's sign-in stub only talks to the dashboard, not an enclosing app.
function fromProvider(frame, event) {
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

addEventListener('message', event => {
  const frame = document.getElementById('provider');
  if (!frame || !fromProvider(frame, event)) return;
  if (event.data === 'dombrowser.ready') {
    document.getElementById('signin').hidden = true;
    if (app) frame.contentWindow.postMessage({type:'dombrowser.workspace', label:app.dataset.workspaceApp}, event.origin);
  } else if (app && event.data?.type === 'dombrowser.dialog') {
    app.style.visibility = event.data.open ? 'hidden' : '';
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
  const frame = document.getElementById('provider');
  if (!frame) return;
  if (fallback) {
    fallback.href = frame.src;
    fallback.rel = 'noopener noreferrer';
    fallback.textContent = 'Войти в DOMBrowser';
    const appWindow = host.ownerDocument.defaultView;
    const resume = () => {
      appWindow.removeEventListener('focus', resume);
      fallback.removeEventListener('click', proceed);
      location.reload();
    };
    const proceed = event => {
      event.preventDefault();
      resume();
    };
    // A nested app does not always regain window focus when the login tab closes.
    fallback.addEventListener('click', () => {
      fallback.textContent = 'Я вошёл, продолжить';
      fallback.addEventListener('click', proceed);
      appWindow.addEventListener('focus', resume);
    }, {once:true});
  }
  document.getElementById('signin').hidden = false;
  frame.contentWindow.postMessage('dombrowser.probe', new URL(frame.src).origin);
});
