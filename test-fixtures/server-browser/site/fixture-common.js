export const CHANNEL = 'dombrowser-local-fixture-v1';

export function readConfig() {
  const value = globalThis.FIXTURE_CONFIG;
  if (!value || value.version !== 1 || typeof value.runId !== 'string' || !value.runId) {
    throw new Error('The local fixture server must provide /fixture-config.js.');
  }
  const origin = input => {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== input) {
      throw new Error('Fixture origins must be explicit HTTP(S) origins.');
    }
    return url.origin;
  };
  const primaryOrigin = origin(value.primaryOrigin);
  const secondaryOrigin = value.secondaryOrigin ? origin(value.secondaryOrigin) : primaryOrigin;
  if (![primaryOrigin, secondaryOrigin].includes(location.origin)) throw new Error('Unexpected fixture origin.');
  return Object.freeze({version: 1, primaryOrigin, secondaryOrigin, role: value.role, runId: value.runId});
}

function uniqueDocumentId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
}

function viewport() {
  return {width: innerWidth, height: innerHeight, scrollX, scrollY, devicePixelRatio};
}

export function makeFixture(documentRole, config, initial = {}) {
  const state = {
    version: 1, runId: config.runId, documentRole, servingRole: config.role,
    bootId: uniqueDocumentId(), origin: location.origin, url: location.href,
    ready: false, error: null, revision: 0, actionSequence: 0, lastAction: null,
    viewport: viewport(), resizeEvents: 0, events: [], ...initial
  };
  const subscribers = new Set();
  const snapshot = () => structuredClone(state);
  Object.defineProperty(globalThis, '__DOMBROWSER_FIXTURE__', {
    value: Object.freeze({snapshot}), configurable: false, writable: false
  });
  document.body.dataset.fixtureRole = documentRole;
  document.body.dataset.bootId = state.bootId;
  const write = (id, value) => {const node = document.getElementById(id); if (node) node.textContent = value;};
  function render() {
    document.body.dataset.fixtureReady = state.error ? 'error' : state.ready ? 'ready' : 'loading';
    write('document-marker', state.bootId);
    write('document-role', `${documentRole} · ${location.origin}`);
    write('ready-state', state.error ? `ERROR: ${state.error}` : state.ready ? 'READY' : 'LOADING');
    write('action-count', String(state.actionSequence));
    write('viewport-value', `${state.viewport.width} × ${state.viewport.height}; scroll ${Math.round(state.viewport.scrollX)}, ${Math.round(state.viewport.scrollY)}`);
    write('last-action', state.lastAction ? `${state.lastAction.sequence}. ${state.lastAction.name} → ${JSON.stringify(state.lastAction.result)}` : 'No user action yet');
    const log = document.getElementById('event-log');
    if (log) log.replaceChildren(...state.events.map(event => {
      const item = document.createElement('li');
      item.textContent = `${event.sequence}: ${event.name} (trusted=${event.trusted})`;
      return item;
    }));
  }
  function update(patch = {}) {
    Object.assign(state, patch);
    state.revision++;
    render();
    for (const subscriber of subscribers) subscriber(snapshot());
  }
  function action(name, event, result = {}) {
    const entry = {sequence: state.actionSequence + 1, name, trusted: event?.isTrusted === true, result: structuredClone(result)};
    update({actionSequence: entry.sequence, lastAction: entry, events: [...state.events, entry].slice(-8)});
  }
  let viewportFrame = 0;
  const refreshViewport = () => {
    if (viewportFrame) return;
    viewportFrame = requestAnimationFrame(() => {viewportFrame = 0; update({viewport: viewport(), url: location.href});});
  };
  addEventListener('scroll', refreshViewport, {passive: true});
  addEventListener('resize', () => {state.resizeEvents++; refreshViewport();}, {passive: true});
  addEventListener('hashchange', refreshViewport);
  render();
  return Object.freeze({
    snapshot, update, action,
    ready() {update({ready: true, error: null});},
    fail(message) {update({ready: false, error: String(message)});},
    subscribe(callback) {subscribers.add(callback); return () => subscribers.delete(callback);}
  });
}

export function childURL(origin, path, parentFixture) {
  const url = new URL(path, origin);
  // Document lineage belongs to the client fragment. The network URL remains
  // exact so the same files work in the offline in-memory response map.
  url.hash = new URLSearchParams({parentOrigin: location.origin,
    parentBootId: parentFixture.snapshot().bootId}).toString();
  return url.href;
}

export function observeChild(frame, url, expectedRole, config, fixture, receive) {
  const expectedOrigin = new URL(url).origin;
  const recipientBootId = fixture.snapshot().bootId;
  addEventListener('message', event => {
    const data = event.data;
    if (event.source !== frame.contentWindow || event.origin !== expectedOrigin ||
        data?.channel !== CHANNEL || data.runId !== config.runId || data.recipientBootId !== recipientBootId ||
        data.snapshot?.documentRole !== expectedRole || data.snapshot?.runId !== config.runId ||
        data.senderBootId !== data.snapshot?.bootId) return;
    receive(structuredClone(data.snapshot));
  });
  frame.src = url;
}

export function reportToParent(config, fixture) {
  if (parent === globalThis) return;
  const params = new URLSearchParams(location.hash.slice(1));
  const targetOrigin = params.get('parentOrigin'), recipientBootId = params.get('parentBootId');
  if (![config.primaryOrigin, config.secondaryOrigin].includes(targetOrigin) || !recipientBootId) {
    throw new Error('A frame requires the exact local parent origin and document marker.');
  }
  let timer = 0, latest = fixture.snapshot();
  const send = () => {
    timer = 0;
    parent.postMessage({channel: CHANNEL, runId: config.runId, recipientBootId,
      senderBootId: latest.bootId, snapshot: latest}, targetOrigin);
  };
  fixture.subscribe(value => {latest = value; if (!timer) timer = setTimeout(send, 100);});
  send();
}

export function showBootFailure(error) {
  document.body.dataset.fixtureReady = 'error';
  const node = document.getElementById('ready-state');
  if (node) node.textContent = `ERROR: ${error.message || String(error)}`;
}
