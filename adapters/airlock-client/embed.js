// Airlock's sign-in stub only talks to the dashboard, not an enclosing app.
function isReady(frame, event) {
  return event.source === frame.contentWindow && event.origin === new URL(frame.src).origin &&
    event.data === 'dombrowser.ready';
}

addEventListener('message', event => {
  const frame = document.getElementById('provider');
  if (frame && isReady(frame, event)) {
    document.getElementById('signin').hidden = true;
  } else if (!frame && event.source === parent && event.origin !== 'null' && event.data === 'dombrowser.probe') {
    parent.postMessage('dombrowser.ready', event.origin);
  }
});

addEventListener('load', () => {
  const frame = document.getElementById('provider');
  if (!frame) return;
  document.getElementById('signin').hidden = false;
  frame.contentWindow.postMessage('dombrowser.probe', new URL(frame.src).origin);
});
