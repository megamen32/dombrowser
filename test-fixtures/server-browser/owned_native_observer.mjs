// Test-only, read-only observation of the exact Chrome child owned by a probe.
// It never discovers a global Chrome endpoint, creates a target, or closes Chrome.
import {createHash} from 'node:crypto';
import {readFile, readdir, readlink, realpath, lstat} from 'node:fs/promises';
import {resolve, relative, join, isAbsolute, sep} from 'node:path';

const pins = new WeakMap();
const hash = value => createHash('sha256').update(value).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = message => { throw new Error('Owned native observer: ' + message); };

async function processRecord(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) fail('invalid process identity');
  const [text, info] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8'), lstat(`/proc/${pid}`)]);
  const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
  if (fields.length < 20 || !/^\d+$/.test(fields[19])) fail('process stat is incomplete');
  return {pid, ppid:Number(fields[1]), startTicks:fields[19], uid:info.uid};
}
function sameProcess(actual, expected) {
  return actual.pid === expected.pid && actual.startTicks === expected.startTicks && actual.uid === expected.uid;
}
async function privateDirectory(path) {
  const absolute = resolve(path), info = await lstat(absolute);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077)) fail('TMPDIR must be a private owned directory');
  if (await realpath(absolute) !== absolute) fail('TMPDIR must not traverse symlinks');
  return {path:absolute, dev:info.dev, ino:info.ino};
}

// Call after spawn and before the private launcher creates its browser session.
// The caller must pass this same empty directory as the native child's TMPDIR.
export async function pinOwnedNativeProcess({pid, binaryPath, tmpDir}) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') fail('Linux process ownership evidence is required');
  const directory = await privateDirectory(tmpDir);
  if ((await readdir(directory.path)).length) fail('native TMPDIR was not empty at process pinning');
  const identity = await processRecord(pid);
  if (identity.ppid !== process.pid || identity.uid !== process.getuid()) fail('native process is not this probe’s direct child');
  const expectedBinary = await realpath(resolve(binaryPath));
  if (await realpath(`/proc/${pid}/exe`) !== expectedBinary) fail('native executable does not match the candidate');
  const environment = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
  const temporary = environment.filter(value => value.startsWith('TMPDIR='));
  if (temporary.length !== 1 || temporary[0].slice(7) !== directory.path) fail('native child did not inherit the exact private TMPDIR');
  const binarySha256 = hash(await readFile(expectedBinary));
  const publicPin = Object.freeze({nativeProcessPid:pid, nativeStartTicks:identity.startTicks, binarySha256});
  pins.set(publicPin, {identity, directory, expectedBinary, pinnedAt:Date.now(), binarySha256});
  return publicPin;
}

