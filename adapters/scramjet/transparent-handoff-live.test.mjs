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
  const request = pending => new Promise((resolve, reject) => {
    pending.onsuccess = () => resolve(pending.result); pending.onerror = () => reject(pending.error);
  });
  const complete = transaction => new Promise((resolve, reject) => {
    transaction.oncomplete = resolve; transaction.onerror = transaction.onabort = () => reject(transaction.error || Error('Transaction aborted'));
  });
  async function snapshot() {
    const state = await collectStorage();
    document.querySelector('#snapshot').textContent = JSON.stringify(state);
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
      document.cookie = 'fixture_script=client; Path=/; Secure; SameSite=Lax';
      await snapshot();
    } catch (error) { document.querySelector('#failure').textContent = error.name + ': ' + error.message; }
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
function startProcess(command, args, env, cwd, kind, diagnostics, privateLogs) {
  const child = spawn(command, args, {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
  const entry = {kind, stdoutBytes: 0, stderrBytes: 0}; diagnostics.push(entry);
  const retained = []; let retainedBytes = 0; privateLogs.set(kind, retained);
  const keep = bytes => { if (retainedBytes < 131072) { const part = bytes.subarray(0, 131072 - retainedBytes); retained.push(part); retainedBytes += part.length; } };
  child.stdout.on('data', bytes => { entry.stdoutBytes += bytes.length; keep(bytes); });
  child.stderr.on('data', bytes => { entry.stderrBytes += bytes.length; keep(bytes); });
  child.on('exit', (code, signal) => { entry.exitCode = code; entry.exitSignal = signal; });
  return child;
}
async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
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
async function mutateOwnedGoFixture(parent, url, key, value) {
  // The pending return intentionally rejects viewer input. Model a site's
  // background write through CDP, scoped to this test's exact child browser.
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
        expression: `(()=>{if(location.href!==${JSON.stringify(url)})throw Error('Fixture target changed');localStorage.setItem(${JSON.stringify(key)},${JSON.stringify(value)});return localStorage.getItem(${JSON.stringify(key)})===${JSON.stringify(value)}})()`,
        returnByValue: true
      }})), {once: true});
      socket.addEventListener('message', event => { const response = JSON.parse(String(event.data)); if (response.id === 1) resolve(response); });
    });
    assert.equal(result.error, undefined); assert.equal(result.result?.exceptionDetails, undefined);
    assert.equal(result.result?.result?.value, true, 'the original Go context must contain the changed value');
  } finally { clearTimeout(timer); socket.close(); }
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

