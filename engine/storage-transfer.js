// Portable browser storage representation. This module has no browser side
// effects until its exported functions are called.
export const STORAGE_TRANSFER_VERSION = 2;

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_NODES = 200000;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const tag = value => Object.prototype.toString.call(value).slice(8, -1);
const typed = new Map([
  ['Int8Array', 1], ['Uint8Array', 1], ['Uint8ClampedArray', 1],
  ['Int16Array', 2], ['Uint16Array', 2], ['Float16Array', 2],
  ['Int32Array', 4], ['Uint32Array', 4], ['Float32Array', 4],
  ['Float64Array', 8], ['BigInt64Array', 8], ['BigUint64Array', 8],
]);
function requireValue(ok, message = 'Invalid storage transfer') {
  if (!ok) throw new Error(message);
}
function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function fields(value, allowed) {
  requireValue(record(value) && Object.keys(value).every(key => allowed.includes(key)));
}
function text(value, limit = MAX_BYTES) { requireValue(typeof value === 'string' && value.length <= limit); }
function integer(value, maximum = MAX_BYTES) { requireValue(Number.isInteger(value) && value >= 0 && value <= maximum); }
function stringCompare(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function define(object, key, value) {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
}
function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
function base64Length(value) {
  text(value);
  requireValue(value.length % 4 === 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value));
  return value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0);
}
function base64Bytes(value) {
  const raw = atob(value), out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function primitive(value) {
  if (value === undefined) return { u: true };
  if (typeof value === 'bigint') return { b: String(value) };
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { n: 'NaN' };
    if (Object.is(value, -0)) return { n: '-0' };
    if (!Number.isFinite(value)) return { n: value > 0 ? 'Infinity' : '-Infinity' };
  }
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  throw new Error('Unsupported IndexedDB value type');
}
function tracksBufferLength(view) {
  if (!view.buffer.resizable) return false;
  const copy = structuredClone(view), offset = view.byteOffset;
  requireValue(copy.buffer.resizable, 'Unsupported IndexedDB value type');
  const isDataView = tag(view) === 'DataView';
  const length = isDataView ? view.byteLength : view.length;
  if (length > 0) {
    copy.buffer.resize(offset);
    try {
      if (isDataView) return copy.byteLength === 0;
      copy.set([]); // Throws only for an out-of-bounds fixed-length view.
      return true;
    } catch { return false; }
  }
  const elementBytes = isDataView ? 1 : typed.get(tag(view));
  if (offset + elementBytes <= copy.buffer.maxByteLength) {
    copy.buffer.resize(offset + elementBytes);
    return (isDataView ? copy.byteLength : copy.length) > 0;
  }
  // Neither representation can ever grow; their behavior is equivalent.
  return true;
}