async function checkNative(pin) {
  if (!sameProcess(await processRecord(pin.identity.pid), pin.identity)) fail('native process generation changed');
  if (await realpath(`/proc/${pin.identity.pid}/exe`) !== pin.expectedBinary) fail('native executable changed');
  const directory = await privateDirectory(pin.directory.path);
  if (directory.dev !== pin.directory.dev || directory.ino !== pin.directory.ino) fail('private TMPDIR was replaced');
}
async function descendants(pid) {
  const seen = new Set([pid]), queue = [pid], result = [];
  while (queue.length) {
    const parent = queue.shift();
    let tasks;
    try { tasks = await readdir(`/proc/${parent}/task`); } catch { continue; }
    for (const task of tasks) {
      let text;
      try { text = await readFile(`/proc/${parent}/task/${task}/children`, 'utf8'); } catch { continue; }
      for (const value of text.trim().split(/\s+/).filter(Boolean)) {
        const child = Number(value);
        if (seen.has(child)) continue;
        if (seen.size >= 256) fail('owned process tree exceeds the fixture limit');
        seen.add(child); queue.push(child); result.push(child);
      }
    }
  }
  return result;
}
function argument(argv, name) {
  const values = [];
  argv.forEach((value, i) => { if (value === name) values.push(argv[i + 1]); else if (value.startsWith(name + '=')) values.push(value.slice(name.length + 1)); });
  if (values.length > 1) fail('ambiguous browser argument');
  return values[0];
}
async function containedProfile(path, base) {
  if (!path || !isAbsolute(path)) fail('browser profile is not absolute');
  const sub = relative(base, path);
  if (!sub || sub === '..' || sub.startsWith('..' + sep) || isAbsolute(sub)) fail('browser profile is outside private TMPDIR');
  let at = base;
  for (const part of sub.split(sep)) {
    at = join(at, part);
    const info = await lstat(at);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) fail('browser profile ownership or containment changed');
  }
  if (await realpath(path) !== path) fail('browser profile traverses a symlink');
  return path;
}
async function ownsListener(pid, port) {
  const sockets = new Set();
  for (const fd of await readdir(`/proc/${pid}/fd`)) {
    try { const match = /^socket:\[(\d+)\]$/.exec(await readlink(`/proc/${pid}/fd/${fd}`)); if (match) sockets.add(match[1]); } catch { /* An fd may close during enumeration. */ }
  }
  const table = await readFile(`/proc/${pid}/net/tcp`, 'utf8');
  const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  return table.split('\n').slice(1).some(line => { const fields = line.trim().split(/\s+/); return fields[1] === address && fields[3] === '0A' && sockets.has(fields[9]); });
}
async function findBrowser(pin) {
  await checkNative(pin);
  const matches = [];
  for (const pid of await descendants(pin.identity.pid)) {
    let argv, identity;
    try { identity = await processRecord(pid); argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean); } catch { continue; }
    if (argument(argv, '--type') !== undefined || argument(argv, '--remote-debugging-port') === undefined) continue;
    const profileArg = argument(argv, '--user-data-dir');
    if (!profileArg) continue;
    if (identity.uid !== pin.identity.uid || BigInt(identity.startTicks) < BigInt(pin.identity.startTicks)) fail('browser process has an invalid owner or start time');
    const address = argument(argv, '--remote-debugging-address');
    if (address && address !== '127.0.0.1') fail('browser debugging listener is not explicitly local');
    const profile = await containedProfile(profileArg, pin.directory.path);
    const file = join(profile, 'DevToolsActivePort');
    let info, bytes;
    try { info = await lstat(file); bytes = await readFile(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== pin.identity.uid || info.size > 4096 || info.mtimeMs < pin.pinnedAt - 1000) fail('browser endpoint file is not newly owned');
    const lines = bytes.toString('utf8').trim().split('\n'), port = Number(lines[0]);
    if (lines.length !== 2 || !Number.isInteger(port) || port < 1 || port > 65535 || !/^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(lines[1])) fail('invalid owned browser endpoint');
    if (!await ownsListener(pid, port)) fail('debugging listener is not owned by the pinned descendant');
    matches.push({identity, profile, file, fileHash:hash(bytes), fileDev:info.dev, fileIno:info.ino, endpoint:`ws://127.0.0.1:${port}${lines[1]}`, port});
  }
  if (matches.length > 1) fail('more than one browser belongs to this native probe');
  return matches[0];
}
async function checkBrowser(pin, browser) {
  await checkNative(pin);
  if (!sameProcess(await processRecord(browser.identity.pid), browser.identity)) fail('browser process generation changed');
  let current = browser.identity.pid, found = false;
  for (let depth = 0; depth < 16; depth++) { const record = await processRecord(current); if (record.ppid === pin.identity.pid) { found = true; break; } if (record.ppid < 2) break; current = record.ppid; }
  if (!found) fail('browser is no longer a descendant of the pinned native process');
  await containedProfile(browser.profile, pin.directory.path);
  const info = await lstat(browser.file), bytes = await readFile(browser.file);
  if (!info.isFile() || info.isSymbolicLink() || info.dev !== browser.fileDev || info.ino !== browser.fileIno || hash(bytes) !== browser.fileHash) fail('owned browser endpoint changed');
}

