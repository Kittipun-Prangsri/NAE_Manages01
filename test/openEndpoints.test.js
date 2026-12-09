import test from 'node:test';
import assert from 'node:assert/strict';
import { getOpenVisits, summarizeOpenVisits } from '../backend/openEndpoints.js';

// A pool that answers by what the query reads; no database is touched.
const fakePool = ({ visits = [], claimed = [], noted = [] } = {}) => {
    const calls = [];
    return {
        calls,
        query: async (sql, params) => {
            calls.push({ sql, params });
            if (/FROM temp_authen_code/.test(sql)) return [claimed];
            if (/INNER JOIN visit_pttype/.test(sql)) return [noted];
            return [visits];
        }
    };
};
const visit = (vn, cid, uc_money = 100, department = 'OPD', pttype = '03') => ({ vn, cid, uc_money, department, subdistrict: null, pttype });

test('a visit closed by an endpoint claim or by its right note is not open', async () => {
    const pool = fakePool({
        visits: [visit('1', 'a'), visit('2', 'b'), visit('3', 'c'), visit('3', 'c')],
        claimed: [{ cid: 'a' }],
        noted: [{ vn: '2' }]
    });
    assert.deepEqual((await getOpenVisits(pool, '2026-11-24')).map(v => v.vn), ['3']);
});

test('temp_authen_code is read once on its own, never inside the visit query', async () => {
    const pool = fakePool({ visits: [visit('1', 'a'), visit('2', 'b')] });
    await getOpenVisits(pool, '2026-11-24');

    const reading = pool.calls.filter(call => call.sql.includes('temp_authen_code'));
    assert.equal(reading.length, 1);
    assert.doesNotMatch(reading[0].sql, /JOIN|vn_stat/);
    assert.deepEqual(reading[0].params, ['2026-11-24']);
});

test('selects UCS by default or the given right codes, and stops early on an empty day', async () => {
    const ucs = fakePool();
    assert.deepEqual(await getOpenVisits(ucs, '2026-11-24'), []);
    assert.equal(ucs.calls.length, 1);
    assert.match(ucs.calls[0].sql, /hipdata_code\) = 'UCS'/);

    const other = fakePool();
    await getOpenVisits(other, '2026-11-24', { pttypes: ['16', '43'] });
    assert.match(other.calls[0].sql, /v\.pttype IN \(\?\)/);
    assert.deepEqual(other.calls[0].params, ['2026-11-24', ['16', '43']]);
});

test('summary counts, sums and ranks groups, naming the ones without a value', () => {
    const summary = summarizeOpenVisits([
        visit('1', 'a', '10.50', 'ER'),
        visit('2', 'b', 20, 'OPD'),
        visit('3', 'c', 30, 'OPD'),
        visit('4', 'd', 5, null)
    ], { limit: 2 });
    assert.equal(summary.count, 4);
    assert.equal(summary.money, 65.5);
    assert.deepEqual(summary.groups.map(g => [g.group_key, g.count, g.total_money]), [['OPD', 2, 50], ['ER', 1, 10.5]]);
    assert.equal(summarizeOpenVisits([visit('1', 'a', 1, null)]).groups[0].group_label, 'ไม่ระบุแผนก');
});