export async function encodeValue(value) {
  const nodes = [], objects = [], seen = new Map();
  let byteCount = 0;
  const visit = current => {
    if (current === null || typeof current !== 'object') return primitive(current);
    if (seen.has(current)) return { r: seen.get(current) };
    requireValue(nodes.length < MAX_NODES, 'Storage exceeds size limit');
    const id = nodes.length; seen.set(current, id); nodes.push(null); objects.push(current);
    return { r: id };
  };
  const root = visit(value);
  const properties = current => Object.keys(current).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    requireValue(own(descriptor, 'value'), 'Unsupported IndexedDB value type');
    return [key, visit(descriptor.value)];
  });
  for (let i = 0; i < objects.length; i++) {
    const current = objects[i], kind = tag(current);
    let node;
    if (kind === 'Object') {
      const prototype = Object.getPrototypeOf(current);
      requireValue(prototype === Object.prototype || prototype === null, 'Unsupported IndexedDB value type');
      node = { t: kind, nullPrototype: prototype === null, properties: properties(current) };
    } else if (kind === 'Array') {
      node = { t: kind, length: current.length, properties: properties(current) };
    } else if (kind === 'Map') {
      node = { t: kind, entries: [...current].map(([key, item]) => [visit(key), visit(item)]) };
    } else if (kind === 'Set') {
      node = { t: kind, values: [...current].map(visit) };
    } else if (kind === 'Date') {
      node = { t: kind, time: Number.isNaN(current.getTime()) ? null : current.getTime() };
    } else if (kind === 'RegExp') {
      node = { t: kind, source: current.source, flags: current.flags };
    } else if (kind === 'ArrayBuffer') {
      byteCount += current.byteLength;
      requireValue(byteCount <= MAX_BYTES, 'Storage exceeds size limit');
      node = { t: kind, data: bytesToBase64(new Uint8Array(current)) };
      if (current.resizable) node.maxByteLength = current.maxByteLength;
    } else if (kind === 'DataView' || typed.has(kind)) {
      node = { t: kind, buffer: visit(current.buffer), byteOffset: current.byteOffset };
      if (kind === 'DataView') node.byteLength = current.byteLength;
      else node.length = current.length;
      if (current.buffer.resizable) node.lengthTracking = tracksBufferLength(current);
    } else if (kind === 'Blob' || kind === 'File') {
      byteCount += current.size;
      requireValue(byteCount <= MAX_BYTES, 'Storage exceeds size limit');
      node = { t: kind, data: bytesToBase64(new Uint8Array(await current.arrayBuffer())), type: current.type };
      if (kind === 'File') { node.name = current.name; node.lastModified = current.lastModified; }
    } else if (kind === 'Error') {
      node = { t: kind, name: String(current.name), message: String(current.message), properties: properties(current) };
      if (typeof current.stack === 'string') node.stack = current.stack;
      if (own(current, 'cause')) node.cause = visit(current.cause);
      if (own(current, 'errors')) node.errors = visit(current.errors);
    } else if (kind === 'DOMException') {
      node = { t: kind, name: current.name, message: current.message };
    } else if (['Boolean', 'Number', 'String', 'BigInt'].includes(kind)) {
      node = { t: 'Boxed', kind, value: primitive(current.valueOf()) };
    } else {
      // CryptoKeys and machine-bound handles are never flattened into objects.
      throw new Error('Unsupported IndexedDB value type');
    }
    nodes[i] = node;
  }
  const graph = { version: STORAGE_TRANSFER_VERSION, root, nodes };
  validateGraph(graph);
  return graph;
}

