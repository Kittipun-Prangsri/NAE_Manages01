// ทดสอบ SQL "ค้างปิดสิทธิ" กับ HOSxP จริงแบบจำกัดเวลา (อ่านอย่างเดียว)
//
//   node scripts/check-open-endpoints.js              วันเมื่อวาน
//   node scripts/check-open-endpoints.js 2026-11-24   วันที่ระบุ
//
// - ไม่ยอมรันในเวลาราชการ (จ.-ศ. 07:00-17:00) เว้นแต่ใส่ --force
// - ไม่เริ่มถ้ามีงานอื่นรอ table lock อยู่
// - รันทีละคำสั่ง เกิน 5 วินาทีจะสั่ง KILL บนฐานข้อมูลแล้วหยุดทันที
//   (timeout ฝั่งโปรแกรมอย่างเดียวไม่ได้หยุด query บนฐานข้อมูล)
// - แสดงเฉพาะจำนวนและเวลา ไม่แสดงข้อมูลผู้ป่วย
import fs from 'fs';
import { hosxpPool } from '../backend/db.js';
import { getOpenVisits, summarizeOpenVisits } from '../backend/openEndpoints.js';
import { ENDPOINT_PTTYPES } from '../backend/endpointRights.js';

const LIMIT_MS = 5000;
const args = process.argv.slice(2);
const date = args.find(arg => /^\d{4}-\d{2}-\d{2}$/.test(arg))
    || new Date(Date.now() - 864e5).toLocaleDateString('sv', { timeZone: 'Asia/Bangkok' });

function isWorkingHours(now = new Date()) {
    const local = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
    return local.getDay() >= 1 && local.getDay() <= 5 && local.getHours() >= 7 && local.getHours() < 17;
}

/** Runs one statement and kills it on the server if it takes longer than LIMIT_MS. */
async function guarded(sql, params) {
    const connection = await hosxpPool.getConnection();
    let killed = false;
    let timer;
    try {
        const [[{ id }]] = await connection.query('SELECT CONNECTION_ID() AS id');
        const started = Date.now();
        timer = setTimeout(() => {
            killed = true;
            hosxpPool.query(`KILL QUERY ${Number(id)}`)
                .catch(err => console.error(`!!! KILL ${id} ไม่สำเร็จ: ${err.message} — แจ้งผู้ดูแลฐานข้อมูล`));
        }, LIMIT_MS);
        const result = await connection.query(sql, params);
        if (killed) throw new Error('killed');
        console.log(`   ${String(Date.now() - started).padStart(5)} ms  ${result[0].length} แถว  ${sql.replace(/\s+/g, ' ').slice(0, 55)}…`);
        return result;
    } catch (error) {
        if (killed) throw new Error(`เกิน ${LIMIT_MS} ms จึงสั่ง KILL แล้ว: ${sql.replace(/\s+/g, ' ').slice(0, 80)}…`);
        throw error;
    } finally {
        clearTimeout(timer);
        connection.release();
    }
}

/** The rights-table statement exactly as the server has it, to EXPLAIN (not run). */
function rightsTableSql() {
    const source = fs.readFileSync(new URL('../backend/server.js', import.meta.url), 'utf8');
    const route = source.slice(source.indexOf("app.get('/api/tracking/rights-table'"));
    return /hosxpPool\.query\(\s*`([\s\S]*?)`/.exec(route)[1];
}

async function main() {
    if (isWorkingHours() && !args.includes('--force')) {
        throw new Error('อยู่ในเวลาราชการ (จ.-ศ. 07:00-17:00) ให้รันหลังเลิกงาน');
    }
    const [threads] = await hosxpPool.query('SHOW FULL PROCESSLIST');
    const waiting = threads.filter(thread => /lock/i.test(thread.State || '')).length;
    if (waiting > 0) throw new Error(`มีงานรอ table lock อยู่ ${waiting} รายการ ยังไม่ควรทดสอบ`);

    const pool = { query: guarded };
    console.log(`ทดสอบข้อมูลวันที่ ${date}`);
    console.log('1) สิทธิ UCS');
    const ucs = summarizeOpenVisits(await getOpenVisits(pool, date), { limit: 3 });
    console.log(`   => ค้างปิดสิทธิ ${ucs.count} ราย รวม ${ucs.money.toFixed(2)} บาท`);
    console.log('2) อปท./การรถไฟ');
    const other = summarizeOpenVisits(await getOpenVisits(pool, date, { pttypes: ENDPOINT_PTTYPES }));
    console.log(`   => ค้างปิดสิทธิ ${other.count} ราย รวม ${other.money.toFixed(2)} บาท`);
    console.log('3) ตรวจคำสั่งของตารางหน้าเว็บด้วย EXPLAIN (ไม่รันจริง)');
    await guarded(`EXPLAIN ${rightsTableSql()}`, [date]);
    console.log('ผ่านทั้งหมด');
}

main()
    .then(() => process.exit(0))
    .catch(error => {
        console.error(`หยุดทดสอบ: ${error.message}`);
        process.exit(1);
    });
