import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Runs the real background.js with fake chrome storage and a fake server.

const SCRIPT = fs.readFileSync(new URL('../extension/nhso-endpoint-helper/background.js', import.meta.url), 'utf8');
const SERVER = 'https://nae.khostime.site';
const EXTENSION = { id: 'ext-id' };
const POPUP = { id: 'ext-id' };
const PORTAL_SCRIPT = { id: 'ext-id', tab: { id: 7 } };

function area(store) {
    return {
        get: async keys => Object.fromEntries([].concat(keys).filter(key => key in store).map(key => [key, store[key]])),
        set: async values => { Object.assign(store, values); },
        remove: async keys => { for (const key of [].concat(keys)) delete store[key]; }
    };
}

function loadBackground({ local = {}, session = {}, answer = () => ({ status: 200, body: {} }) } = {}) {
    const fetched = [];
    const notifications = [];
    const badges = [];
    let listener;
    let alarmListener;
    const chrome = {
        storage: { local: area(local), session: area(session) },
        notifications: { create: (id, options) => notifications.push({ id, ...options }), clear() {}, onClicked: { addListener() {} } },
        action: { setBadgeText: ({ text }) => badges.push(text), setBadgeBackgroundColor() {} },
        alarms: { create() {}, onAlarm: { addListener: fn => { alarmListener = fn; } } },
        runtime: { id: EXTENSION.id, getManifest: () => ({ version: '1.2.0' }), onMessage: { addListener: fn => { listener = fn; } } }
    };
    const fetchImpl = async (url, init) => {
        fetched.push({ url, init });
        const { status, body } = answer(url, init);
        return new Response(JSON.stringify(body), { status });
    };
    vm.runInContext(SCRIPT, vm.createContext({ chrome, fetch: fetchImpl, AbortSignal, JSON, Response, Promise }));
    const send = (message, sender = POPUP) => new Promise(resolve => { listener(message, sender, resolve); });
    return { local, session, fetched, send, notifications, badges, alarm: () => alarmListener({ name: 'refresh-badge' }) };
}

const plain = value => JSON.parse(JSON.stringify(value));

test('the portal page script can make only the three calls the helper needs', async () => {
    const background = loadBackground({ session: { token: 'secret-token' } });
    const call = (path, method) => background.send({ type: 'api', path, options: { method } }, PORTAL_SCRIPT);

    assert.equal((await call('/endpoint/manual-cases', 'GET')).status, 200);
    assert.equal((await call('/authen/cases', 'GET')).status, 200);
    assert.equal((await call('/endpoint/manual-done', 'POST')).status, 200);
    const allowed = background.fetched.length;

    for (const [path, method] of [['/endpoint/run', 'POST'], ['/admin/users', 'GET'], ['/endpoint/manual-done', 'GET'], ['/endpoint/manual-cases', 'DELETE'], ['/../admin/users', 'GET'], ['/auth/login', 'POST']]) {
        const result = await call(path, method);
        assert.equal(result.ok, false, `${method} ${path}`);
        assert.equal(result.status, 403, `${method} ${path}`);
    }
    assert.equal(background.fetched.length, allowed, 'a refused call never reaches the server');
});

test('only the popup may log in, log out or ask who is signed in', async () => {
    const background = loadBackground({ session: { token: 'secret-token' } });
    for (const type of ['login', 'logout', 'whoami']) {
        assert.equal((await background.send({ type, username: 'a', password: 'b' }, PORTAL_SCRIPT)).ok, false, type);
    }
    assert.equal(background.session.token, 'secret-token', 'the portal script could not log out');
    assert.equal(background.fetched.length, 0);

    const stranger = await background.send({ type: 'api', path: '/authen/cases' }, { id: 'another-extension' });
    assert.equal(stranger.ok, false);
    assert.equal(background.fetched.length, 0);
});