test('transparent first-party Go and original Scramjet UI preserve full storage through DOM and Screen handoffs', {timeout: 300000}, async () => {
  const binary = resolve(process.env.DOM_GO_TEST_BINARY || '/missing/DOM_GO_TEST_BINARY');
  const assets = resolve(process.env.DOM_GO_TEST_ASSETS || '/missing/DOM_GO_TEST_ASSETS');
  const report = {scope: 'actual first-party consumer; native cross-origin Go partitions are a separate gate', diagnosticOverlay: process.env.DOM_STORAGE_UI_DIAGNOSTIC === '1', success: false, dialogs: 0, cycles: [], children: [], restoreDiagnostics: [], browserErrors: [], overlayResponses: 0};
  let directory, tlsFixture, egress, frontReservation, engineReservation, go, adapter, browser, context, page, observer;
  const observed = {hellos: [], handoffs: [], returns: [], completes: [], cancels: [], scopes: []};
  const jobs = [], privateLogs = new Map();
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
      '<button id="seed">Seed native storage</button><pre id="network">' + JSON.stringify(network) + '</pre><pre id="snapshot"></pre><output id="failure"></output>' +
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
    go = startProcess(binary, ['--listen', '127.0.0.1:' + enginePort, '--fixture', fixturePath, '--next', fixturePath,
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
    adapter = startProcess(process.execPath, ['viewer-server.mjs'], {...cleanEnv(), PORT: String(frontPort), CLIENT_FIRST_ORIGIN: clientURL,
      CLIENT_FIRST_MIRROR_ORIGIN: mirrorURL, CLIENT_FIRST_SOCKET: join(directory, 'control.sock'), CLIENT_FIRST_HANDOFF: '1',
      CLIENT_FIRST_IDLE_RETURN_MS: '300000', CLIENT_FIRST_SWEEP_MS: '500', DOM_GO_ENGINE_URL: engineURL, DOM_GO_ENGINE_TOKEN_FILE: tokenFile,
      DOM_MIRROR_RESOURCE_ORIGIN: mirrorURL, DOM_MIRROR_UPSTREAM_PROXY: 'http://127.0.0.1:' + egress.port, NODE_EXTRA_CA_CERTS: certificate}, adapterRoot, 'adapter', report.children, privateLogs);
    await waitFor(async () => { assert.equal(adapter.exitCode, null, 'isolated adapter child exited'); try { return (await fetch(clientURL)).ok; } catch { return false; } }, 'isolated viewer startup failed');
    const launch = await mint(join(directory, 'control.sock'), fixtureURL);
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    context = await browser.newContext({viewport: {width: 1100, height: 800}});
    page = await context.newPage();
    page.on('pageerror', error => { if (report.browserErrors.length < 10) report.browserErrors.push({name: error.name, message: error.message.slice(0, 250)}); });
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
    page.on('dialog', dialog => { report.dialogs++; void dialog.dismiss(); });
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (!['/hello', '/handoff', '/view-api/return-client', '/complete-return', '/cancel-return'].includes(path)) return;
      const key = {'/hello': 'hellos', '/handoff': 'handoffs', '/view-api/return-client': 'returns', '/complete-return': 'completes', '/cancel-return': 'cancels'}[path];
      const entry = {status: response.status()}; if (key) observed[key].push(entry);
      jobs.push(response.json().then(body => {
        if (path === '/hello' && body.storageScope) observed.scopes.push(body.storageScope);
        if (typeof body.code === 'string') entry.code = body.code;
        if (typeof body.phase === 'string') entry.phase = body.phase;
        if (path === '/hello' && body.bootstrap) entry.bootstrap = {version: body.bootstrap.storageVersion, origins: body.bootstrap.origins?.length, cookies: Object.keys(body.bootstrap.cookies || {}).length};
      }).catch(() => undefined));
    });
    await page.goto(launch);
    await page.locator('body[data-phase=client]').waitFor({timeout: 30000});
    await page.frameLocator('#page').locator('#seed').click();
    let expected = await localSnapshot(page);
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
    for (const [index, mode] of ['dom', 'pixels'].entries()) {
      await Promise.all([...jobs]);
      const previousLocalScope = observed.scopes.at(-1);
      assert.match(previousLocalScope, /^[a-f0-9-]{36}$/);
      assert.equal((await scopedNativeCounts(observer, previousLocalScope)).databases, 2, 'old scope must contain the real native databases before transfer');
      await changeMode(page, mode === 'dom' ? '#mode-dom' : '#display');
      await page.waitForURL(url => url.origin === mirrorURL && url.pathname === '/view', {timeout: 45000});
      await page.waitForFunction(() => window.DOMBrowserTransport && document.querySelector('#mode-scramjet') && !document.querySelector('#mode-scramjet').disabled, {timeout: 30000});
      assert.equal((await capacity()).sessions, 1); assert.ok(await chromeDescendants(go.pid) > 0);
      const cycle = {mode, originalGoAlive: true}; report.cycles.push(cycle);
      await waitFor(async () => {
        const counts = await scopedNativeCounts(observer, previousLocalScope);
        return counts.databases === 0 && counts.localKeys === 0;
      }, 'confirmed Local-to-Go handoff must retire its previous native storage scope', 15000);
      assert.equal((await scopedCookieState(observer, previousLocalScope)).count, 0, 'confirmed Local-to-Go handoff must clear its previous persisted cookie jar');
      cycle.previousLocalScopeRetired = true;
      cycle.previousLocalCookiesCleared = true;
      if (index === 1) {
        await context.addInitScript(({origin}) => {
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
      if (index === 0) await page.route('**/complete-return', driftInterceptor);
      await changeMode(page, '#mode-scramjet');
      await page.waitForURL(url => url.origin === clientURL && url.pathname === '/', {timeout: 60000});
      await page.locator('body[data-phase=client]').waitFor({timeout: 45000});
      assert.deepEqual(await localSnapshot(page), expected, 'all native database graphs, schemas and counters must survive the roundtrip');
      assert.deepEqual(JSON.parse(await page.frameLocator('#page').locator('#network').textContent()), {ordinary: true, partitioned: true, script: true}, 'HttpOnly and partitioned cookie headers must survive without being reseeded');
      await waitFor(async () => (await chromeDescendants(go.pid)) === 0, 'Go Chromium was not released after acknowledged return', 15000);
      const after = await capacity(); assert.equal(after.sessions, 0); assert.equal(after.pending, 0);
      cycle.completeStateEqual = true; cycle.sessionsAfter = 0; cycle.pendingAfter = 0; cycle.goChromeAfter = 0;
      if (index === 0) {
        assert.ifError(driftError); assert.equal(driftCalls, 2);
        await page.unroute('**/complete-return', driftInterceptor);
        await waitFor(async () => {
          const counts = await scopedNativeCounts(observer, staleReturnScope);
          return counts.databases === 0 && counts.localKeys === 0;
        }, 'successful refreshed ACK must retire the old staged backup scope', 15000);
        await waitFor(async () => !(await scopedCookieState(observer, staleReturnScope)).exists,
          'successful refreshed ACK must retire the predecessor cookie database', 15000);
        cycle.stagedBackupRetiredAfterNewAck = true;
      }
    }
    await Promise.all(jobs);
    assert.equal(report.dialogs, 0, 'transparent switching must not show a discard confirmation');
    assert.deepEqual(observed.handoffs.map(item => item.status), [200, 200]);
    assert.deepEqual(observed.returns.map(item => item.status), [200, 200, 200]);
    assert.deepEqual(observed.completes.map(item => item.status), [409, 200, 200]);
    assert.deepEqual(observed.cancels.map(item => item.status), [200]);
    assert.ok(new Set(observed.scopes).size >= 4, 'each prepared or refreshed local return uses its own destination scope');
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
