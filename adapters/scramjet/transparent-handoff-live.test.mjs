import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {once} from 'node:events';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, readFile, writeFile, rm, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, dirname, basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash, randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const root = fileURLToPath(new URL('../..', import.meta.url));
const adapterRoot = join(root, 'adapters/scramjet');
const fixtureURL = 'https://demo.invalid/fixture';
const runFile = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');

function fixtureApplication() {
  const tabEntries = () => Array.from({length: sessionStorage.length}, (_, i) => sessionStorage.key(i)).sort().map(name => ({name, value: sessionStorage.getItem(name)}));
  document.querySelector('#first-session').textContent = JSON.stringify(tabEntries());
  const request = pending => new Promise((resolve, reject) => {
    pending.onsuccess = () => resolve(pending.result); pending.onerror = () => reject(pending.error);
  });
  const complete = transaction => new Promise((resolve, reject) => {
    transaction.oncomplete = resolve; transaction.onerror = transaction.onabort = () => reject(transaction.error || Error('Transaction aborted'));
  });
  async function snapshot() {
    const state = await collectStorage();
    document.querySelector('#snapshot').textContent = JSON.stringify(state);
    document.querySelector('#session-snapshot').textContent = JSON.stringify(tabEntries());
    document.body.dataset.ready = state.indexedDB.length ? 'seeded' : 'empty';
  }
  document.querySelector('#seed').onclick = async () => {
    try {
      const opening = indexedDB.open('handoff@rich', 4);
      opening.onupgradeneeded = () => {
        const store = opening.result.createObjectStore('records', {keyPath: 'id', autoIncrement: true});
        store.createIndex('by-tags', 'tags', {multiEntry: true});
        opening.result.createObjectStore('empty-after-high', {autoIncrement: true});
        opening.result.createObjectStore('exhausted', {autoIncrement: true});
      };
      const database = await request(opening);
      const buffer = new ArrayBuffer(16); new Uint8Array(buffer).set([0, 7, 255, 19]);
      const resizable = new ArrayBuffer(8, {maxByteLength: 16});
      const value = {
        id: 7, tags: ['red', 'green'], buffer, view: new Uint16Array(buffer, 2, 4), dataView: new DataView(buffer, 1, 8),
        resizable, tracking: new Uint8Array(resizable), fixed: new Uint8Array(resizable, 0, 8),
        blob: new Blob([new Uint8Array([0, 255, 7])], {type: 'application/octet-stream'}),
        file: new File(['handoff file'], 'name.txt', {type: 'text/plain', lastModified: 12345}),
        date: new Date('2020-01-02T03:04:05.000Z'), regexp: /handoff/gi, bigint: 9007199254740995n,
        map: new Map(), set: new Set(), nan: NaN, negativeZero: -0, missing: undefined
      };
      value.self = value; value.map.set(value, 'cycle'); value.set.add(value);
      Object.defineProperty(value, '__proto__', {value: {safe: true}, enumerable: true});
      const transaction = database.transaction(['records', 'empty-after-high', 'exhausted'], 'readwrite');
      const done = complete(transaction);
      transaction.objectStore('records').put(value);
      transaction.objectStore('records').put({id: 100000}); transaction.objectStore('records').delete(100000);
      transaction.objectStore('empty-after-high').put('retired', 9000); transaction.objectStore('empty-after-high').clear();
      transaction.objectStore('exhausted').put('retired', 9007199254740992); transaction.objectStore('exhausted').clear();
      await done; database.close();
      const unnamed = await request(indexedDB.open('', 2)); unnamed.close();
      localStorage.setItem('handoff', 'native complete state');
      localStorage.setItem('', 'empty key'); localStorage.setItem('__proto__', 'literal proto key');
      sessionStorage.setItem('tab-handoff', 'native tab state'); sessionStorage.setItem('', 'empty tab key');
      sessionStorage.setItem(String.fromCharCode(0xd800, 0xdc00), String.fromCharCode(0xdfff));
      document.cookie = 'fixture_script=client; Path=/; Secure; SameSite=Lax';
      await snapshot();
    } catch (error) { document.querySelector('#failure').textContent = error.name + ': ' + error.message; }
  };
  document.querySelector('#mutate').onclick = async () => {
    document.body.dataset.ready = 'mutating';
    localStorage.setItem('handoff', localStorage.getItem('handoff') + '|local mutation');
    sessionStorage.setItem('tab-handoff', sessionStorage.getItem('tab-handoff') + '|local mutation');
    await snapshot();
  };
  snapshot().catch(error => { document.querySelector('#failure').textContent = error.name + ': ' + error.message; });
}

