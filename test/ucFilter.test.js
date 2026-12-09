import test from 'node:test';
import assert from 'node:assert/strict';
import { appState } from '../frontend/state.js';
import { getFilteredAndSortedTrackerData } from '../frontend/tracker.js';
import { isUcRight } from '../frontend/utils.js';

function useState(t, { raw = [], live = [], filter = null, search = '' }) {
    const keys = ['rawTableData', 'lgoTableData', 'trackerDashboardFilter', 'trackerSearchFilter', 'trackerSortBy'];
    const previous = Object.fromEntries(keys.map(key => [key, appState[key]]));
    t.after(() => Object.assign(appState, previous));
    Object.assign(appState, { rawTableData: raw, lgoTableData: live, trackerDashboardFilter: filter, trackerSearchFilter: search, trackerSortBy: '' });
}
const vns = rows => rows.map(item => item.vn).sort();
const row = (vn, pcode, color_status, uc_money, department = 'OPD') => ({ vn, pcode, color_status, uc_money, department });

test('both spellings of the UC right count, other rights do not', () => {
    for (const pcode of ['UCS', 'UC', 'ucs', ' UCS ']) assert.equal(isUcRight(pcode), true, pcode);
    for (const pcode of ['LGO', 'OFC', 'SSS', 'A2', '', null, undefined]) assert.equal(isUcRight(pcode), false, String(pcode));
});

test('without live rows, the drill-down uses the synced rows of the clicked department', t => {
    useState(t, {
        raw: [
            row('1', 'UCS', 'RED', 100),
            row('2', 'UCS', 'YELLOW', 0),
            row('3', 'UCS', 'GREEN', 50),
            row('4', 'LGO', 'RED', 70),
            row('5', 'UCS', 'RED', 80, 'ER')
        ]
    });
    const visits = mode => {
        appState.trackerDashboardFilter = { type: 'department', value: 'OPD', mode };
        return vns(getFilteredAndSortedTrackerData());
    };

    assert.deepEqual(visits('uc-pending'), ['1', '2']);
    assert.deepEqual(visits('uc-debtor'), ['1', '3']);
});

test('with live rows, the pending drill-down follows the server flag and the exact group', t => {
    useState(t, {
        // The sync is stale: it still shows visit 2 as open.
        raw: [row('2', 'UCS', 'RED', 100)],
        live: [
            { vn: '1', department: 'ห้องตรวจ', uc_pending: true },
            { vn: '2', department: 'ห้องตรวจ', uc_pending: false },
            { vn: '3', department: 'ห้องตรวจ 2', uc_pending: true },
            { vn: '4', department: null, uc_pending: true }
        ],
        filter: { type: 'department', value: 'ห้องตรวจ', mode: 'uc-pending' }
    });
    assert.deepEqual(vns(getFilteredAndSortedTrackerData()), ['1']);

    appState.trackerDashboardFilter = { type: 'department', value: 'ไม่ระบุแผนก', mode: 'uc-pending' };
    assert.deepEqual(vns(getFilteredAndSortedTrackerData()), ['4']);
});

test('status cards and search filter the live rows through the synced row of the same VN', t => {
    useState(t, {
        raw: [{ vn: '1', color_status: 'YELLOW', full_name: 'สมชาย ใจดี' }, { vn: '2', color_status: 'GREEN', full_name: 'สมหญิง' }],
        live: [{ vn: '1', color_status: 'RED', cid: '111' }, { vn: '2', color_status: 'RED', cid: '222' }],
        filter: { type: 'status', value: 'YELLOW' }
    });
    assert.deepEqual(vns(getFilteredAndSortedTrackerData()), ['1']);

    appState.trackerDashboardFilter = null;
    appState.trackerSearchFilter = 'สมหญิง';
    assert.deepEqual(vns(getFilteredAndSortedTrackerData()), ['2']);
    appState.trackerSearchFilter = '111';
    assert.deepEqual(vns(getFilteredAndSortedTrackerData()), ['1']);
});
