// Connection settings for this device: the library's Apps Script address and its key.
// They arrive once through a setup link (…/#setup=…) and are kept in this browser.
const STORE = 'maktaba.config.v1';

function decode(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export function encodeSetup(cfg) {
  const bytes = new TextEncoder().encode(JSON.stringify({ u: cfg.api, k: cfg.key }));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseSetup(text) {
  const m = String(text || '').match(/setup=([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    const raw = JSON.parse(decode(m[1]));
    if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(raw.u || '') || !raw.k) return null;
    return { api: raw.u, key: String(raw.k) };
  } catch {
    return null;
  }
}

/** Read a setup link from the page address (and remove it from the address bar). */
export function adoptSetupFromUrl() {
  const cfg = parseSetup(location.hash);
  if (!cfg) return false;
  saveConfig(cfg);
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}

export function adoptSetupText(text) {
  const cfg = parseSetup(text);
  if (!cfg) return false;
  saveConfig(cfg);
  return true;
}

export function getConfig() {
  try {
    const cfg = JSON.parse(localStorage.getItem(STORE) || 'null');
    return cfg && cfg.api && cfg.key ? cfg : null;
  } catch {
    return null;
  }
}

export function saveConfig(cfg) {
  localStorage.setItem(STORE, JSON.stringify({ api: cfg.api, key: cfg.key }));
}

export function clearConfig() {
  localStorage.removeItem(STORE);
}
