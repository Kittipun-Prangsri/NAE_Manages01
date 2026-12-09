// The one definition of "ค้างปิดสิทธิ" used by the web summary, the web table and
// the LINE reports: a visit with UC money, not admitted, not pt_subtype 1, and
// with no endpoint recorded (an EP/ENDPOINT claim in temp_authen_code, or
// EP/ENDPOINT in visit_pttype.pttype_note).  No database import: callers pass
// their HOSxP pool.
//
// temp_authen_code has no index besides its id, and HOSxP locks whole tables
// while reading.  So it is read once, on its own, and matched here.  Never join
// it per visit in a subquery: that scans the table once for every visit and
// blocks the hospital's other work meanwhile.

const visitsSql = byPttype => `SELECT v.vn, v.cid, v.pttype, v.uc_money,
        NULLIF(TRIM(CONVERT(k.department USING utf8)), '') AS department,
        NULLIF(TRIM(CONVERT(t.name USING utf8)), '') AS subdistrict
    FROM vn_stat v
    LEFT JOIN ovst ov ON ov.vn = v.vn
    LEFT JOIN kskdepartment k ON k.depcode = ov.main_dep
    LEFT JOIN pttype py ON py.pttype = v.pttype
    LEFT JOIN patient p ON p.hn = v.hn
    LEFT JOIN thaiaddress t ON t.chwpart = p.chwpart AND t.amppart = p.amppart AND t.tmbpart = p.tmbpart
    WHERE v.vstdate = ?
      AND ${byPttype ? 'v.pttype IN (?)' : "UPPER(py.hipdata_code) = 'UCS'"}
      AND COALESCE(ov.pt_subtype, '') <> '1'
      AND ov.an IS NULL
      AND COALESCE(v.uc_money, 0) > 0`;

const CLOSED_BY_CLAIM_SQL = `SELECT DISTINCT cid FROM temp_authen_code
    WHERE dateser = ?
      AND status_use <> 'C'
      AND flag = 'D'
      AND claimcode IS NOT NULL
      AND UPPER(authen_code_type) IN ('EP', 'ENDPOINT')`;

const CLOSED_BY_NOTE_SQL = `SELECT vp.vn FROM vn_stat v
    INNER JOIN visit_pttype vp ON vp.vn = v.vn
    WHERE v.vstdate = ?
      AND UPPER(TRIM(vp.pttype_note)) IN ('EP', 'ENDPOINT')`;

/**
 * Visits of one day whose endpoint is still open, one row per VN.
 * Default: the UCS right.  pttypes: those HOSxP right codes instead.
 */
export async function getOpenVisits(pool, visitDate, { pttypes = null } = {}) {
    const [visits] = await pool.query(visitsSql(Boolean(pttypes)), pttypes ? [visitDate, pttypes] : [visitDate]);
    if (!visits.length) return [];
    const [claimed] = await pool.query(CLOSED_BY_CLAIM_SQL, [visitDate]);
    const [noted] = await pool.query(CLOSED_BY_NOTE_SQL, [visitDate]);
    const closedCids = new Set(claimed.map(row => String(row.cid)));
    const closedVns = new Set(noted.map(row => String(row.vn)));
    const open = new Map();
    for (const visit of visits) {
        if (!closedCids.has(String(visit.cid)) && !closedVns.has(String(visit.vn))) open.set(String(visit.vn), visit);
    }
    return [...open.values()];
}

/**
 * Totals of open visits and their largest groups.
 * field: 'department' or 'subdistrict'; emptyLabel names visits without one.
 */
export function summarizeOpenVisits(visits, { field = 'department', emptyLabel = 'ไม่ระบุแผนก', limit = 10 } = {}) {
    const groups = new Map();
    let money = 0;
    for (const visit of visits) {
        const name = visit[field] || emptyLabel;
        const group = groups.get(name) || { group_key: name, group_label: name, count: 0, total_money: 0 };
        group.count += 1;
        group.total_money += Number(visit.uc_money || 0);
        groups.set(name, group);
        money += Number(visit.uc_money || 0);
    }
    return {
        count: visits.length,
        money,
        groups: [...groups.values()]
            .sort((a, b) => b.count - a.count || b.total_money - a.total_money)
            .slice(0, limit)
    };
}
