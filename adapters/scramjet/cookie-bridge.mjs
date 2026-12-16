// Cookie transfer and partition isolation for the pinned Scramjet 2.1 runtime.
// No installed package is changed. Runtime additions use the upstream parser and
// one original CookieJar per canonical partition.
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const cookieLimit = 2048;

export function normalizeCookiePartition(cookie) {
  const hasKey = own(cookie, 'partitionKey') && cookie.partitionKey !== undefined;
  if (!hasKey) {
    if (cookie.partitioned || own(cookie, '_crHasCrossSiteAncestor')) throw new Error('Partitioned cookie has no partition key');
    return null;
  }
  let site = cookie.partitionKey, ancestor = cookie._crHasCrossSiteAncestor;
  if (site && typeof site === 'object' && !Array.isArray(site)) {
    if (Object.keys(site).some(key => !['topLevelSite', 'hasCrossSiteAncestor'].includes(key))) throw new Error('Unsupported cookie partition key');
    if (ancestor !== undefined && site.hasCrossSiteAncestor !== undefined && ancestor !== site.hasCrossSiteAncestor) throw new Error('Conflicting cookie ancestor bit');
    ancestor ??= site.hasCrossSiteAncestor;
    site = site.topLevelSite;
  }
  if (typeof site !== 'string' || !site) throw new Error('Unsupported cookie partition key');
  let url;
  try { url = new URL(site); } catch { throw new Error('Invalid cookie partition site'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid cookie partition site');
  if (ancestor !== undefined && typeof ancestor !== 'boolean') throw new Error('Invalid cookie ancestor bit');
  return {topLevelSite: url.origin, hasCrossSiteAncestor: ancestor ?? true};
}

export function normalizeCookieContext(context) {
  if (!context || typeof context !== 'object' || typeof context.hasCrossSiteAncestor !== 'boolean') throw new Error('Cookie partition context is unavailable');
  return normalizeCookiePartition({partitionKey: context.topLevelSite, _crHasCrossSiteAncestor: context.hasCrossSiteAncestor});
}

function jarDomain(domain) {
  if (typeof domain !== 'string' || !domain) throw new Error('Cookie domain is missing');
  const raw = domain.replace(/^\./, '');
  let url;
  try { url = new URL('https://' + raw); } catch { throw new Error('Invalid cookie domain'); }
  if (url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash || !url.hostname) throw new Error('Invalid cookie domain');
  return '.' + url.hostname.toLowerCase();
}

function validCookie(cookie) {
  if (!cookie || typeof cookie !== 'object' || Array.isArray(cookie) || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') throw new Error('Invalid cookie record');
  if (cookie.name.length > 65536 || cookie.value.length > 65536 || typeof (cookie.path ?? '/') !== 'string' || (cookie.path ?? '/').length > 4096) throw new Error('Cookie exceeds transfer limits');
}

function rawCookieKey(cookie) {
  return jarDomain(cookie.domain) + '@' + (cookie.path || '/') + '@' + cookie.name;
}
function cookieHostOnly(cookie) {
  return cookie.hostOnly === true || (cookie.hostOnly === undefined && !cookie.domain.startsWith('.'));
}
function keyFor(cookie, partition) {
  const raw = rawCookieKey(cookie), key = cookieHostOnly(cookie) ? '!host:' + raw : raw;
  return partition ? '!partition:' + JSON.stringify([partition.topLevelSite, partition.hasCrossSiteAncestor, key]) : key;
}

export function cookiesToStorageState(jar, {now = Date.now()} = {}) {
  const records = typeof jar === 'string' ? JSON.parse(jar) : jar;
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('Expected cookie jar');
  const entries = Object.values(records);
  if (entries.length > cookieLimit) throw new Error('Cookie transfer limit exceeded');
  const cookies = [], seen = new Set();
  for (const source of entries) {
    validCookie(source);
    const partition = normalizeCookiePartition(source);
    if (partition && source.secure !== true) throw new Error('Partitioned cookie must be secure');
    const expires = typeof source.expires === 'string' ? Date.parse(source.expires) : source.expires;
    if (expires !== undefined && !Number.isFinite(expires)) throw new Error('Invalid cookie expiry');
    if (Number.isFinite(expires) && expires <= now) continue;
    const dotted = jarDomain(source.domain), cookie = {
      name: source.name, value: source.value,
      domain: source.hostOnly ? dotted.slice(1) : dotted,
      path: source.path || '/', expires: Number.isFinite(expires) ?
        (typeof source._domBrowserNativeExpires === 'number' && Number.isFinite(source._domBrowserNativeExpires) &&
          source._domBrowserNativeExpires > 0 && source._domBrowserNativeExpires * 1000 === expires ?
          source._domBrowserNativeExpires : expires / 1000) : -1,
      httpOnly: !!source.httpOnly, secure: !!source.secure,
      sameSite: ({strict: 'Strict', lax: 'Lax', none: 'None'})[String(source.sameSite || 'lax').toLowerCase()]
    };
    if (!cookie.sameSite) throw new Error('Invalid cookie SameSite');
    if (partition) {
      cookie.partitionKey = partition.topLevelSite;
      cookie._crHasCrossSiteAncestor = partition.hasCrossSiteAncestor;
    }
    const identity = keyFor(cookie, partition);
    if (seen.has(identity)) throw new Error('Duplicate cookie identity');
    seen.add(identity); cookies.push(cookie);
  }
  return cookies;
}

export function cookiesFromStorageState(cookies, {now = Date.now()} = {}) {
  if (!Array.isArray(cookies) || cookies.length > cookieLimit) throw new Error('Invalid cookie transfer list');
  const jar = Object.create(null);
  for (const source of cookies) {
    validCookie(source);
    const partition = normalizeCookiePartition(source);
    if (partition && source.secure !== true) throw new Error('Partitioned cookie must be secure');
    if (typeof source.expires !== 'number' || !Number.isFinite(source.expires)) throw new Error('Invalid cookie expiry');
    if (source.expires >= 0 && source.expires * 1000 <= now) continue;
    const cookie = {
      name: source.name, value: source.value, domain: jarDomain(source.domain),
      hostOnly: !source.domain.startsWith('.'), path: source.path || '/',
      secure: !!source.secure, httpOnly: !!source.httpOnly,
      sameSite: String(source.sameSite || 'Lax').toLowerCase(),
      // Native seconds doubles are not always recovered by dividing their
      // rounded millisecond equivalent. Keep exact seconds through persistence,
      // and use them only while the matching millisecond expiry is unchanged.
      // The pinned response/document.cookie writer replaces this whole record,
      // so ordinary updates and deletions retire this import-only metadata.
      ...(source.expires > 0 ? {expires: source.expires * 1000, _domBrowserNativeExpires: source.expires} : {})
    };
    if (!['strict', 'lax', 'none'].includes(cookie.sameSite)) throw new Error('Invalid cookie SameSite');
    if (partition) {
      cookie.partitioned = true;
      cookie.partitionKey = partition.topLevelSite;
      cookie._crHasCrossSiteAncestor = partition.hasCrossSiteAncestor;
    }
    const identity = keyFor(cookie, partition);
    if (own(jar, identity)) throw new Error('Duplicate cookie identity');
    jar[identity] = cookie;
  }
  return jar;
}

// The compact trie data comes from the already pinned parse-domain package.
// Both ICANN and private suffixes participate; unlisted suffixes use PSL's *.
export function createSchemefulSite(icann, privateSuffixes) {
  function parse(serialized) {
    const root = {children: new Map(), rule: false, parent: null};
    let parent = root, word = '', node;
    function add() {
      if (!word) return;
      const rule = word[0] !== '~', name = rule ? word : word.slice(1);
      node = parent.children.get(name);
      if (!node) { node = {children: new Map(), rule, parent}; parent.children.set(name, node); }
      word = '';
    }
    for (const ch of serialized) {
      if (ch === ',' || ch === '>' || ch === '<' || ch === '|') {
        add();
        if (ch === '>') parent = node;
        if (ch === '<') { if (!parent.parent) throw new Error('Invalid pinned public suffix data'); parent = parent.parent; }
        if (ch === '|') parent = root;
      } else word += ch;
    }
    add(); return root;
  }
  const tries = [parse(icann), parse(privateSuffixes)];
  function suffixLength(labels, root) {
    let node = root, matched = 0, rule = 0;
    for (let i = labels.length - 1; i >= 0; i--) {
      const wildcard = node.children.get('*');
      if (wildcard && node.children.has('!' + labels[i])) return matched;
      const next = node.children.get(labels[i]) || wildcard;
      if (!next) break;
      matched++;
      if (next.rule || wildcard?.rule || node === root) rule = matched;
      node = next;
    }
    return rule;
  }
  return input => {
    const url = input instanceof URL ? new URL(input.href) : new URL(input);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Opaque storage context is not transferable');
    const host = url.hostname.toLowerCase();
    if (host.startsWith('[') || /^[0-9.]+$/.test(host) || !host.includes('.')) return url.protocol + '//' + host;
    const trailing = host.endsWith('.'), labels = (trailing ? host.slice(0, -1) : host).split('.');
    const length = Math.max(1, ...tries.map(trie => suffixLength(labels, trie)));
    return url.protocol + '//' + labels.slice(-Math.min(labels.length, length + 1)).join('.') + (trailing ? '.' : '');
  };
}

export function createCookieBridge({CookieJar, clientSymbol, siteForURL, global = globalThis}) {
  const states = new WeakMap(), original = {};
  for (const key of ['getCookies', 'setCookies', 'load', 'clear', 'dump', 'defaultPath', 'pathMatches']) {
    if (typeof CookieJar?.prototype[key] !== 'function') throw new Error('Unsupported Scramjet CookieJar');
    original[key] = CookieJar.prototype[key];
  }
  const parseCookies = CookieJar.parseCookies;
  if (typeof parseCookies !== 'function') throw new Error('Pinned Scramjet cookie parser is unavailable');
  let configuredScope = null;
  const rawJar = () => new CookieJar();
  const partitionID = (context, hostOnly) => JSON.stringify([context.topLevelSite, context.hasCrossSiteAncestor, hostOnly]);
  const newState = (scope = configuredScope) => ({scope, plain: rawJar(), host: rawJar(), partitions: new Map()});
  function state(jar) {
    let value = states.get(jar);
    if (!value) {
      value = newState(); states.set(jar, value);
      const old = JSON.parse(original.dump.call(jar));
      if (Object.keys(old).length) load(jar, old);
    }
    return states.get(jar);
  }
  function bucket(value, context, hostOnly, create) {
    if (!context) return hostOnly ? value.host : value.plain;
    const key = partitionID(context, hostOnly);
    let entry = value.partitions.get(key);
    if (!entry && create) { entry = {context, hostOnly, jar: rawJar()}; value.partitions.set(key, entry); }
    return entry?.jar;
  }
  function load(jar, input) {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected cookie jar');
    if (Object.keys(parsed).length > cookieLimit) throw new Error('Cookie transfer limit exceeded');
    const value = newState(states.get(jar)?.scope ?? configuredScope), groups = new Map(), identities = new Set();
    for (const source of Object.values(parsed)) {
      validCookie(source);
      const context = normalizeCookiePartition(source);
      if (context && source.secure !== true) throw new Error('Partitioned cookie must be secure');
      const cookie = {...source, domain: jarDomain(source.domain), hostOnly: cookieHostOnly(source), path: source.path || '/'};
      delete cookie.partitioned; delete cookie.partitionKey; delete cookie._crHasCrossSiteAncestor;
      const identity = keyFor(cookie, context);
      if (identities.has(identity)) throw new Error('Duplicate cookie identity');
      identities.add(identity);
      const target = bucket(value, context, cookie.hostOnly, true);
      let group = groups.get(target);
      if (!group) { group = Object.create(null); groups.set(target, group); }
      group[rawCookieKey(cookie)] = cookie;
    }
    for (const [target, group] of groups) original.load.call(target, JSON.stringify(group));
    states.set(jar, value);
  }
  function dump(jar) {
    const value = state(jar), result = Object.create(null);
    const merge = (target, context) => {
      for (const cookie of Object.values(JSON.parse(original.dump.call(target)))) {
        const c = {...cookie};
        if (context) {
          c.partitioned = true; c.partitionKey = context.topLevelSite;
          c._crHasCrossSiteAncestor = context.hasCrossSiteAncestor;
        }
        result[keyFor(c, context)] = c;
      }
    };
    merge(value.plain, null); merge(value.host, null);
    for (const entry of value.partitions.values()) merge(entry.jar, entry.context);
    return JSON.stringify(result);
  }
  function headerIdentity(cookie, url) {
    // Use the pinned writer's parser and default-path rule for both the
    // permission check and the write. Attribute whitespace is significant.
    const hostOnly = !cookie.domain;
    let dotted;
    try { dotted = jarDomain(cookie.domain || url.hostname); } catch { return null; }
    const bare = dotted.slice(1);
    if (url.hostname !== bare && (!url.hostname.endsWith('.' + bare) || siteForURL('https://' + bare) !== siteForURL('https://' + url.hostname))) return null;
    if (!hostOnly) cookie.domain = dotted;
    const path = cookie.path && cookie.path.startsWith('/') ? cookie.path : original.defaultPath.call(null, url);
    return {key: dotted + '@' + path + '@' + cookie.name, hostOnly, domain: bare, path};
  }
  function hasSecureOverlay(value, cookie, identity) {
    const now = Date.now();
    // Cookie partition keys remain independent. An HTTP write cannot enter a
    // partitioned bucket; inspect only the two ordinary identity buckets.
    for (const jar of [value.plain, value.host]) {
      for (const stored of Object.values(JSON.parse(original.dump.call(jar)))) {
        if (!stored.secure || stored.name !== cookie.name || stored.expires !== undefined && stored.expires <= now) continue;
        const domain = stored.domain.replace(/^\./, '');
        const overlaps = identity.domain === domain || identity.domain.endsWith('.' + domain) || domain.endsWith('.' + identity.domain);
        if (overlaps && original.pathMatches.call(null, identity.path, stored.path)) return true;
      }
    }
    return false;
  }
  Object.assign(CookieJar.prototype, {
    load(input) { load(this, input); },
    clear() { states.set(this, newState(states.get(this)?.scope ?? configuredScope)); },
    dump() { return dump(this); },
    setCookies(text, inputURL, context, options = {}) {
      if (typeof text !== 'string') return false;
      const url = inputURL instanceof URL ? inputURL : new URL(inputURL);
      const secureSource = ['https:', 'wss:'].includes(url.protocol);
      let accepted = false;
      for (const cookie of parseCookies(text)) {
        const partitioned = cookie.partitioned === true;
        if (cookie.secure && !secureSource || partitioned && !cookie.secure) continue;
        if (options.fromJs && cookie.httpOnly) continue;
        const normalized = partitioned ? normalizeCookieContext(context) : null;
        const identity = headerIdentity(cookie, url);
        if (!identity) continue;
        const value = state(this);
        if (!secureSource && hasSecureOverlay(value, cookie, identity)) continue;
        const target = bucket(value, normalized, identity.hostOnly, true);
        if (options.fromJs && JSON.parse(original.dump.call(target))[identity.key]?.httpOnly) continue;
        original.setCookies.call(target, [cookie], url);
        accepted = true;
      }
      if (accepted && state(this).scope) noteStorageWrite(state(this).scope);
      return accepted;
    },
    getCookies(inputURL, fromJs, sameSite = 'strict', context) {
      const url = inputURL instanceof URL ? inputURL : new URL(inputURL), value = state(this);
      if (!context && value.partitions.size) throw new Error('Cookie partition context is unavailable');
      const result = [original.getCookies.call(value.plain, url, fromJs, sameSite), original.getCookies.call(value.host, url, fromJs, sameSite)];
      if (context && ['https:', 'wss:'].includes(url.protocol)) {
        const normalized = normalizeCookieContext(context);
        for (const hostOnly of [false, true]) {
          const target = bucket(value, normalized, hostOnly, false);
          if (target) result.push(original.getCookies.call(target, url, fromJs, sameSite));
        }
      }
      return result.filter(Boolean).join('; ');
    }
  });

  function configure({scope}) {
    if (typeof scope !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(scope)) throw new Error('Invalid local session scope');
    configuredScope = scope;
    return scope;
  }
  function scopedName(name, scope = configuredScope) {
    if (typeof scope !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(scope)) throw new Error('Cookie session scope is not configured');
    return name + ':' + scope;
  }
  function jarScope(jar) {
    const scope = state(jar).scope;
    scopedName('', scope);
    return scope;
  }
  function createScopedJar(scope = configuredScope) {
    scopedName('', scope);
    const jar = rawJar();
    states.set(jar, newState(scope));
    return jar;
  }
  const pending = new Map(), pendingWrites = new Map();
  // Source activity is tracked synchronously in every native parent realm.
  // A started writer owns its own one-shot completion closure, so no caller can
  // decrement a different writer or reset a scope's monotonic history.
  const storageActivities = new Map(), storageDatabases = new Map(), committedOwners = new Map(), nativeXHR = new WeakMap(), admittedRewriteOptions = new WeakSet();
  // Inherited about:blank documents use their parent's cookie implementation,
  // but must prove their own storage and teardown instrumentation was installed.
  // Never reuse the parent's installation flags for an unhooked child realm.
  function realmTracking() {
    const installations = new Map(), lifecycleChecks = new Map();
    return {
      markStorageInstalled(scope, kind) {
        scopedName('', scope);
        if (!['storage', 'indexedDB'].includes(kind)) throw new TypeError('Unknown storage instrumentation');
        let installed = installations.get(scope);
        if (!installed) { installed = new Set(); installations.set(scope, installed); }
        installed.add(kind);
      },
      hasStorageActivity(scope) {
        const installed = installations.get(scope);
        return installed?.has('storage') === true && installed.has('indexedDB');
      },
      registerLifecycleCheck(scope, check) {
        scopedName('', scope);
        if (typeof check !== 'function') throw new TypeError('Lifecycle instrumentation is unavailable');
        lifecycleChecks.set(scope, check);
      },
      lifecycleState(scope) {
        const check = lifecycleChecks.get(scope);
        if (!check) throw new Error('Lifecycle instrumentation is unavailable');
        return check();
      },
      hasLifecycleListeners(scope) {
        const check = lifecycleChecks.get(scope);
        if (!check) throw new Error('Lifecycle instrumentation is unavailable');
        return check().types.length > 0;
      }
    };
  }
  // The parent can hook this exact child document before its own bootstrap.
  // Keep the installed hooks across that race, never across navigation.
  const documentTracking = global.DOMBrowserCookieBridge?.trackingForDocument?.(global.document) ?? realmTracking();
  function installRealm(target, scope = configuredScope) {
    scopedName('', scope);
    if (!target || !target.document) throw new TypeError('Inherited document is unavailable');
    const existing = target.DOMBrowserCookieBridge;
    if (existing) {
      if (existing.scope !== scope) throw new Error('Inherited document scope mismatch');
      return existing;
    }
    const document = target.document, tracking = Object.freeze(realmTracking());
    const inherited = Object.freeze({...api, ...tracking,
      trackingForDocument: current => current === document ? tracking : undefined,
      configure(options) {
        if (options?.scope !== scope) throw new Error('Inherited document scope mismatch');
        return scope;
      },
      get scope() { return scope; }
    });
    Object.defineProperty(target, 'DOMBrowserCookieBridge', {value: inherited, configurable: true});
    return inherited;
  }
  // Capture native storage before Scramjet replaces the guest-facing facade.
  // Independent executors can outlive this document, so their presence cannot
  // be represented by an in-memory counter alone.
  let nativeActivityStorage;
  try { nativeActivityStorage = global.localStorage; } catch { /* A later guard refuses unreadable native state. */ }
  function persistentActivityKey(scope) {
    scopedName('', scope);
    return '__dombrowser_storage_v2__|' + scope.toLowerCase() + '|$untracked';
  }
  function activityStorage() {
    if (!nativeActivityStorage || typeof nativeActivityStorage.getItem !== 'function' || typeof nativeActivityStorage.setItem !== 'function')
      throw new Error('Native source activity storage is unavailable');
    return nativeActivityStorage;
  }
  function storageActivityState(scope) {
    scopedName('', scope);
    let value = storageActivities.get(scope);
    if (!value) { value = {epoch: 0, pending: 0, untracked: 0}; storageActivities.set(scope, value); }
    return value;
  }
  function noteStorageWriteLocal(scope) { storageActivityState(scope).epoch++; }
  function markUntrackedActivityLocal(scope) {
    // Do this before the native constructor/cache operation. If persistence
    // fails, the operation must not start outside the tracked source lifetime.
    const value = storageActivityState(scope); value.epoch++; value.untracked++;
    activityStorage().setItem(persistentActivityKey(scope), '1');
  }
  function beginStorageActivityLocal(scope) {
    const value = storageActivityState(scope); value.epoch++; value.pending++;
    let completed = false;
    return () => { if (!completed) { completed = true; value.pending--; value.epoch++; } };
  }
  function storageActivityTargets() {
    const targets = new Set([api]), seen = new Set(); let win = global;
    while (win && !seen.has(win)) {
      seen.add(win);
      if (seen.size > 128) throw new Error('Invalid storage controller ancestry');
      const client = win[clientSymbol];
      if (!client && win.DOMBrowserCookieBridge) break;
      const parent = client ? nativeWindow(client, 'parent') : win.parent;
      if (!parent || parent === win) break;
      const bridge = parent.DOMBrowserCookieBridge;
      if (bridge) {
        if (typeof bridge.beginStorageActivityLocal !== 'function') throw new Error('Storage activity owner is unavailable');
        targets.add(bridge);
      }
      win = parent;
    }
    return [...targets];
  }
  function installCommittedOwner(scope, owner) {
    scopedName('', scope);
    if (!owner || owner.scope !== scope || ['annotate', 'admit', 'cancel', 'receive', 'cookie', 'untracked'].some(key => typeof owner[key] !== 'function'))
      throw new TypeError('Invalid committed request owner');
    const previous = committedOwners.get(scope);
    if (previous && previous !== owner) throw new Error('Committed request owner already exists');
    committedOwners.set(scope, owner);
    return owner;
  }
  function committedOwnerLocal(scope) { return committedOwners.get(scope); }
  function committedOwner(scope) {
    const bridges = storageActivityTargets();
    for (let i = bridges.length - 1; i >= 0; i--) {
      const owner = bridges[i].committedOwnerLocal?.(scope);
      if (owner) return owner;
    }
  }
  function untrackedNativeRequest(scope, reason) { committedOwner(scope)?.untracked(reason); }
  function rewriteAdmittedRequest(client, value, options = {}) {
    // Only this exact rewriter call is exempt. Site getters, URL coercion and
    // nested resource writes cannot inherit a broad asynchronous exemption.
    const admitted = {...options}; admittedRewriteOptions.add(admitted);
    try { return client.rewriteUrl(value, admitted); }
    finally { admittedRewriteOptions.delete(admitted); }
  }
  function installTerminalStyleSinks(client) {
    const scope=client.config?.domBrowserStorage?.scope;if(typeof scope!=='string')return;
    // A queued animation can still mutate the DOM while the retirement journal is sealed.
    client.Proxy('window.requestAnimationFrame',{apply(call){
      const callback=call.args[0];
      if(typeof callback==='function')call.args[0]=function(time){
        if(!committedOwner(scope)?.permitsTransport)return callback.call(this,time);
      };
    }});
    for(const name of ['StyleSheet.prototype.disabled','MediaList.prototype.mediaText','Document.prototype.adoptedStyleSheets','ShadowRoot.prototype.adoptedStyleSheets'])
      client.Trap(name,{get(call){if(name.includes('adoptedStyleSheets'))untrackedNativeRequest(scope,'terminal adopted stylesheet access');return call.get();},
        set(call,value){untrackedNativeRequest(scope,'terminal native stylesheet activation: '+name);return call.set(value);}});
    for(const name of ['CSSStyleSheet.prototype.deleteRule','CSSStyleSheet.prototype.removeRule','CSSStyleDeclaration.prototype.removeProperty','MediaList.prototype.appendMedium','MediaList.prototype.deleteMedium','Element.prototype.attachShadow'])
      client.Proxy(name,{apply(){untrackedNativeRequest(scope,'terminal native style/shadow mutation: '+name);}});
  }
  function noteNativeRewrite(context, options, kind = 'URL') {
    // Parent response rewriting stays inside its admitted fetch handler. Only
    // a source client realm can create a new native DOM/resource producer.
    if (!global[clientSymbol]) return;
    if (options && admittedRewriteOptions.has(options)) return;
    const scope=context?.config?.domBrowserStorage?.scope;
    if (typeof scope === 'string') untrackedNativeRequest(scope, 'terminal native '+kind+' rewrite without request admission');
  }

  function dispatchNativeRequest(scope, call, urlIndex, kind) {
    const owner = committedOwner(scope);
    if (!owner) return;
    const admitted = owner.annotate(call.args[urlIndex], kind, {redirect: kind === 'fetch' ? call.args[1]?.redirect ?? 'follow' : 'follow'});
    call.args[urlIndex] = admitted.url;
    try {
      const result = call.call();
      if (kind === 'beacon' && result === false) owner.cancel(admitted.id);
      call.return(result);
    } catch (error) { owner.cancel(admitted.id); throw error; }
  }
  function prepareNativeXHR(scope, call) {
    const owner = committedOwner(scope);
    if (!owner || !call.args[1]) return;
    const admitted = owner.annotate(call.args[1], 'xhr', {reserved: true});
    call.args[1] = admitted.url; nativeXHR.set(call.this, {owner, id: admitted.id});
  }
  function dispatchNativeXHR(scope, call) {
    const pending = nativeXHR.get(call.this), owner = committedOwner(scope);
    if (!pending || pending.owner !== owner || !pending.id) { owner?.untracked('XHR without synchronous admission'); return; }
    const admitted = owner.admit(pending.id);
    try { call.return(call.call()); }
    catch (error) { if (admitted) owner.cancel(pending.id); throw error; }
  }
  function receiveNativeRequest(scope, request, run) {
    const owner = committedOwner(scope);
    if (!owner) return run();
    if (committedOwners.get(scope) !== owner) owner.untracked('guest-owned response pipeline');
    return owner.receive(request, run);
  }
  function submitCookieMutation(scope, payload, fallback) {
    const owner = committedOwner(scope);
    if (!owner) return fallback();
    const result = owner.cookie(payload);
    // Publish the original parent Promise directly to the owning bridge.
    // Promise.resolve in a dying guest would otherwise create a guest-owned
    // adoption Promise whose completion need never run after retirement.
    for (const bridge of storageActivityTargets()) if (bridge.committedOwnerLocal?.(scope) === owner)
      bridge.trackWriteLocal(result, scope);
    return result;
  }
  function storageDatabaseKey(scope) { scopedName('',scope);return '__dombrowser_storage_v2__|'+scope.toLowerCase()+'|$database-admissions'; }
  function knownStorageDatabases(scope = configuredScope) {
    scopedName('',scope);
    let names=storageDatabases.get(scope);if(!names){names=new Set();storageDatabases.set(scope,names);}
    const raw=activityStorage().getItem(storageDatabaseKey(scope));
    if(raw!==null){
      const saved=JSON.parse(raw),prefix='__dombrowser_storage_v2__|'+scope.toLowerCase()+'|';
      if(!Array.isArray(saved)||saved.length>4096||saved.some(name=>typeof name!=='string'||!name.startsWith(prefix)||name.length>131072))
        throw new Error('Persistent database admissions are unreadable');
      for(const name of saved)names.add(name);
    }
    return [...names].sort();
  }
  function noteStorageDatabaseLocal(scope, name) {
    scopedName('', scope);
    if (typeof name !== 'string' || !name.startsWith('__dombrowser_storage_v2__|' + scope.toLowerCase() + '|'))
      throw new TypeError('Invalid native storage database admission');
    try{
      const names=new Set(knownStorageDatabases(scope));names.add(name);storageDatabases.set(scope,names);
      if(names.size>4096||name.length>131072)throw new Error('Database admission budget');
      activityStorage().setItem(storageDatabaseKey(scope),JSON.stringify([...names].sort()));
    }catch{
      // The native database operation still executes. A failed journal makes
      // its transfer outcome explicitly unresolved; it is never permission to
      // ignore the operation or recreate it from an intention after a crash.
      const value=storageActivityState(scope);value.untracked++;value.epoch++;
      try{activityStorage().setItem(persistentActivityKey(scope),'1');}catch{}
      committedOwner(scope)?.untracked('database admission journal failure');
    }
  }
  function noteStorageDatabase(scope, name) {
    for (const bridge of storageActivityTargets()) bridge.noteStorageDatabaseLocal(scope, name);
  }
  function noteStorageWrite(scope = configuredScope) {
    for (const bridge of storageActivityTargets()) bridge.noteStorageWriteLocal(scope);
  }
  function markUntrackedActivity(scope = configuredScope) {
    for (const bridge of storageActivityTargets()) bridge.markUntrackedActivityLocal(scope);
  }
  function beginStorageActivity(scope = configuredScope) {
    const finish = storageActivityTargets().map(bridge => bridge.beginStorageActivityLocal(scope));
    return () => { for (const complete of finish) complete(); };
  }
  function activity(scope = configuredScope) {
    const value = storageActivityState(scope);
    const persisted = activityStorage().getItem(persistentActivityKey(scope)) !== null;
    return Object.freeze({epoch: value.epoch, pending: value.pending + (pendingWrites.get(scope)?.size || 0), untracked: Math.max(value.untracked, persisted ? 1 : 0)});
  }

  function enqueue(map, promise, scope) {
    scopedName('', scope);
    let queue = map.get(scope);
    if (!queue) { queue = new Set(); map.set(scope, queue); }
    const result = Promise.resolve(promise);
    queue.add(result);
    result.then(() => queue.delete(result), () => queue.delete(result));
    return result;
  }
  function track(promise, scope = configuredScope) { return enqueue(pending, promise, scope); }
  function trackWriteLocal(promise, scope = configuredScope) {
    const result = enqueue(pendingWrites, track(promise, scope), scope);
    result.catch(() => {
      // document.cookie has already changed the source's synchronous jar. A
      // failed RPC may never reach the controller snapshot; leaving the queue
      // is not proof of persistence. Keep both a realm-local refusal and, when
      // writable, its native lifetime latch. Quota errors cannot erase the
      // in-memory accounting or create a second unhandled rejection.
      try { markUntrackedActivityLocal(scope); } catch { /* The source remains unsafe in this realm. */ }
    });
    return result;
  }
  function trackWrite(promise, scope = configuredScope) {
    const result = trackWriteLocal(promise, scope), seen = new Set();
    // document.cookie is synchronous. Publish its RPC completion to the
    // same-origin controller realm before the next request can be dispatched,
    // including when navigation subsequently destroys this child realm.
    let win = global;
    while (win && !seen.has(win)) {
      seen.add(win);
      if (seen.size > 128) throw new Error('Invalid cookie controller ancestry');
      const client = win[clientSymbol];
      if (!client && win.DOMBrowserCookieBridge) break;
      const parent = client ? nativeWindow(client, 'parent') : win.parent;
      if (!parent || parent === win) break;
      const bridge = parent.DOMBrowserCookieBridge;
      if (bridge && bridge !== api) bridge.trackWriteLocal(result, scope);
      win = parent;
    }
    return result;
  }
  async function drain(map, scope) {
    const queue = map.get(scope);
    while (queue?.size) await Promise.all([...queue]);
  }
  async function flushLocal(scope = configuredScope) { await drain(pending, scope); }
  async function beforeRequest(jar) { await drain(pendingWrites, jarScope(jar)); }
  function flush(controller) {
    const scope = controller.cookieScope ?? jarScope(controller.cookieJar);
    const runtimes = new Set([api]), seen = new Set();
    function visit(win) {
      if (!win || seen.has(win)) return;
      seen.add(win);
      const bridge = win.DOMBrowserCookieBridge;
      if (bridge?.scope === scope) runtimes.add(bridge);
      for (let i = 0; i < win.frames.length; i++) visit(win.frames[i]);
    }
    for (const frame of controller.frames) visit(frame.element.contentWindow);
    // Capture child references synchronously; callers can detach their frames
    // immediately after this call and then await the returned barrier.
    return (async () => {
      await Promise.all([...runtimes].map(bridge => bridge.flushLocal(scope)));
      await flushLocal(scope);
      // A failure which settled before this barrier must not disappear when
      // its Promise leaves the queue. Retry one fresh full-jar write; a
      // continuing failure rejects the transfer and preserves its source.
      if (persistenceStates.get(controller)?.failure) await controller.persistCookies();
    })();
  }
  const persistenceStates = new WeakMap();
  function persist(controller, write) {
    const scope = controller.cookieScope ?? jarScope(controller.cookieJar);
    let status = persistenceStates.get(controller);
    if (!status) {
      status = {sequence: 0, committed: 0, failure: null};
      persistenceStates.set(controller, status);
    }
    const sequence = ++status.sequence;
    return track(Promise.resolve().then(write).then(value => {
      status.committed = Math.max(status.committed, sequence);
      if (status.failure?.sequence <= status.committed) status.failure = null;
      return value;
    }, error => {
      // An older failed operation cannot invalidate a newer committed full jar.
      if (sequence > status.committed && (!status.failure || sequence > status.failure.sequence)) status.failure = {sequence, error};
      throw error;
    }), scope);
  }
  function readPersistedCookies(scope = configuredScope) {
    const name = scopedName('__scramjet_controller', scope);
    return new Promise((resolve, reject) => {
      let settled = false, db, transaction;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error && transaction) { try { transaction.abort(); } catch {} }
        db?.close();
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('Timed out reading persisted cookies')), 5000);
      let request;
      try { request = global.indexedDB.open(name); }
      catch (error) { finish(error); return; }
      request.onupgradeneeded = () => {
        // A readback must never silently create an empty destination database.
        try { request.transaction.abort(); } catch {}
        finish(new Error('Persisted cookie database is missing'));
      };
      request.onerror = () => finish(request.error ?? new Error('Failed to open persisted cookies'));
      request.onsuccess = () => {
        db = request.result;
        if (settled) { db.close(); return; }
        let record;
        try {
          transaction = db.transaction('state', 'readonly');
          const read = transaction.objectStore('state').get('cookies');
          read.onsuccess = () => { record = read.result; };
          read.onerror = () => finish(read.error ?? new Error('Failed to read persisted cookies'));
          transaction.onabort = transaction.onerror = () => finish(transaction.error ?? new Error('Cookie readback transaction aborted'));
          transaction.oncomplete = () => {
            if (!record || typeof record.cookies !== 'string' || typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) {
              finish(new Error('Persisted cookie record is missing or invalid'));
            } else finish(null, record.cookies);
          };
        } catch (error) { finish(error); }
      };
    });
  }
  function nativeWindow(client, key) {
    const value = client.descriptors?.get?.('window.' + key, client.global);
    return value ?? client.global[key];
  }
  function effectiveURL(client, seen = new Set()) {
    if (seen.has(client)) throw new Error('Circular inherited origin');
    seen.add(client);
    const url = new URL(client.url.href ?? client.url);
    if (['http:', 'https:'].includes(url.protocol)) return url;
    if (!['about:blank', 'about:srcdoc'].includes(url.href)) throw new Error('Opaque storage context is not transferable');
    const parent = nativeWindow(client, 'parent'), opener = nativeWindow(client, 'opener');
    const inherited = parent && parent !== client.global && parent[clientSymbol] || opener?.[clientSymbol];
    if (!inherited) throw new Error('Inherited storage origin is unavailable');
    return effectiveURL(inherited, seen);
  }
  function documentContext(client, realm = client.global) {
    if (!realm || !('document' in realm)) {
      const inherited = client.context?.domBrowserCookieContext || client.init?.context?.domBrowserCookieContext;
      return normalizeCookieContext(inherited);
    }
    const chain = [], seen = new Set();
    let current = client;
    while (current) {
      if (seen.has(current) || seen.size > 128) throw new Error('Invalid virtual ancestor chain');
      seen.add(current); chain.push(siteForURL(effectiveURL(current)));
      const parent = nativeWindow(current, 'parent');
      if (!parent || parent === current.global) break;
      current = parent[clientSymbol];
    }
    const topLevelSite = chain[chain.length - 1];
    return {topLevelSite, hasCrossSiteAncestor: chain.some(site => site !== topLevelSite)};
  }
  function storageContext(client, realm = client.global) {
    const origin = effectiveURL(client).origin, partition = documentContext(client, realm);
    return partition.hasCrossSiteAncestor || siteForURL(origin) !== partition.topLevelSite ? {origin, partition} : {origin};
  }
  function metaContext(client) {
    const context = documentContext(client);
    const parent = 'document' in client.global ? nativeWindow(client, 'parent') : null;
    const parentClient = parent && parent !== client.global && parent[clientSymbol];
    const inherited = client.context?.domBrowserCookieContext;
    const parentContext = parentClient ? documentContext(parentClient) : inherited?.parentContext;
    return {...context, nested: !!parentClient || !!inherited?.nested, ...(parentContext ? {parentContext} : {})};
  }
  function encodeContext(meta, context, options) {
    const inherited = meta.domBrowserCookieContext || context.domBrowserCookieContext;
    if (!inherited) return '';
    const normalized = normalizeCookieContext(inherited);
    const parentContext = options?.isIframe ? normalized : inherited.parentContext;
    return JSON.stringify({...normalized, nested: !!options?.isIframe || !!inherited.nested,
      ...(parentContext ? {parentContext: normalizeCookieContext(parentContext)} : {})});
  }
  function prepareRequest(request, parsed, encoded) {
    if (!['http:', 'https:'].includes(parsed.url.protocol)) return;
    let inherited;
    if (encoded) {
      let value;
      try { value = JSON.parse(encoded); } catch { throw new Error('Invalid cookie request context'); }
      inherited = {...normalizeCookieContext(value), nested: value.nested === true,
        ...(value.parentContext ? {parentContext: normalizeCookieContext(value.parentContext)} : {})};
    } else if (request.rawClientUrl) {
      const value = new URL(request.rawClientUrl).searchParams.get('$cp');
      if (value) {
        const data = JSON.parse(value), clientSite = siteForURL(parsed.clientUrl);
        const parentContext = data.parentContext && normalizeCookieContext(data.parentContext);
        if (data.nested && !parentContext) throw new Error('Cookie parent ancestry is unavailable');
        inherited = data.nested ? {
          ...parentContext, hasCrossSiteAncestor: parentContext.hasCrossSiteAncestor || clientSite !== parentContext.topLevelSite,
          nested: true, parentContext
        } : {topLevelSite: clientSite, hasCrossSiteAncestor: false, nested: false};
      }
    }
    const navigation = parsed.destination === 'document' || parsed.destination === 'iframe';
    const nested = parsed.isIframe || inherited?.nested === true;
    const targetSite = siteForURL(parsed.url);
    if (navigation && !nested) inherited = {topLevelSite: targetSite, hasCrossSiteAncestor: false, nested: false};
    if (!inherited) throw new Error('Cookie request ancestry is unavailable');
    const base = navigation && nested ? inherited.parentContext : inherited;
    if (!base) throw new Error('Cookie parent ancestry is unavailable');
    const partition = {
      topLevelSite: base.topLevelSite,
      hasCrossSiteAncestor: base.hasCrossSiteAncestor || targetSite !== base.topLevelSite
    };
    request.cookieContext = partition;
    parsed.cookieContext = partition;
    parsed.meta.domBrowserCookieContext = navigation ? {
      ...partition, nested: !!nested, ...(nested ? {parentContext: base} : {})
    } : inherited;
    if (navigation) parsed.isIframe = !!nested;
  }
  const api = Object.freeze({
    version: 1, configure, scopedName, jarScope, createScopedJar, track, trackWrite, trackWriteLocal, beforeRequest, flush, flushLocal, persist, readPersistedCookies, get scope() { return configuredScope; },
    installCommittedOwner, committedOwnerLocal, untrackedNativeRequest, rewriteAdmittedRequest, noteNativeRewrite, installTerminalStyleSinks, dispatchNativeRequest, prepareNativeXHR, dispatchNativeXHR, receiveNativeRequest, submitCookieMutation,
    activity, noteStorageWrite, noteStorageWriteLocal, noteStorageDatabase, noteStorageDatabaseLocal, knownStorageDatabases, beginStorageActivity, beginStorageActivityLocal,
    markUntrackedActivity, markUntrackedActivityLocal, installRealm, ...documentTracking,
    documentContext, storageContext, metaContext, encodeContext, prepareRequest,
    siteForURL, cookiesToStorageState, cookiesFromStorageState
  });
  return api;
}
