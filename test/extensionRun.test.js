import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Runs the real rules.js and content.js against a small fake NHSO portal and a
// fake NHSO Tracker.  Time is virtual: sleeping just moves the clock.

const DIR = new URL('../extension/nhso-endpoint-helper/', import.meta.url);
const SCRIPTS = ['rules.js', 'content.js'].map(name => fs.readFileSync(new URL(name, DIR), 'utf8'));
const BEHALF = '/authencode/nhso-endpoint/create/behalf';
// Noon in Bangkok: the helper reads Bangkok time whatever the PC's timezone is.
const START = Date.parse('2026-12-09T12:00:00+07:00');

class Element {
    constructor(props = {}) {
        Object.assign(this, { style: {}, dataset: {}, options: [], children: [], hidden: false, innerText: '', value: '', checked: false, disabled: false }, props);
    }
    getBoundingClientRect() { return this.hidden ? { width: 0, height: 0 } : { width: 10, height: 10 }; }
    click() { this.onClick?.(); }
    focus() {} dispatchEvent() {} scrollIntoView() {} setAttribute() {}
    addEventListener(type, fn) { (this.listeners ||= {})[type] = fn; }
    getAttribute() { return null; }
    contains() { return false; }
    closest() { return null; }
    appendChild(child) { this.children.push(child); }
    // One child per selector, so what the page writes into a panel part can be read back.
    querySelector(selector) { this.found ||= {}; return (this.found[selector] ||= new Element()); }
    querySelectorAll() { return []; }
}

class Select extends Element {
    get selectedIndex() { return this.options.findIndex(option => option.value === this.value); }
}

