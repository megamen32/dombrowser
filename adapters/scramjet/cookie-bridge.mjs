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
      path: source.path || '/', expires: Number.isFinite(expires) ? expires / 1000 : -1,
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
      ...(source.expires > 0 ? {expires: source.expires * 1000} : {})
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
  for (const key of ['getCookies', 'setCookies', 'load', 'clear', 'dump']) {
    if (typeof CookieJar?.prototype[key] !== 'function') throw new Error('Unsupported Scramjet CookieJar');
    original[key] = CookieJar.prototype[key];
  }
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
  function headerIdentity(text, url) {
    const parts = text.split(';'), first = parts.shift() || '', split = first.indexOf('=');
    const name = split < 0 ? '' : first.slice(0, split).trim();
    let domain = url.hostname, hostOnly = true, path = url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/';
    for (const attr of parts) {
      const at = attr.indexOf('='), key = (at < 0 ? attr : attr.slice(0, at)).trim().toLowerCase();
      const val = at < 0 ? '' : attr.slice(at + 1).trim();
      if (key === 'domain') { domain = val; hostOnly = false; }
      if (key === 'path' && val.startsWith('/')) path = val;
    }
    const dotted = jarDomain(domain), bare = dotted.slice(1);
    if (url.hostname !== bare && (!url.hostname.endsWith('.' + bare) || siteForURL('https://' + bare) !== siteForURL('https://' + url.hostname))) return null;
    return {key: dotted + '@' + path + '@' + name, hostOnly};
  }
  Object.assign(CookieJar.prototype, {
    load(input) { load(this, input); },
    clear() { states.set(this, newState(states.get(this)?.scope ?? configuredScope)); },
    dump() { return dump(this); },
    setCookies(text, inputURL, context, options = {}) {
      if (typeof text !== 'string') return false;
      const url = inputURL instanceof URL ? inputURL : new URL(inputURL);
      const partitioned = /;\s*partitioned\s*(?:[=;]|$)/i.test(text);
      const secure = /;\s*secure\s*(?:[=;]|$)/i.test(text);
      if (partitioned && (!secure || !['https:', 'wss:'].includes(url.protocol))) return false;
      if (options.fromJs && /;\s*httponly\s*(?:[=;]|$)/i.test(text)) return false;
      const normalized = partitioned ? normalizeCookieContext(context) : null;
      const identity = headerIdentity(text, url);
      if (!identity) return false;
      const target = bucket(state(this), normalized, identity.hostOnly, true);
      if (options.fromJs && JSON.parse(original.dump.call(target))[identity.key]?.httpOnly) return false;
      original.setCookies.call(target, text, url);
      return true;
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
    return enqueue(pendingWrites, track(promise, scope), scope);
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
    })();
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
    version: 1, configure, scopedName, jarScope, createScopedJar, track, trackWrite, trackWriteLocal, beforeRequest, flush, flushLocal, get scope() { return configuredScope; },
    documentContext, storageContext, metaContext, encodeContext, prepareRequest,
    siteForURL, cookiesToStorageState, cookiesFromStorageState
  });
  return api;
}
