import {settleRetiredDatabases} from './committed-transfer.mjs';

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
  function storageFacade(nativeStorage, physicalPrefix, onWrite = () => {}) {
    const keys = () => names(nativeStorage).filter(key => key.startsWith(physicalPrefix)).map(key => key.slice(physicalPrefix.length));
    const methods = {
      getItem(key) { return nativeStorage.getItem(physicalPrefix + domString(key)); },
      setItem(key, value) { nativeStorage.setItem(physicalPrefix + domString(key), domString(value)); onWrite(); },
      removeItem(key) { nativeStorage.removeItem(physicalPrefix + domString(key)); onWrite(); },
      clear() { for (const key of keys()) nativeStorage.removeItem(physicalPrefix + key); onWrite(); },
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
  function installLifecycle(client, global, scope) {
    let document = global.document;
    const listeners = new Set();
    // Keep the native getter before any website code can shadow document.hidden.
    // This is diagnostic state only; every tracked lifecycle type still refuses
    // transfer until the separate native teardown protocol has been proven.
    const hiddenGetter = Object.getOwnPropertyDescriptor(global.Document.prototype, 'hidden')?.get;
    const apply = Reflect.apply;
    if (typeof hiddenGetter !== 'function') throw new Error('Native document visibility is unavailable');
    const types = new Set(['pagehide', 'unload', 'beforeunload', 'visibilitychange']);
    const relevant = (target, type) => (target === global || target === document) && types.has(type);
    const optionsFor = value => {
      if (!value || typeof value !== 'object' && typeof value !== 'function') return {capture: !!value};
      // Read WebIDL dictionary members once. Forward their captured values so
      // getter side effects cannot register a different listener than we track.
      const capture = !!value.capture, once = !!value.once, passive = value.passive, signal = value.signal;
      return {capture, once, ...(passive === undefined ? {} : {passive: !!passive}), ...(signal === undefined ? {} : {signal})};
    };
    const active = record => !record.options.signal?.aborted;
    client.Proxy('EventTarget.prototype.addEventListener', {apply(call) {
      const type = domString(call.args[0]); call.args[0] = type;
      const callback = call.args[1];
      if (!relevant(call.this, type) || callback === null || callback === undefined || !['function', 'object'].includes(typeof callback)) return;
      const options = optionsFor(call.args[2]); call.args[2] = options;
      let record = [...listeners].find(value => value.target === call.this && value.type === type && value.callback === callback && value.options.capture === options.capture && active(value));
      if (!record) {
        record = {target: call.this, type, callback, options};
        record.wrapped = function (...args) {
          if (record.options.once) listeners.delete(record);
          if (typeof callback === 'function') return Reflect.apply(callback, this, args);
          return Reflect.apply(callback.handleEvent, callback, args);
        };
      }
      call.args[1] = record.wrapped;
      const result = call.call();
      if (active(record)) listeners.add(record);
      call.return(result);
    }});
    client.Proxy('EventTarget.prototype.removeEventListener', {apply(call) {
      const type = domString(call.args[0]); call.args[0] = type;
      if (!relevant(call.this, type)) return;
      const options = call.args[2], capture = !!(options && ['object', 'function'].includes(typeof options) ? options.capture : options);
      call.args[2] = capture;
      const record = [...listeners].find(value => value.target === call.this && value.type === type && value.callback === call.args[1] && value.options.capture === capture && active(value));
      if (!record) return;
      call.args[1] = record.wrapped;
      const result = call.call(); listeners.delete(record); call.return(result);
    }});
    const check = () => {
      if (global.document !== document) throw new Error('Source document was replaced');
      const windowTypes = new Set(), documentTypes = new Set();
      for (const record of listeners) {
        if (active(record)) (record.target === global ? windowTypes : documentTypes).add(record.type);
        else listeners.delete(record);
      }
      // Property listeners can be reassigned or removed without calling
      // addEventListener. Read them at each seal; never replace/suppress them.
      for (const type of types) {
        if (typeof global['on' + type] === 'function') windowTypes.add(type);
        if (typeof document['on' + type] === 'function') documentTypes.add(type);
      }
      return Object.freeze({
        window: Object.freeze([...windowTypes].sort()),
        document: Object.freeze([...documentTypes].sort()),
        types: Object.freeze([...new Set([...windowTypes, ...documentTypes])].sort()),
        nativeHidden: apply(hiddenGetter, document, [])
      });
    };
    return bridge => {
      if (document !== global.document) listeners.clear();
      document = global.document;
      bridge.registerLifecycleCheck(scope, check);
    };
  }
  function installStorage(client, global) {
    let state = context(client, global);
    if (!state) return false;
    const nativeLocal = global.localStorage, nativeSession = global.sessionStorage;
    let bridge = global.DOMBrowserCookieBridge, local, session;
    const changed = () => bridge.noteStorageWrite(state.scope);
    const bindLifecycle = installLifecycle(client, global, state.scope);
    for (const name of ['put', 'add', 'addAll', 'delete']) {
      if (typeof global.Cache?.prototype?.[name] === 'function') client.Proxy('Cache.prototype.' + name, {apply() {
        bridge.markUntrackedActivity(state.scope);
      }});
    }
    // The pinned runtime hides navigator.serviceWorker from websites. Protect
    // any retained native registration entry point as well.
    if (global.ServiceWorkerContainer?.prototype?.register) client.Proxy('ServiceWorkerContainer.prototype.register', {apply() {
      bridge.markUntrackedActivity(state.scope);
    }});
    const onStorage = event => {
      if (typeof event.key !== 'string' || !event.key.startsWith(state.prefix)) {
        event.stopImmediatePropagation(); return;
      }
      Object.defineProperties(event, {
        key: {value: event.key.slice(state.prefix.length)},
        storageArea: {value: event.storageArea === nativeLocal ? local : session}
      });
    };
    // A child accessed before its first navigation can keep its Window and
    // Scramjet client. Its new Document needs fresh origin-bound facades.
    client.bindDocumentStorage = () => {
      const current = context(client, global);
      if (current?.scope !== state.scope) throw Error('Storage scope changed');
      state = current;
      bridge = global.DOMBrowserCookieBridge;
      changed();
      remember(nativeLocal, state.scope, state.entry);
      local = storageFacade(nativeLocal, state.prefix, changed);
      session = storageFacade(nativeSession, state.prefix, changed);
      Object.defineProperty(global, 'localStorage', {value: local, configurable: true, enumerable: true});
      Object.defineProperty(global, 'sessionStorage', {value: session, configurable: true, enumerable: true});
      global.addEventListener('storage', onStorage, true);
      bindLifecycle(bridge);
      bridge.markStorageInstalled(state.scope, 'storage');
    };
    client.bindDocumentStorage();
    return true;
  }
  function installIndexedDB(client, global) {
    let state = context(client, global);
    if (!state) return false;
    let bridge = global.DOMBrowserCookieBridge;
    const tracked = new WeakSet();
    const trackTransaction = transaction => {
      if (!transaction || tracked.has(transaction) || transaction.mode === 'readonly') return;
      tracked.add(transaction);
      const finish = bridge.beginStorageActivity(state.scope);
      transaction.addEventListener('complete', finish, {once: true});
      transaction.addEventListener('abort', finish, {once: true});
      // Request errors may be prevented and the native transaction may still
      // commit. Only native complete/abort events release the writer barrier.
    };
    for (const name of ['open', 'deleteDatabase']) {
      client.Proxy('IDBFactory.prototype.' + name, {apply(call) {
        call.args[0] = state.prefix + domString(call.args[0]);
        // Publish the exact physical name before native admission. Guest event
        // callbacks can disappear on retirement; the parent must still order
        // every pending open/delete against its own native database barriers.
        bridge.noteStorageDatabase(state.scope, call.args[0]);
        const finish = bridge.beginStorageActivity(state.scope);
        try {
          const request = call.call();
          request.addEventListener('success', finish, {once: true});
          request.addEventListener('error', finish, {once: true});
          if (name === 'open') request.addEventListener('upgradeneeded', () => trackTransaction(request.transaction));
          call.return(request);
        } catch (error) { finish(); throw error; }
      }});
    }
    client.Proxy('IDBDatabase.prototype.transaction', {apply(call) {
      const transaction = call.call(); trackTransaction(transaction); call.return(transaction);
    }});
    client.Proxy('IDBFactory.prototype.databases', {apply(call) {
      call.return(call.call().then(databases => databases
        .filter(db => typeof db.name === 'string' && db.name.startsWith(state.prefix))
        .map(db => ({name: db.name.slice(state.prefix.length), version: db.version}))));
    }});
    client.bindDocumentIDB = () => {
      const current = context(client, global);
      if (current?.scope !== state.scope) throw Error('Storage scope changed');
      state = current;
      bridge = global.DOMBrowserCookieBridge;
      bridge.markStorageInstalled(state.scope, 'indexedDB');
    };
    client.bindDocumentIDB();
    client.Trap('IDBDatabase.prototype.name', {get(call) {
      const name = call.get();
      return name.startsWith(state.prefix) ? name.slice(state.prefix.length) : name;
    }});
    return true;
  }
  return {scopePrefix, descriptor, encodedDescriptor, prefix, parse, names, storageFacade, factoryFacade, remember, installStorage, installIndexedDB};
}

const runtime = storageRuntimeFactory();

export function createStorageBridge(codec, {indexedDB = globalThis.indexedDB, localStorage = globalThis.localStorage, sessionStorage = globalThis.sessionStorage, caches = globalThis.caches, serviceWorker = globalThis.navigator?.serviceWorker, cookieBridge = globalThis.DOMBrowserCookieBridge, location = globalThis.location} = {}) {
  if (!codec || typeof codec.collectStorage !== 'function' || typeof codec.restoreStorage !== 'function' || typeof codec.validateStorage !== 'function')
    throw new TypeError('Storage transfer codec is required');
  if (!indexedDB || typeof indexedDB.databases !== 'function' || !localStorage)
    throw new Error('Native browser storage is unavailable');
  const infrastructureWorkers = new Map(), sessionStorageVersions = new Map(), committedVersions = new Map();
  function adapters(scope, entry) {
    const prefix = runtime.prefix(scope, entry);
    return {indexedDB: runtime.factoryFacade(indexedDB, prefix), localStorage: runtime.storageFacade(localStorage, prefix),
      localStorageKeys: () => runtime.names(localStorage).filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length))};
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
  function sessionNegotiated(scope) { return sessionStorageVersions.get(scope.toLowerCase()) === 1; }
  function unsupported(reason) {
    const error = new Error('The original page is preserved because ' + reason + ' cannot be transferred');
    error.code = 'unsupported_runtime_state'; error.reason = reason; throw error;
  }
  function nativeSessionStorage() {
    if (!sessionStorage || !['key', 'getItem', 'setItem', 'removeItem'].every(name => typeof sessionStorage[name] === 'function'))
      throw new Error('Native sessionStorage is unavailable');
    return sessionStorage;
  }
  function sessionCodec() {
    if (typeof codec.validateSessionStorageTransfer !== 'function' || typeof codec.canonicalSessionStorageTransfer !== 'function')
      throw new Error('sessionStorage transfer codec is unavailable');
  }
  function hasSessionStorage(scope) {
    const start = runtime.scopePrefix(scope);
    return runtime.names(nativeSessionStorage()).some(name => name.startsWith(start));
  }
  // This is a read-only observation of this top-level tab's native namespace.
  // It intentionally needs no controller/configuration and is also usable by
  // an acceptance observer in the same page. A different tab is a different
  // sessionStorage namespace, even when it shares the localStorage scope.
  function collectSessionStorage(scope) {
    const start = runtime.scopePrefix(scope), native = nativeSessionStorage(), origins = new Map();
    sessionCodec();
    for (const physical of runtime.names(native)) {
      if (!physical.startsWith(start)) continue;
      const parsed = runtime.parse(scope, physical);
      if (!parsed) throw new TypeError('Invalid scoped sessionStorage namespace');
      const identity = runtime.encodedDescriptor(parsed.entry);
      let entry = origins.get(identity);
      if (!entry) { entry = {...parsed.entry, entries: []}; origins.set(identity, entry); }
      const value = native.getItem(physical);
      if (value === null) throw new Error('sessionStorage changed during collection');
      entry.entries.push({name: parsed.name, value});
    }
    return codec.canonicalSessionStorageTransfer({version: 1, origins: [...origins.values()]});
  }
  function clearSessionStorage(scope) {
    const start = runtime.scopePrefix(scope), native = nativeSessionStorage(), failures = [];
    for (const name of runtime.names(native)) if (name.startsWith(start)) {
      try { native.removeItem(name); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Scoped sessionStorage could not be cleared');
  }
  async function clear(scope, {retired = false} = {}) {
    const start = runtime.scopePrefix(scope);
    const failures = [];
    let databases = [];
    try { databases = await indexedDB.databases(); } catch (error) { failures.push(error); }
    const deletions = databases.filter(db => typeof db.name === 'string' && db.name.startsWith(start)).map(db =>
      new Promise((resolve, reject) => {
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
      }));
    let names = [];
    try { names = runtime.names(localStorage); } catch (error) { failures.push(error); }
    for (const name of names) if (name.startsWith(start)) {
      // A restore or failed cleanup is not proof that surviving workers/popups
      // have been retired. Only the caller with confirmed ownership may clear
      // this native lifetime marker.
      if (name === start + '$untracked' && retired !== true) continue;
      try { localStorage.removeItem(name); } catch (error) { failures.push(error); }
    }
    // A public cleanup call is not ownership proof. Preserve this tab's
    // ephemeral source until the caller confirms retirement of the exact scope.
    if (retired === true && (sessionStorage || sessionNegotiated(scope))) {
      try { clearSessionStorage(scope); } catch (error) { failures.push(error); }
    }
    for (const result of await Promise.allSettled(deletions)) if (result.status === 'rejected') failures.push(result.reason);
    if (failures.length) throw new AggregateError(failures, 'Scoped storage could not be cleared');
  }
  function activity(scope) {
    runtime.scopePrefix(scope);
    if (typeof cookieBridge?.activity !== 'function') throw new Error('Source activity tracker is unavailable');
    return cookieBridge.activity(scope);
  }
  function transferGuard(scope, frames, committed = false, pageDocument) {
    runtime.scopePrefix(scope);
    const checkActivity = () => {
      if (!cookieBridge) return;
      const value = activity(scope);
      if (value.untracked) unsupported('background worker');
      if (!committed && value.pending) unsupported('pending storage write');
    };
    const checkSession = () => {
      // Native keys retain historical origins after their iframe disappears.
      // Permit them only when both sides negotiated the separate transfer
      // envelope; canonical validation also rejects unreadable/malformed state.
      if (sessionNegotiated(scope)) collectSessionStorage(scope);
      else if (hasSessionStorage(scope)) unsupported('sessionStorage');
    };
    const checkDocuments = () => {
      const seen = new Set(); let elements = 0;
      const inspect = root => {
        for (const element of root.querySelectorAll('*')) {
          if (++elements > 100000) unsupported('unreadable frame');
          if (element.isContentEditable) unsupported('editable document');
          if (['input', 'textarea', 'select'].includes(element.localName)) {
            if (committed && element.localName === 'textarea' && element.name === 'g-recaptcha-response' && !element.getClientRects().length) continue;
            if (committed && root === pageDocument && ['text','search','textarea'].includes(element.type)) continue;
            if (element.localName === 'input' && element.type === 'file') {
              if (element.files.length) unsupported('unsaved form');
            } else {
              // Reset a detached clone, never the source. This follows native
              // default-selection and input normalization rules, including a
              // select whose first option was selected implicitly.
              const form = element.ownerDocument.createElement('form'), initial = element.cloneNode(true);
              form.append(initial);
              element.ownerDocument.defaultView.HTMLFormElement.prototype.reset.call(form);
              if (element.value !== initial.value ||
                  element.localName === 'input' && ['checkbox', 'radio'].includes(element.type) && element.checked !== initial.checked ||
                  element.localName === 'select' && [...element.options].some((option, i) => option.selected !== initial.options[i].selected))
                unsupported('unsaved form');
            }
          }
          if (element.shadowRoot) inspect(element.shadowRoot);
        }
      };
      const visit = win => {
        if (!win || seen.has(win)) return;
        if (seen.size >= 128) unsupported('unreadable frame');
        seen.add(win);
        let document, children;
        try {
          document = win.document;
          if (!document || !document.documentElement) unsupported('unreadable frame');
          if (cookieBridge && (win.DOMBrowserCookieBridge?.scope !== scope ||
              win.DOMBrowserCookieBridge?.hasStorageActivity?.(scope) !== true))
            unsupported('untracked frame');
          if (cookieBridge && !committed && win.DOMBrowserCookieBridge.hasLifecycleListeners(scope)) unsupported('lifecycle handler');
          children = Array.from({length: win.frames.length}, (_, i) => win.frames[i]);
          if (document.designMode === 'on') unsupported('editable document');
          inspect(document);
        } catch (error) {
          if (error.code === 'unsupported_runtime_state') throw error;
          unsupported('unreadable frame');
        }
        children.forEach(visit);
      };
      if (!Array.isArray(frames)) unsupported('unreadable frame');
      for (const frame of frames) {
        const element = frame?.element ?? frame;
        if (!element?.isConnected || !element.contentWindow) unsupported('unreadable frame');
        visit(element.contentWindow);
      }
    };
    const checkNow = () => {
      try { checkActivity(); checkSession(); checkDocuments(); return true; }
      catch (error) {
        if (error.code === 'unsupported_runtime_state') throw error;
        unsupported('unreadable storage');
      }
    };
    return {unsupported, checkNow};
  }
  // This method never yields. The caller must execute its ownership ACK and
  // final source removal in the same JavaScript task after this last check.
  function assertTransferableNow(scope, frames = [], options = {}) {
    const committed=options.committedStorageTransferVersion===1;
    if(committed&&committedVersions.get(scope.toLowerCase())!==1)throw new TypeError('Committed storage transfer was not negotiated');
    return transferGuard(scope,frames,committed,options.pageDocument).checkNow();
  }
  async function assertTransferable(scope, frames = [], options = {}) {
    const committed = options.committedStorageTransferVersion === 1;
    if (committed && committedVersions.get(scope.toLowerCase()) !== 1) throw new TypeError('Committed storage transfer was not negotiated');
    const {unsupported, checkNow} = transferGuard(scope, frames, committed,options.pageDocument);
    try {
      checkNow();
      const origins = new Set((await entries(scope)).map(entry => entry.origin));
      if (caches) {
        // The pinned Scramjet runtime prefixes CacheStorage with virtual origin,
        // not local-session scope. Never delete or claim ownership of those
        // caches; conservatively retain a source that can access one.
        if (typeof caches.keys !== 'function') unsupported('unreadable storage');
        if ((await caches.keys()).some(name => [...origins].some(origin => name.startsWith(origin + '@'))))
          unsupported('CacheStorage');
      }
      if (serviceWorker) {
        if (typeof serviceWorker.getRegistrations !== 'function') unsupported('background worker');
        const infrastructure = infrastructureWorkers.get(scope.toLowerCase()) ?? new URL('/sw.js', location.href).href;
        const infrastructureScope = new URL('/', location.href).href;
        for (const registration of await serviceWorker.getRegistrations()) {
          const workers = [registration.active, registration.waiting, registration.installing].filter(Boolean);
          if (registration.scope !== infrastructureScope || !workers.length || workers.some(worker => worker.scriptURL !== infrastructure))
            unsupported('background worker');
        }
      }
      // Reading IndexedDB metadata / CacheStorage yields to page tasks. A second
      // synchronous read catches unsupported writes made during those awaits.
      return checkNow();
    } catch (error) {
      if (error.code === 'unsupported_runtime_state') throw error;
      unsupported('unreadable storage');
    }
  }
  async function collect(scope, origins = []) {
    let includeSession = sessionNegotiated(scope);
    if (!Array.isArray(origins)) {
      // A same-page observer can explicitly read the complete transfer without
      // configuring a fake controller or changing the live session negotiation.
      if (!origins || typeof origins !== 'object' || Reflect.ownKeys(origins).length !== 1 ||
          !Object.hasOwn(origins, 'sessionStorageTransferVersion') || origins.sessionStorageTransferVersion !== 1)
        throw new TypeError('Invalid sessionStorage collection options');
      includeSession = true; origins = [];
    }
    const result = [];
    for (const entry of await entries(scope, origins)) {
      const state = await codec.collectStorage(adapters(scope, entry));
      codec.validateStorage(state);
      result.push({...entry, localStorage: state.localStorage, indexedDB: state.indexedDB});
    }
    if (includeSession) return {storageVersion: 2, origins: result,
      sessionStorageTransferVersion: 1, sessionStorage: collectSessionStorage(scope)};
    if (sessionStorage && hasSessionStorage(scope)) unsupported('sessionStorage');
    return {storageVersion: 2, origins: result};
  }
  async function collectCommitted(scope, retiredFrames) {
    if (committedVersions.get(scope.toLowerCase()) !== 1) throw new TypeError('Committed storage transfer was not negotiated');
    if (!Array.isArray(retiredFrames) || !retiredFrames.length) throw new TypeError('Exact retired source frames are required');
    const sourceRetired = () => retiredFrames.every(frame => (frame?.element ?? frame)?.isConnected === false);
    if (!sourceRetired()) throw Object.assign(new Error('Source execution contexts have not retired'), {code: 'committed_transfer_pending'});
    const before = activity(scope);
    if (before.untracked) unsupported('background worker');
    if (typeof cookieBridge?.knownStorageDatabases !== 'function') throw new Error('Parent database admissions are unavailable');
    const inventory = await settleRetiredDatabases(indexedDB, {scope, names: cookieBridge.knownStorageDatabases(scope), sourceRetired});
    // collectStorage uses its own parent readwrite transaction across every
    // store and aborts its key-generator probe. No guest event promise is used.
    const result = await collect(scope);
    const start = runtime.scopePrefix(scope);
    const after = (await indexedDB.databases()).filter(db => typeof db.name === 'string' && db.name.startsWith(start))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).map(({name, version}) => ({name, version}));
    if (!sourceRetired() || activity(scope).untracked || JSON.stringify(inventory) !== JSON.stringify(after))
      throw Object.assign(new Error('Committed storage inventory is unresolved'), {code: 'committed_transfer_pending'});
    return result;
  }
  async function restore(scope, state) {
    runtime.scopePrefix(scope);
    if (!state || state.storageVersion !== 2 || !Array.isArray(state.origins)) throw new TypeError('Expected version 2 storage state');
    let session;
    if (sessionNegotiated(scope)) {
      if (state.sessionStorageTransferVersion !== 1 || !Object.hasOwn(state, 'sessionStorage'))
        throw new TypeError('Expected negotiated sessionStorage transfer metadata');
      sessionCodec();
      session = codec.canonicalSessionStorageTransfer(state.sessionStorage);
      nativeSessionStorage();
    } else {
      if (Object.hasOwn(state, 'sessionStorageTransferVersion') || Object.hasOwn(state, 'sessionStorage'))
        throw new TypeError('sessionStorage transfer was not negotiated');
      if (sessionStorage && hasSessionStorage(scope)) unsupported('sessionStorage');
    }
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
      // restore() is called only for the viewer's validated fresh destination
      // scope, before opening a page. Its staged session values are replaceable;
      // the original source scope and controller recovery keys are untouched.
      if (session) clearSessionStorage(scope);
      for (const {entry, payload} of normalized) {
        await codec.restoreStorage(payload, adapters(scope, entry));
        runtime.remember(localStorage, scope, entry);
      }
      if (session) {
        for (const entry of session.origins) {
          const prefix = runtime.prefix(scope, entry);
          for (const item of entry.entries) sessionStorage.setItem(prefix + item.name, item.value);
        }
        if (JSON.stringify(collectSessionStorage(scope)) !== JSON.stringify(session))
          throw new Error('sessionStorage native readback did not match the restoration');
      }
    } catch (error) {
      if (session) { try { clearSessionStorage(scope); } catch { /* Retain the failed staging namespace for recovery. */ } }
      try { await clear(scope); } catch { /* The untouched source remains authoritative. */ }
      throw error;
    }
  }
  function configure(controller, scope, options = {}) {
    runtime.scopePrefix(scope);
    if (!controller || !controller.scramjetConfig || !Array.isArray(controller.frames)) throw new TypeError('Expected a Scramjet controller');
    if (controller.frames.length) throw new Error('Configure storage before creating browser frames');
    const nativeURL = new URL(location.href);
    let workerURL = new URL('/sw.js', nativeURL);
    if (Object.hasOwn(options, 'infrastructureWorkerURL')) {
      const value = options.infrastructureWorkerURL;
      if (typeof value !== 'string' && !(value instanceof URL)) throw new TypeError('Invalid infrastructure worker URL');
      workerURL = new URL(value, nativeURL);
      if (workerURL.origin !== nativeURL.origin || workerURL.username || workerURL.password || workerURL.pathname !== '/sw.js' ||
          !/^\?v=[0-9a-f]{64}$/.test(workerURL.search) || workerURL.hash)
        throw new TypeError('Invalid infrastructure worker URL');
    }
    const sessionVersion = options.sessionStorageTransferVersion ?? 0;
    if (sessionVersion !== 0 && sessionVersion !== 1) throw new TypeError('Unsupported sessionStorage transfer version');
    if (sessionVersion === 1) { sessionCodec(); nativeSessionStorage(); }
    infrastructureWorkers.set(scope.toLowerCase(), workerURL.href);
    sessionStorageVersions.set(scope.toLowerCase(), sessionVersion);
    const committedVersion = options.committedStorageTransferVersion ?? 0;
    if (committedVersion !== 0 && committedVersion !== 1) throw new TypeError('Unsupported committed storage transfer version');
    if (committedVersion === 1 && sessionVersion !== 1) throw new TypeError('Committed storage transfer requires negotiated sessionStorage');
    committedVersions.set(scope.toLowerCase(), committedVersion);
    controller.scramjetConfig.domBrowserStorage = {version: 2, scope: scope.toLowerCase(), ...(committedVersion ? {committedVersion} : {})};
    return scope.toLowerCase();
  }
  return Object.freeze({collect, collectCommitted, collectSessionStorage, restore, clear, configure, assertTransferable, assertTransferableNow, activity});
}