function validateGraph(graph) {
  fields(graph, ['version', 'root', 'nodes']);
  requireValue(graph.version === STORAGE_TRANSFER_VERSION && own(graph, 'root') && Array.isArray(graph.nodes) && graph.nodes.length <= MAX_NODES);
  const bufferLengths = new Map();
  const bufferLength = id => {
    if (!bufferLengths.has(id)) bufferLengths.set(id, base64Length(graph.nodes[id].data));
    return bufferLengths.get(id);
  };
  const token = value => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') { requireValue(Number.isFinite(value)); return; }
    requireValue(record(value) && Object.keys(value).length === 1);
    if (own(value, 'r')) integer(value.r, graph.nodes.length - 1);
    else if (own(value, 'u')) requireValue(value.u === true);
    else if (own(value, 'n')) requireValue(['NaN', '-0', 'Infinity', '-Infinity'].includes(value.n));
    else if (own(value, 'b')) { text(value.b, MAX_BYTES); requireValue(/^-?(?:0|[1-9][0-9]*)$/.test(value.b)); }
    else throw new Error('Invalid storage transfer');
  };
  const properties = list => {
    requireValue(Array.isArray(list) && list.length <= MAX_NODES);
    const names = new Set();
    for (const pair of list) {
      requireValue(Array.isArray(pair) && pair.length === 2);
      text(pair[0]); requireValue(!names.has(pair[0])); names.add(pair[0]); token(pair[1]);
    }
  };
  let byteCount = 0;
  token(graph.root);
  for (let id = 0; id < graph.nodes.length; id++) {
    const node = graph.nodes[id];
    requireValue(record(node));
    switch (node.t) {
      case 'Object':
        fields(node, ['t', 'nullPrototype', 'properties']); requireValue(typeof node.nullPrototype === 'boolean'); properties(node.properties); break;
      case 'Array':
        fields(node, ['t', 'length', 'properties']); integer(node.length, 0xffffffff); properties(node.properties);
        requireValue(node.properties.every(([key]) => key !== 'length' && (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= 0xffffffff || Number(key) < node.length))); break;
      case 'Map':
        fields(node, ['t', 'entries']); requireValue(Array.isArray(node.entries) && node.entries.length <= MAX_NODES);
        for (const pair of node.entries) { requireValue(Array.isArray(pair) && pair.length === 2); token(pair[0]); token(pair[1]); } break;
      case 'Set':
        fields(node, ['t', 'values']); requireValue(Array.isArray(node.values) && node.values.length <= MAX_NODES); node.values.forEach(token); break;
      case 'Date':
        fields(node, ['t', 'time']); requireValue(node.time === null || Number.isFinite(node.time) && Math.abs(node.time) <= 8640000000000000); break;
      case 'RegExp':
        fields(node, ['t', 'source', 'flags']); text(node.source); text(node.flags, 32); new RegExp(node.source, node.flags); break;
      case 'ArrayBuffer': {
        fields(node, ['t', 'data', 'maxByteLength']);
        const size = bufferLength(id); byteCount += size;
        if (own(node, 'maxByteLength')) { integer(node.maxByteLength); requireValue(node.maxByteLength >= size && typeof ArrayBuffer.prototype.resize === 'function'); }
        break;
      }
      case 'Blob': case 'File':
        fields(node, node.t === 'File' ? ['t', 'data', 'type', 'name', 'lastModified'] : ['t', 'data', 'type']);
        byteCount += base64Length(node.data); text(node.type);
        requireValue(typeof globalThis[node.t] === 'function', 'Unsupported IndexedDB value type');
        if (node.t === 'File') { text(node.name); requireValue(Number.isFinite(node.lastModified)); } break;
      case 'DataView':
        fields(node, ['t', 'buffer', 'byteOffset', 'byteLength', 'lengthTracking']); token(node.buffer); integer(node.byteOffset); integer(node.byteLength); break;
      case 'Error':
        fields(node, ['t', 'name', 'message', 'stack', 'cause', 'errors', 'properties']); text(node.name, 1024); text(node.message); properties(node.properties);
        if (own(node, 'stack')) text(node.stack);
        if (own(node, 'cause')) token(node.cause);
        if (own(node, 'errors')) token(node.errors); break;
      case 'DOMException':
        fields(node, ['t', 'name', 'message']); text(node.name); text(node.message); requireValue(typeof DOMException === 'function'); break;
      case 'Boxed':
        fields(node, ['t', 'kind', 'value']); requireValue(['Boolean', 'Number', 'String', 'BigInt'].includes(node.kind)); token(node.value);
        requireValue(node.kind === 'Boolean' && typeof node.value === 'boolean' || node.kind === 'String' && typeof node.value === 'string' || node.kind === 'BigInt' && record(node.value) && own(node.value, 'b') || node.kind === 'Number' && (typeof node.value === 'number' || record(node.value) && own(node.value, 'n'))); break;
      default:
        requireValue(typed.has(node.t) && typeof globalThis[node.t] === 'function', 'Unsupported IndexedDB value type');
        fields(node, ['t', 'buffer', 'byteOffset', 'length', 'lengthTracking']); token(node.buffer); integer(node.byteOffset); integer(node.length);
    }
    requireValue(byteCount <= MAX_BYTES, 'Storage exceeds size limit');
    if (node.t === 'DataView' || typed.has(node.t)) {
      requireValue(record(node.buffer) && own(node.buffer, 'r'));
      const buffer = graph.nodes[node.buffer.r]; requireValue(buffer?.t === 'ArrayBuffer');
      const bytes = node.t === 'DataView' ? 1 : typed.get(node.t);
      const length = node.t === 'DataView' ? node.byteLength : node.length * bytes;
      const size = bufferLength(node.buffer.r);
      requireValue(node.byteOffset % bytes === 0 && node.byteOffset + length <= size);
      if (own(node, 'lengthTracking')) requireValue(typeof node.lengthTracking === 'boolean' && own(buffer, 'maxByteLength'));
      if (node.lengthTracking) requireValue(length === Math.floor((size - node.byteOffset) / bytes) * bytes);
    }
  }
  requireValue(JSON.stringify(graph).length <= MAX_BYTES, 'Storage exceeds size limit');
  return true;
}

