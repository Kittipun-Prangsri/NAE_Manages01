import test from 'node:test';
import assert from 'node:assert/strict';
import { appState } from '../frontend/state.js';
import { getFilteredAndSortedTrackerData } from '../frontend/tracker.js';
import { isUcRight } from '../frontend/utils.js';

test('both spellings of the UC right count, other rights do not', () => {
    for (const pcode of ['UCS', 'UC', 'ucs', ' UCS ']) assert.equal(isUcRight(pcode), true, pcode);
    for (const pcode of ['LGO', 'OFC', 'SSS', 'A2', '', null, undefined]) assert.equal(isUcRight(pcode), false, String(pcode));
});

test('group insight drill-down keeps UCS visits of the clicked department', t => {
    const previous = { rows: appState.rawTableData, filter: appState.trackerDashboardFilter };
    t.after(() => {
        appState.rawTableData = previous.rows;
        appState.trackerDashboardFilter = previous.filter;
    });
    const row = (vn, pcode, color_status, uc_money, department = 'OPD') => ({ vn, pcode, color_status, uc_money, department });
    appState.rawTableData = [
        row('1', 'UCS', 'RED', 100),
        row('2', 'UCS', 'YELLOW', 0),
        row('3', 'UCS', 'GREEN', 50),
        row('4', 'LGO', 'RED', 70),
        row('5', 'UCS', 'RED', 80, 'ER')
    ];
    const visits = mode => {
        appState.trackerDashboardFilter = { type: 'department', value: 'OPD', mode };
        return getFilteredAndSortedTrackerData().map(item => item.vn).sort();
    };

    assert.deepEqual(visits('uc-pending'), ['1', '2']);
    assert.deepEqual(visits('uc-debtor'), ['1', '3']);
});
