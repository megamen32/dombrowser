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
  return String(input).replace(/\bhttps?:\/\/[^\s"'<>\\]+/gi, raw => {
    try { return urlForReport(raw); } catch { return '[invalid-url]'; }
  });
}

export function reportJSON(value) {
  return JSON.stringify(value, (_key, item) => typeof item === 'string' ? redactURLDetails(item) : item, 2);
}