export function decodeValue(graph) {
  validateGraph(graph);
  const values = new Array(graph.nodes.length);
  const resolve = value => {
    if (value === null || typeof value !== 'object') return value;
    if (own(value, 'r')) return values[value.r];
    if (own(value, 'u')) return undefined;
    if (own(value, 'b')) return BigInt(value.b);
    return { NaN, '-0': -0, Infinity, '-Infinity': -Infinity }[value.n];
  };
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    switch (node.t) {
      case 'Object': values[i] = node.nullPrototype ? Object.create(null) : {}; break;
      case 'Array': values[i] = new Array(node.length); break;
      case 'Map': values[i] = new Map(); break;
      case 'Set': values[i] = new Set(); break;
      case 'Date': values[i] = new Date(node.time === null ? NaN : node.time); break;
      case 'RegExp': values[i] = new RegExp(node.source, node.flags); break;
      case 'ArrayBuffer': {
        const bytes = base64Bytes(node.data);
        const buffer = own(node, 'maxByteLength') ? new ArrayBuffer(bytes.length, { maxByteLength: node.maxByteLength }) : new ArrayBuffer(bytes.length);
        new Uint8Array(buffer).set(bytes); values[i] = buffer; break;
      }
      case 'Blob': values[i] = new Blob([base64Bytes(node.data)], { type: node.type }); break;
      case 'File': values[i] = new File([base64Bytes(node.data)], node.name, { type: node.type, lastModified: node.lastModified }); break;
      case 'Error': {
        const constructors = { Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError };
        const Constructor = own(constructors, node.name) ? constructors[node.name] : Error;
        values[i] = node.name === 'AggregateError' && typeof AggregateError === 'function' ? new AggregateError([], node.message) : new Constructor(node.message); Object.defineProperty(values[i], 'name', { value: node.name, writable: true, configurable: true });
        if (own(node, 'stack')) Object.defineProperty(values[i], 'stack', { value: node.stack, writable: true, configurable: true });
        break;
      }
      case 'DOMException': values[i] = new DOMException(node.message, node.name); break;
      case 'Boxed': values[i] = Object(resolve(node.value)); break;
    }
  }
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    if (node.t === 'DataView') values[i] = node.lengthTracking ? new DataView(resolve(node.buffer), node.byteOffset) : new DataView(resolve(node.buffer), node.byteOffset, node.byteLength);
    else if (typed.has(node.t)) values[i] = node.lengthTracking ? new globalThis[node.t](resolve(node.buffer), node.byteOffset) : new globalThis[node.t](resolve(node.buffer), node.byteOffset, node.length);
  }
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i], value = values[i];
    if (node.properties) for (const [key, item] of node.properties) define(value, key, resolve(item));
    if (node.t === 'Map') for (const [key, item] of node.entries) value.set(resolve(key), resolve(item));
    if (node.t === 'Set') for (const item of node.values) value.add(resolve(item));
    if (node.t === 'Error') {
      if (own(node, 'cause')) Object.defineProperty(value, 'cause', { value: resolve(node.cause), writable: true, configurable: true });
      if (own(node, 'errors')) Object.defineProperty(value, 'errors', { value: resolve(node.errors), writable: true, configurable: true });
    }
  }
  return resolve(graph.root);
}

function validKeyPath(value, allowNull) {
  const identifier = /^[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*$/u;
  const path = part => typeof part === 'string' && (part === '' || part.split('.').every(item => identifier.test(item)));
  requireValue(allowNull && value === null || path(value) || Array.isArray(value) && value.length > 0 && value.every(path));
}
function validateKey(value, seen = new Set()) {
  if (typeof value === 'number') { requireValue(!Number.isNaN(value)); return; }
  if (typeof value === 'string' || tag(value) === 'ArrayBuffer' || ArrayBuffer.isView(value)) return;
  if (tag(value) === 'Date') { requireValue(Number.isFinite(value.getTime())); return; }
  requireValue(Array.isArray(value) && !seen.has(value)); seen.add(value);
  for (let i = 0; i < value.length; i++) { requireValue(own(value, i)); validateKey(value[i], seen); }
  seen.delete(value);
}
function valueAtKeyPath(value, keyPath) {
  if (Array.isArray(keyPath)) return keyPath.map(path => valueAtKeyPath(value, path));
  if (keyPath === '') return value;
  let current = value;
  for (const part of keyPath.split('.')) {
    const kind = tag(current);
    const fileDate = kind === 'File' && part === 'lastModifiedDate';
    const special = (kind === 'String' || kind === 'Array') && part === 'length' ||
      (kind === 'Blob' || kind === 'File') && (part === 'size' || part === 'type') ||
      kind === 'File' && (part === 'name' || part === 'lastModified') || fileDate;
    requireValue(current !== null && current !== undefined && (special || own(current, part)), 'Invalid IndexedDB inline key');
    current = fileDate ? new Date(current.lastModified) : current[part];
  }
  validateKey(current);
  return current;
}
function sameKey(a, b) {
  if (typeof a === 'number' || typeof a === 'string') return typeof a === typeof b && a === b;
  if (tag(a) === 'Date') return tag(b) === 'Date' && a.getTime() === b.getTime();
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameKey(value, b[i]));
  const binary = value => tag(value) === 'ArrayBuffer' ? new Uint8Array(value) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null;
  const left = binary(a), right = binary(b);
  return left !== null && right !== null && left.length === right.length && left.every((value, i) => value === right[i]);
}
export const SESSION_STORAGE_TRANSFER_VERSION = 1;

