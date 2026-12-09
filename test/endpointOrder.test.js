import test from 'node:test';
import assert from 'node:assert/strict';
import { hosxpPool } from '../backend/db.js';
import { getEndpointCandidates, orderManualCases, sortByAmountDesc } from '../backend/endpointCandidates.js';
import { sortPendingByAmount } from '../frontend/tracker.js';

const visit = (vn, uc_money, vsttime) => ({ vn, uc_money, vsttime, pcode: 'UCS', pttype: '03', authen_code_type: '', an: null, cid: '1234567890123' });
const vns = rows => rows.map(row => row.vn);

test('candidates come highest amount first, equal amounts in visit-time order', async t => {
    // The query returns them by visit time.
    t.mock.method(hosxpPool, 'query', async () => [[
        visit('1', 100, '08:00'), visit('2', 500, '09:00'), visit('3', 100, '09:30'), visit('4', 1200.5, '10:00'), visit('5', 500, '10:30')
    ]]);
    assert.deepEqual(vns(await getEndpointCandidates('2026-12-10')), ['4', '2', '5', '1', '3']);
});

test('the order is applied after the filter, so a left-out visit cannot reorder the rest', async t => {
    t.mock.method(hosxpPool, 'query', async () => [[
        visit('1', 100, '08:00'), { ...visit('2', 9000, '09:00'), authen_code_type: 'ENDPOINT' }, visit('3', 300, '10:00'), { ...visit('4', 5000, '11:00'), an: '690000001' }
    ]]);
    assert.deepEqual(vns(await getEndpointCandidates('2026-12-10')), ['3', '1']);
});

test('amounts are read as numbers, not text, and missing amounts go last', () => {
    assert.deepEqual(vns(sortByAmountDesc([visit('a', '99.00', '08:00'), visit('b', '1000.00', '09:00'), visit('c', null, '10:00'), visit('d', '100.00', '11:00')])), ['b', 'd', 'a', 'c']);
    assert.deepEqual(sortByAmountDesc([]), []);
});

test('the hand-work list puts what can be done now first, then waiting ones, then done ones', () => {
    const cases = [
        { vn: 'wait-high', amount: '900.00', ready: false, done: false },
        { vn: 'done-high', amount: '800.00', ready: true, done: true },
        { vn: 'ready-high', amount: '700.00', ready: true, done: false },
        { vn: 'ready-low', amount: '100.00', ready: true, done: false },
        { vn: 'wait-low', amount: '50.00', ready: false, done: false }
    ];
    assert.deepEqual(orderManualCases(cases).map(item => item.vn), ['ready-high', 'ready-low', 'wait-high', 'wait-low', 'done-high']);
});

test('the web list shows the amount order the bot works in, using the amount it displays', () => {
    const items = [
        { vn: 'a', uc_money: 0, item_money: 250 }, { vn: 'b', uc_money: 900 }, { vn: 'c', uc_money: 250, item_money: 10 }, { vn: 'd', uc_money: 40 }
    ];
    assert.deepEqual(items.length, 4);
    assert.deepEqual(sortPendingByAmount(items).map(item => item.vn), ['b', 'a', 'c', 'd']);
});