function startPage({ saveResult = 'success', run, tracker = [], pending = [], skew = null, drugs = false, pathname = BEHALF, today = START } = {}) {
    let clock = today;
    const errors = [];
    const notices = [];
    const timers = [];
    const navigations = [];
    const clicked = [];
    const calls = [];
    const stored = {
        ...(run ? { run } : {}),
        ...(pending.length ? { pendingRecords: pending } : {}),
        ...(skew === null ? {} : { clockSkewAt: { minutes: skew, at: today } })
    };
    const session = new Map([['nae-helper-tab', 'tab-A']]);
    const portal = { searched: false, cardRead: false, warning: false, modal: null, drugs };

    const pid = new Element();
    const reason = new Select({ options: [{ text: 'กรุณาเลือก', value: '' }, { text: 'บัตรประจำตัวประชาชนไม่มี chip card', value: '1' }] });
    const amount = new Element();
    const general = new Element({ onClick() { general.checked = true; } });
    const timeInputs = [0, 1, 2, 3].map(() => new Element());
    const caregiver = new Element({ id: 'guarantorType_T' });
    const recorder = new Element({ id: 'guarantorType_S' });
    const relation = new Select({ options: [{ text: 'กรุณาเลือก', value: '' }, { text: 'เจ้าหน้าที่ผู้ดูแล', value: 'x' }] });

    const button = (text, props = {}) => new Element({ innerText: text, ...props });
    const searchButton = button('ค้นหา', { onClick() { portal.searched = true; clicked.push('search'); } });
    const cardButton = button('ตรวจสอบข้อมูลจากบัตร Smart Card', { onClick() { portal.cardRead = true; portal.warning = false; clicked.push('card'); } });
    const confirmNone = button('ยืนยันไม่มีผู้ดูแล', { onClick() { portal.warning = false; recorder.checked = true; } });
    const saveButton = button('บันทึก', {
        onClick() {
            clicked.push('save');
            if (saveResult === 'success') portal.modal = { text: 'บันทึกข้อมูลสำเร็จ ต้องการพิมพ์ใบยืนยันหรือไม่', buttons: [button('ยกเลิก')] };
            if (saveResult === 'failure') portal.modal = { text: 'บันทึกข้อมูลไม่สำเร็จ กรุณาลองใหม่', buttons: [button('ปิด')] };
        }
    });
    caregiver.onClick = () => { portal.warning = true; };

    const pageButtons = () => [
        ...(pathname === BEHALF ? [searchButton] : []),
        ...(portal.searched ? [cardButton, saveButton] : []),
        ...(portal.warning ? [confirmNone] : [])
    ];
    const modalElement = () => portal.modal && new Element({
        innerText: portal.modal.text,
        querySelectorAll: () => portal.modal.buttons
    });
    const body = new Element();
    Object.defineProperty(body, 'innerText', {
        get: () => (portal.drugs && portal.searched ? 'ข้อมูลรายละเอียดการรับยาที่ผิดปกติ !!! จำนวนทั้งหมด 1 รายการ' : '')
    });
    const appended = [];
    body.appendChild = child => appended.push(child);
    body.contains = child => appended.includes(child);

    const ids = () => ({
        'search-pid': pid,
        ...(portal.searched ? { 'identity-reason': reason, paidAmount: amount, servicetype0: general } : {}),
        ...(portal.cardRead ? { guarantorType_T: caregiver, guarantorType_S: recorder, 'guarantor_relation-nosmc': relation } : {})
    });
    const document = {
        body,
        createElement: () => new Element(),
        getElementById: id => ids()[id] || null,
        querySelector: selector => (selector.includes('guarantorType_') && portal.cardRead ? caregiver : null),
        querySelectorAll: selector => {
            if (selector === 'button, a') return pageButtons();
            if (selector === 'input.ngb-tp-input') return portal.searched ? timeInputs : [];
            if (selector.includes('.modal')) return portal.modal ? [modalElement()] : [];
            return [];
        }
    };

    const chrome = {
        storage: {
            local: {
                get: async keys => Object.fromEntries([].concat(keys).filter(key => key in stored).map(key => [key, stored[key]])),
                set: async values => { Object.assign(stored, JSON.parse(JSON.stringify(values))); },
                remove: async keys => { for (const key of [].concat(keys)) delete stored[key]; }
            }
        },
        runtime: {
            getManifest: () => ({ version: '1.2.0' }),
            sendMessage: async ({ type, path, options, ...detail }) => {
                // Notifications and the badge go to the background, not to the Tracker.
                if (type === 'notify' || type === 'badge') { notices.push({ type, ...detail }); return { ok: true }; }
                if (path === '/endpoint/manual-cases') return { ok: true, status: 200, data: { cases: tracker.cases || [], now: tracker.now, helper: tracker.helper } };
                calls.push({ path, body: options?.body });
                // tracker.answer: how the Tracker answers every call until a test changes it.
                return tracker.answer || tracker.done?.shift() || { ok: true, status: 200, data: {} };
            }
        }
    };

    class VirtualDate extends Date {
        constructor(...args) { super(...(args.length ? args : [clock])); }
        static now() { return clock; }
    }
    let tick;
    const location = {
        pathname,
        set href(url) { navigations.push(url); },
        get href() { return `https://authenservice.nhso.go.th${pathname}`; }
    };
    const context = vm.createContext({
        document, chrome, location, Event: class {}, Date: VirtualDate,
        sessionStorage: { getItem: key => session.get(key) ?? null, setItem: (key, value) => session.set(key, value) },
        setInterval: fn => { tick = fn; },
        setTimeout: (fn, ms) => {
            clock += ms;
            timers.push(Promise.resolve().then(() => saveResult === 'silent' && !fn ? null : fn()).catch(error => errors.push(error)));
        },
        console
    });
    for (const script of SCRIPTS) vm.runInContext(script, context);

    return {
        stored, calls, notices, navigations, clicked, errors, tracker, portal,
        // The page reloads between cases: a fresh form, nothing searched yet.
        reloadPortal() { Object.assign(portal, { searched: false, cardRead: false, warning: false, modal: null }); },
        panelHtml: () => {
            const read = element => [element?.innerHTML || '', ...Object.values(element?.found || {}).map(read)].join('\n');
            return read(appended[0]);
        },
        run: () => stored.run,
        appended: () => appended,
        setPath(path) { pathname = path; location.pathname = path; },
        // The page's own 1 s timer notices the route and calls continueRun after 1.5 s.
        async load() {
            await tick();
            for (let i = 0; i < 400; i += 1) await new Promise(resolve => setImmediate(resolve));
            await Promise.all(timers);
            for (let i = 0; i < 400; i += 1) await new Promise(resolve => setImmediate(resolve));
        }
    };
}

