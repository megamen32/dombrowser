// Native storage belonging to one local browser session. The physical namespace
// is private to the proxy host; website code sees only its logical origin names.
// This module is also imported by the server's pinned Scramjet asset transform.

function storageRuntimeFactory() {
  const marker = '__dombrowser_storage_v2__|';
  function scopePrefix(scope) {
    if (typeof scope !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scope))
      throw new TypeError('Invalid browser storage scope');
    return marker + scope.toLowerCase() + '|';
  }
  function originURL(value) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== value)
      throw new TypeError('Invalid storage origin');
    return url.origin;
  }
  function descriptor(value) {
    if (!value || typeof value !== 'object') throw new TypeError('Invalid storage descriptor');
    const result = {origin: originURL(value.origin)};
    if (value.partition !== undefined) {
      const partition = value.partition;
      if (!partition || typeof partition !== 'object' || typeof partition.hasCrossSiteAncestor !== 'boolean')
        throw new TypeError('Invalid storage partition');
      result.partition = {topLevelSite: originURL(partition.topLevelSite), hasCrossSiteAncestor: partition.hasCrossSiteAncestor};
    }
    return result;
  }
  function encodedDescriptor(value) {
    const entry = descriptor(value);
    return encodeURIComponent(JSON.stringify([entry.origin, entry.partition || null]));
  }
  function prefix(scope, value) { return scopePrefix(scope) + encodedDescriptor(value) + '|'; }
  function parse(scope, physicalName) {
    const start = scopePrefix(scope);
    if (typeof physicalName !== 'string' || !physicalName.startsWith(start)) return null;
    const end = physicalName.indexOf('|', start.length);
    if (end < 0) return null;
    let value;
    try { value = JSON.parse(decodeURIComponent(physicalName.slice(start.length, end))); }
    catch { throw new TypeError('Invalid scoped storage namespace'); }
    if (!Array.isArray(value) || value.length !== 2) throw new TypeError('Invalid scoped storage namespace');
    return {entry: descriptor({origin: value[0], ...(value[1] === null ? {} : {partition: value[1]})}), name: physicalName.slice(end + 1)};
  }
  function domString(value) {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    return String(value);
  }
  function names(storage) {
    const result = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null) result.push(key);
    }
    return result;
  }
  function storageFacade(nativeStorage, physicalPrefix) {
    const keys = () => names(nativeStorage).filter(key => key.startsWith(physicalPrefix)).map(key => key.slice(physicalPrefix.length));
    const methods = {
      getItem(key) { return nativeStorage.getItem(physicalPrefix + domString(key)); },
      setItem(key, value) { nativeStorage.setItem(physicalPrefix + domString(key), domString(value)); },
      removeItem(key) { nativeStorage.removeItem(physicalPrefix + domString(key)); },
      clear() { for (const key of keys()) nativeStorage.removeItem(physicalPrefix + key); },
      key(index) { return keys()[Number(index) >>> 0] ?? null; }
    };
    const target = Object.create(Object.getPrototypeOf(nativeStorage));
    return new Proxy(target, {
      get(_target, key) {
        if (key === 'length') return keys().length;
        if (key === Symbol.toStringTag) return 'Storage';
        if (typeof key === 'symbol') return Reflect.get(target, key);
        if (Object.hasOwn(methods, key)) return methods[key];
        if (key in Object.prototype) return Reflect.get(Object.prototype, key);
        return methods.getItem(key) ?? undefined;
      },
      set(_target, key, value) { methods.setItem(key, value); return true; },
      deleteProperty(_target, key) { methods.removeItem(key); return true; },
      has(_target, key) { return key === 'length' || Object.hasOwn(methods, key) || key in Object.prototype || (typeof key === 'string' && methods.getItem(key) !== null); },
      ownKeys() { return keys(); },
      getOwnPropertyDescriptor(_target, key) {
        if (typeof key !== 'string') return undefined;
        const value = methods.getItem(key);
        return value === null ? undefined : {value, enumerable: true, configurable: true, writable: true};
      },
      defineProperty(_target, key, attributes) {
        if (!Object.hasOwn(attributes, 'value')) return false;
        methods.setItem(key, attributes.value); return true;
      }
    });
  }
  function factoryFacade(factory, physicalPrefix) {
    return {
      open(name, version) {
        return version === undefined ? factory.open(physicalPrefix + domString(name)) : factory.open(physicalPrefix + domString(name), version);
      },
      deleteDatabase(name) { return factory.deleteDatabase(physicalPrefix + domString(name)); },
      async databases() {
        return (await factory.databases()).filter(db => typeof db.name === 'string' && db.name.startsWith(physicalPrefix))
          .map(db => ({name: db.name.slice(physicalPrefix.length), version: db.version}));
      },
      cmp(first, second) { return factory.cmp(first, second); }
    };
  }
  function remember(storage, scope, entry) {
    const key = scopePrefix(scope) + '$origins';
    const raw = storage.getItem(key);
    const values = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(values)) throw new TypeError('Invalid storage origin registry');
    const normalized = descriptor(entry), identity = encodedDescriptor(normalized);
    if (!values.some(item => encodedDescriptor(item) === identity)) {
      values.push(normalized);
      storage.setItem(key, JSON.stringify(values));
    }
  }
  function context(client, global) {
    const config = client.config.domBrowserStorage;
    if (!config || config.version !== 2) return null;
    scopePrefix(config.scope);
    const bridge = global.DOMBrowserCookieBridge;
    if (!bridge || typeof bridge.storageContext !== 'function')
      throw new Error('Storage partition context is unavailable');
    const entry = descriptor(bridge.storageContext(client, global));
    return {scope: config.scope, entry, prefix: prefix(config.scope, entry)};
  }
  function installStorage(client, global) {
    const state = context(client, global);
    if (!state) return false;
    const nativeLocal = global.localStorage, nativeSession = global.sessionStorage;
    remember(nativeLocal, state.scope, state.entry);
    const local = storageFacade(nativeLocal, state.prefix);
    const session = storageFacade(nativeSession, state.prefix);
    Object.defineProperty(global, 'localStorage', {value: local, configurable: true, enumerable: true});
    Object.defineProperty(global, 'sessionStorage', {value: session, configurable: true, enumerable: true});
    global.addEventListener('storage', event => {
      if (typeof event.key !== 'string' || !event.key.startsWith(state.prefix)) {
        event.stopImmediatePropagation(); return;
      }
      Object.defineProperties(event, {
        key: {value: event.key.slice(state.prefix.length)},
        storageArea: {value: event.storageArea === nativeLocal ? local : session}
      });
    }, true);
    return true;
  }
  function installIndexedDB(client, global) {
    const state = context(client, global);
    if (!state) return false;
    for (const name of ['open', 'deleteDatabase']) {
      client.Proxy('IDBFactory.prototype.' + name, {apply(call) {
        call.args[0] = state.prefix + domString(call.args[0]);
      }});
    }
    client.Proxy('IDBFactory.prototype.databases', {apply(call) {
      call.return(call.call().then(databases => databases
        .filter(db => typeof db.name === 'string' && db.name.startsWith(state.prefix))
        .map(db => ({name: db.name.slice(state.prefix.length), version: db.version}))));
    }});
    client.Trap('IDBDatabase.prototype.name', {get(call) {
      const name = call.get();
      return name.startsWith(state.prefix) ? name.slice(state.prefix.length) : name;
    }});
    return true;
  }
  return {scopePrefix, descriptor, encodedDescriptor, prefix, parse, names, storageFacade, factoryFacade, remember, installStorage, installIndexedDB};
}