class ReadOnlyCDP {
  constructor(WebSocket, endpoint, onEvent) {
    this.pending = new Map(); this.sequence = 0; this.onEvent = onEvent;
    this.socket = new WebSocket(endpoint, {handshakeTimeout:2500, followRedirects:false, maxPayload:2 * 1024 * 1024});
    this.ready = new Promise((resolve, reject) => { this.socket.once('open', resolve); this.socket.once('error', () => reject(new Error('Owned CDP connection failed'))); });
    this.socket.on('error', () => this.rejectPending('owned CDP transport failed'));
    this.socket.on('close', () => this.rejectPending('owned CDP transport closed'));
    this.socket.on('message', raw => {
      let message; try { message = JSON.parse(raw.toString()); } catch { this.rejectPending('invalid owned CDP message'); this.socket.close(); return; }
      if (message.id) {
        const item = this.pending.get(message.id); if (!item) return;
        this.pending.delete(message.id); clearTimeout(item.timer);
        if (message.error) {
          const error = new Error(`Owned CDP ${item.method} failed (code ${message.error.code})`);
          error.contextGone = item.method === 'Runtime.evaluate' && message.error.code === -32000 && /cannot find.*context|execution context.*(?:destroyed|not found|unavailable)/i.test(message.error.message || '');
          item.reject(error);
        } else item.resolve(message.result);
      } else this.onEvent(message);
    });
  }
  rejectPending(reason) { for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error(reason)); } this.pending.clear(); }
  async call(method, params = {}, sessionId) {
    await this.ready;
    if (this.socket.readyState !== 1) fail('observer socket is closed');
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Owned CDP ${method} timed out`)); }, 3000);
      this.pending.set(id, {resolve, reject, timer, method});
      this.socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}), error => { if (error) { this.pending.delete(id); clearTimeout(timer); reject(new Error('Owned CDP send failed')); } });
    });
  }
  async disconnect() {
    this.rejectPending('observer disconnected');
    if (this.socket.readyState === 3) return;
    await new Promise(resolve => { const timer = setTimeout(() => { this.socket.terminate(); resolve(); }, 1000); this.socket.once('close', () => { clearTimeout(timer); resolve(); }); this.socket.close(); });
  }
}

const fixtureRead = `(() => {
  const d=Object.getOwnPropertyDescriptor(globalThis,'__DOMBROWSER_FIXTURE__');
  if(!d)return {available:false};
  const api=d.value, f=api&&Object.getOwnPropertyDescriptor(api,'snapshot');
  if(d.get||d.set||d.writable||d.configurable||!Object.isFrozen(api)||!f||f.get||f.set||f.writable||f.configurable||typeof f.value!=='function')return {invalid:true};
  return {available:true,snapshot:Reflect.apply(f.value,api,[]),url:location.href,marker:document.getElementById('document-marker')?.textContent,bodyBoot:document.body?.dataset.bootId};
})()`;
const selectors = new Set(['#text-input', '#canvas-step', '#main-canvas']);
const sameDocument = (a, b) => a.targetId === b.targetId && a.frameId === b.frameId && a.loaderId === b.loaderId && a.contextUniqueId === b.contextUniqueId && a.backendNodeId === b.backendNodeId;

export async function connectOwnedNativeObserver({processPin, fixtureURL, expectedRunId, allowedNextURL, WebSocket, timeoutMs = 10000}) {
  const pin = pins.get(processPin);
  if (!pin) fail('a fresh owned native process pin is required');
  if (typeof WebSocket !== 'function' || typeof expectedRunId !== 'string' || !expectedRunId) fail('WebSocket constructor and exact fixture runId are required');
  const initialURL = new URL(fixtureURL), nextURL = allowedNextURL && new URL(allowedNextURL);
  if (initialURL.href !== 'https://demo.invalid/fixture' || (nextURL && nextURL.href !== 'https://demo.invalid/page-two.html')) fail('only the exact owned fixture URLs are accepted');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) fail('invalid observer connection budget');
  const deadline = Date.now() + timeoutMs;
  let browser;
  while (!browser && Date.now() < deadline) { browser = await findBrowser(pin); if (!browser) await delay(50); }
  if (!browser) fail('owned native browser did not publish its endpoint');
  let sessionId, targetId, initialIdentity, currentIdentity, currentBoot, initialBoot, lastRootFrame, navigationArmed = false, navigated = false, closed = false;
  const contexts = new Map(), navigationProof = [];
  const cdp = new ReadOnlyCDP(WebSocket, browser.endpoint, event => {
    if (event.sessionId !== sessionId) return;
    if (event.method === 'Runtime.executionContextCreated') { const c = event.params.context; if (c.auxData?.isDefault && c.auxData.frameId && c.uniqueId) contexts.set(c.auxData.frameId, {id:c.id, uniqueId:c.uniqueId}); }
    else if (event.method === 'Runtime.executionContextsCleared') contexts.clear();
    else if (event.method === 'Runtime.executionContextDestroyed') for (const [frame, c] of contexts) {
      const unique = event.params.executionContextUniqueId;
      if (unique ? c.uniqueId === unique : c.id === event.params.executionContextId) contexts.delete(frame);
    }
  });
  const close = async () => { if (closed) return; closed = true; try { if (sessionId) await cdp.call('Target.detachFromTarget', {sessionId}); } finally { await cdp.disconnect(); } };
  const rootIdentity = async () => {
    const tree = await cdp.call('Page.getFrameTree', {}, sessionId), frame = tree?.frameTree?.frame;
    if (!frame?.id || !frame.loaderId) fail('native root frame identity is unavailable');
    const url = new URL(frame.url);
    if (frame.urlFragment !== undefined) url.hash = frame.urlFragment;
    lastRootFrame = {targetId, frameId:frame.id, loaderId:frame.loaderId, url:url.href};
    const context = contexts.get(frame.id);
    if (!context?.uniqueId) return null;
    const document = await cdp.call('DOM.getDocument', {depth:0, pierce:false}, sessionId);
    if (!document?.root?.backendNodeId) fail('native document identity is unavailable');
    return {...lastRootFrame, contextUniqueId:context.uniqueId, backendNodeId:document.root.backendNodeId};
  };
  const evaluateFixed = async (expression, identity) => {
    const result = await cdp.call('Runtime.evaluate', {expression, uniqueContextId:identity.contextUniqueId, returnByValue:true, silent:true, timeout:1500}, sessionId);
    if (result.exceptionDetails || !result.result || !Object.hasOwn(result.result, 'value')) fail('fixed fixture observation failed');
    return result.result.value;
  };
  const readStateChecked = async () => {
    if (closed) fail('observer is closed');
    await checkBrowser(pin, browser);
    const before = await rootIdentity();
    if (!before) {
      if (!initialIdentity && lastRootFrame.url === initialURL.href || navigationArmed && !navigated && lastRootFrame.url === nextURL.href) return null;
      fail('native context disappeared without its expected owned navigation');
    }
    const url = new URL(before.url), baseURL = new URL(url); baseURL.hash = '';
    const atInitial = baseURL.href === initialURL.href && ['', '#scroll-target'].includes(url.hash);
    const atNext = nextURL && before.url === nextURL.href;
    if (!atInitial && !(atNext && navigationArmed)) fail('native target left the owned fixture URL');
    if (currentIdentity && !sameDocument(before, currentIdentity) && !(atNext && navigationArmed && !navigated)) fail('native document changed without its one expected navigation');
    const value = await evaluateFixed(fixtureRead, before);
    const after = await rootIdentity();
    if (!after || !sameDocument(before, after)) { if (navigationArmed && !navigated && lastRootFrame.url === nextURL.href) return null; fail('native document changed during observation'); }
    if (value?.invalid) fail('owned fixture getter is not frozen');
    if (!value?.available) { if (!initialIdentity || atNext && navigationArmed && !navigated) return null; fail('owned fixture getter disappeared'); }
    const state = value.snapshot;
    if (value.invalid || state?.runId !== expectedRunId || !state.bootId || value.marker !== state.bootId || value.bodyBoot !== state.bootId || value.url !== before.url || state.documentRole !== (atNext ? 'page-two' : 'main')) fail('frozen fixture getter, runId or root boot marker did not match');
    if (currentIdentity && sameDocument(before, currentIdentity) && state.bootId !== currentBoot) fail('root boot marker changed inside the retained native document');
    if (!initialIdentity) { initialIdentity = {...before}; initialBoot = state.bootId; }
    else if (!sameDocument(before, currentIdentity)) {
      if (state.bootId === initialBoot || before.contextUniqueId === initialIdentity.contextUniqueId || before.loaderId === initialIdentity.loaderId) fail('second page did not have a new native document');
      navigated = true; navigationProof.push({fromBootId:initialBoot, toBootId:state.bootId, targetId, frameId:before.frameId, loaderId:before.loaderId, contextUniqueId:before.contextUniqueId, backendNodeId:before.backendNodeId});
    }
    currentIdentity = {...before}; currentBoot = state.bootId;
    await checkBrowser(pin, browser);
    return state;
  };
  const readState = async ({allowNavigationTo} = {}) => {
    if (allowNavigationTo !== undefined) { if (!nextURL || allowNavigationTo !== nextURL.href) fail('navigation was not the configured owned second page'); navigationArmed = true; }
    try { return await readStateChecked(); }
    catch (error) {
      // Only a native context-disappearance response during the explicitly
      // armed transition is retryable. The fresh root must already be the
      // exact second fixture page on the retained target/frame. No action or
      // failed arbitrary evaluation is replayed; the caller polls the getter.
      if (!error.contextGone || !navigationArmed || navigated || !initialIdentity) throw error;
      await checkBrowser(pin, browser);
      await rootIdentity();
      if (lastRootFrame.url !== nextURL.href || lastRootFrame.targetId !== initialIdentity.targetId || lastRootFrame.frameId !== initialIdentity.frameId) throw error;
      return null;
    }
  };
  let queue = Promise.resolve();
  const serialized = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
  try {
    await cdp.ready;
    const targets = await cdp.call('Target.getTargets');
    const matches = targets.targetInfos.filter(info => info.type === 'page' && info.url === initialURL.href);
    if (matches.length !== 1) fail('exactly one native page must match the owned fixture URL');
    targetId = matches[0].targetId;
    ({sessionId} = await cdp.call('Target.attachToTarget', {targetId, flatten:true}));
    if (!sessionId) fail('owned target observer attachment failed');
    await cdp.call('Page.enable', {}, sessionId);
    await cdp.call('Runtime.enable', {}, sessionId);
    while (!initialIdentity && Date.now() < deadline) { await readState(); if (!initialIdentity) await delay(50); }
    if (!initialIdentity) fail('owned fixture getter did not become available');
  } catch (error) { await close().catch(() => {}); throw error; }
  return Object.freeze({
    readFixtureState: options => serialized(() => readState(options)),
    readRootRect: selector => serialized(async () => {
      if (!selectors.has(selector)) fail('root geometry selector is not allowed');
      if (!await readState()) return null;
      const identity = {...currentIdentity};
      const expression = `(() => {const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`;
      const rect = await evaluateFixed(expression, identity), after = await rootIdentity();
      if (!after || !sameDocument(identity, after)) fail('native document changed during geometry observation');
      return rect;
    }),
    identityProof: () => ({kind:'owned-native-cdp', nativeProcessPid:pin.identity.pid, nativeStartTicks:pin.identity.startTicks, binarySha256:pin.binarySha256,
      browserProcessPid:browser.identity.pid, browserStartTicks:browser.identity.startTicks, profilePathSha256:hash(browser.profile), activePortFileSha256:browser.fileHash,
      targetId, fixtureRunId:expectedRunId, rootBootId:initialBoot, initialDocument:{...initialIdentity}, currentDocument:{...currentIdentity}, navigations:structuredClone(navigationProof), closed}),
    close: () => serialized(close),
  });
}