const TODAY = '2026-12-09';
const CASE = { vn: '691209000001', cid: '1111111111111', amount: '330.00', reason: 'บัตรประจำตัวประชาชนไม่มี chip card', serviceTime: '09:00', claimTime: '09:30', age: 40 };
const activeRun = (changes = {}) => ({
    running: true, queue: [CASE], cardMode: 'auto', index: 0, results: [], message: '', startedAt: START - 60000,
    updatedAt: START - 5000, date: TODAY, holder: 'tab-A', ...changes
});
const lastResult = page => page.run().results.at(-1)?.text || '';

test('a saved case is reported to the Tracker and the run moves on', async () => {
    const page = startPage({ run: activeRun() });
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(JSON.stringify(page.calls.map(call => call.body)), JSON.stringify([{ vn: CASE.vn, method: 'extension' }]));
    assert.equal(page.run().index, 1);
    assert.match(lastResult(page), /✅ บันทึกแล้ว/);
    assert.deepEqual(page.navigations, ['https://authenservice.nhso.go.th/authencode/nhso-endpoint/create/behalf']);
});

test('a failure message on the portal stops the run and holds the case', async () => {
    const page = startPage({ run: activeRun(), saveResult: 'failure' });
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(page.run().running, false);
    assert.equal(page.run().index, 0);
    assert.equal(page.calls.length, 1);
    assert.equal(page.calls[0].body.status, 'unconfirmed');
    assert.match(page.calls[0].body.note, /บันทึกไม่สำเร็จ/);
    assert.match(lastResult(page), /⛔.*พักไว้/);
    assert.equal(page.navigations.length, 0);
    assert.doesNotMatch(JSON.stringify(page.run().results), /✅/);
});

test('saved on the portal but the Tracker cannot be reached: stop, keep it, send it later', async () => {
    const down = { ok: false, status: 0, data: { message: 'ติดต่อเซิร์ฟเวอร์ไม่ได้' } };
    const page = startPage({ run: activeRun(), tracker: { answer: down } });
    await page.load();

    // Three tries, then one more when the panel is redrawn and sends what is pending.
    assert.equal(page.calls.length, 4);
    assert.equal(page.run().running, false);
    assert.equal(page.run().index, 0);
    assert.match(lastResult(page), /⚠️.*บันทึกใน สปสช\. แล้ว.*อย่าทำ VN นี้ซ้ำ/);
    assert.equal(page.navigations.length, 0);
    assert.equal(JSON.stringify(page.stored.pendingRecords.map(item => [item.vn, item.method, item.date])), JSON.stringify([[CASE.vn, 'extension', TODAY]]));

    // Back online: opening the page again sends it, and the case is no longer offered.
    page.tracker.answer = null;
    page.setPath('/authencode/other');
    await page.load();
    page.setPath(BEHALF);
    await page.load();
    assert.equal(page.stored.pendingRecords.length, 0);
    assert.equal(page.calls.at(-1).body.vn, CASE.vn);
});

test('an expired Tracker login is reported as such and the case is kept', async () => {
    const expired = { ok: false, status: 401, data: { message: 'token หมดอายุ' } };
    const page = startPage({ run: activeRun(), tracker: { answer: expired } });
    await page.load();

    // One try (a login problem cannot be retried away) plus the redraw's send: not three tries.
    assert.equal(page.calls.length, 2);
    assert.match(lastResult(page), /เข้าสู่ระบบหมดอายุ/);
    assert.equal(page.stored.pendingRecords.length, 1);
});