// Only exact pinned upstream hooks are rewritten. Root verifies
// the original npm asset's hash before composing storage and cookie transforms.
export function patchScramjetStorageSource(source) {
  if (typeof source !== 'string' || source.includes('/*DOMBROWSER_STORAGE_HOOKS_V2*/'))
    throw new Error('Unsupported or already patched Scramjet storage asset');
  const replacements = [
    ['syncDocumentInit(e){this.initHeaders=',
      'syncDocumentInit(e){this.bindDocumentStorage?.();this.bindDocumentIDB?.();this.initHeaders='],
    ['e.Proxy("window.open",{apply(t){',
      'e.Proxy("window.open",{apply(t){if(e.config.domBrowserStorage?.scope)globalThis.DOMBrowserCookieBridge.markUntrackedActivity(e.config.domBrowserStorage.scope);'],
    ['e.Proxy("CacheStorage.prototype.open",{apply(t){t.args[0]=',
      'e.Proxy("CacheStorage.prototype.open",{apply(t){if(e.config.domBrowserStorage?.scope)globalThis.DOMBrowserCookieBridge.markUntrackedActivity(e.config.domBrowserStorage.scope);t.args[0]='],
    ['e.Proxy("CacheStorage.prototype.delete",{apply(t){t.args[0]=',
      'e.Proxy("CacheStorage.prototype.delete",{apply(t){if(e.config.domBrowserStorage?.scope)globalThis.DOMBrowserCookieBridge.markUntrackedActivity(e.config.domBrowserStorage.scope);t.args[0]='],
    // A dedicated Worker retires with its owning frame. Shared workers and
    // other producers can outlive it and still require the independent guard.
    ['e.Proxy("Worker",{construct(t){t.args[0]=',
      'e.Proxy("Worker",{construct(t){if(e.config.domBrowserStorage?.scope&&e.config.domBrowserStorage.committedVersion!==1)globalThis.DOMBrowserCookieBridge.markUntrackedActivity(e.config.domBrowserStorage.scope);t.args[0]='],
    ['e.Proxy("SharedWorker",{construct(t){let r=',
      'e.Proxy("SharedWorker",{construct(t){if(e.config.domBrowserStorage?.scope)globalThis.DOMBrowserCookieBridge.markUntrackedActivity(e.config.domBrowserStorage.scope);let r='],
    ['e.Proxy("Worklet.prototype.addModule",{apply(t){t.args[0]&&',
      'e.Proxy("Worklet.prototype.addModule",{apply(t){if(e.config.domBrowserStorage?.scope)globalThis.DOMBrowserCookieBridge.markUntrackedActivity(e.config.domBrowserStorage.scope);t.args[0]&&'],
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