async function listen(server) {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {server, port: server.address().port, close: async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }};
}
async function reservePort() {
  return listen(net.createServer());
}
async function waitFor(check, description, milliseconds = 30000) {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) { if (await check()) return; await delay(100); }
  throw Error(description);
}
function cleanEnv() {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (/^(DOM_MIRROR_|DOM_POOL_|DOM_GO_|CLIENT_FIRST_|NODE_EXTRA_CA_CERTS$)/.test(key)) delete env[key];
  return env;
}
async function startProcess(command, args, env, cwd, kind, diagnostics, privateLogs) {
  const child = spawn(command, args, {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
  const entry = {kind, started: false, stdoutBytes: 0, stderrBytes: 0}; diagnostics.push(entry);
  const retained = []; let retainedBytes = 0; privateLogs.set(kind, retained);
  const keep = bytes => { if (retainedBytes < 131072) { const part = bytes.subarray(0, 131072 - retainedBytes); retained.push(part); retainedBytes += part.length; } };
  child.stdout.on('data', bytes => { entry.stdoutBytes += bytes.length; keep(bytes); });
  child.stderr.on('data', bytes => { entry.stderrBytes += bytes.length; keep(bytes); });
  child.on('exit', (code, signal) => { entry.exitCode = code; entry.exitSignal = signal; });
  await new Promise((resolve, reject) => {
    child.once('spawn', () => { entry.started = true; resolve(); });
    child.on('error', error => {
      entry.errorCode = typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : 'CHILD_ERROR';
      reject(new Error(kind + ' child could not start'));
    });
  });
  return child;
}
async function stopProcess(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit'), delay(12000)]);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
}
async function chromeDescendants(parent) {
  const rows = new Map();
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = await readFile('/proc/' + name + '/status', 'utf8');
      const ppid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]);
      const command = await readFile('/proc/' + name + '/cmdline', 'utf8');
      rows.set(Number(name), {ppid, chrome: /(?:^|\/)chrome(?:\x00|$)|google-chrome/.test(command.split('\x00')[0])});
    } catch {}
  }
  const descendants = new Set([parent]); let changed = true;
  while (changed) { changed = false; for (const [pid, row] of rows) if (!descendants.has(pid) && descendants.has(row.ppid)) { descendants.add(pid); changed = true; } }
  return [...descendants].filter(pid => rows.get(pid)?.chrome).length;
}
async function evaluateOwnedGoFixture(parent, url, expression) {
  // Read or mutate only this fixture's exact native target. Pending returns
  // reject viewer input, so owned CDP also models a real background write.
  const rows = new Map();
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = await readFile('/proc/' + name + '/status', 'utf8');
      const args = (await readFile('/proc/' + name + '/cmdline', 'utf8')).split('\0');
      rows.set(Number(name), {ppid: Number(status.match(/^PPid:\s+(\d+)/m)?.[1]), args});
    } catch {}
  }
  const descendants = new Set([parent]); let changed = true;
  while (changed) { changed = false; for (const [pid, row] of rows) if (!descendants.has(pid) && descendants.has(row.ppid)) { descendants.add(pid); changed = true; } }
  const roots = [...rows].filter(([pid, {args}]) => descendants.has(pid) && /(?:^|\/)chrome$|google-chrome/.test(args[0]) &&
    !args.some(arg => arg.startsWith('--type=')) && args.includes('--remote-debugging-port=0') && args.some(arg => arg.startsWith('--user-data-dir=')));
  assert.equal(roots.length, 1, 'CDP mutation requires exactly one test-owned Chrome root');
  const profile = roots[0][1].args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  const endpoint = 'http://127.0.0.1:' + port;
  const targets = await (await fetch(endpoint + '/json/list', {signal: AbortSignal.timeout(5000)})).json();
  const pages = targets.filter(target => target.type === 'page' && target.url === url);
  assert.equal(pages.length, 1, 'CDP mutation requires the exact owned fixture page');
  const socketURL = new URL(pages[0].webSocketDebuggerUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(socketURL.hostname) && Number(socketURL.port) === port && socketURL.pathname.startsWith('/devtools/page/'));
  const socket = new WebSocket(socketURL);
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Owned fixture mutation timed out')), 5000);
      socket.addEventListener('error', () => reject(Error('Owned fixture CDP connection failed')), {once: true});
      socket.addEventListener('open', () => socket.send(JSON.stringify({id: 1, method: 'Runtime.evaluate', params: {
        expression: `(()=>{if(location.href!==${JSON.stringify(url)})throw Error('Fixture target changed');return (${expression})})()`,
        returnByValue: true
      }})), {once: true});
      socket.addEventListener('message', event => { const response = JSON.parse(String(event.data)); if (response.id === 1) resolve(response); });
    });
    assert.equal(result.error, undefined); assert.equal(result.result?.exceptionDetails, undefined);
    return result.result?.result?.value;
  } finally { clearTimeout(timer); socket.close(); }
}
async function mutateOwnedGoFixture(parent, url, key, value) {
  const expression = `(()=>{localStorage.setItem(${JSON.stringify(key)},${JSON.stringify(value)});return localStorage.getItem(${JSON.stringify(key)})===${JSON.stringify(value)}})()`;
  assert.equal(await evaluateOwnedGoFixture(parent, url, expression), true, 'the original Go context must contain the changed value');
}
async function scopedNativeSessionState(page, scope) {
  return page.evaluate(async scope => {
    const [codec, {createStorageBridge}] = await Promise.all([import('/storage-transfer.js'), import('/storage-bridge.js')]);
    return createStorageBridge(codec).collectSessionStorage(scope);
  }, scope);
}
async function scopedNativeState(observer, scope) {
  return observer.evaluate(async scope => {
    const [codec, {createStorageBridge}] = await Promise.all([import('/storage-transfer.js'), import('/storage-bridge.js')]);
    return createStorageBridge(codec).collect(scope);
  }, scope);
}
async function scopedNativeCounts(observer, scope) {
  return observer.evaluate(async scope => {
    const prefix = '__dombrowser_storage_v2__|' + scope + '|';
    return {
      databases: (await indexedDB.databases()).filter(database => database.name.startsWith(prefix)).length,
      localKeys: Array.from({length: localStorage.length}, (_, index) => localStorage.key(index)).filter(key => key.startsWith(prefix)).length
    };
  }, scope);
}
async function scopedCookieState(observer, scope) {
  return observer.evaluate(async scope => {
    const name = '__scramjet_controller:' + scope;
    if (!(await indexedDB.databases()).some(database => database.name === name)) return {exists: false, count: 0};
    const request = pending => new Promise((resolve, reject) => {
      pending.onsuccess = () => resolve(pending.result); pending.onerror = () => reject(pending.error);
    });
    const database = await request(indexedDB.open(name));
    try {
      const transaction = database.transaction('state', 'readonly');
      const raw = await request(transaction.objectStore('state').get('cookies'));
      const {cookiesToStorageState} = await import('/cookie-bridge.mjs');
      if (raw === undefined) return {exists: true, count: 0};
      if (!raw || typeof raw.cookies !== 'string' || !Number.isFinite(raw.updatedAt)) throw Error('Invalid persisted controller cookie envelope');
      return {exists: true, raw, count: cookiesToStorageState(JSON.parse(raw.cookies)).length};
    } finally { database.close(); }
  }, scope);
}
async function holdScopedDatabase(observer, scope) {
  await observer.evaluate(async scope => {
    const names = (await indexedDB.databases()).filter(db => db.name.startsWith('__dombrowser_storage_v2__|' + scope + '|'));
    const opening = indexedDB.open(names[0].name);
    globalThis.fixtureHeldDatabase = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error);
    });
  }, scope);
}
async function releaseScopedDatabase(observer) {
  await observer.evaluate(() => { globalThis.fixtureHeldDatabase?.close(); delete globalThis.fixtureHeldDatabase; });
}
async function retirementFlag(observer, scope) {
  return observer.evaluate(scope => localStorage.getItem('dombrowser:retired-storage:v2:' + scope), scope);
}
async function ledgerContains(page, scope, key) {
  return page.evaluate(({scope,key}) => JSON.parse(sessionStorage.getItem(key))?.scopes?.includes(scope) ?? false, {scope,key});
}
function mint(socketPath, url) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({url}));
    const request = http.request({socketPath, path: '/new', method: 'POST', headers: {'Content-Type': 'application/json', 'Content-Length': data.length}}, response => {
      let raw = ''; response.on('data', part => { raw += part; }); response.on('end', () => {
        if (response.statusCode !== 200) return reject(Error('Fixture mint HTTP ' + response.statusCode));
        try { resolve(JSON.parse(raw).url); } catch { reject(Error('Invalid fixture mint response')); }
      });
    }); request.on('error', reject); request.end(data);
  });
}
async function changeMode(page, selector) {
  await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
  await page.locator(selector).click();
}
async function localSnapshot(page) {
  const frame = page.frameLocator('#page');
  await frame.locator('body[data-ready=seeded]').waitFor({timeout: 30000});
  assert.equal(await frame.locator('#failure').textContent(), '');
  return JSON.parse(await frame.locator('#snapshot').textContent());
}