test('who-am-i never hands out the token', async () => {
    const background = loadBackground({ session: { token: 'secret-token' }, local: { user: { username: 'u' } } });
    const answer = await background.send({ type: 'whoami' });

    assert.equal(JSON.stringify(answer).includes('secret-token'), false);
    assert.deepEqual(plain(answer.data), { server: SERVER, user: { username: 'u' }, loggedIn: true, version: '1.2.0' });
    assert.equal((await loadBackground().send({ type: 'whoami' })).data.loggedIn, false);
});

test('the token is kept in session storage only, and login goes only to the listed server', async () => {
    const background = loadBackground({ answer: () => ({ status: 200, body: { token: 'new-token', user: { username: 'u' } } }) });
    const result = await background.send({ type: 'login', server: 'https://phishing.example', username: 'u', password: 'p' });

    assert.equal(result.ok, true);
    assert.equal(background.fetched[0].url, `${SERVER}/api/auth/login`);
    assert.equal(background.session.token, 'new-token');
    assert.equal(JSON.stringify(background.local).includes('new-token'), false);
    assert.equal(background.fetched[0].init.headers['X-Helper-Version'], '1.2.0');
});

test('an old stored server or token is not used: calls go to the listed server', async () => {
    const background = loadBackground({
        local: { server: 'https://naeline.khostime.site', token: 'legacy-token' },
        session: { token: 'secret-token' }
    });
    await background.send({ type: 'api', path: '/endpoint/manual-cases' }, PORTAL_SCRIPT);

    assert.equal(background.fetched[0].url, `${SERVER}/api/endpoint/manual-cases`);
    assert.equal(background.fetched[0].init.headers.Authorization, 'Bearer secret-token');
    assert.equal('token' in background.local, false, 'the legacy copy was removed');
});

test('an expired login clears the token and the signed-in user', async () => {
    const background = loadBackground({
        session: { token: 'secret-token' }, local: { user: { username: 'u' } },
        answer: () => ({ status: 401, body: { message: 'token หมดอายุ' } })
    });
    const result = await background.send({ type: 'api', path: '/authen/cases' }, PORTAL_SCRIPT);

    assert.equal(result.status, 401);
    assert.equal('token' in background.session, false);
    assert.equal('user' in background.local, false);
    // Without a token the call does not even go out.
    background.fetched.length = 0;
    assert.equal((await background.send({ type: 'api', path: '/authen/cases' }, PORTAL_SCRIPT)).status, 401);
    assert.equal(background.fetched.length, 0);
});

test('the portal page can raise only the fixed notifications, with counts and no patient data', async () => {
    const background = loadBackground({ session: { token: 'secret-token' } });

    assert.equal((await background.send({ type: 'notify', event: 'done', saved: 2, total: 3, skipped: 1, vn: '691209000001' }, PORTAL_SCRIPT)).ok, true);
    await background.send({ type: 'notify', event: 'something-else', title: 'phish' }, PORTAL_SCRIPT);
    await background.send({ type: 'notify', event: 'stopped' }, PORTAL_SCRIPT);

    assert.deepEqual(background.notifications.map(n => n.id), ['nae-7-done', 'nae-7-stopped']);
    assert.match(background.notifications[0].message, /บันทึก 2\/3 ราย/);
    assert.doesNotMatch(JSON.stringify(background.notifications), /691209000001/);
    assert.equal((await background.send({ type: 'notify', event: 'done' }, POPUP)).ok, false, 'only the portal script may ask');
});

test('the badge shows how many cases are left and is cleared without a login', async () => {
    const cases = [{ vn: '1' }, { vn: '2', done: true }, { vn: '3' }, { vn: '4' }];
    const background = loadBackground({ session: { token: 't' }, local: { pendingRecords: [{ vn: '4' }] }, answer: () => ({ status: 200, body: { cases } }) });
    await background.alarm();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(background.badges, ['2']);

    await background.send({ type: 'badge', count: 5 }, PORTAL_SCRIPT);
    assert.equal(background.badges.at(-1), '5');

    const loggedOut = loadBackground();
    await loggedOut.alarm();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(loggedOut.badges, ['']);
});
