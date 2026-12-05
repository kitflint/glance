// `smartzone --ui`: exchanges the one-use launch code for a session token, then mounts the shared strip.
import { mountStrip } from '/sessions-strip.js';

const notice = document.getElementById('ui-notice');
const launchCode = new URLSearchParams(location.hash.slice(1)).get('launch');
if (location.hash) history.replaceState(null, '', location.pathname);
let token = sessionStorage.getItem('kitflint.smartzone.ui');

async function call(route, body) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(route, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers, cache: 'no-store', credentials: 'omit' });
  return response.json();
}

if (launchCode) {
  const r = await call('/api/session', { launchCode });
  if (r.ok) { token = r.token; sessionStorage.setItem('kitflint.smartzone.ui', token); }
}
if (!token) notice.textContent = 'Open this page from the link SmartZone printed. Each link works once.';
else {
  mountStrip(document.getElementById('sessions'), {
    load: () => call('/api/sessions'),
    ask: (id) => call(`/api/sessions/${encodeURIComponent(id)}/request`, { kind: 'handover' }),
  });
}
