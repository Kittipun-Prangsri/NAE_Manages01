// Runs on the NHSO portal.  On the "ยืนยันตัวตนแทนผู้เข้ารับบริการ" page it shows a
// panel with today's endpoint cases from NHSO Tracker; after the officer approves
// the list it does each case the way staff do by hand, letting the page's own
// Smart Card Agent read the officer's card (inserted in this PC's reader).
// One case per page load: the run state lives in chrome.storage so it resumes
// after the page reloads for the next case.

(() => {
    const BEHALF_URL = 'https://authenservice.nhso.go.th/authencode/nhso-endpoint/create/behalf';
    const RELATION = 'เจ้าหน้าที่ผู้ดูแล';
    const IDS = { caregiver: 'guarantorType_T', recorder: 'guarantorType_S', relation: 'guarantor_relation-nosmc' };

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const api = (path, options) => chrome.runtime.sendMessage({ type: 'api', path, options });
    // Counts only go to the background (OS notification / toolbar badge); never patient data.
    const tell = message => Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => {});
    const rules = globalThis.NaeRules;
    const getRun = async () => (await chrome.storage.local.get('run')).run || null;
    // Every write refreshes updatedAt: that is how a run shows it is still moving.
    const setRun = run => chrome.storage.local.set({ run: { ...run, updatedAt: Date.now() } });
    // One id per browser tab (it survives the reloads between cases): only the tab
    // that started a run may continue it.
    const tabId = (() => {
        try {
            let id = sessionStorage.getItem('nae-helper-tab');
            if (!id) { id = Math.random().toString(36).slice(2); sessionStorage.setItem('nae-helper-tab', id); }
            return id;
        } catch { return Math.random().toString(36).slice(2); }
    })();
    const onBehalfPage = () => location.pathname.includes('/nhso-endpoint/create/behalf');
    const visible = el => !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;

    async function waitFor(check, timeoutMs, stepName) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const value = check();
            if (value) return value;
            await sleep(300);
        }
        throw new Error(`รอ "${stepName}" นานเกิน ${Math.round(timeoutMs / 1000)} วินาที`);
    }

    function setValue(el, value) {
        el.focus();
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
    }

    function selectByText(select, text) {
        const option = [...select.options].find(o => o.text.trim() === text);
        if (!option) return false;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    function buttonByText(pattern, root = document) {
        return [...root.querySelectorAll('button, a')].filter(el => visible(el) && pattern.test(el.innerText.trim())).pop() || null;
    }

    /** Error texts the portal shows next to fields or in alerts, for messages to staff. */
    function portalErrors() {
        return [...document.querySelectorAll('gt-error, .invalid-feedback, .text-danger, .alert-danger, .toast, .swal2-html-container')]
            .filter(visible).map(el => el.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 4).join(' | ');
    }

    function openModal() {
        return [...document.querySelectorAll('.modal.show, .modal[style*="display: block"], [role="dialog"], .swal2-popup')].find(visible) || null;
    }

    // ---- one case -------------------------------------------------------------

    async function searchPatient(c) {
        const pid = await waitFor(() => document.getElementById('search-pid'), 20000, 'ช่องเลขบัตร');
        setValue(pid, c.cid);
        const search = buttonByText(/^ค้นหา$/);
        if (!search) throw new Error('ไม่พบปุ่ม "ค้นหา"');
        search.click();
        await waitFor(() => document.getElementById('identity-reason'), 20000, 'ผลการค้นหาผู้ป่วย');
        await sleep(800);
        const drugs = Number((/จำนวนทั้งหมด\s*([\d,]+)\s*รายการ/.exec(document.body.innerText) || [])[1]?.replace(/,/g, '') || 0);
        // Only this case needs a person: the run skips it and goes on (needsReview).
        if (drugs > 0) throw Object.assign(new Error(`มีรายการรับยาผิดปกติ ${drugs} รายการ ต้องให้เจ้าหน้าที่ตรวจเอง`), { needsReview: true });
    }

    // Claim times are Bangkok times, checked against this PC's Bangkok clock corrected
    // by the difference to the server's clock (see rules.js).
    const VERSION = chrome.runtime.getManifest().version;
    let clockSkew = 0;
    let helperMinVersion = '';
    const isReady = c => rules.isClaimReady(c.claimTime, new Date(), clockSkew);
    async function loadClockSkew() {
        const { clockSkewAt } = await chrome.storage.local.get('clockSkewAt');
        // A skew older than two hours is not trusted: back to the PC's Bangkok clock.
        clockSkew = clockSkewAt && Date.now() - clockSkewAt.at < 2 * 60 * 60 * 1000 ? clockSkewAt.minutes : 0;
    }

    /** Hospital rule: service = HOSxP visit time, claim = visit + fixed offset (from NHSO Tracker). */
    function setTimes(c) {
        if (!c.serviceTime || !c.claimTime) throw new Error('ไม่มีเวลามารับบริการใน HOSxP');
        if (!isReady(c)) throw new Error(`ยังไม่ถึงเวลาเบิกสิทธิ (${c.claimTime})`);
        const inputs = [...document.querySelectorAll('input.ngb-tp-input')];
        if (inputs.length < 4) throw new Error('ไม่พบช่องเวลาในฟอร์ม');
        const values = [...c.serviceTime.split(':'), ...c.claimTime.split(':')];
        inputs.slice(0, 4).forEach((input, i) => setValue(input, values[i]));
        const read = inputs.slice(0, 4).map(input => String(Number(input.value)).padStart(2, '0'));
        if (`${read[0]}:${read[1]}` !== c.serviceTime || `${read[2]}:${read[3]}` !== c.claimTime) {
            throw new Error(`ใส่เวลาในฟอร์มไม่สำเร็จ (ได้ ${read[0]}:${read[1]} / ${read[2]}:${read[3]})`);
        }
    }

    function fillForm(c) {
        if (!c.reason) throw new Error('ไม่มีเหตุผลที่ตรงเงื่อนไข (ให้ผู้ดูแลระบบตั้ง ENDPOINT_DEFAULT_REASON)');
        if (!selectByText(document.getElementById('identity-reason'), c.reason)) throw new Error(`ไม่พบเหตุผล "${c.reason}" ในฟอร์ม`);
        setValue(document.getElementById('paidAmount'), c.amount);
        const general = document.getElementById('servicetype0');
        if (general && !general.checked) general.click();
        setTimes(c);
    }

    const MANUAL_CARD_WAIT_MS = 3 * 60 * 1000;

    /**
     * Officer = the card in this PC's reader.  The portal reads it when someone
     * presses "ตรวจสอบข้อมูลจากบัตร Smart Card" for every case.
     * mode 'auto': the helper presses it.  mode 'manual': the helper points at it
     * and waits for the officer to press it (their own confirmation of the case).
     */
    async function readOfficerCard(mode, setStatus) {
        const ready = () => document.querySelector('input[id^="guarantorType_"]') || buttonByText(/^ยืนยันไม่มีผู้ดูแล$/);
        if (ready()) return;
        const cardButton = () => buttonByText(/ตรวจสอบข้อมูลจากบัตร/);
        if (!cardButton()) {
            // Agent not connected yet: ask the page to look for it again.
            buttonByText(/ตรวจสอบ\s*Agent/)?.click();
            await waitFor(cardButton, 10000, 'ปุ่มตรวจสอบข้อมูลจากบัตร').catch(() => {
                throw new Error('ต่อเครื่องอ่านบัตรไม่ได้: เปิดโปรแกรม Agent ของ สปสช. และเสียบบัตรประชาชนของคุณ แล้วกดเริ่มใหม่');
            });
        }
        if (mode === 'manual') {
            const button = cardButton();
            button.scrollIntoView({ block: 'center' });
            button.style.outline = '4px solid #f59e0b';
            button.style.outlineOffset = '3px';
            await setStatus('👉 กดปุ่ม "ตรวจสอบข้อมูลจากบัตร Smart Card" (กรอบสีส้ม) เพื่อรับรองรายนี้');
            if (collapsed || document.hidden) tell({ type: 'notify', event: 'card' });
            const deadline = Date.now() + MANUAL_CARD_WAIT_MS;
            let lastBeat = Date.now();
            while (!ready()) {
                if (Date.now() > deadline) throw new Error('รอการกดอ่านบัตรนานเกิน 3 นาที');
                const current = await getRun();
                if (!current?.running) throw new Error('หยุดโดยผู้ใช้');
                if (Date.now() - lastBeat > 15000) { await setRun(current); lastBeat = Date.now(); } // still alive
                await sleep(500);
            }
            button.style.outline = '';
            return;
        }
        cardButton().click();
        await waitFor(ready, 20000, 'อ่านบัตรผู้รับรอง').catch(() => {
            throw new Error('อ่านบัตรผู้รับรองไม่สำเร็จ: ตรวจว่าเสียบบัตรประชาชนของคุณในเครื่องอ่านบัตรแล้ว');
        });
    }

    /** Same rules as the server bot: recorder after "ยืนยันไม่มีผู้ดูแล", or caregiver when the portal locks it. */
    async function setCertifier() {
        const confirmNoCaregiver = buttonByText(/^ยืนยันไม่มีผู้ดูแล$/);
        if (confirmNoCaregiver) { confirmNoCaregiver.click(); await sleep(800); }
        const caregiver = document.getElementById(IDS.caregiver);
        const recorder = document.getElementById(IDS.recorder);
        if (caregiver && recorder && !caregiver.checked && !recorder.checked && !caregiver.disabled) {
            (document.querySelector(`label[for="${IDS.caregiver}"]`) || caregiver).click();
            await sleep(500);
            const confirm = await waitFor(() => buttonByText(/^ยืนยันไม่มีผู้ดูแล$/), 5000, 'กล่องยืนยันไม่มีผู้ดูแล').catch(() => null);
            confirm?.click();
            await sleep(800);
        }
        const relation = await waitFor(() => {
            const select = document.getElementById(IDS.relation);
            return select && [...select.options].some(o => o.text.trim() === RELATION) ? select : null;
        }, 8000, 'รายการความสัมพันธ์');
        selectByText(relation, RELATION);
        await sleep(400);
        const recorderOk = recorder?.checked;
        const caregiverLocked = caregiver?.checked && recorder?.disabled;
        const relationOk = relation.options[relation.selectedIndex]?.text.trim() === RELATION;
        if (!(recorderOk || caregiverLocked) || !relationOk) throw new Error('ตั้งผู้รับรอง/ความสัมพันธ์ไม่ได้ — ไม่บันทึก');
    }

    function formLooksFilled(c) {
        return Number(document.getElementById('paidAmount')?.value) === Number(c.amount)
            && document.getElementById('identity-reason')?.selectedIndex > 0
            && document.getElementById('servicetype0')?.checked;
    }

    /** Save, confirm the "ยืนยันการบันทึก" prompt, and treat the print prompt as success. */
    async function save() {
        const button = buttonByText(/^บันทึก$/);
        if (!button) throw new Error('ไม่พบปุ่ม "บันทึก"');
        if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
            throw new Error(`ปุ่มบันทึกยังกดไม่ได้ — ฟอร์มยังไม่ครบ${portalErrors() ? `: ${portalErrors()}` : ''}`);
        }
        button.click();
        let confirms = 0;
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            await sleep(800);
            const modal = openModal();
            const text = modal?.innerText.replace(/\s+/g, ' ') || '';
            if (modal && rules.isSaveSuccessText(text)) {
                buttonByText(/^(ยกเลิก|ปิด)$/, modal)?.click();
                return;
            }
            if (modal && rules.isSaveFailureText(text)) {
                // Left open for staff to read.  Whether anything was stored is unknown, so hold the case.
                throw Object.assign(new Error(`หน้าเว็บแจ้งว่าบันทึกไม่สำเร็จ (${text.trim().slice(0, 150)}) — ให้ตรวจในเมนู "ค้นหา/ลบรายการที่ยืนยันแล้ว" ก่อน`), { unconfirmed: true });
            }
            const confirm = modal && buttonByText(/^(ยืนยัน|ตกลง|ใช่|OK|Yes)$/i, modal);
            if (confirm && confirms < 2) { confirms += 1; confirm.click(); }
        }
        const shown = portalErrors() || openModal()?.innerText.replace(/\s+/g, ' ').trim().slice(0, 150) || '';
        throw Object.assign(new Error(`กดบันทึกแล้วไม่เห็นหน้าพิมพ์${shown ? ` (หน้าเว็บแสดง: ${shown})` : ''} — หยุด ให้ตรวจในเมนู "ค้นหา/ลบรายการที่ยืนยันแล้ว" ก่อน`), { unconfirmed: true });
    }

    async function doCase(c, mode, setStatus) {
        await searchPatient(c);
        fillForm(c);
        await readOfficerCard(mode, setStatus);
        await setCertifier();
        if (!formLooksFilled(c)) throw new Error('ข้อมูลในฟอร์มไม่ครบ — ไม่บันทึก');
        await save();
    }

    // ---- run loop + panel -----------------------------------------------------

    // ---- telling NHSO Tracker ----------------------------------------------------
    // A case saved on the portal must reach the Tracker or it comes back in the list
    // and is done twice.  Failures are retried, then kept here and sent later.

    const getPending = async () => (await chrome.storage.local.get('pendingRecords')).pendingRecords || [];
    const setPending = list => chrome.storage.local.set({ pendingRecords: list });

    async function send(body) {
        try {
            return await api('/endpoint/manual-done', { method: 'POST', body });
        } catch (err) {
            return { ok: false, status: 0, data: { message: err.message } };
        }
    }

    async function recordResult(c, { status, note } = {}) {
        const body = { vn: c.vn, method: 'extension', ...(status ? { status } : {}), ...(note ? { note } : {}) };
        let outcome = 'retry';
        for (const wait of [0, 1500, 4000]) {
            if (wait) await sleep(wait);
            outcome = rules.recordOutcome(await send(body));
            if (outcome !== 'retry') break;
        }
        if (outcome === 'recorded' || outcome === 'not-listed') return { recorded: true, outcome };
        const pending = (await getPending()).filter(item => item.vn !== c.vn);
        await setPending([...pending, { ...body, date: todayKey() }]);
        return { recorded: false, outcome };
    }

    /** Sends what an earlier failure left behind; stops at the first one that still fails. */
    async function flushPendingRecords() {
        const pending = await getPending();
        const left = [];
        for (const [index, item] of pending.entries()) {
            const { date, ...body } = item;
            const outcome = rules.recordOutcome(await send(body));
            if (outcome === 'recorded' || outcome === 'not-listed' || date !== todayKey()) continue;
            left.push(...pending.slice(index));
            break;
        }
        if (left.length !== pending.length) await setPending(left);
    }

    async function continueRun() {
        await loadClockSkew();
        const run = await getRun();
        const decision = rules.decideRun({ run, tabId, today: todayKey(), now: Date.now() });
        if (decision.action === 'expire') {
            // Never resume an old run: its cases may be done, or belong to another day.
            await setRun({ ...run, running: false, message: `งานที่ค้างไว้ถูกยกเลิก (${decision.reason}) — เริ่มใหม่จากรายการวันนี้` });
            return render();
        }
        if (decision.action !== 'continue' || !onBehalfPage()) return render();
        const c = run.queue[run.index];
        if (!c) {
            run.running = false;
            const skipped = run.results.filter(r => r.skipped).length;
            run.message = `เสร็จแล้ว: บันทึก ${run.results.filter(r => r.ok).length}/${run.queue.length} ราย${skipped ? ` • ข้าม ${skipped} ราย (ต้องตรวจเองในเว็บ สปสช.)` : ''}`;
            await setRun(run);
            tell({ type: 'notify', event: 'done', saved: run.results.filter(r => r.ok).length, total: run.queue.length, skipped });
            return render();
        }
        run.message = `ราย ${run.index + 1}/${run.queue.length}: VN ${c.vn} (${c.amount} บาท)`;
        await setRun(run);
        render();
        const setStatus = async text => {
            const current = await getRun();
            if (!current) return;
            current.message = `ราย ${run.index + 1}/${run.queue.length}: VN ${c.vn} (${c.amount} บาท) — ${text}`;
            await setRun(current);
            render();
        };
        try {
            await doCase(c, run.cardMode || 'manual', setStatus);
        } catch (err) {
            if (err.needsReview) {
                // Nothing was filled, read or saved for this case.  Staff check it by hand later;
                // the rest of the batch goes on, as the server bot does.
                run.results.push({ vn: c.vn, ok: false, skipped: true, text: `🔎 ข้าม VN ${c.vn}: ${err.message}` });
                run.index += 1;
                run.message = `ข้าม VN ${c.vn} (ต้องตรวจเอง) แล้วทำรายถัดไป`;
                await setRun(run);
                await sleep(1500);
                location.href = BEHALF_URL;
                return;
            }
            // Stop on the first problem: staff check it before anything else is certified.
            run.running = false;
            let held = '';
            if (err.unconfirmed) {
                // May have been saved on the portal: hold it back from the next run until checked.
                const record = await recordResult(c, { status: 'unconfirmed', note: err.message });
                held = record.recorded
                    ? ' (รายนี้ถูกพักไว้ ไม่ทำซ้ำจนกว่าผู้ดูแลระบบจะปลดล็อก)'
                    : ' (รายนี้ถูกพักไว้ในเครื่องนี้ ยังแจ้ง NHSO Tracker ไม่สำเร็จ ระบบจะส่งซ้ำเอง — อย่าทำ VN นี้ซ้ำ)';
            }
            run.results.push({ vn: c.vn, ok: false, text: `⛔ หยุดที่ VN ${c.vn}: ${err.message}${held}` });
            run.message = `หยุดที่ราย ${run.index + 1}/${run.queue.length}`;
            await setRun(run);
            tell({ type: 'notify', event: 'stopped' });
            return render();
        }
        // Saved on the portal from here on.
        const record = await recordResult(c);
        if (!record.recorded) {
            run.running = false;
            run.results.push({
                vn: c.vn, ok: true,
                text: `⚠️ VN ${c.vn} บันทึกใน สปสช. แล้ว แต่แจ้ง NHSO Tracker ไม่สำเร็จ${record.outcome === 'login' ? ' (เข้าสู่ระบบหมดอายุ: กดไอคอนส่วนเสริมเพื่อเข้าสู่ระบบใหม่)' : ''} — ระบบจะส่งซ้ำเอง อย่าทำ VN นี้ซ้ำ`
            });
            run.message = `หยุดที่ราย ${run.index + 1}/${run.queue.length}: แจ้ง Tracker ไม่สำเร็จ`;
            await setRun(run);
            tell({ type: 'notify', event: 'stopped' });
            return render();
        }
        run.results.push({ vn: c.vn, ok: true, text: `✅ บันทึกแล้ว VN ${c.vn} (${c.amount} บาท)${record.outcome === 'not-listed' ? ' — Tracker ไม่มีรายนี้ในรายการแล้ว (ซิงก์รับทราบแล้ว)' : ''}` });
        run.index += 1;
        await setRun(run);
        await sleep(1500);
        location.href = BEHALF_URL; // fresh form for the next case; resumes on load
    }

    async function loadCases() {
        const response = await api('/endpoint/manual-cases');
        if (!response?.ok) throw new Error(response?.data?.message || 'โหลดรายการไม่สำเร็จ');
        helperMinVersion = response.data.helper?.minVersion || '';
        if (response.data.now) {
            clockSkew = rules.clockSkew(response.data.now, new Date());
            await chrome.storage.local.set({ clockSkewAt: { minutes: clockSkew, at: Date.now() } });
        }
        // Cases this PC saved but could not report yet are not offered again.
        const reportedLater = new Set((await getPending()).map(item => item.vn));
        return (response.data.cases || []).filter(c => !c.done && !reportedLater.has(c.vn));
    }

    let panel;
    let toggle;
    let collapsed = false;
    let badge = '';

    // The panel covers part of the portal on small windows, so it can be folded
    // into a small pill; the choice is remembered.  A stopped run with a failure
    // opens it again so a problem is never hidden.
    function applyCollapsed() {
        if (panel) panel.style.display = collapsed ? 'none' : '';
        if (!toggle) return;
        toggle.textContent = collapsed ? `🩺${badge ? ` ${badge}` : ''}` : '▁';
        toggle.title = collapsed ? 'ขยายแผงส่วนเสริม' : 'ย่อแผงส่วนเสริม';
        toggle.style.cssText = collapsed
            ? 'position:fixed;right:16px;top:72px;z-index:2147483647;padding:6px 12px;border-radius:999px;background:#fff;color:#0f172a;border:1px solid #cbd5e1;box-shadow:0 6px 16px rgba(15,23,42,.25);font:13px system-ui,sans-serif;cursor:pointer;'
            : 'position:fixed;right:24px;top:80px;z-index:2147483647;width:26px;height:26px;border-radius:8px;background:#f1f5f9;color:#475569;border:0;font:13px system-ui,sans-serif;cursor:pointer;line-height:26px;padding:0;';
    }
    function setCollapsed(value, remember = true) {
        collapsed = value;
        applyCollapsed();
        if (remember) chrome.storage.local.set({ panelCollapsed: value });
    }
    function setBadge(text) {
        badge = text;
        applyCollapsed();
    }

    function ensurePanel() {
        if (panel && document.body.contains(panel)) return panel;
        panel = document.createElement('div');
        panel.id = 'nae-endpoint-helper';
        panel.style.cssText = 'position:fixed;right:16px;top:72px;z-index:2147483647;width:340px;max-width:calc(100vw - 32px);max-height:45vh;overflow:auto;background:#fff;color:#0f172a;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 12px 32px rgba(15,23,42,.25);font:13px system-ui,sans-serif;padding:12px 44px 12px 12px;';
        document.body.appendChild(panel);
        toggle = document.createElement('button');
        toggle.id = 'nae-endpoint-helper-toggle';
        toggle.type = 'button';
        toggle.addEventListener('click', () => setCollapsed(!collapsed));
        document.body.appendChild(toggle);
        applyCollapsed();
        chrome.storage.local.get('panelCollapsed').then(saved => {
            collapsed = !!saved.panelCollapsed;
            applyCollapsed();
        }).catch(() => {});
        return panel;
    }

    function esc(text) {
        return String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    }

    let pendingCases = null;
    /**
     * Read-only survey of the page structure for planning new automation (e.g. the
     * Authen Code form).  Records labels, field ids/types, select options, button
     * texts and table headers.  It never records typed or displayed VALUES (names,
     * ID numbers, phone numbers): inputs only report whether they are filled.
     */
    function describePage() {
        // Anything typed or shown in a text field (name, ID number, phone...) is treated
        // as patient data and blanked out wherever it appears in the survey text.
        const sensitive = new Set();
        document.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), textarea').forEach(el => {
            String(el.value || '').split(/\s+/).filter(token => token.length >= 3).forEach(token => sensitive.add(token));
        });
        const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const redact = text => {
            let out = text.replace(/\d{9,}/g, '[ตัวเลขยาว]');
            for (const token of sensitive) out = out.replace(new RegExp(escapeRegex(token), 'g'), '[ข้อมูลผู้ป่วย]');
            return out;
        };
        const clean = text => redact((text || '').replace(/\s+/g, ' ').trim()).slice(0, 60);
        const labelOf = control => {
            if (control.id) {
                const label = document.querySelector(`label[for="${CSS.escape(control.id)}"]`);
                if (label) return clean(label.innerText);
            }
            const wrapping = control.closest('label');
            if (wrapping) return clean(wrapping.innerText);
            const row = control.closest('.row, .form-group, .mb-3');
            const rowLabel = row?.querySelector('label');
            return rowLabel && !rowLabel.contains(control) ? clean(rowLabel.innerText) : '';
        };
        const controls = [...document.querySelectorAll('input, select, textarea')]
            .filter(el => visible(el) || el.type === 'radio' || el.type === 'checkbox')
            .map(el => ({
                tag: el.tagName.toLowerCase(),
                type: el.type || null,
                id: el.id || null,
                name: el.name || null,
                label: labelOf(el),
                placeholder: el.placeholder || null,
                required: Boolean(el.required) || /\*/.test(labelOf(el)),
                readonly: Boolean(el.readOnly),
                disabled: Boolean(el.disabled),
                filled: el.type === 'radio' || el.type === 'checkbox' ? Boolean(el.checked) : Boolean(el.value),
                options: el.tagName === 'SELECT' ? [...el.options].map(o => clean(o.text)) : undefined
            }));
        return {
            path: location.pathname,
            title: clean(document.title),
            headings: [...document.querySelectorAll('h1, h2, h3, h4, h5, .nav-link, .card-header')].filter(visible).map(el => clean(el.innerText)).filter(Boolean),
            controls,
            buttons: [...document.querySelectorAll('button, a.btn, input[type="submit"]')].filter(visible).map(el => ({ text: clean(el.innerText || el.value), id: el.id || null, disabled: Boolean(el.disabled) })),
            tableHeaders: [...document.querySelectorAll('th')].filter(visible).map(el => clean(el.innerText)).filter(Boolean),
            at: new Date().toISOString()
        };
    }

    async function renderProbePanel() {
        const el = ensurePanel();
        el.innerHTML = `<b>🔍 สำรวจหน้านี้</b>
            <div style="margin-top:6px;color:#475569">ใช้เมื่อต้องการให้ผู้พัฒนาดูโครงสร้างหน้า (เช่น หน้าขอ Authen Code) ระบบจะอ่านแค่ชื่อช่อง ปุ่ม และตัวเลือก <b>ไม่เก็บ</b>ชื่อ เลขบัตร หรือค่าที่กรอกของผู้ป่วย และไม่กดอะไรในหน้านี้</div>
            <button id="nae-probe" style="border:0;border-radius:8px;padding:7px 10px;cursor:pointer;font-size:13px;margin-top:10px;background:#2563eb;color:#fff;width:100%">สำรวจและคัดลอกผลลัพธ์</button>
            <textarea id="nae-probe-out" readonly style="display:none;margin-top:8px;width:100%;height:120px;font:11px monospace"></textarea>
            <div id="nae-probe-msg" style="margin-top:6px;font-size:12px"></div>`;
        el.querySelector('#nae-probe').onclick = async () => {
            const json = JSON.stringify(describePage(), null, 2);
            const out = el.querySelector('#nae-probe-out');
            out.value = json;
            out.style.display = 'block';
            let copied = false;
            try { await navigator.clipboard.writeText(json); copied = true; } catch { /* the textarea is the fallback */ }
            el.querySelector('#nae-probe-msg').textContent = copied
                ? `✅ คัดลอกแล้ว (${json.length} ตัวอักษร) นำไปวางในแชตได้เลย`
                : 'คัดลอกอัตโนมัติไม่ได้ — กดในช่องข้อความแล้ว Ctrl+A, Ctrl+C';
        };
    }

    // ---- Authen Code at the counter ---------------------------------------------
    // The "behalf" form of the Authen Code report (patient without a usable card).
    // The helper fills what is the same for every case (CID search, reason for
    // children, HN, service type) and STOPS before the two steps that attest to the
    // patient in front of the officer: certifying (card / ThaiD) and "บันทึก/ยืนยันส่ง".

    const onAuthenPage = () => !onBehalfPage() && /รายงานการขอ\s*Authen\s*code/i.test(document.body?.innerText || '');
    const todayKey = () => rules.bangkokDay(new Date());
    const normalizeFilter = text => String(text || '').replace(/\s+/g, '').toLowerCase();

    function inputByLabel(text) {
        const label = [...document.querySelectorAll('label')].find(l => visible(l) && l.innerText.trim() === text);
        if (!label) return null;
        if (label.htmlFor) return document.getElementById(label.htmlFor);
        const row = label.closest('.row, .form-group, .mb-3') || label.parentElement?.parentElement;
        return row?.querySelector('input:not([type="radio"]):not([type="checkbox"]), textarea') || null;
    }

    async function ensureBehalfTab() {
        const searchBox = () => { const el = document.getElementById('search-pid'); return visible(el) ? el : null; };
        if (searchBox()) return;
        const tab = [...document.querySelectorAll('.nav-link, a, button')].filter(visible)
            .find(el => /ยืนยันตัวตนแทนผู้เข้ารับบริการ/.test(el.innerText));
        if (!tab) throw new Error('ไม่พบแท็บ "ยืนยันตัวตนแทนผู้เข้ารับบริการ…"');
        tab.click();
        await waitFor(searchBox, 10000, 'แท็บยืนยันตัวตนแทน');
    }

    /** Fills the form for one patient; returns what was set and what is left to the officer. */
    async function fillAuthenCase(c) {
        await ensureBehalfTab();
        await searchPatient(c); // search by CID, stops on unusual drug records
        const done = [`เลขบัตร`], left = [];
        const reason = document.getElementById('identity-reason');
        if (c.reason && reason && selectByText(reason, c.reason)) done.push(`เหตุผล "${c.reason}"`);
        else left.push('เลือก "เหตุผลการไม่ยืนยันตัวตนด้วยตนเอง" เอง (ผู้ใหญ่/ไม่มีเหตุผลที่ตรงอายุ)');
        const hn = inputByLabel('HN');
        if (hn && c.hn) { setValue(hn, c.hn); done.push(`HN ${c.hn}`); }
        else left.push('กรอก HN เอง (ไม่พบช่อง HN)');
        const general = document.getElementById('servicetype0');
        if (general) { if (!general.checked) general.click(); done.push('เข้ารับบริการรักษาทั่วไป'); }
        else left.push('เลือกประเภทบริการเอง');
        // Point at the certifying step; the officer does it.
        const target = buttonByText(/ตรวจสอบข้อมูลจากบัตร/) || buttonByText(/สแกน\s*ThaiD/) || buttonByText(/ตรวจสอบ\s*Agent/);
        if (target) {
            target.scrollIntoView({ block: 'center' });
            target.style.outline = '4px solid #f59e0b';
            target.style.outlineOffset = '3px';
        }
        left.push('ผู้รับรอง (เจ้าหน้าที่) ยืนยันตัวตนผู้ป่วยด้วยบัตรหรือ ThaiD (กรอบสีส้ม)', 'ตรวจเวลาในฟอร์ม แล้วกด "บันทึก/ยืนยันส่ง" เอง');
        return { done, left };
    }

    async function loadAuthenCases() {
        const response = await api('/authen/cases');
        if (!response?.ok) throw new Error(response?.data?.message || 'โหลดรายการไม่สำเร็จ');
        return response.data.cases || [];
    }

    async function renderAuthenPanel() {
        const el = ensurePanel();
        const btn = 'border:0;border-radius:8px;padding:7px 10px;cursor:pointer;font-size:13px;';
        const stored = await chrome.storage.local.get(['authenDone', 'authenResult']);
        const doneToday = stored.authenDone?.date === todayKey() ? stored.authenDone.vns : [];
        el.innerHTML = `<b>🪪 ขอ Authen Code ที่เคาน์เตอร์</b>
            <div style="margin-top:6px;color:#475569">เลือกผู้ป่วยที่อยู่ตรงหน้า ระบบกรอกฟอร์มให้ ส่วนรับรองและบันทึกคุณทำเอง</div>
            <input id="nae-filter" placeholder="ค้นหาด้วยเลขบัตรหรือ HN" style="margin-top:8px;width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px">
            <div id="nae-authen-list" style="margin-top:6px;color:#475569">กำลังโหลดรายการ...</div>
            <div id="nae-authen-result" style="margin-top:8px"></div>`;
        const showResult = result => {
            if (!result) return;
            el.querySelector('#nae-authen-result').innerHTML = `<div style="padding:8px;border-radius:8px;background:#f0fdf4;color:#166534">✅ กรอกแล้ว: ${esc(result.done.join(' • '))}</div>
                <div style="margin-top:6px;padding:8px;border-radius:8px;background:#fffbeb;color:#92400e"><b>เหลือให้คุณทำ</b><ol style="margin:4px 0 0 18px;padding:0">${result.left.map(t => `<li>${esc(t)}</li>`).join('')}</ol></div>`;
        };
        showResult(stored.authenResult);
        try {
            authenCases = await loadAuthenCases();
        } catch (err) {
            el.querySelector('#nae-authen-list').innerHTML = `<span style="color:#b91c1c">${esc(err.message)}</span>`;
            return;
        }
        const list = el.querySelector('#nae-authen-list');
        const draw = () => {
            const filter = normalizeFilter(el.querySelector('#nae-filter').value);
            const rows = authenCases.filter(c => !filter || normalizeFilter(`${c.cid} ${c.hn}`).includes(filter)).slice(0, 25);
            if (!rows.length) { list.textContent = authenCases.length ? 'ไม่พบผู้ป่วยตามที่ค้นหา (อาจขอ Authen Code แล้ว หรือไม่ใช่สิทธิ UC)' : 'วันนี้ไม่มีผู้ป่วยที่ยังไม่ได้ขอ Authen Code'; return; }
            list.innerHTML = rows.map(c => {
                const done = doneToday.includes(c.vn);
                return `<label style="display:block;margin-top:6px;color:${done ? '#94a3b8' : '#0f172a'};cursor:pointer"><input type="radio" name="nae-authen" value="${esc(c.vn)}" ${done ? 'disabled' : ''}> HN ${esc(c.hn || '-')} • อายุ ${esc(c.age ?? '-')} ปี • มา ${esc(c.visitTime || '-')}${done ? ' ✅ ทำแล้ว' : ''}<br><span style="margin-left:20px;color:#64748b;font-size:12px">${esc(c.reason || 'ต้องเลือกเหตุผลเอง')}</span></label>`;
            }).join('') + `<button id="nae-authen-go" style="${btn}margin-top:10px;background:#059669;color:#fff;width:100%">กรอกฟอร์มให้</button>`;
            list.querySelector('#nae-authen-go').onclick = async () => {
                const vn = list.querySelector('input[name="nae-authen"]:checked')?.value;
                const c = authenCases.find(x => x.vn === vn);
                if (!c) { el.querySelector('#nae-authen-result').textContent = 'เลือกผู้ป่วยก่อน'; return; }
                el.querySelector('#nae-authen-result').textContent = 'กำลังกรอกฟอร์ม...';
                await chrome.storage.local.set({ authenCurrent: { vn: c.vn, at: Date.now() }, authenResult: null });
                try {
                    const result = await fillAuthenCase(c);
                    await chrome.storage.local.set({ authenResult: result });
                    showResult(result);
                } catch (err) {
                    el.querySelector('#nae-authen-result').innerHTML = `<div style="padding:8px;border-radius:8px;background:#fef2f2;color:#991b1b">⛔ ${esc(err.message)}</div>`;
                }
            };
        };
        el.querySelector('#nae-filter').addEventListener('input', draw);
        draw();
    }

    /** When the portal shows its print/success prompt for the case being worked, remember it as done today. */
    async function watchAuthenSaved() {
        const { authenCurrent } = await chrome.storage.local.get('authenCurrent');
        if (!authenCurrent || Date.now() - authenCurrent.at > 30 * 60 * 1000) return;
        const modal = openModal();
        if (!modal || !rules.isSaveSuccessText(modal.innerText)) return;
        const stored = (await chrome.storage.local.get('authenDone')).authenDone;
        const vns = stored?.date === todayKey() ? stored.vns : [];
        if (!vns.includes(authenCurrent.vn)) vns.push(authenCurrent.vn);
        await chrome.storage.local.set({ authenDone: { date: todayKey(), vns }, authenCurrent: null, authenResult: null });
    }

    let authenCases = null;

    let panelMode = '';
    async function render() {
        if (!onBehalfPage()) {
            panelMode = onAuthenPage() ? 'authen' : 'probe';
            if (panelMode === 'authen') await renderAuthenPanel(); else await renderProbePanel();
            return;
        }
        panelMode = 'endpoint';
        const el = ensurePanel();
        const run = await getRun();
        const btn = 'border:0;border-radius:8px;padding:7px 10px;cursor:pointer;font-size:13px;';
        const log = (run?.results || []).slice(-8).map(r => `<div style="margin-top:4px">${esc(r.text)}</div>`).join('');
        if (run?.running) {
            const mine = run.holder === tabId;
            el.innerHTML = `<b>🩺 Endpoint อัตโนมัติ (Smart Card)</b>${mine ? '' : '<div style="margin-top:6px;color:#92400e">แท็บอื่นกำลังทำงานอยู่ — แท็บนี้จะไม่ทำซ้ำ</div>'}<div style="margin-top:6px">${esc(run.message)}</div>${log}
                <button id="nae-stop" style="${btn}margin-top:10px;background:#fee2e2;color:#991b1b;width:100%">หยุด</button>`;
            el.querySelector('#nae-stop').onclick = async () => { const r = await getRun(); r.running = false; r.message = 'หยุดโดยผู้ใช้'; await setRun(r); render(); };
            return;
        }
        setBadge('');
        if (run && (run.results || []).some(r => r.ok === false)) setCollapsed(false, false);
        await flushPendingRecords(); // results an earlier failure could not send
        el.innerHTML = `<b>🩺 Endpoint ด้วยเครื่องอ่านบัตร</b>
            <div style="margin-top:6px;color:#475569">เสียบบัตรประชาชนของคุณในเครื่องอ่านบัตร และเปิดโปรแกรม Agent ของ สปสช. ก่อนเริ่ม</div>
            ${run?.message ? `<div style="margin-top:8px">${esc(run.message)}</div>${log}` : ''}
            <div id="nae-list" style="margin-top:8px;color:#475569">กำลังโหลดรายการ...</div>`;
        try {
            pendingCases = await loadCases();
            tell({ type: 'badge', count: pendingCases.length });
        } catch (err) {
            el.querySelector('#nae-list').innerHTML = `<span style="color:#b91c1c">${esc(err.message)}</span>`;
            return;
        }
        const list = el.querySelector('#nae-list');
        if (pendingCases.length === 0) { list.textContent = 'วันนี้ไม่มีรายการที่ต้องทำ Endpoint'; return; }
        const total = pendingCases.reduce((sum, c) => sum + Number(c.amount), 0);
        const outdated = rules.needsUpdate(VERSION, helperMinVersion);
        // Tick the cases to do; choose who presses "ตรวจสอบข้อมูลจากบัตร Smart Card".
        const cardMode = (await chrome.storage.local.get('cardMode')).cardMode || 'manual';
        list.innerHTML = `<label style="display:block;margin-top:4px;color:#0f172a;cursor:pointer"><input type="checkbox" id="nae-all" checked> <b>เลือกทั้งหมด</b> (${pendingCases.length} ราย)</label>
            ${pendingCases.map(c => isReady(c)
                ? `<label style="display:block;margin-top:6px;color:#0f172a;cursor:pointer"><input type="checkbox" class="nae-pick" value="${esc(c.vn)}" checked> VN ${esc(c.vn)} • ${esc(c.amount)} บาท<br><span style="margin-left:20px;color:#64748b;font-size:12px">${esc(c.reason || 'ไม่มีเหตุผล (จะหยุดที่รายนี้)')} • มา ${esc(c.serviceTime)} → เบิก ${esc(c.claimTime)}</span></label>`
                : `<div style="margin-top:6px;color:#94a3b8"><input type="checkbox" disabled> VN ${esc(c.vn)} • ${esc(c.amount)} บาท<br><span style="margin-left:20px;font-size:12px">รอถึงเวลาเบิก ${esc(c.claimTime || 'ไม่มีเวลามา')} (มา ${esc(c.serviceTime || '-')})</span></div>`).join('')}
            <div style="margin-top:10px;padding-top:8px;border-top:1px solid #e2e8f0;color:#0f172a"><b>ปุ่ม "ตรวจสอบข้อมูลจากบัตร Smart Card"</b>
                <label style="display:block;margin-top:4px;cursor:pointer"><input type="radio" name="nae-mode" value="manual" ${cardMode === 'manual' ? 'checked' : ''}> กดเองทุกราย (ระบบกรอกให้แล้วรอให้กด)</label>
                <label style="display:block;margin-top:4px;cursor:pointer"><input type="radio" name="nae-mode" value="auto" ${cardMode === 'auto' ? 'checked' : ''}> ให้ระบบกดให้ (อัตโนมัติทั้งหมด)</label>
            </div>
            <div id="nae-sum" style="margin-top:8px;color:#0f172a"></div>
            <div style="margin-top:4px;font-size:11px;color:#94a3b8">ส่วนเสริมเวอร์ชัน ${esc(VERSION)}</div>
            <div style="margin-top:6px;font-size:12px;color:#92400e">บัตรที่เสียบอยู่จะใช้รับรองทุกรายที่เลือก ตรวจยอดและเหตุผลก่อนกดอนุมัติ</div>
            ${outdated ? `<div style="margin-top:8px;padding:8px;border-radius:8px;background:#fef2f2;color:#991b1b"><b>ต้องอัปเดตส่วนเสริมก่อน</b> เครื่องนี้ใช้เวอร์ชัน ${esc(VERSION)} แต่ระบบต้องการ ${esc(helperMinVersion)} ขึ้นไป (คัดลอกโฟลเดอร์ส่วนเสริมชุดใหม่ แล้วกด Reload ที่ chrome://extensions)</div>` : ''}
            <button id="nae-start" style="${btn}margin-top:10px;background:#059669;color:#fff;width:100%"></button>`;
        const selected = () => [...el.querySelectorAll('.nae-pick:checked')].map(box => pendingCases.find(c => c.vn === box.value)).filter(Boolean);
        const refresh = () => {
            const chosen = selected();
            const sum = chosen.reduce((s, c) => s + Number(c.amount), 0);
            el.querySelector('#nae-all').checked = chosen.length === el.querySelectorAll('.nae-pick').length;
            el.querySelector('#nae-sum').textContent = `เลือก ${chosen.length} ราย • ${sum.toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท`;
            const start = el.querySelector('#nae-start');
            start.textContent = outdated ? 'ต้องอัปเดตส่วนเสริมก่อน' : chosen.length ? `อนุมัติและเริ่ม (${chosen.length} ราย)` : 'เลือกอย่างน้อย 1 ราย';
            start.disabled = outdated || chosen.length === 0;
        };
        el.querySelector('#nae-all').addEventListener('change', event => {
            el.querySelectorAll('.nae-pick').forEach(box => { box.checked = event.target.checked; }); // only ready cases have .nae-pick
            refresh();
        });
        el.querySelectorAll('.nae-pick').forEach(box => box.addEventListener('change', refresh));
        el.querySelectorAll('input[name="nae-mode"]').forEach(radio => radio.addEventListener('change', () => chrome.storage.local.set({ cardMode: radio.value })));
        refresh();
        el.querySelector('#nae-start').onclick = async () => {
            const queue = selected();
            if (!queue.length) return;
            const mode = el.querySelector('input[name="nae-mode"]:checked')?.value || 'manual';
            const existing = rules.decideRun({ run: await getRun(), tabId, today: todayKey(), now: Date.now() });
            if (existing.action === 'otherTab') { alert('มีแท็บอื่นกำลังทำ Endpoint อยู่ กรุณารอให้เสร็จหรือกดหยุดในแท็บนั้นก่อน'); return; }
            const sum = queue.reduce((s, c) => s + Number(c.amount), 0);
            if (!confirm(`ยืนยันทำ Endpoint ${queue.length} ราย รวม ${sum.toFixed(2)} บาท\n${mode === 'manual' ? 'คุณจะกดอ่านบัตรเองทีละราย' : 'ระบบจะกดอ่านบัตรที่เสียบอยู่ให้ทุกราย'}`)) return;
            await chrome.storage.local.set({ cardMode: mode });
            await setRun({ running: true, queue, cardMode: mode, index: 0, results: [], message: 'กำลังเริ่ม...', startedAt: Date.now(), date: todayKey(), holder: tabId });
            if (!onBehalfPage()) { location.href = BEHALF_URL; return; }
            continueRun();
        };
    }

    // The portal is a single-page app: react to route changes as well as page loads.
    let lastPath = '';
    setInterval(async () => {
        if (location.pathname !== lastPath) {
            lastPath = location.pathname;
            setTimeout(continueRun, 1500); // continueRun renders the panel (probe panel off the behalf page)
            return;
        }
        // The portal renders its pages after load: switch to the Authen panel once its page appears.
        if (!onBehalfPage()) {
            const mode = onAuthenPage() ? 'authen' : 'probe';
            if (mode !== panelMode) render();
            if (mode === 'authen') watchAuthenSaved();
        }
    }, 1000);
})();
