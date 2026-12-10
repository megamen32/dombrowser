import {configuredModes} from './mode-policy.mjs';

// The old in-process Playwright backend has automatic presentation fallback
// outside the adapter. Refuse an unsupported policy before it creates a
// browser, rather than silently exposing a disabled mode through MCP.
export function assertLegacyModes(modes=configuredModes()) {
  if(modes.length!==3)throw Error('Non-default DOMBROWSER_ENABLE_* mode policy requires the Go backend (DOM_GO_ENGINE_URL); the legacy Node browser supports all three modes only');
}

assertLegacyModes();
