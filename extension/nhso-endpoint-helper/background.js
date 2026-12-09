// Talks to the NHSO Tracker API for the content script and popup.  Runs in the
// extension's own origin with host permission, so the hospital server needs no
// CORS change.
//
// The login token lives in chrome.storage.session: pages and the content script
// on the NHSO portal cannot read it, and it ends when the browser closes.  The
// content script may only make the few calls below; everything else (login, who
// am I) is for the popup.

const ALLOWED_SERVERS = ['https://nae.khostime.site'];
const DEFAULT_SERVER = ALLOWED_SERVERS[0];
const ALLOWED_CALLS = [
    ['GET', '/endpoint/manual-cases'],
    ['GET', '/authen/cases'],
    ['POST', '/endpoint/manual-done']
];
const TIMEOUT_MS = 20000;

const version = () => chrome.runtime.getManifest().version;
const trimSlash = text => String(text || '').replace(/\/$/, '');

// Before 1.2 the token was kept in storage the portal page's script could reach.
chrome.storage.local.remove('token');

async function settings() {
    const { server, user = null } = await chrome.storage.local.get(['server', 'user']);
    const { token = null } = await chrome.storage.session.get('token');
    // A server outside the list (an old default, or a typed address) is ignored: the
    // login would otherwise send the password wherever the field says.
    return { server: ALLOWED_SERVERS.includes(trimSlash(server)) ? trimSlash(server) : DEFAULT_SERVER, token, user };
}

async function api(path, { method = 'GET', body } = {}) {
    if (!ALLOWED_CALLS.some(([allowedMethod, allowedPath]) => allowedMethod === method && allowedPath === path)) {
        return { ok: false, status: 403, data: { message: 'ส่วนเสริมไม่อนุญาตให้เรียกรายการนี้' } };
    }
    const { server, token } = await settings();
    if (!token) return { ok: false, status: 401, data: { message: 'ยังไม่ได้เข้าสู่ระบบ NHSO Tracker (กดไอคอนส่วนเสริม)' } };
    const res = await fetch(`${server}/api${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            'X-Helper-Version': version(),
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || (res.status === 403 && /token/i.test(data.message || ''))) {
        await chrome.storage.session.remove('token');
        await chrome.storage.local.remove('user');
    }
    return { ok: res.ok, status: res.status, data };
}

async function login(server, username, password) {
    const base = ALLOWED_SERVERS.includes(trimSlash(server)) ? trimSlash(server) : DEFAULT_SERVER;
    const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Version': version() },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) return { ok: false, data };
    await chrome.storage.session.set({ token: data.token });
    await chrome.storage.local.set({ server: base, user: data.user });
    return { ok: true, data: { user: data.user } };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
    (async () => {
        try {
            if (sender.id !== chrome.runtime.id) return reply({ ok: false, data: { message: 'ไม่อนุญาต' } });
            if (message?.type === 'api') return reply(await api(message.path, message.options));
            // Only the extension's own pages (the popup) may log in, out or ask who is signed in.
            if (sender.tab) return reply({ ok: false, data: { message: 'ไม่อนุญาต' } });
            if (message?.type === 'login') return reply(await login(message.server, message.username, message.password));
            if (message?.type === 'logout') {
                await chrome.storage.session.remove('token');
                await chrome.storage.local.remove('user');
                return reply({ ok: true });
            }
            if (message?.type === 'whoami') {
                const { server, token, user } = await settings();
                return reply({ ok: true, data: { server, user, loggedIn: Boolean(token), version: version() } });
            }
            reply({ ok: false, data: { message: 'unknown message' } });
        } catch (err) {
            reply({ ok: false, data: { message: `ติดต่อเซิร์ฟเวอร์ไม่ได้: ${err.message}` } });
        }
    })();
    return true; // async reply
});