// Tab session storage travels separately from persistent browser profiles.
// Keep names and values as JavaScript UTF-16 strings, including lone surrogates.
export function validateSessionStorageTransfer(state) {
  fields(state, ['version', 'origins']);
  requireValue(state.version === SESSION_STORAGE_TRANSFER_VERSION, 'Unsupported sessionStorage transfer version');
  requireValue(Array.isArray(state.origins) && state.origins.length <= 64, 'Invalid sessionStorage origins');
  const scopes = new Set();
  let units = 0;
  const origin = value => {
    text(value, 65536);
    const url = new URL(value);
    requireValue(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.origin === value, 'Invalid sessionStorage origin');
  };
  for (const scope of state.origins) {
    fields(scope, ['origin', 'partition', 'entries']); origin(scope.origin);
    if (own(scope, 'partition')) {
      fields(scope.partition, ['topLevelSite', 'hasCrossSiteAncestor']);
      origin(scope.partition.topLevelSite);
      requireValue(typeof scope.partition.hasCrossSiteAncestor === 'boolean', 'Invalid sessionStorage partition');
    }
    const identity = JSON.stringify([scope.origin, scope.partition?.topLevelSite ?? '', scope.partition?.hasCrossSiteAncestor ?? null]);
    requireValue(!scopes.has(identity), 'Duplicate sessionStorage scope'); scopes.add(identity);
    requireValue(Array.isArray(scope.entries) && scope.entries.length > 0 && scope.entries.length <= 16384, 'Invalid sessionStorage entries');
    const names = new Set();
    for (const item of scope.entries) {
      fields(item, ['name', 'value']); text(item.name, 65536); text(item.value);
      requireValue(!names.has(item.name), 'Duplicate sessionStorage key'); names.add(item.name);
      units += item.name.length + item.value.length;
      requireValue(units <= MAX_BYTES, 'Storage exceeds size limit');
    }
  }
  requireValue(new TextEncoder().encode(JSON.stringify(state)).byteLength <= MAX_BYTES, 'Storage exceeds size limit');
  return true;
}
export function canonicalSessionStorageTransfer(state) {
  validateSessionStorageTransfer(state);
  const origins = state.origins.map(scope => ({
    origin: scope.origin,
    ...(scope.partition ? {partition: {...scope.partition}} : {}),
    entries: scope.entries.map(item => ({name: item.name, value: item.value})).sort((a, b) => stringCompare(a.name, b.name))
  }));
  const key = scope => [scope.origin, scope.partition?.topLevelSite ?? '', scope.partition ? (scope.partition.hasCrossSiteAncestor ? 1 : 0) : -1];
  origins.sort((a, b) => {
    const x = key(a), y = key(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  });
  return {version: SESSION_STORAGE_TRANSFER_VERSION, origins};
}

export function validateStorage(state) {
  fields(state, ['storageVersion', 'localStorage', 'indexedDB', 'origin', 'partition']);
  requireValue(state.storageVersion === STORAGE_TRANSFER_VERSION, 'Unsupported storage transfer version');
  requireValue(Array.isArray(state.localStorage) && state.localStorage.length <= 16384 && Array.isArray(state.indexedDB) && state.indexedDB.length <= 256);
  const localNames = new Set();
  for (const item of state.localStorage) {
    fields(item, ['name', 'value']); text(item.name, 65536); text(item.value); requireValue(!localNames.has(item.name)); localNames.add(item.name);
  }
  const databaseNames = new Set();
  for (const database of state.indexedDB) {
    fields(database, ['name', 'version', 'stores']); text(database.name, 65536);
    requireValue(!databaseNames.has(database.name) && Number.isSafeInteger(database.version) && database.version >= 1 && Array.isArray(database.stores) && database.stores.length <= 4096);
    databaseNames.add(database.name); const storeNames = new Set();
    for (const store of database.stores) {
      fields(store, ['name', 'keyPath', 'autoIncrement', 'indexes', 'records', 'nextKey', 'keyGeneratorExhausted']); text(store.name, 65536);
      requireValue(!storeNames.has(store.name) && typeof store.autoIncrement === 'boolean' && Array.isArray(store.indexes) && store.indexes.length <= 4096 && Array.isArray(store.records) && store.records.length <= MAX_NODES);
      storeNames.add(store.name); validKeyPath(store.keyPath, true);
      if (store.autoIncrement) {
        requireValue(!Array.isArray(store.keyPath) && store.keyPath !== '');
        requireValue(store.keyGeneratorExhausted === true && !own(store, 'nextKey') || !own(store, 'keyGeneratorExhausted') && Number.isInteger(store.nextKey) && store.nextKey >= 1 && store.nextKey <= 2 ** 53);
      } else requireValue(!own(store, 'nextKey') && !own(store, 'keyGeneratorExhausted'));
      const indexNames = new Set();
      for (const index of store.indexes) {
        fields(index, ['name', 'keyPath', 'unique', 'multiEntry']); text(index.name, 65536); validKeyPath(index.keyPath, false);
        requireValue(!indexNames.has(index.name) && typeof index.unique === 'boolean' && typeof index.multiEntry === 'boolean' && !(index.multiEntry && Array.isArray(index.keyPath))); indexNames.add(index.name);
      }
      for (const item of store.records) {
        fields(item, ['keyGraph', 'valueGraph']); validateGraph(item.keyGraph); validateGraph(item.valueGraph);
        const key = decodeValue(item.keyGraph); validateKey(key);
        if (store.keyPath !== null)
          requireValue(sameKey(key, valueAtKeyPath(decodeValue(item.valueGraph), store.keyPath)), 'Invalid IndexedDB inline key');
        if (store.autoIncrement && !store.keyGeneratorExhausted && typeof key === 'number' && key >= 1)
          requireValue(Math.min(Math.floor(key), 2 ** 53) < store.nextKey);
      }
    }
  }
  requireValue(JSON.stringify(state).length <= MAX_BYTES, 'Storage exceeds size limit');
  return true;
}

function requestResult(request, expectedProbe = false) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = event => {
      if (expectedProbe && request.error?.name === 'ConstraintError') {
        event.preventDefault(); event.stopPropagation(); resolve({ exhausted: true });
      } else reject(new Error('IndexedDB storage operation failed'));
    };
  });
}
function openDatabase(factory, name, version, upgrade) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = factory.open(name, version);
    const fail = () => {
      if (settled) return; settled = true; clearTimeout(timer);
      try { request.transaction?.abort(); } catch {}
      reject(new Error('IndexedDB database changed or could not be opened'));
    };
    const timer = setTimeout(fail, 10000);
    request.onblocked = fail;
    request.onerror = fail;
    request.onupgradeneeded = () => {
      if (settled || !upgrade) { try { request.transaction.abort(); } catch {} return; }
      try { upgrade(request.result, request.transaction); } catch { fail(); }
    };
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true; clearTimeout(timer); resolve(request.result);
    };
  });
}
async function collectDatabase(factory, metadata) {
  text(metadata.name, 65536); requireValue(Number.isSafeInteger(metadata.version) && metadata.version >= 1);
  const db = await openDatabase(factory, metadata.name, metadata.version);
  try {
    const names = [...db.objectStoreNames];
    if (!names.length) return { name: metadata.name, version: metadata.version, stores: [] };
    const transaction = db.transaction(names, 'readwrite');
    let expectedAbort = false;
    const ended = new Promise((resolve, reject) => {
      transaction.onabort = () => expectedAbort ? resolve() : reject(new Error('IndexedDB snapshot transaction failed'));
      transaction.oncomplete = () => reject(new Error('IndexedDB snapshot probe unexpectedly committed'));
    });
    // Install a handler immediately; request failures can abort before Promise.all.
    ended.catch(() => {});
    const pending = names.map(name => {
      const store = transaction.objectStore(name);
      const schema = { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement,
        indexes: [...store.indexNames].map(indexName => { const index = store.index(indexName); return { name: indexName, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry }; }) };
      const keys = requestResult(store.getAllKeys()), values = requestResult(store.getAll());
      const generator = store.autoIncrement ? requestResult(store.add({}), true) : Promise.resolve(null);
      return Promise.all([keys, values, generator]).then(([keys, values, generator]) => ({ schema, keys, values, generator }));
    });
    let snapshots;
    try { snapshots = await Promise.all(pending); expectedAbort = true; transaction.abort(); await ended; }
    catch (error) { try { transaction.abort(); } catch {} await ended.catch(() => {}); throw error; }
    const stores = [];
    for (const snapshot of snapshots) {
      const store = { ...snapshot.schema, records: [] };
      requireValue(snapshot.keys.length === snapshot.values.length);
      if (store.autoIncrement) {
        if (snapshot.generator?.exhausted) store.keyGeneratorExhausted = true;
        else store.nextKey = snapshot.generator;
      }
      for (let i = 0; i < snapshot.keys.length; i++) store.records.push({ keyGraph: await encodeValue(snapshot.keys[i]), valueGraph: await encodeValue(snapshot.values[i]) });
      stores.push(store);
    }
    stores.sort((a, b) => stringCompare(a.name, b.name));
    return { name: metadata.name, version: metadata.version, stores };
  } finally { db.close(); }
}

