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
    refreshBadge().catch(() => {});
    return { ok: true, data: { user: data.user } };
}

// ---- notifications and the toolbar badge --------------------------------------
// Counts only: nothing that identifies a patient is ever put in a notification.
const NOTIFY_EVENTS = {
    done: n => ({ title: 'Endpoint เสร็จแล้ว', message: `บันทึก ${n.saved}/${n.total} ราย${n.skipped ? ` • ข้าม ${n.skipped} ราย (ต้องตรวจเอง)` : ''}`, sticky: false }),
    stopped: () => ({ title: 'Endpoint หยุดทำงาน', message: 'มีปัญหาที่ต้องตรวจ เปิดแท็บ สปสช. เพื่อดูสาเหตุในแผง', sticky: true }),
    card: () => ({ title: 'รอกดอ่านบัตร', message: 'กดปุ่ม "ตรวจสอบข้อมูลจากบัตร Smart Card" ที่กรอบสีส้มในหน้า สปสช.', sticky: true })
};
const BADGE_ALARM = 'refresh-badge';
const count = value => (Number.isInteger(value) && value >= 0 && value <= 9999 ? value : 0);

function notify(event, tabId, detail = {}) {
    const build = NOTIFY_EVENTS[event];
    if (!build || !chrome.notifications) return;
    const { title, message, sticky } = build({ saved: count(detail.saved), total: count(detail.total), skipped: count(detail.skipped) });
    chrome.notifications.create(`nae-${tabId}-${event}`, { type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 2, requireInteraction: sticky });
}

function setBadge(number) {
    if (!chrome.action) return;
    chrome.action.setBadgeText({ text: number > 0 ? String(number) : '' });
    chrome.action.setBadgeBackgroundColor?.({ color: '#059669' });
}

// Cases still to do today, as the badge shows them (those this PC saved but has
// not reported yet are not counted, like the panel).
async function refreshBadge() {
    const { token } = await settings();
    if (!token) return setBadge(0);
    const response = await api('/endpoint/manual-cases');
    if (!response.ok) return;
    const { pendingRecords = [] } = await chrome.storage.local.get('pendingRecords');
    const reported = new Set(pendingRecords.map(item => item.vn));
    setBadge((response.data.cases || []).filter(c => !c.done && !reported.has(c.vn)).length);
}

if (chrome.alarms) {
    chrome.alarms.create(BADGE_ALARM, { periodInMinutes: 5 });
    chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === BADGE_ALARM) refreshBadge().catch(() => {}); });
}
chrome.notifications?.onClicked.addListener(id => {
    const tabId = Number(String(id).split('-')[1]);
    chrome.notifications.clear(id);
    if (!Number.isInteger(tabId)) return;
    chrome.tabs?.update(tabId, { active: true }).then(tab => chrome.windows?.update(tab.windowId, { focused: true })).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
    (async () => {
        try {
            if (sender.id !== chrome.runtime.id) return reply({ ok: false, data: { message: 'ไม่อนุญาต' } });
            if (message?.type === 'api') return reply(await api(message.path, message.options));
            // The portal page script may raise a fixed set of notifications and set the badge count.
            if (message?.type === 'notify' || message?.type === 'badge') {
                if (!sender.tab) return reply({ ok: false });
                if (message.type === 'notify') notify(message.event, sender.tab.id, message);
                else setBadge(count(message.count));
                return reply({ ok: true });
            }
            // Only the extension's own pages (the popup) may log in, out or ask who is signed in.
            if (sender.tab) return reply({ ok: false, data: { message: 'ไม่อนุญาต' } });
            if (message?.type === 'login') return reply(await login(message.server, message.username, message.password));
            if (message?.type === 'logout') {
                await chrome.storage.session.remove('token');
                await chrome.storage.local.remove('user');
                setBadge(0);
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