const runtime = storageRuntimeFactory();

export function createStorageBridge(codec, {indexedDB = globalThis.indexedDB, localStorage = globalThis.localStorage} = {}) {
  if (!codec || typeof codec.collectStorage !== 'function' || typeof codec.restoreStorage !== 'function' || typeof codec.validateStorage !== 'function')
    throw new TypeError('Storage transfer codec is required');
  if (!indexedDB || typeof indexedDB.databases !== 'function' || !localStorage)
    throw new Error('Native browser storage is unavailable');
  function adapters(scope, entry) {
    const prefix = runtime.prefix(scope, entry);
    return {indexedDB: runtime.factoryFacade(indexedDB, prefix), localStorage: runtime.storageFacade(localStorage, prefix)};
  }
  async function entries(scope, additional = []) {
    const start = runtime.scopePrefix(scope), result = new Map();
    const add = value => { const entry = runtime.descriptor(value); result.set(runtime.encodedDescriptor(entry), entry); };
    const raw = localStorage.getItem(start + '$origins');
    if (raw !== null) {
      const registered = JSON.parse(raw);
      if (!Array.isArray(registered)) throw new TypeError('Invalid storage origin registry');
      registered.forEach(add);
    }
    additional.forEach(value => add(typeof value === 'string' ? {origin: value} : value));
    for (const name of [...runtime.names(localStorage), ...(await indexedDB.databases()).map(db => db.name)]) {
      const parsed = runtime.parse(scope, name);
      if (parsed) add(parsed.entry);
    }
    return [...result.values()].sort((a, b) => {
      const first = [a.origin, a.partition?.topLevelSite || '', a.partition?.hasCrossSiteAncestor ? 1 : 0];
      const second = [b.origin, b.partition?.topLevelSite || '', b.partition?.hasCrossSiteAncestor ? 1 : 0];
      for (let i = 0; i < first.length; i++) if (first[i] !== second[i]) return first[i] < second[i] ? -1 : 1;
      return 0;
    });
  }
  async function clear(scope) {
    const start = runtime.scopePrefix(scope);
    for (const db of await indexedDB.databases()) {
      if (typeof db.name !== 'string' || !db.name.startsWith(start)) continue;
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(db.name);
        let settled = false;
        const finish = error => {
          if (settled) return; settled = true; clearTimeout(timer);
          error ? reject(error) : resolve();
        };
        const timer = setTimeout(() => finish(new Error('Scoped database deletion timed out')), 10000);
        request.onsuccess = () => finish();
        request.onerror = () => finish(request.error || new Error('Scoped database deletion failed'));
        request.onblocked = () => finish(new Error('Scoped database deletion is blocked'));
      });
    }
    for (const name of runtime.names(localStorage)) if (name.startsWith(start)) localStorage.removeItem(name);
  }
  async function collect(scope, origins = []) {
    const result = [];
    for (const entry of await entries(scope, origins)) {
      const state = await codec.collectStorage(adapters(scope, entry));
      codec.validateStorage(state);
      result.push({...entry, localStorage: state.localStorage, indexedDB: state.indexedDB});
    }
    return {storageVersion: 2, origins: result};
  }
  async function restore(scope, state) {
    runtime.scopePrefix(scope);
    if (!state || state.storageVersion !== 2 || !Array.isArray(state.origins)) throw new TypeError('Expected version 2 storage state');
    const seen = new Set();
    const normalized = state.origins.map(value => {
      const entry = runtime.descriptor(value), identity = runtime.encodedDescriptor(entry);
      if (seen.has(identity)) throw new TypeError('Duplicate storage origin partition');
      seen.add(identity);
      const payload = {storageVersion: 2, localStorage: value.localStorage, indexedDB: value.indexedDB};
      codec.validateStorage(payload);
      return {entry, payload};
    });
    await clear(scope);
    try {
      for (const {entry, payload} of normalized) {
        await codec.restoreStorage(payload, adapters(scope, entry));
        runtime.remember(localStorage, scope, entry);
      }
    } catch (error) {
      try { await clear(scope); } catch { /* The untouched source remains authoritative. */ }
      throw error;
    }
  }
  function configure(controller, scope) {
    runtime.scopePrefix(scope);
    if (!controller || !controller.scramjetConfig || !Array.isArray(controller.frames)) throw new TypeError('Expected a Scramjet controller');
    if (controller.frames.length) throw new Error('Configure storage before creating browser frames');
    controller.scramjetConfig.domBrowserStorage = {version: 2, scope: scope.toLowerCase()};
    return scope.toLowerCase();
  }
  return Object.freeze({collect, restore, clear, configure});
}

