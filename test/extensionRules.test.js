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
