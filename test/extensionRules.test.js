import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/nhso-endpoint-helper/rules.js';
import { isSaveFailureText, isSaveSuccessText } from '../backend/portalMessages.js';

const rules = globalThis.NaeRules;
const MINUTE = 60 * 1000;

test('a failure message is never read as a saved case', () => {
    for (const text of ['บันทึกข้อมูลไม่สำเร็จ กรุณาลองใหม่', 'ทำรายการไม่สำเร็จ', 'เกิดข้อผิดพลาด', 'ไม่สามารถบันทึกได้', 'Save failed']) {
        assert.equal(rules.isSaveSuccessText(text), false, text);
        assert.equal(rules.isSaveFailureText(text), true, text);
    }
    for (const text of ['บันทึกข้อมูลสำเร็จ', 'ต้องการพิมพ์เอกสารหรือไม่', 'บันทึกสำเร็จ ต้องการพิมพ์ใบยืนยันหรือไม่']) {
        assert.equal(rules.isSaveSuccessText(text), true, text);
    }
    for (const text of ['', null, undefined, 'ยืนยันการบันทึก?']) assert.equal(rules.isSaveSuccessText(text), false, String(text));
});

test('the bot and the extension read portal messages the same way', () => {
    const samples = ['บันทึกข้อมูลสำเร็จ', 'บันทึกข้อมูลไม่สำเร็จ', 'ต้องการพิมพ์เอกสาร', 'ผิดพลาด พิมพ์ซ้ำ', 'ยืนยันการบันทึก?', ''];
    for (const text of samples) {
        assert.equal(isSaveSuccessText(text), rules.isSaveSuccessText(text), text);
        assert.equal(isSaveFailureText(text), rules.isSaveFailureText(text), text);
    }
});

test('a stored run resumes only in its own tab, on its own day, while it is moving', () => {
    const now = Date.parse('2026-12-09T10:00:00+07:00');
    const run = { running: true, date: '2026-12-09', holder: 'tab-1', updatedAt: now - 30 * 1000 };
    const decide = (changes = {}, tabId = 'tab-1') => rules.decideRun({ run: { ...run, ...changes }, tabId, today: '2026-12-09', now }).action;

    assert.equal(decide(), 'continue');
    assert.equal(decide({}, 'tab-2'), 'otherTab');
    assert.equal(decide({ date: '2026-12-08' }), 'expire');
    assert.equal(decide({ updatedAt: now - 11 * MINUTE }), 'expire');
    assert.equal(decide({ updatedAt: now - 11 * MINUTE }, 'tab-2'), 'expire');
    assert.equal(decide({ running: false }), 'idle');
    assert.equal(rules.decideRun({ run: null, tabId: 'tab-1', today: '2026-12-09', now }).action, 'idle');
    // A run saved by an older version has no day: it must not resume.
    assert.equal(decide({ date: undefined }), 'expire');
});

test('Tracker answers are sorted into what to do next', () => {
    const answer = (status, message) => ({ ok: status < 400, status, data: { message } });
    assert.equal(rules.recordOutcome(answer(200)), 'recorded');
    assert.equal(rules.recordOutcome(answer(400, 'ไม่พบ VN นี้ในรายการที่ต้องทำ Endpoint วันนี้')), 'not-listed');
    assert.equal(rules.recordOutcome(answer(400, 'VN ไม่ถูกต้อง')), 'retry');
    assert.equal(rules.recordOutcome(answer(401)), 'login');
    assert.equal(rules.recordOutcome(answer(500)), 'retry');
    assert.equal(rules.recordOutcome({ ok: false, status: 0, data: { message: 'ติดต่อเซิร์ฟเวอร์ไม่ได้' } }), 'retry');
    assert.equal(rules.recordOutcome(undefined), 'retry');
});

test('claim time is read on the Bangkok clock, whatever the PC timezone', () => {
    const noon = new Date('2026-12-09T05:00:00Z'); // 12:00 in Bangkok
    assert.equal(rules.bangkokDay(noon), '2026-12-09');
    assert.equal(rules.bangkokDay(new Date('2026-12-09T17:30:00Z')), '2026-12-10'); // 00:30 in Bangkok
    assert.equal(rules.isClaimReady('11:59', noon), true);
    assert.equal(rules.isClaimReady('12:00', noon), true);
    assert.equal(rules.isClaimReady('12:01', noon), false);
    assert.equal(rules.isClaimReady('', noon), false);
    assert.equal(rules.isClaimReady(null, noon), false);
});

test('the skew corrects a PC clock that is wrong, also across midnight', () => {
    const at = (hhmm) => new Date(`2026-12-09T${hhmm}:00+07:00`);
    assert.equal(rules.clockSkew('12:45', at('12:00')), 45);
    assert.equal(rules.clockSkew('11:00', at('12:00')), -60);
    assert.equal(rules.clockSkew('00:10', at('23:50')), 20);
    assert.equal(rules.clockSkew('23:50', at('00:10')), -20);
    assert.equal(rules.clockSkew(undefined, at('12:00')), 0);
    assert.equal(rules.clockSkew('soon', at('12:00')), 0);

    assert.equal(rules.isClaimReady('12:30', at('12:00'), 45), true);
    assert.equal(rules.isClaimReady('11:30', at('12:00'), -60), false);
});

test('a helper is outdated only when the server names a newer minimum', () => {
    assert.equal(rules.needsUpdate('1.2.0', '1.2.0'), false);
    assert.equal(rules.needsUpdate('1.2.0', '1.10.0'), true);
    assert.equal(rules.needsUpdate('1.10.0', '1.9.9'), false);
    assert.equal(rules.needsUpdate('1.1.0', '1.2'), true);
    assert.equal(rules.needsUpdate('1.0.0', ''), false);
    assert.equal(rules.needsUpdate('1.0.0', undefined), false);
});