// Only these two exact upstream function entrances are rewritten. Root verifies
// the original npm asset's hash before composing storage and cookie transforms.
export function patchScramjetStorageSource(source) {
  if (typeof source !== 'string' || source.includes('/*DOMBROWSER_STORAGE_HOOKS_V2*/'))
    throw new Error('Unsupported or already patched Scramjet storage asset');
  const replacements = [
    ['5724(e,t,r){r.r(t),r.d(t,{default:()=>n});var i=r(5994);function n(e,t){',
      '5724(e,t,r){r.r(t),r.d(t,{default:()=>n});var i=r(5994);function n(e,t){if((' + storageRuntimeFactory.toString() + ')().installStorage(e,t))return;'],
    ['7309(e,t,r){r.r(t),r.d(t,{default:()=>n});var i=r(5994);function n(e){',
      '7309(e,t,r){r.r(t),r.d(t,{default:()=>n});var i=r(5994);function n(e){if((' + storageRuntimeFactory.toString() + ')().installIndexedDB(e,e.global))return;']
  ];
  for (const [needle, replacement] of replacements) {
    if (source.indexOf(needle) < 0 || source.indexOf(needle, source.indexOf(needle) + needle.length) >= 0)
      throw new Error('Unsupported Scramjet storage hook asset');
    source = source.replace(needle, replacement);
  }
  return source + '\n/*DOMBROWSER_STORAGE_HOOKS_V2*/\n';
}