export async function collectStorage(options = {}) {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const storage = options.localStorage ?? globalThis.localStorage;
  requireValue(typeof factory?.databases === 'function' && storage, 'Storage APIs are unavailable');
  const localStorage = [];
  const appendLocal = name => {
    requireValue(typeof name === 'string');
    const value = storage.getItem(name); requireValue(typeof value === 'string'); localStorage.push({ name, value });
  };
  if (options.localStorageKeys !== undefined) {
    requireValue(typeof options.localStorageKeys === 'function', 'Storage APIs are unavailable');
    const names = options.localStorageKeys();
    requireValue(Array.isArray(names) && names.length <= 16384);
    names.forEach(appendLocal);
  } else {
    for (let i = 0; i < storage.length; i++) appendLocal(storage.key(i));
  }
  localStorage.sort((a, b) => stringCompare(a.name, b.name));
  const indexedDB = [];
  for (const metadata of (await factory.databases()).sort((a, b) => stringCompare(a.name, b.name))) indexedDB.push(await collectDatabase(factory, metadata));
  const state = { storageVersion: STORAGE_TRANSFER_VERSION, localStorage, indexedDB };
  validateStorage(state); return state;
}

function inlineKey(keyPath, key) {
  const value = Object.create(null), parts = keyPath.split('.'); let current = value;
  for (let i = 0; i < parts.length - 1; i++) { const next = Object.create(null); define(current, parts[i], next); current = next; }
  define(current, parts.at(-1), key); return value;
}
async function deleteDatabase(factory, name) {
  const request = factory.deleteDatabase(name);
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = error => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(new Error('IndexedDB database could not be cleared')) : resolve(); };
    const timer = setTimeout(() => finish(true), 10000);
    request.onsuccess = () => finish(false); request.onerror = () => finish(true); request.onblocked = () => finish(true);
  });
}
export async function restoreStorage(state, options = {}) {
  validateStorage(state);
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const storage = options.localStorage ?? globalThis.localStorage;
  requireValue(typeof factory?.databases === 'function' && storage, 'Storage APIs are unavailable');
  // Decode every value before changing the destination. Callers restore into a
  // fresh, inactive namespace and activate it only after the remote commit.
  const prepared = state.indexedDB.map(database => ({ ...database, stores: database.stores.map(store => ({ ...store,
    records: store.records.map(item => ({ key: decodeValue(item.keyGraph), value: decodeValue(item.valueGraph) })) })) }));
  for (const metadata of await factory.databases()) await deleteDatabase(factory, metadata.name);
  for (const database of prepared) {
    const db = await openDatabase(factory, database.name, database.version, db => {
      for (const schema of database.stores) {
        const store = db.createObjectStore(schema.name, { keyPath: schema.keyPath, autoIncrement: schema.autoIncrement });
        for (const item of schema.records) {
          if (schema.keyPath === null) store.add(item.value, item.key);
          else store.add(item.value);
        }
        if (schema.autoIncrement) {
          const previous = schema.keyGeneratorExhausted ? 2 ** 53 : schema.nextKey - 1;
          if (previous >= 1 && !schema.records.some(item => typeof item.key === 'number' && item.key === previous)) {
            if (schema.keyPath === null) store.add({}, previous);
            else store.add(inlineKey(schema.keyPath, previous));
            store.delete(previous);
          }
        }
        for (const index of schema.indexes) store.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
      }
    });
    db.close();
  }
  storage.clear();
  for (const item of state.localStorage) storage.setItem(item.name, item.value);
}
