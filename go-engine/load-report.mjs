// Diagnostic output never needs URL credentials, query strings or fragments.
export function urlForReport(input) {
  const url = new URL(input);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

export function redactURLDetails(input) {
  return String(input).replace(/\bhttps?:\/\/[^\s"<>\\]+/gi, raw => {
    try { return urlForReport(raw); } catch { return '[invalid-url]'; }
  });
}

export function reportJSON(value) {
  return JSON.stringify(value, (_key, item) => typeof item === 'string' ? redactURLDetails(item) : item, 2);
}

const requestDetails = new WeakMap();
const requestPaths = new Set(['/new', '/hello', '/handoff', '/complete-handoff', '/abort-handoff', '/activate-handoff', '/recover-handoff', '/renew-return', '/internal/metrics', '/view-api/rpc', '/view-api/ws', '/view-api/return-client']);
const failureTypes = new Set(['Error', 'TypeError', 'SyntaxError', 'AssertionError', 'AbortError', 'TimeoutError']);
const failureCodes = new Set(['ERR_ASSERTION', 'ABORT_ERR', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

// Remote response text and child output can contain arbitrary representations
// of URL secrets. Keep only locally generated, bounded failure fields.
export function requestFailure(path, status, reason = 'http_status') {
  const error = new Error('Load request failed');
  requestDetails.set(error, {
    operation: requestPaths.has(path) ? path : 'request',
    status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    reason: ['http_status', 'invalid_json', 'tool_error'].includes(reason) ? reason : 'request_failed',
  });
  return error;
}

export function failureForReport(error) {
  const type = failureTypes.has(error?.name) ? error.name : 'Error';
  const code = [error?.code, error?.cause?.code].find(value => failureCodes.has(value));
  return {type, ...(code ? {code} : {}), ...requestDetails.get(error)};
}