test('a VN the Tracker no longer lists counts as recorded, so the run goes on', async () => {
    const gone = { ok: false, status: 400, data: { message: 'ไม่พบ VN นี้ในรายการที่ต้องทำ Endpoint วันนี้' } };
    const page = startPage({ run: activeRun(), tracker: { done: [gone] } });
    await page.load();

    assert.equal(page.calls.length, 1);
    assert.equal(page.run().index, 1);
    assert.match(lastResult(page), /ซิงก์รับทราบแล้ว/);
    assert.equal(page.stored.pendingRecords, undefined);
    assert.equal(page.navigations.length, 1);
});

test('a run left from another day or silent for too long is never resumed', async () => {
    for (const changes of [{ date: '2026-12-08' }, { updatedAt: START - 11 * 60 * 1000 }, { date: undefined }]) {
        const page = startPage({ run: activeRun(changes) });
        await page.load();

        assert.deepEqual(page.errors, []);
        assert.equal(page.run().running, false, JSON.stringify(changes));
        assert.match(page.run().message, /ยกเลิก/);
        assert.deepEqual(page.clicked, [], 'the portal was not touched');
        assert.equal(page.calls.length, 0);
    }
});

test('a run belonging to another tab is left alone', async () => {
    const page = startPage({ run: activeRun({ holder: 'tab-B' }) });
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(page.run().running, true);
    assert.equal(page.run().index, 0);
    assert.deepEqual(page.clicked, []);
    assert.equal(page.calls.length, 0);
});

test('a run without a card mode asks the officer instead of pressing the card button', async () => {
    const page = startPage({ run: activeRun({ cardMode: undefined }) });
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(page.clicked.includes('card'), false, 'must not press the card button by itself');
});

test('claim time follows the server clock when the PC clock is wrong', async () => {
    // The PC says 12:00 Bangkok.  A case claimable at 12:30 is ready if the server clock is 45 minutes ahead...
    const later = { ...CASE, claimTime: '12:30' };
    const ahead = startPage({ run: activeRun({ queue: [later] }), skew: 45 });
    await ahead.load();
    assert.equal(ahead.run().index, 1, 'ready by the corrected clock');

    // ...and a case claimable at 11:30 is not ready if the server clock is an hour behind.
    const earlier = { ...CASE, claimTime: '11:30' };
    const behind = startPage({ run: activeRun({ queue: [earlier] }), skew: -60 });
    await behind.load();
    assert.equal(behind.run().running, false);
    assert.match(lastResult(behind), /ยังไม่ถึงเวลาเบิกสิทธิ/);
    assert.equal(behind.clicked.includes('save'), false);
});

test('opening the panel learns the server clock and applies the minimum version', async () => {
    const cases = [{ ...CASE, claimTime: '12:30' }];
    const page = startPage({ tracker: { cases, now: '12:45', helper: { minVersion: '9.0.0' } } });
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(page.stored.clockSkewAt.minutes, 45);
    assert.match(page.panelHtml(), /ต้องอัปเดตส่วนเสริมก่อน.*1\.2\.0.*9\.0\.0/);
    // 12:30 is claimable by the corrected clock, so the case is offered rather than "waiting".
    assert.doesNotMatch(page.panelHtml(), /รอถึงเวลาเบิก/);

    const current = startPage({ tracker: { cases, now: '12:00', helper: { minVersion: '1.2.0' } } });
    await current.load();
    assert.doesNotMatch(current.panelHtml(), /ต้องอัปเดต/);
    assert.match(current.panelHtml(), /ส่วนเสริมเวอร์ชัน 1\.2\.0/);
});

