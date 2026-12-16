// Airlock's sign-in stub only talks to the dashboard, not an enclosing app.
function fromProvider(frame, event) {
  return event.source === frame.contentWindow && event.origin === new URL(frame.src).origin;
}

// The original form stays in the app document. Only expose the native strip
// above it while the pinned tab is selected, keeping both frames mounted.
const host = window.frameElement;
const app = host?.parentElement.querySelector('[data-workspace-app]');
const fallback = host?.parentElement.querySelector('[data-workspace-fallback]');

addEventListener('message', event => {
  const frame = document.getElementById('provider');
  if (!frame || !fromProvider(frame, event)) return;
  if (event.data === 'dombrowser.ready') {
    document.getElementById('signin').hidden = true;
    if (app) frame.contentWindow.postMessage({type:'dombrowser.workspace', label:app.dataset.workspaceApp}, event.origin);
  } else if (app && event.data?.type === 'dombrowser.app') {
    const height = event.data.height;
    if (!Number.isInteger(height) || height < 1 || height > 160) return;
    app.style.top = height + 'px';
    app.hidden = false;
    if (fallback) fallback.hidden = true;
  } else if (app && event.data?.type === 'dombrowser.site') {
    app.hidden = true;
  }
});

addEventListener('load', () => {
  const frame = document.getElementById('provider');
  if (!frame) return;
  document.getElementById('signin').hidden = false;
  frame.contentWindow.postMessage('dombrowser.probe', new URL(frame.src).origin);
});