test('transparent first-party Go and original Scramjet UI preserve persistent and tab storage through DOM and Screen handoffs', {timeout: 300000}, async () => {
  const binary = resolve(process.env.DOM_GO_TEST_BINARY || '/missing/DOM_GO_TEST_BINARY');
  const assets = resolve(process.env.DOM_GO_TEST_ASSETS || '/missing/DOM_GO_TEST_ASSETS');
  const report = {scope: 'actual first-party consumer; native cross-origin Go partitions are a separate gate', diagnosticOverlay: process.env.DOM_STORAGE_UI_DIAGNOSTIC === '1', success: false, dialogs: 0, cycles: [], children: [], restoreDiagnostics: [], browserErrors: [], overlayResponses: 0};
  let directory, tlsFixture, egress, frontReservation, engineReservation, go, adapter, browser, context, page, observer;
  const observed = {hellos: [], handoffs: [], forwardCompletes: [], forwardAborts: [], returns: [], completes: [], cancels: [], scopes: []};
  const jobs = [], privateLogs = new Map();
  const allCases = ['drift', 'quota', 'stale', 'lost-ack'];
  const forwardOnly = process.env.DOM_STORAGE_UI_FORWARD_ONLY === '1';
  const cases = forwardOnly ? [] : process.env.DOM_STORAGE_UI_CASE ? allCases.filter(value => value === process.env.DOM_STORAGE_UI_CASE) : allCases;
  assert.ok(forwardOnly || cases.length, 'unknown storage consumer scenario');
  report.forwardOnly = forwardOnly;
  let latestClientLaunch, sessionReadbackError, expectedSession = [];
  const expectedTabEnvelope = () => ({version: 1, origins: expectedSession.length ? [{origin: new URL(fixtureURL).origin, entries: expectedSession}] : []});
  async function checkSessionBeforeAck(route) {
    const request = route.request(), scope = request.postDataJSON().storageScope;
    assert.deepEqual(await scopedNativeSessionState(request.frame().page(), scope), expectedTabEnvelope(), 'same-tab native sessionStorage differs before disposal ACK');
    report.nativeSessionReadbacks = (report.nativeSessionReadbacks || 0) + 1;
  }
  function observePage(target) {
    target.on('request', request => {
      const url = new URL(request.url()), authorization = request.headers().authorization;
      if (url.pathname === '/hello' && authorization?.startsWith('Client '))
        latestClientLaunch = url.origin + '/#' + encodeURIComponent(authorization.slice(7));
    });
    target.on('pageerror', error => { if (report.browserErrors.length < 10) report.browserErrors.push({name: error.name, message: error.message.slice(0, 250)}); });
    target.on('dialog', dialog => { report.dialogs++; void dialog.dismiss(); });
    target.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (!['/hello', '/handoff', '/complete-handoff', '/abort-handoff', '/view-api/return-client', '/complete-return', '/cancel-return'].includes(path)) return;
      const key = {'/hello': 'hellos', '/handoff': 'handoffs', '/complete-handoff': 'forwardCompletes', '/abort-handoff': 'forwardAborts', '/view-api/return-client': 'returns', '/complete-return': 'completes', '/cancel-return': 'cancels'}[path];
      const entry = {status: response.status()}; observed[key].push(entry);
      jobs.push(response.json().then(body => {
        if (path === '/hello' && body.storageScope) observed.scopes.push(body.storageScope);
        if (path === '/view-api/return-client' && typeof body.viewer_url === 'string') latestClientLaunch = body.viewer_url;
        if (typeof body.code === 'string') entry.code = body.code;
        if (typeof body.phase === 'string') entry.phase = body.phase;
        if (typeof body.handoffStatus === 'string') entry.handoffStatus = body.handoffStatus;
        if (typeof body.retiredStorageScope === 'string') entry.retiredDestinationConfirmed = true;
        if (path === '/hello') { entry.hasBootstrap = !!body.bootstrap; entry.instanceDigest = hash(response.request().headers()['x-client-instance'] || ''); }
        if (path === '/hello' && body.bootstrap) entry.bootstrap = {version: body.bootstrap.storageVersion, origins: body.bootstrap.origins?.length, cookies: Object.keys(body.bootstrap.cookies || {}).length};
      }).catch(() => undefined));
    });
  }
  try {
    report.binarySha256 = hash(await readFile(binary));
    report.storageAssetSha256 = hash(await readFile(join(assets, 'storage.js')));
    report.binary = binary; report.assets = assets;
    directory = await mkdtemp(join(tmpdir(), 'dombrowser-transparent-'));
    const key = join(directory, 'fixture.key'), certificate = join(directory, 'fixture.pem');
    await runFile('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', certificate,
      '-subj', '/CN=demo.invalid', '-addext', 'subjectAltName=DNS:demo.invalid', '-days', '1'], {timeout: 15000});
    const codec = await readFile(join(root, 'engine/storage-transfer.js'), 'utf8');
    const html = network => '<!doctype html><meta charset="utf-8"><title>Transparent storage fixture</title><h1>Transparent storage fixture</h1>' +
      '<input id="airlock" aria-label="Airlock test">' +
      '<button id="seed">Seed native storage</button><button id="mutate">Mutate current local state</button><pre id="network">' + JSON.stringify(network) + '</pre><pre id="snapshot"></pre><pre id="session-snapshot"></pre><pre id="first-session"></pre><output id="failure"></output>' +
      '<script type="module">' + codec + '\n(' + fixtureApplication.toString() + ')();</script>';
    let responseCount = 0;
    const fixturePath = join(directory, 'fixture.html'); await writeFile(fixturePath, html({nativeFixture: true}));
    tlsFixture = await listen(https.createServer({key: await readFile(key), cert: await readFile(certificate)}, (request, response) => {
      if (request.url !== '/fixture') return response.writeHead(404).end();
      responseCount++;
      const cookie = request.headers.cookie || '';
      const headers = {'Content-Type': 'text/html; charset=utf-8'};
      if (responseCount === 1) headers['Set-Cookie'] = [
        'fixture_http=ordinary; Path=/; HttpOnly; Secure; SameSite=Lax',
        'fixture_partition=partitioned; Path=/; HttpOnly; Secure; SameSite=None; Partitioned'
      ];
      response.writeHead(200, headers).end(html({ordinary: cookie.includes('fixture_http=ordinary'), partitioned: cookie.includes('fixture_partition=partitioned'), script: cookie.includes('fixture_script=client')}));
    }));
    const proxy = http.createServer((_request, response) => response.writeHead(403).end());
    proxy.on('connect', (request, socket, head) => {
      if (request.url !== 'demo.invalid:443') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const upstream = net.connect(tlsFixture.port, '127.0.0.1');
      upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
      upstream.on('connect', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head); socket.pipe(upstream); upstream.pipe(socket); });
      socket.on('close', () => upstream.destroy());
    });
    egress = await listen(proxy);
    frontReservation = await reservePort(); engineReservation = await reservePort();
    const frontPort = frontReservation.port, enginePort = engineReservation.port;
    const clientURL = 'http://127.0.0.1:' + frontPort, mirrorURL = 'http://localhost:' + frontPort, engineURL = 'http://127.0.0.1:' + enginePort;
    const secret = randomBytes(32).toString('hex'), tokenFile = join(directory, 'client.token'), mcpTokenFile = join(directory, 'mcp.token');
    await writeFile(tokenFile, secret, {mode: 0o600}); await writeFile(mcpTokenFile, randomBytes(32).toString('hex'), {mode: 0o600});
    await engineReservation.close(); engineReservation = undefined;
    go = await startProcess(binary, ['--listen', '127.0.0.1:' + enginePort, '--fixture', fixturePath, '--next', fixturePath,
      '--sites', join(root, 'engine/sites.json'),
      '--rrweb', join(root, 'engine/node_modules/rrweb/dist/rrweb.umd.min.cjs'), '--canonical-assets', assets, '--public-web',
      '--client-token-file', tokenFile, '--mcp-token-file', mcpTokenFile, '--resource-origin', mirrorURL, '--public-base', mirrorURL],
    {...cleanEnv(), GOMAXPROCS: '2', DOM_MIRROR_FRAME_DOM: '1', DOM_MIRROR_NATIVE_MEDIA: '1', DOM_MIRROR_CHROME_IDLE_MS: '200', DOM_MIRROR_PROFILE_DIR: join(directory, 'profiles')}, root, 'go', report.children, privateLogs);
    await waitFor(async () => { assert.equal(go.exitCode, null, 'isolated Go child exited'); try { return (await fetch(engineURL + '/healthz')).ok; } catch { return false; } }, 'isolated Go startup failed');
    const capacity = async () => {
      const response = await fetch(engineURL + '/internal/client/capacity', {method: 'POST', headers: {Authorization: 'Engine ' + secret, 'Content-Type': 'application/json'}, body: '{}'});
      assert.equal(response.status, 200); return response.json();
    };
    await frontReservation.close(); frontReservation = undefined;
    adapter = await startProcess(process.execPath, ['viewer-server.mjs'], {...cleanEnv(), PORT: String(frontPort), CLIENT_FIRST_ORIGIN: clientURL,
      CLIENT_FIRST_MIRROR_ORIGIN: mirrorURL, CLIENT_FIRST_SOCKET: join(directory, 'control.sock'), CLIENT_FIRST_HANDOFF: '1',
      CLIENT_FIRST_IDLE_RETURN_MS: '300000', CLIENT_FIRST_SWEEP_MS: '500', DOM_GO_ENGINE_URL: engineURL, DOM_GO_ENGINE_TOKEN_FILE: tokenFile,
      DOM_MIRROR_RESOURCE_ORIGIN: mirrorURL, DOM_MIRROR_UPSTREAM_PROXY: 'http://127.0.0.1:' + egress.port, NODE_EXTRA_CA_CERTS: certificate}, adapterRoot, 'adapter', report.children, privateLogs);
    await waitFor(async () => { assert.equal(adapter.exitCode, null, 'isolated adapter child exited'); try { return (await fetch(clientURL)).ok; } catch { return false; } }, 'isolated viewer startup failed');
    const launch = await mint(join(directory, 'control.sock'), fixtureURL);
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true, args:['--enable-features=WebMCPTesting']});
    context = await browser.newContext({viewport: {width: 1100, height: 800}});
    await context.route('**/complete-return', async route => {
      try { await checkSessionBeforeAck(route); await route.continue(); }
      catch (error) { sessionReadbackError = error; await route.abort().catch(() => undefined); }
    });
    page = await context.newPage();
    observePage(page);
    if (report.diagnosticOverlay) {
      await page.exposeFunction('__fixtureRestoreDiagnostic', value => { report.restoreDiagnostics.push(value); });
      await page.route('**/viewer.js*', async route => {
        if (new URL(route.request().url()).pathname !== '/viewer.js') return route.continue();
        const response = await route.fetch(); let source = await response.text();
        const needle = /\}\s*catch\(error\)\s*\{\s*if\(data\.phase==='returning'\)return abandonRestore\(data\);/g;
        if ([...source.matchAll(needle)].length !== 1) {
          report.overlayGuardFailure = true;
          await route.fulfill({response}); return;
        }
        report.overlayResponses++;
        const diagnostic = `}catch(error){
   const diagnostic={name:String(error.name),message:String(error.message).slice(0,250)};
   try{
    const expected=storageSnapshot(data.bootstrap),actual=storageSnapshot(await storageBridge.collect(storageScope));
    const actualCookies=cookieState(JSON.parse(controller.cookieJar.dump())),expectedCookies=cookieState(data.bootstrap.cookies);
    const paths=(first,second)=>{const out=[];const visit=(a,b,path)=>{if(out.length>=24||a===b)return;if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b)){out.push(path);return}for(const key of new Set([...Object.keys(a),...Object.keys(b)]))visit(a[key],b[key],path+'.'+key)};visit(first,second,'root');return out};
    const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalJSON(value)))),byte=>byte.toString(16).padStart(2,'0')).join('');
    diagnostic.storageDiffPaths=paths(expected,actual);diagnostic.cookieDiffPaths=paths(expectedCookies,actualCookies);
    diagnostic.expectedStorageDigest=await digest(expected);diagnostic.actualStorageDigest=await digest(actual);
    diagnostic.expectedCookieDigest=await digest(expectedCookies);diagnostic.actualCookieDigest=await digest(actualCookies);
    diagnostic.expectedOrigins=expected.origins.length;diagnostic.actualOrigins=actual.origins.length;
    diagnostic.expectedCookies=expectedCookies.length;diagnostic.actualCookies=actualCookies.length;
   }catch(inspect){diagnostic.inspectionError=String(inspect.name)+': '+String(inspect.message).slice(0,150)}
   await globalThis.__fixtureRestoreDiagnostic(diagnostic);
   if(data.phase==='returning')return abandonRestore(data);`;
        source = source.replace(needle, diagnostic);
        await route.fulfill({response, body: source});
      });
    }
    await page.goto(launch);
    await page.locator('body[data-phase=client]').waitFor({timeout: 30000});
    await page.frameLocator('#page').locator('#seed').click();
    let expected = await localSnapshot(page);
    expectedSession = JSON.parse(await page.frameLocator('#page').locator('#session-snapshot').textContent());
    assert.equal(expectedSession.length, 3);
    observer = await context.newPage();
    await observer.goto(clientURL + '/fixture-storage-observer');
    assert.equal(await observer.locator('body[data-phase]').count(), 0, 'native observer must not start another browser session');
    await page.bringToFront();
    report.seedSnapshot = {sha256: hash(JSON.stringify(expected)), databases: expected.indexedDB.length, records: expected.indexedDB.reduce((n, db) => n + db.stores.reduce((m, store) => m + store.records.length, 0), 0)};
    assert.equal(expected.storageVersion, 2); assert.equal(expected.indexedDB.length, 2);
    const stores = expected.indexedDB.find(database => database.name === 'handoff@rich').stores;
    assert.equal(stores.find(store => store.name === 'records').nextKey, 100001);
    assert.equal(stores.find(store => store.name === 'empty-after-high').nextKey, 9001);
    assert.equal(stores.find(store => store.name === 'exhausted').keyGeneratorExhausted, true);
    const initial = await capacity(); assert.equal(initial.sessions, 0); assert.equal(await chromeDescendants(go.pid), 0);
    // Exercise refusals through the original viewer before any successful
    // transfer. The same attached iframe and JS object must survive.
    await page.evaluate(() => {
      window.__handoffSourceElement = document.querySelector('#page');
      window.__handoffSourceWindow = window.__handoffSourceElement.contentWindow;
      window.__handoffSourceWindow.__handoffHeapSentinel = {preserved: true};
    });
    const sourceStillAlive = () => page.evaluate(() =>
      window.__handoffSourceElement === document.querySelector('#page') &&
      window.__handoffSourceElement.isConnected &&
      window.__handoffSourceWindow === window.__handoffSourceElement.contentWindow &&
      window.__handoffSourceWindow.__handoffHeapSentinel?.preserved === true);
    const sourceDocument = () => page.frameLocator('#page').locator('html');
    report.localSourceGuards = [];
    // A competing ordinary Local tab must refuse before /hello can take the
    // server owner away from the still-running original website.
    {
      const duplicate = await context.newPage(); observePage(duplicate);
      let duplicateHellos = 0;
      duplicate.on('request', request => { if (new URL(request.url()).pathname === '/hello') duplicateHellos++; });
      try {
        await duplicate.goto(latestClientLaunch);
        await duplicate.locator('body[data-phase=failed]').waitFor({timeout: 15000});
        assert.equal(duplicateHellos, 0, 'a duplicate capability must be refused before hello');
        assert.equal(await sourceStillAlive(), true, 'competing Local tab replaced the original website realm');
        assert.deepEqual(await localSnapshot(page), expected, 'competing Local tab changed original native data');
        assert.equal((await capacity()).sessions, 0);
        report.localSourceGuards.push({reason: 'competing Local tab', sourcePreserved: true, serverContexts: 0, helloRequests: 0});
      } finally { await duplicate.close(); await page.bringToFront(); }
    }
    const guards = [
      {name: 'teardown handler', seed: () => sourceDocument().evaluate(() => {
        globalThis.fixtureTeardown = () => sessionStorage.setItem('handoff-runtime-guard', 'synthetic draft');
        addEventListener('pagehide', globalThis.fixtureTeardown);
      }), clear: () => sourceDocument().evaluate(() => { removeEventListener('pagehide', globalThis.fixtureTeardown); delete globalThis.fixtureTeardown; })},
      // A historical cache is seeded by an independent native observer. Guest
      // cache activity intentionally latches this scope as unsafe even after
      // deletion, so the shared fixture must not manufacture a reset of it.
      {name: 'CacheStorage', seed: () => observer.evaluate(origin => caches.open(origin+'@handoff-runtime-guard'), new URL(fixtureURL).origin),
        clear: () => observer.evaluate(origin => caches.delete(origin+'@handoff-runtime-guard'), new URL(fixtureURL).origin)},
      {name: 'unsaved form', seed: () => sourceDocument().evaluate(() => {
        const input = document.createElement('input'); input.id = 'handoff-runtime-guard'; input.value = 'unsaved synthetic draft'; document.body.append(input);
      }), clear: () => sourceDocument().evaluate(() => document.querySelector('#handoff-runtime-guard').remove())}
    ];
    for (const guard of guards) {
      await guard.seed();
      await changeMode(page, '#mode-dom');
      await page.locator('body[data-phase=client]').waitFor({timeout: 30000});
      assert.equal(await sourceStillAlive(), true, guard.name + ' refusal destroyed the original source');
      assert.equal((await capacity()).sessions, 0);
      assert.equal(observed.handoffs.length, 0, 'unsupported state reached the server handoff endpoint');
      await guard.clear();
      report.localSourceGuards.push({reason: guard.name, sourcePreserved: true, serverContexts: 0});
    }
    // A native destination cannot retain unpaired-surrogate tab-storage keys.
    // This explicit refusal must preserve the original Local realm and data.
    const unsupportedNativeImportIndex = observed.handoffs.length;
    await sourceDocument().evaluate(() => {
      sessionStorage.setItem(String.fromCharCode(0xd800), 'first unsupported key');
      sessionStorage.setItem(String.fromCharCode(0xd801), 'second unsupported key');
    });
    await changeMode(page, '#mode-dom');
    await page.locator('body[data-phase=client]').waitFor({timeout: 30000});
    assert.equal(await sourceStillAlive(), true, 'unsupported native import replaced the original Local realm');
    assert.equal((await capacity()).sessions, 0, 'unsupported native keys allocated a Go context');
    assert.equal(await chromeDescendants(go.pid), 0, 'unsupported native keys launched Chrome');
    assert.equal(observed.handoffs.length, unsupportedNativeImportIndex + 1);
    await Promise.all(jobs);
    const refused=observed.handoffs[unsupportedNativeImportIndex];
    assert.ok(refused.status >= 400 || (refused.status === 200 && refused.phase === 'client' && refused.handoffStatus === 'aborted'), 'unsupported native import lacks an explicit refusal');
    assert.deepEqual(await sourceDocument().evaluate(() => [
      sessionStorage.getItem(String.fromCharCode(0xd800)), sessionStorage.getItem(String.fromCharCode(0xd801))
    ]), ['first unsupported key', 'second unsupported key'], 'refusal changed either original raw key');
    await sourceDocument().evaluate(() => {
      sessionStorage.removeItem(String.fromCharCode(0xd800));
      sessionStorage.removeItem(String.fromCharCode(0xd801));
    });
    assert.deepEqual(await localSnapshot(page), expected, 'refused native import changed supported persistent storage');
    report.localSourceGuards.push({reason: 'unsupported native sessionStorage key', sourcePreserved: true, serverContexts: 0, transferred: false});
    let lateWriteInjected = false;
    const mutateAfterPrepare = async route => {
      const response = await route.fetch();
      const prepared = await response.json();
      report.latePreparation = {status: response.status(), phase: prepared.phase, handoffStatus: prepared.handoffStatus, code: prepared.code};
      if (response.status() === 200 && prepared.phase === 'handoff-prepared') {
        await sourceDocument().evaluate(() => localStorage.setItem('handoff-late-write', 'retained'));
        lateWriteInjected = true;
      }
      await route.fulfill({response});
    };
    await page.route('**/handoff', mutateAfterPrepare);
    try {
      await Promise.all([page.waitForResponse('**/handoff'), changeMode(page, '#mode-dom')]);
      await page.locator('body[data-phase=client]').waitFor({timeout: 45000});
      assert.equal(lateWriteInjected, true, 'fixture did not mutate the source after server preparation');
      assert.equal(await sourceStillAlive(), true, 'late source mutation destroyed its original iframe or heap');
      assert.equal(await sourceDocument().evaluate(() => localStorage.getItem('handoff-late-write')), 'retained');
      await waitFor(async () => (await capacity()).sessions === 0 && await chromeDescendants(go.pid) === 0,
        'cancelled forward handoff retained a server browser', 15000);
      report.localSourceGuards.push({reason: 'late storage write', sourcePreserved: true, serverContexts: 0});
    } finally { await page.unroute('**/handoff', mutateAfterPrepare); }
    await sourceDocument().evaluate(() => localStorage.removeItem('handoff-late-write'));
    assert.deepEqual(await localSnapshot(page), expected);
    const denyRetirementFlags = ({origin}) => {
      if (location.origin !== origin || window !== window.top) return;
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (String(key).startsWith('dombrowser:retired-storage:v2:') && sessionStorage.getItem('fixture:deny-retirement-flags') === '1')
          throw new DOMException('Test-owned retirement metadata quota failure', 'QuotaExceededError');
        return original.call(this, key, value);
      };
    };
    await page.addInitScript(denyRetirementFlags, {origin: clientURL});
    await page.evaluate(denyRetirementFlags, {origin: clientURL});
    for (const scenario of cases) {
      const mode = ['quota', 'lost-ack'].includes(scenario) ? 'pixels' : 'dom';
      if (scenario === 'drift') await page.evaluate(() => sessionStorage.setItem('fixture:deny-retirement-flags', '1'));
      await Promise.all([...jobs]);
      const previousLocalScope = observed.scopes.at(-1);
      assert.match(previousLocalScope, /^[a-f0-9-]{36}$/);
      assert.equal((await scopedNativeCounts(observer, previousLocalScope)).databases, 2, 'old scope must contain the real native databases before transfer');
      if (scenario === 'stale') await holdScopedDatabase(observer, previousLocalScope);
      // Delay a real, successful final forward ACK. The original source realm
      // already has a timer queued to start localStorage, cookie and native IDB
      // writes while that ACK is withheld. A synchronous seal must prevent this
      // task from running until its source realm is retired.
      const checkForwardSeal = !report.forwardSeal;
      let forwardSealError, armedAt = 0, sealCalls = 0;
      const timerEvents = [], timerDelayMs = 3000, ackHoldMs = 3500;
      const timerPrefix = '__dombrowser_forward_seal_fixture__:';
      const consoleObserver = message => {
        const text = message.text();
        if (text.startsWith(timerPrefix)) timerEvents.push(text.slice(timerPrefix.length));
      };
      const armAtPrepared = async route => {
        try {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          assert.equal((await response.json()).phase, 'handoff-prepared');
          armedAt = Date.now();
          await sourceDocument().evaluate((_element, {timerDelayMs, timerPrefix}) => {
            if (document.visibilityState !== 'visible') throw Error('Late-ACK fixture must run in a visible source');
            setTimeout(() => {
              console.info(timerPrefix + 'timer-started');
              localStorage.setItem('handoff-final-ack-timer', 'must never be lost');
              console.info(timerPrefix + 'localStorage-written');
              sessionStorage.setItem('handoff-final-ack-timer', 'must never be lost');
              console.info(timerPrefix + 'sessionStorage-written');
              document.cookie = 'fixture_final_ack=must-not-be-lost; Path=/; Secure; SameSite=Lax';
              console.info(timerPrefix + 'cookie-issued');
              const opening = indexedDB.open('handoff@rich', 4);
              console.info(timerPrefix + 'indexedDB-open-issued');
              opening.onsuccess = () => {
                const database = opening.result;
                const transaction = database.transaction('records', 'readwrite');
                transaction.objectStore('records').put({id: 8, lateAck: 'must never be lost'});
                transaction.oncomplete = transaction.onabort = () => database.close();
              };
            }, timerDelayMs);
          }, {timerDelayMs, timerPrefix});
          await route.fulfill({response});
        } catch (error) {
          forwardSealError = error;
          await route.fulfill({status: 500, contentType: 'application/json', body: JSON.stringify({error: 'Owned final-seal fixture failed'})}).catch(() => undefined);
        }
      };
      const delayFinalAck = async route => {
        try {
          sealCalls++;
          assert.equal(sealCalls, 1, 'one forward switch must issue exactly one completion');
          assert.ok(armedAt > 0 && Date.now() - armedAt < timerDelayMs, 'queued writer ran before the final ACK boundary was reached');
          const response = await route.fetch();
          assert.equal(response.status(), 200, 'the delayed completion must reach the real adapter');
          assert.equal((await response.json()).phase, 'transferred', 'the real adapter must acknowledge ownership');
          const heldAt = Date.now();
          await delay(ackHoldMs);
          assert.ok(Date.now() - armedAt >= timerDelayMs);
          assert.deepEqual(timerEvents, [], 'source writer executed while final ACK was delayed');
          report.forwardSeal = {success: true, timerControlPassed: true, realAdapterAcknowledged: true, synchronousAckHeldMs: Date.now() - heldAt,
            scheduledDelayMs: timerDelayMs, queuedWriters: ['localStorage', 'sessionStorage', 'cookie', 'IndexedDB'], timerEvents: []};
          await route.fulfill({response});
        } catch (error) {
          forwardSealError = error;
          await route.fulfill({status: 500, contentType: 'application/json', body: JSON.stringify({error: 'Owned delayed-ACK fixture failed'})}).catch(() => undefined);
        }
      };
      if (checkForwardSeal) {
        page.on('console', consoleObserver);
        await page.route('**/handoff', armAtPrepared);
        await page.route('**/complete-handoff', delayFinalAck);
      }
      try {
        await page.bringToFront();
        if (checkForwardSeal) {
          assert.equal(await sourceDocument().evaluate((_element, prefix) => new Promise(resolve => setTimeout(() => {
            console.info(prefix + 'control-fired'); resolve(document.visibilityState);
          }, 20)), timerPrefix), 'visible', 'control timer must run in the actual active source');
          await waitFor(() => timerEvents.includes('control-fired'), 'native source timer events were not observed', 5000);
          assert.deepEqual(timerEvents, ['control-fired']); timerEvents.length = 0;
        }
        await changeMode(page, mode === 'dom' ? '#mode-dom' : '#display');
        await page.waitForURL(url => url.origin === mirrorURL && url.pathname === '/view', {timeout: 45000});
        assert.ifError(forwardSealError);
        if (checkForwardSeal) {
          assert.equal(sealCalls, 1);
          await delay(200);
          assert.deepEqual(timerEvents, [], 'detached original source must not resume its queued writer');
          assert.equal(report.forwardSeal?.success, true);
          report.forwardSeal.sourceRealmRetired = true;
        }
      } finally {
        if (checkForwardSeal) {
          await page.unroute('**/handoff', armAtPrepared);
          await page.unroute('**/complete-handoff', delayFinalAck);
          page.off('console', consoleObserver);
        }
      }
      await page.waitForFunction(() => window.DOMBrowserTransport && document.querySelector('#mode-scramjet') && !document.querySelector('#mode-scramjet').disabled, {timeout: 30000});
      assert.equal((await capacity()).sessions, 1); assert.ok(await chromeDescendants(go.pid) > 0);
      const cycle = {mode, scenario, originalGoAlive: true}; report.cycles.push(cycle);
      if (scenario === 'drift') {
        const input = page.frameLocator('#surface iframe').locator('#airlock');
        await input.waitFor({timeout:15000});
        const invoke = (name,args={}) => page.evaluate(async ({name,args}) => {
          const api=document.modelContext,tool=(await api.getTools()).find(t=>t.name===name);
          if(!tool)throw Error('Missing WebMCP tool '+name);
          const result=await api.executeTool(tool,JSON.stringify(args));
          return typeof result==='string'?JSON.parse(result):result;
        },{name,args});
        const tabId=(await invoke('browser_tabs')).find(tab=>tab.active).tabId;
        const target={tabId,selector:'#airlock'};
        assert.ok((await invoke('browser_snapshot',{tabId})).nodes.some(n=>n.selector===target.selector));
        assert.equal((await invoke('browser_click',target)).ok,true);
        for(const text of ['AirlockQA','']) {
          assert.equal((await invoke('browser_type',{...target,text,clear:true})).ok,true);
          await waitFor(async()=>await input.inputValue()===text,'WebMCP input did not reach DOM viewer',5000);
          assert.equal(await evaluateOwnedGoFixture(go.pid,fixtureURL,'document.querySelector("#airlock").value'),text);
        }
        cycle.webMCPReadback=true;
        // Edited documents are deliberately non-transferable, even after clearing the field.
        await input.evaluate(el=>el.dataset.beforeNavigation='1');
        assert.equal((await invoke('browser_navigate',{tabId,url:fixtureURL})).ok,true);
        await page.frameLocator('#surface iframe').locator('#airlock:not([data-before-navigation])').waitFor({timeout:15000});
      }
      const nativeTab = JSON.parse(await evaluateOwnedGoFixture(go.pid, fixtureURL, `JSON.stringify({entries:Array.from({length:sessionStorage.length},(_,i)=>sessionStorage.key(i)).sort().map(name=>({name,value:sessionStorage.getItem(name)})),first:JSON.parse(document.querySelector('#first-session').textContent)})`));
      assert.deepEqual(nativeTab.entries, expectedSession, 'native Go tab must retain the transferred session state');
      assert.deepEqual(nativeTab.first, expectedSession, 'first Go site script must see restored tab state');
      cycle.goSessionStorageEqual = true; cycle.goFirstScriptSessionStorageEqual = true;
      if (scenario === 'stale') {
        assert.deepEqual(await scopedNativeCounts(observer, previousLocalScope), {databases: 1, localKeys: 0}, 'only the actually held native database may remain');
        assert.equal(await retirementFlag(observer, previousLocalScope), '1', 'failed retirement needs a durable retry record before capability rotation');
        cycle.blockedLocalRetirementRecorded = true;
      } else {
        await waitFor(async () => {
          const counts = await scopedNativeCounts(observer, previousLocalScope);
          return counts.databases === 0 && counts.localKeys === 0;
        }, 'confirmed Local-to-Go handoff must retire its previous native storage scope', 15000);
      }
      assert.equal((await scopedCookieState(observer, previousLocalScope)).count, 0, 'confirmed Local-to-Go handoff must clear its previous persisted cookie jar');
      cycle.previousLocalScopeRetired = scenario !== 'stale';
      cycle.previousLocalCookiesCleared = true;
      if (scenario === 'quota') {
        await page.addInitScript(({origin}) => {
          if (location.origin !== origin || window !== window.top) return;
          const original = Storage.prototype.setItem;
          if (sessionStorage.getItem('fixture:quota-fired')) return;
          Storage.prototype.setItem = function (key, value) {
            if (String(key).startsWith('__dombrowser_storage_v2__|') && !sessionStorage.getItem('fixture:quota-fired')) {
              original.call(sessionStorage, 'fixture:quota-fired', '1');
              throw new DOMException('Test-owned destination quota failure', 'QuotaExceededError');
            }
            return original.call(this, key, value);
          };
        }, {origin: clientURL});
        const cancelled = page.waitForResponse(response => new URL(response.url()).pathname === '/cancel-return', {timeout: 60000});
        const completedBefore = observed.completes.length;
        await changeMode(page, '#mode-scramjet');
        assert.equal((await cancelled).status(), 200);
        await page.waitForURL(url => url.origin === mirrorURL && url.pathname === '/view', {timeout: 30000});
        await page.waitForFunction(() => window.DOMBrowserTransport && !document.querySelector('#mode-scramjet').disabled);
        assert.equal((await capacity()).sessions, 1); assert.ok(await chromeDescendants(go.pid) > 0);
        assert.equal(observed.completes.length, completedBefore, 'failed native restore must never acknowledge source disposal');
        cycle.quotaFailureKeptOriginalGo = true;
      }
      let staleReturnScope, staleReturnState, staleReturnCookies, driftError, driftCalls = 0;
      const driftInterceptor = async route => {
        try {
          await checkSessionBeforeAck(route);
          await Promise.all([...jobs]);
          const currentScope = observed.scopes.at(-1);
          if (driftCalls++ === 0) {
            staleReturnScope = currentScope;
            staleReturnState = await scopedNativeState(observer, staleReturnScope);
            staleReturnCookies = await scopedCookieState(observer, staleReturnScope);
            assert.equal(staleReturnCookies.count, 3, 'staged backup must contain all ordinary and partitioned cookie records');
            assert.deepEqual(staleReturnState, {storageVersion: 2, origins: [{origin: new URL(fixtureURL).origin, localStorage: expected.localStorage, indexedDB: expected.indexedDB}]});
            await mutateOwnedGoFixture(go.pid, fixtureURL, 'handoff', 'changed by original Go after local restore');
            expected = structuredClone(expected);
            expected.localStorage.find(item => item.name === 'handoff').value = 'changed by original Go after local restore';
            const response = await route.fetch();
            assert.equal(response.status(), 409);
            assert.equal((await response.json()).code, 'return_restage');
            assert.equal((await capacity()).sessions, 1);
            assert.ok(await chromeDescendants(go.pid) > 0);
            await route.fulfill({response});
          } else {
            assert.equal(driftCalls, 2, 'one known state change should require one refreshed return');
            assert.notEqual(currentScope, staleReturnScope, 'refreshed state needs a separate destination scope');
            assert.deepEqual(await scopedNativeState(observer, staleReturnScope), staleReturnState, 'old staged backup must remain intact until replacement is restored and acknowledged');
            assert.deepEqual(await scopedCookieState(observer, staleReturnScope), staleReturnCookies, 'old staged cookie jar must remain intact until replacement ACK');
            assert.deepEqual(await scopedNativeState(observer, currentScope), {storageVersion: 2, origins: [{origin: new URL(fixtureURL).origin, localStorage: expected.localStorage, indexedDB: expected.indexedDB}]}, 'fresh scope must contain the changed original state before close ACK');
            cycle.driftPreservedOriginalGo = true;
            cycle.stagedBackupRetainedThroughReplacementReadback = true;
            await route.continue();
          }
        } catch (error) {
          driftError = error;
          await route.fulfill({status: 500, contentType: 'application/json', body: JSON.stringify({error: 'Owned drift fixture failed'})}).catch(() => undefined);
        }
      };
      if (scenario === 'drift') await page.route('**/complete-return', driftInterceptor);
      let heldModule, resumeModule, committed, resumeRetry, retryHeld, lostAckError, staleRetryRequest, closingOldOwner = false;
      if (scenario === 'stale') {
        let resolveHeld;
        heldModule = new Promise(resolve => { resolveHeld = resolve; });
        await page.route('**/storage-transfer.js', async route => {
          await new Promise(release => { resumeModule = release; resolveHeld(); });
          await route.continue();
        });
      }
      if (scenario === 'lost-ack') {
        let resolveCommitted, resolveRetry, calls = 0;
        committed = new Promise(resolve => { resolveCommitted = resolve; });
        retryHeld = new Promise(resolve => { resolveRetry = resolve; });
        await page.route('**/complete-return', async route => {
          try {
            await checkSessionBeforeAck(route);
            if (calls++ === 0) {
              const response = await route.fetch();
              assert.equal(response.status(), 200, 'the first ACK must really commit before its response is lost');
              await route.abort('failed'); resolveCommitted();
            } else {
              assert.equal(calls, 2, 'the uncertain successful ACK needs one controlled retry');
              const request = route.request();
              staleRetryRequest = {url: request.url(), headers: request.headers(), body: request.postDataJSON()};
              await new Promise(resolve => { resumeRetry = resolve; resolveRetry(); });
              if (!closingOldOwner) await route.continue();
            }
          } catch (error) {
            if (!closingOldOwner) lostAckError = error;
            resolveCommitted(); resolveRetry(); await route.abort('failed').catch(() => undefined);
          }
        });
      }
      await changeMode(page, '#mode-scramjet');
      if (scenario === 'stale' || scenario === 'lost-ack') {
        await (scenario === 'stale' ? heldModule : committed);
        assert.ifError(lostAckError);
        await Promise.all([...jobs]);
        const oldScope = observed.scopes.at(-1), oldPage = page;
        assert.ok(latestClientLaunch?.startsWith(clientURL + '/#'));
        if (scenario === 'stale') {
          // A delayed restore still owns its capability. The competing window
          // refuses before hello and cannot rotate the pending destination.
          const rejected = await context.newPage(); observePage(rejected);
          let rejectedHellos = 0;
          rejected.on('request', request => { if (new URL(request.url()).pathname === '/hello') rejectedHellos++; });
          const hellosBefore = observed.hellos.length, cancelsBefore = observed.cancels.length;
          try {
            await rejected.goto(latestClientLaunch);
            await rejected.locator('body[data-phase=failed]').waitFor({timeout: 15000});
            assert.equal(rejectedHellos, 0);
            assert.equal(observed.hellos.length, hellosBefore, 'a competitor must not steal restore ownership');
            assert.equal(observed.scopes.at(-1), oldScope);
            assert.equal((await capacity()).sessions, 1, 'the original Go source remains until its own restore ACK');
          } finally { await rejected.close(); }
          resumeModule();
          await oldPage.locator('body[data-phase=client]').waitFor({timeout: 45000});
          await Promise.all([...jobs]);
          assert.equal(observed.scopes.at(-1), oldScope, 'the delayed original must keep its issued destination');
          assert.equal(observed.cancels.length, cancelsBefore);
          assert.deepEqual(await localSnapshot(oldPage), expected);
          await oldPage.frameLocator('#page').locator('#mutate').click();
          expected = structuredClone(expected);
          expected.localStorage.find(item => item.name === 'handoff').value += '|local mutation';
          expectedSession = structuredClone(expectedSession);
          expectedSession.find(item => item.name === 'tab-handoff').value += '|local mutation';
          assert.deepEqual(await localSnapshot(oldPage), expected);
          assert.equal(await retirementFlag(observer, oldScope), null);
          assert.equal(await retirementFlag(observer, previousLocalScope), '1');
          const ledgerKey = 'dombrowser:restore-retries:' + hash(decodeURIComponent(new URL(latestClientLaunch).hash.slice(1)));
          assert.equal(await ledgerContains(oldPage, previousLocalScope, ledgerKey), true, 'failed cleanup must remain in the capability ledger');
          // Replace the owner document in the SAME native tab. Closing the
          // tab itself would intentionally destroy its sessionStorage namespace.
          const oldInstance = observed.hellos.at(-1).instanceDigest;
          await oldPage.unroute('**/storage-transfer.js');
          await releaseScopedDatabase(observer);
          page = oldPage;
          await page.reload();
          await page.locator('body[data-phase=client]').waitFor({timeout: 30000});
          await Promise.all([...jobs]);
          assert.equal(observed.hellos.at(-1).hasBootstrap, false);
          assert.notEqual(observed.hellos.at(-1).instanceDigest, oldInstance, 'reload must create a new Local owner document');
          assert.equal(observed.scopes.at(-1), oldScope);
          assert.deepEqual(await localSnapshot(page), expected, 'client-phase restart must retain later active local writes');
          assert.equal(await retirementFlag(observer, previousLocalScope), null);
          await waitFor(async () => !(await ledgerContains(page, previousLocalScope, ledgerKey)), 'cleanup remained pending in the active capability ledger', 15000);
          assert.deepEqual(await scopedNativeCounts(observer, previousLocalScope), {databases: 0, localKeys: 0});
          assert.equal((await scopedCookieState(observer, previousLocalScope)).exists, false);
          cycle.previousLocalScopeRetired = true;
          cycle.blockedRetirementRecoveredOnNewClient = true;
          cycle.competingViewerRefusedBeforeHello = true;
          cycle.originalRestoreRetainedOwnership = true;
          cycle.successorOpenedAfterOwnerClosed = true;
          cycle.recoveryUsesSameNativeTab = true;
          cycle.delayedRestoreCouldNotOverwriteSuccessor = true;
        } else {
          await retryHeld; assert.ifError(lostAckError);
          assert.ok(staleRetryRequest, 'the real old viewer must have attempted its uncertain ACK retry');
          // Reload destroys the old owner document and releases its locks while
          // retaining this native tab's sessionStorage namespace.
          const oldInstance = observed.hellos.at(-1).instanceDigest;
          closingOldOwner = true; resumeRetry();
          await oldPage.unroute('**/complete-return');
          const successor = oldPage;
          await successor.reload();
          await successor.locator('body[data-phase=client]').waitFor({timeout: 45000});
          await Promise.all([...jobs]);
          const currentScope = observed.scopes.at(-1);
          assert.equal(currentScope, oldScope, 'lost successful ACK recovery must reuse the acknowledged destination');
          assert.equal(observed.hellos.at(-1).hasBootstrap, false, 'recovery must not replay old prepared state');
          assert.notEqual(observed.hellos.at(-1).instanceDigest, oldInstance, 'recovery needs a new document owner');
          assert.deepEqual(await localSnapshot(successor), expected);
          await successor.frameLocator('#page').locator('#mutate').click();
          expected = structuredClone(expected);
          expected.localStorage.find(item => item.name === 'handoff').value += '|local mutation';
          expectedSession = structuredClone(expectedSession);
          expectedSession.find(item => item.name === 'tab-handoff').value += '|local mutation';
          assert.deepEqual(await localSnapshot(successor), expected, 'the new Local owner must make a real post-restore write');
          const cancelledBefore = observed.cancels.length;
          const retryResponse = await context.request.post(staleRetryRequest.url, {headers: staleRetryRequest.headers, data: staleRetryRequest.body});
          const retryBody = await retryResponse.json();
          assert.equal(retryResponse.status(), 409);
          assert.equal(retryBody.code, 'client_owner');
          assert.equal(retryBody.retiredStorageScope, undefined, 'an active acknowledged scope must never get retirement proof');
          assert.equal(observed.cancels.length, cancelledBefore);
          assert.deepEqual(await scopedNativeState(observer, currentScope), {storageVersion: 2, origins: [{origin: new URL(fixtureURL).origin, localStorage: expected.localStorage, indexedDB: expected.indexedDB}]});
          assert.equal(await retirementFlag(observer, currentScope), null);
          page = successor;
          await page.reload();
          await page.locator('body[data-phase=client]').waitFor({timeout: 30000});
          await Promise.all([...jobs]);
          assert.equal(observed.scopes.at(-1), oldScope);
          assert.equal(observed.hellos.at(-1).hasBootstrap, false);
          assert.deepEqual(await localSnapshot(page), expected, 'later reload must keep the actual post-restore write');
          cycle.lostSuccessfulAckRecoveredSameScope = true;
          cycle.staleRetryKeptActiveLocalData = true;
          cycle.oldOwnerClosedBeforeRecovery = true;
          cycle.recoveryUsesSameNativeTab = true;
          cycle.laterReloadPreservedLocalWrite = true;
        }
      }
      await page.waitForURL(url => url.origin === clientURL && url.pathname === '/', {timeout: 60000});
      await page.locator('body[data-phase=client]').waitFor({timeout: 45000});
      assert.deepEqual(await localSnapshot(page), expected, 'all native database graphs, schemas and counters must survive the roundtrip');
      assert.deepEqual(JSON.parse(await page.frameLocator('#page').locator('#session-snapshot').textContent()), expectedSession, 'tab state must survive the full roundtrip and document recovery');
      assert.deepEqual(JSON.parse(await page.frameLocator('#page').locator('#first-session').textContent()), expectedSession, 'first Local site script must see restored tab state');
      assert.deepEqual(await scopedNativeSessionState(page, previousLocalScope), {version:1,origins:[]}, 'retired source tab namespace must be cleared in this same native tab');
      cycle.localSessionStorageEqual = true; cycle.localFirstScriptSessionStorageEqual = true; cycle.previousLocalSessionStorageCleared = true;
      assert.ifError(sessionReadbackError);
      assert.deepEqual(JSON.parse(await page.frameLocator('#page').locator('#network').textContent()), {ordinary: true, partitioned: true, script: true}, 'HttpOnly and partitioned cookie headers must survive without being reseeded');
      await waitFor(async () => (await chromeDescendants(go.pid)) === 0, 'Go Chromium was not released after acknowledged return', 15000);
      const after = await capacity(); assert.equal(after.sessions, 0); assert.equal(after.pending, 0);
      cycle.completeStateEqual = true; cycle.sessionsAfter = 0; cycle.pendingAfter = 0; cycle.goChromeAfter = 0;
      if (scenario === 'drift') {
        assert.ifError(driftError); assert.equal(driftCalls, 2);
        await page.unroute('**/complete-return', driftInterceptor);
        await waitFor(async () => {
          const counts = await scopedNativeCounts(observer, staleReturnScope);
          return counts.databases === 0 && counts.localKeys === 0;
        }, 'successful refreshed ACK must retire the old staged backup scope', 15000);
        await waitFor(async () => !(await scopedCookieState(observer, staleReturnScope)).exists,
          'successful refreshed ACK must retire the predecessor cookie database', 15000);
        cycle.stagedBackupRetiredAfterNewAck = true;
        cycle.retirementMetadataQuotaDidNotBlockOwnership = true;
        await page.evaluate(() => sessionStorage.removeItem('fixture:deny-retirement-flags'));
      }
    }
    await Promise.all(jobs);
    assert.ifError(sessionReadbackError);
    assert.equal(report.dialogs, 0, 'transparent switching must not show a discard confirmation');
    if (!forwardOnly) assert.equal(report.forwardSeal?.success && report.forwardSeal?.sourceRealmRetired, true,
      'successful full consumer acceptance requires the real delayed final-ACK seal proof');
    assert.deepEqual(observed.handoffs.filter((_, index) => index !== unsupportedNativeImportIndex).map(item => item.status), Array(cases.length + 1).fill(200));
    assert.deepEqual(observed.forwardCompletes.map(item => item.status), cases.map(() => 200));
    assert.deepEqual(observed.forwardAborts.map(item => item.status), [200]);
    assert.deepEqual(observed.returns.map(item => item.status), Array(cases.length + Number(cases.includes('quota'))).fill(200));
    assert.deepEqual(observed.cancels.map(item => item.status), cases.includes('quota') ? [200] : []);
    assert.ok(new Set(observed.scopes).size >= cases.length + 1, 'each new return uses its own destination scope');
    assert.equal(await chromeDescendants(adapter.pid), 0, 'adapter must not launch Chromium');
    report.protocol = {...observed, scopes: undefined, distinctScopes: new Set(observed.scopes).size};
    report.success = true;
  } catch (error) {
    const redact = text => String(text).replace(/#[A-Za-z0-9._~%+\-]{16,}/g, '#[redacted]');
    error.message = redact(error.message); if (error.stack) error.stack = redact(error.stack);
    report.failure = {name: error.name, message: error.message};
    report.protocol = {...observed, scopes: undefined, distinctScopes: new Set(observed.scopes).size};
    if (page && !page.isClosed()) report.failure.browser = await page.evaluate(() => ({url: location.origin + location.pathname, phase: document.body?.dataset.phase, status: document.querySelector('#state')?.textContent?.slice(0,500), error: document.querySelector('#error')?.textContent?.slice(0,1000)})).catch(() => ({unavailable: true}));
    throw error;
  } finally {
    if (observer && !observer.isClosed()) await releaseScopedDatabase(observer).catch(() => undefined);
    await context?.close(); await browser?.close();
    await stopProcess(adapter); await stopProcess(go);
    await frontReservation?.close(); await engineReservation?.close();
    await egress?.close(); await tlsFixture?.close();
    if (process.env.DOM_STORAGE_UI_REPORT) {
      if (!report.success) {
        report.privateDiagnosticPaths = [];
        for (const [kind, parts] of privateLogs) {
          const path = join(dirname(process.env.DOM_STORAGE_UI_REPORT), basename(process.env.DOM_STORAGE_UI_REPORT) + '.' + kind + '.private.log');
          await writeFile(path, Buffer.concat(parts), {mode: 0o600}); report.privateDiagnosticPaths.push(path);
        }
      }
      await writeFile(process.env.DOM_STORAGE_UI_REPORT, JSON.stringify(report, null, 2) + '\n');
    }
    if (directory) await rm(directory, {recursive: true, force: true});
  }
});