test('a case with an abnormal-drug warning is skipped and the batch goes on', async () => {
    const second = { ...CASE, vn: '691209000002', cid: '2222222222222' };
    const page = startPage({ run: activeRun({ queue: [CASE, second] }), drugs: true });
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(page.run().running, true, 'the batch is not stopped');
    assert.equal(page.run().index, 1);
    assert.match(lastResult(page), /🔎 ข้าม VN 691209000001.*รายการรับยาผิดปกติ/);
    assert.equal(page.navigations.length, 1, 'moved on to the next case');
    // Nothing was filled, read, saved or reported for the skipped one.
    assert.deepEqual(page.clicked, ['search']);
    assert.equal(page.calls.length, 0);

    // Next page load: the second case has no warning and is done.
    page.portal.drugs = false;
    page.reloadPortal();
    page.setPath('/authencode/other');
    await page.load();
    page.setPath(BEHALF);
    await page.load();
    assert.equal(page.run().index, 2);
    assert.deepEqual(page.calls.map(call => JSON.parse(JSON.stringify(call.body)).vn), ['691209000002']);
    assert.match(lastResult(page), /✅ บันทึกแล้ว VN 691209000002/);
});

test('when every remaining case is skipped the run ends and says how many', async () => {
    const page = startPage({ run: activeRun(), drugs: true });
    await page.load();
    page.reloadPortal();
    page.setPath('/authencode/other');
    await page.load();
    page.setPath(BEHALF);
    await page.load();

    assert.deepEqual(page.errors, []);
    assert.equal(page.run().running, false);
    assert.match(page.run().message, /เสร็จแล้ว: บันทึก 0\/1 ราย • ข้าม 1 ราย/);
    assert.equal(page.calls.length, 0);
});

test('other problems still stop the whole batch', async () => {
    const page = startPage({ run: activeRun({ queue: [CASE, { ...CASE, vn: '691209000002' }] }), saveResult: 'failure' });
    await page.load();

    assert.equal(page.run().running, false);
    assert.equal(page.run().index, 0, 'the second case was not started');
    assert.doesNotMatch(JSON.stringify(page.run().results), /ข้าม/);
});

test('the panel has a fold button that folds it into a pill and back', async () => {
    const page = startPage({ run: activeRun({ running: false, results: [], message: '' }) });
    await page.load();

    const [panel, toggle] = page.appended();
    assert.equal(panel.id, 'nae-endpoint-helper');
    assert.equal(toggle.id, 'nae-endpoint-helper-toggle');
    assert.equal(toggle.textContent, '▁');
    assert.notEqual(panel.style.display, 'none');

    toggle.listeners.click();
    assert.equal(panel.style.display, 'none');
    assert.match(toggle.textContent, /🩺/);
    assert.equal(page.stored.panelCollapsed, true);

    toggle.listeners.click();
    assert.equal(panel.style.display, '');
    assert.equal(toggle.textContent, '▁');
});

test('a finished run raises a notification with counts only', async () => {
    const results = [{ vn: CASE.vn, ok: true, text: '✅ บันทึกแล้ว' }];
    const page = startPage({ run: activeRun({ index: 1, results }) });
    await page.load();

    assert.deepEqual(page.errors, []);
    const done = page.notices.filter(n => n.type === 'notify');
    assert.equal(JSON.stringify(done), JSON.stringify([{ type: 'notify', event: 'done', saved: 1, total: 1, skipped: 0 }]));
    assert.doesNotMatch(JSON.stringify(page.notices), new RegExp(CASE.vn));
});

test('a stopped run raises a notification', async () => {
    const page = startPage({ run: activeRun(), saveResult: 'failure' });
    await page.load();

    assert.deepEqual(page.notices.filter(n => n.type === 'notify').map(n => n.event), ['stopped']);
});

test('the list of cases sets the toolbar badge to how many are left', async () => {
    const page = startPage({ tracker: { cases: [CASE, { ...CASE, vn: '691209000002' }] } });
    await page.load();

    assert.deepEqual(page.notices.filter(n => n.type === 'badge').map(n => n.count), [2]);
});
