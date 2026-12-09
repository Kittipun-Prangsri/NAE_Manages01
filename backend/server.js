import dns from 'dns';
const originalLookup = dns.lookup;
dns.lookup = function(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    } else if (typeof options === 'number') {
        options = { family: options };
    }
    options = options || {};
    options.family = 4;
    return originalLookup(hostname, options, callback);
};

import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import * as xlsx from 'xlsx';
import { checkConnections, trackerPool, hosxpPool } from './db.js';
import { initInternalDb } from './initDb.js';
import { verifyUserLogin, authenticateToken } from './auth.js';
import { getHosxpVisits, saveTrackingResults, runHosxpSync, checkNhsoStatusViaApi, getHosxpTotalVisits, getLiveDashboardGeo, getLiveDashboardDeps, getHosxpSummaryStats, DEFAULT_HIPDATA_CODES, DEFAULT_HIPDATA_SQL_LIST } from './dataService.js';
import { processCrossCheck } from './crossCheckLogic.js';
import { isReadOnlySql, hasMultipleStatements, replaceGrafanaMacros } from './queryUtils.js';
import { extractQueryDate } from './dateInput.js';
import { isValidDateString, isValidTimeString, normalizeChannels, normalizeReportTypes } from './validation.js';
import { writeAuditLog } from './auditLog.js';
import { getMappingFields, inferExcelMapping, getMissingRequiredFields, normalizeExcelRows } from './excelMapping.js';
import { decryptNotificationToken, encryptNotificationToken, isEncryptedNotificationToken } from './notificationCredentials.js';
import { acquireSchedulerLock, createSchedulerHolderId, releaseSchedulerLock } from './schedulerLock.js';
import { createCorsOptions, getExcelUploadLimitBytes } from './securityConfig.js';
import { getRuntimeConfigurationStatus } from './runtimeConfig.js';
import { applySecurityHeaders, isPublicScreenshotAccessEnabled } from './securityPolicy.js';
import cron from 'node-cron';
import { captureAndNotify } from '../jobs/capture-grafana.js';
import { downloadNhsoReport, cleanOldDownloads } from '../jobs/download-nhso.js';
import { thaidAppLink } from '../jobs/thaidLogin.js';
import { buildOtherRightsFlexContents, getOtherRightsPending, isEndpointRight } from './endpointRights.js';
import { bangkokNowHHMM } from './endpointCandidates.js';
import { createTelegramLink, ensureUserAccessColumns, getEndpointAccess } from './telegramLink.js';
import { ensureLogTable as ensureEndpointLogTable, listAuthenCases, listManualEndpointCases, recordManualEndpoint, runEndpointBatch } from '../jobs/nhso-endpoint.js';
import { keepAliveNhsoSession, getNhsoSessionStatusInfo } from '../jobs/keep-alive-nhso.js';
import visitRoutes from './routes/visitRoutes.js';
import logger from './logger.js';
import { captureRawBody, checkLineSignature } from './lineSignature.js';
import { alertAdmin, alertLineReplyFailed, describeLineError } from './alerts.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
// Dashboard modules are opt-in while their HOSxP queries, custom SQL, and
// embedded Grafana view are paused to reduce server and database load.
const DASHBOARD_MODULES_ENABLED = process.env.ENABLE_DASHBOARD_MODULES === 'true';
// Sync still imports and updates data when this is false; only the optional
// post-sync summary, screenshot, and notification delivery are skipped.
const SYNC_REPORTS_ENABLED = process.env.ENABLE_SYNC_REPORTS === 'true';
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fileSize: getExcelUploadLimitBytes() }
});

// Middleware
app.disable('x-powered-by');
app.use(applySecurityHeaders);
app.use(cors(createCorsOptions()));
app.use(express.json({ limit: '1mb', verify: captureRawBody }));

function requireDashboardModulesEnabled(req, res, next) {
    if (DASHBOARD_MODULES_ENABLED) return next();
    return res.status(503).json({
        success: false,
        message: 'ส่วนแดชบอร์ดถูกปิดใช้งานชั่วคราวเพื่อลดการใช้ทรัพยากรระบบ'
    });
}

function requireSyncReportsEnabled(req, res, next) {
    if (SYNC_REPORTS_ENABLED) return next();
    return res.status(503).json({
        success: false,
        message: 'การส่งรายงาน Sync ถูกปิดใช้งานชั่วคราว'
    });
}

// Visit routes
app.use('/api/visits', authenticateToken, visitRoutes);

// Serve specific frontend files
app.get('/app.js', (req, res) => res.sendFile(path.join(__dirname, '../frontend/app.js')));
app.get('/api.js', (req, res) => res.sendFile(path.join(__dirname, '../frontend/api.js')));
app.get('/ui.js', (req, res) => res.sendFile(path.join(__dirname, '../frontend/ui.js')));
app.get('/utils.js', (req, res) => res.sendFile(path.join(__dirname, '../frontend/utils.js')));
app.get('/style.css', (req, res) => res.sendFile(path.join(__dirname, '../frontend/style.css')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, '../frontend/public/favicon.ico')));
app.get('/favicon.svg', (req, res) => res.sendFile(path.join(__dirname, '../frontend/public/favicon.svg')));

// Serve the main index.html for the root route in both development and production
app.get('/', (req, res) => {
    const distIndex = path.join(__dirname, '../dist/index.html');
    const isProductionOrPm2 = process.env.NODE_ENV === 'production' || typeof process.env.pm_id !== 'undefined';
    if (isProductionOrPm2 && fs.existsSync(distIndex)) {
        res.sendFile(distIndex);
    } else {
        res.sendFile(path.join(__dirname, '../frontend/index.html'));
    }
});

// Serve static files from 'dist' if they exist (in production or running under PM2)
const distPath = path.join(__dirname, '../dist');
if (process.env.NODE_ENV === 'production' || typeof process.env.pm_id !== 'undefined') {
    if (fs.existsSync(distPath)) {
        app.use(express.static(distPath));
    }
}

// Screenshots can contain patient data. Keep them behind JWT authentication by
// default; explicitly opt in only when an external messaging provider needs a public URL.
const screenshotAccess = isPublicScreenshotAccessEnabled() ? (req, res, next) => next() : authenticateToken;
app.use('/screenshots', screenshotAccess, express.static(path.join(__dirname, '../screenshots')));
app.use('/screenshots', screenshotAccess, express.static(path.join(__dirname, '../jobs/screenshots')));

let currentSyncStatus = {
    status: 'idle',
    step: '',
    message: '',
    qrCodeUrl: '',
    error: null,
    visitDate: null,
    startedAt: null
};

function checkSyncStatusTimeout() {
    if (currentSyncStatus.status === 'running' && currentSyncStatus.startedAt) {
        const diffMs = Date.now() - new Date(currentSyncStatus.startedAt).getTime();
        if (diffMs > 15 * 60 * 1000) { // 15 minutes timeout
            logger.warn('⚠️ Sync process has timed out (exceeded 15 minutes). Resetting to idle.');
            currentSyncStatus = {
                status: 'failed',
                step: 'timeout',
                message: 'กระบวนการซิงก์ข้อมูลหมดเวลาการทำงาน (เกิน 15 นาที)',
                qrCodeUrl: '',
                error: 'Timeout',
                visitDate: null,
                startedAt: null
            };
        }
    }
}

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS || 8);
const RIGHT_CARD_DEFINITIONS = Object.freeze([
    { key: 'comptroller_general', label: 'เบิกจ่ายตรงกรมบัญชีกลาง', pttypeSppIds: [1] },
    { key: 'agency_reimburse', label: 'เบิกต้นสังกัด', pttypeSppIds: [11] },
    { key: 'local_government', label: 'เบิกจ่ายตรง อปท.', pttypeSppIds: [7] },
    { key: 'ucs_goldcard', label: 'บัตรทอง', pttypeSppIds: [3, 4] },
    { key: 'migrant', label: 'คนต่างด้าว', pttypeSppIds: [5, 8] },
    { key: 'stateless', label: 'ผู้มีปัญหาสถานะและสิทธิ', pttypeSppIds: [10] },
    { key: 'social_security', label: 'บัตรประกันสังคม', pttypeSppIds: [2] },
    { key: 'motor_insurance', label: 'พรบ.ผู้ประสบภัยจากรถ', pttypeSppIds: [9] },
    { key: 'self_pay', label: 'อื่นๆ (ชำระเงินเอง)', pttypeSppIds: [6] }
]);

// The live dashboard is refreshed by every open browser.  Coalesce identical
// requests for a short window so several viewers do not repeatedly run the
// same expensive HOSxP aggregates at once.
const LIVE_DASHBOARD_CACHE_TTL_MS = Math.min(
    Math.max(Number(process.env.LIVE_DASHBOARD_CACHE_TTL_MS || 20000), 5000),
    60000
);
const liveDashboardCache = new Map();

async function getCachedLiveDashboardData(visitDate) {
    const now = Date.now();
    const cached = liveDashboardCache.get(visitDate);
    if (cached?.data && cached.expiresAt > now) return cached.data;
    if (cached?.inFlight) return cached.inFlight;

    const inFlight = (async () => {
        const [geoData, depData, hosxpStats, pendingResult] = await Promise.all([
            getLiveDashboardGeo(visitDate),
            getLiveDashboardDeps(visitDate),
            getHosxpTotalVisits(visitDate),
            trackerPool.query(
                "SELECT COUNT(*) as pending_count FROM visit_tracking WHERE visit_date = ? AND color_status IN ('RED', 'YELLOW')",
                [visitDate]
            )
        ]);
        const [[{ pending_count }]] = pendingResult;
        const data = {
            success: true,
            visit_date: visitDate,
            geoData,
            depData,
            hosxpStats,
            pending_count: pending_count || 0
        };
        liveDashboardCache.set(visitDate, { data, expiresAt: Date.now() + LIVE_DASHBOARD_CACHE_TTL_MS });
        return data;
    })();

    liveDashboardCache.set(visitDate, { inFlight, expiresAt: 0 });
    try {
        return await inFlight;
    } catch (error) {
        // Do not cache a failed query; the next request may recover once HOSxP
        // is reachable again.
        liveDashboardCache.delete(visitDate);
        throw error;
    }
}

function buildNumericSqlCondition(values) {
    const normalizedValues = values
        .map(value => Number(value))
        .filter(value => Number.isInteger(value) && value > 0);
    if (normalizedValues.length === 0) {
        throw new Error('Right card pttype_spp_id mapping is empty');
    }
    if (normalizedValues.length === 1) return `= ${normalizedValues[0]}`;
    return `IN (${normalizedValues.join(', ')})`;
}

function buildRightCardCountColumn(definition) {
    if (!/^[a-z0-9_]+$/i.test(definition.key)) {
        throw new Error(`Invalid right card key: ${definition.key}`);
    }
    return `COUNT(DISTINCT CASE WHEN py.pttype_spp_id ${buildNumericSqlCondition(definition.pttypeSppIds)} THEN v.hn ELSE NULL END) AS ${definition.key}`;
}

function isLoginRateLimited(key) {
    const now = Date.now();
    const current = loginAttempts.get(key) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (now > current.resetAt) {
        loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
        return false;
    }
    current.count += 1;
    loginAttempts.set(key, current);
    return current.count > LOGIN_MAX_ATTEMPTS;
}

function resetLoginAttempts(key) {
    loginAttempts.delete(key);
}

async function createSyncRun(source, visitDate, username, req = null) {
    try {
        const [result] = await trackerPool.query(
            'INSERT INTO sync_runs (source, visit_date, username, status) VALUES (?, ?, ?, "running")',
            [source, visitDate, username || null]
        );
        await writeAuditLog(req, 'sync_started', 'sync_run', result.insertId, { source, visitDate });
        return result.insertId;
    } catch (error) {
        logger.error('❌ Failed to create sync run audit:', error.message);
        return null;
    }
}

async function finishSyncRun(id, status, totalRecords, message, error = null, req = null) {
    if (!id) return;
    try {
        await trackerPool.query(
            'UPDATE sync_runs SET status = ?, total_records = ?, message = ?, error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?',
            [status, totalRecords || 0, message || null, error || null, id]
        );
        await writeAuditLog(req, `sync_${status}`, 'sync_run', id, { totalRecords: totalRecords || 0, message, error });
    } catch (dbError) {
        logger.error('❌ Failed to update sync run audit:', dbError.message);
    }
}

// Telegram buttons only accept https links: this page hands the phone the
// ThaiD app link (the same cdt:// link the QR encodes).  Public on purpose;
// the transaction id is single-use and expires in about a minute.
app.get('/api/thaid-open', (req, res) => {
    const tx = String(req.query.tx || '');
    if (!/^[0-9a-f-]{36}$/i.test(tx)) return res.status(400).send('ลิงก์ไม่ถูกต้อง');
    const appLink = thaidAppLink(tx);
    res.set('Cache-Control', 'no-store');
    res.type('html').send(`<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>เปิดแอป ThaiD</title></head>
<body style="font-family:sans-serif;text-align:center;padding:48px 20px;background:#f8fafc;color:#0f172a">
<h2 style="margin:0 0 8px">กำลังเปิดแอป ThaiD…</h2>
<p style="color:#475569">ถ้าแอปไม่เปิดเอง กดปุ่มด้านล่าง (ลิงก์ใช้ได้ประมาณ 1 นาที)</p>
<a href="${appLink}" style="display:inline-block;margin-top:16px;padding:14px 28px;border-radius:12px;background:#1d4ed8;color:#fff;text-decoration:none;font-size:18px">เปิดแอป ThaiD</a>
<script>location.href = ${JSON.stringify(appLink)};</script>
</body></html>`);
});

app.get('/api/health', async (req, res) => {
    const health = {
        success: true,
        uptime: process.uptime(),
        backgroundJobs: process.env.ENABLE_SERVER_BACKGROUND_JOBS === 'true' ? 'server-enabled' : 'worker-only',
        configuration: getRuntimeConfigurationStatus(),
        database: {
            tracker: false,
            hosxp: false
        }
    };

    try {
        await trackerPool.query('SELECT 1');
        health.database.tracker = true;
    } catch (error) {
        health.success = false;
        health.trackerError = error.message;
    }

    try {
        await hosxpPool.query('SELECT 1');
        health.database.hosxp = true;
    } catch (error) {
        health.success = false;
        health.hosxpError = error.message;
    }

    if (process.env.NODE_ENV === 'production' && !health.configuration.valid) {
        health.success = false;
    }

    res.status(health.success ? 200 : 503).json(health);
});

// Check DB Connections and Init Table
checkConnections().then(() => {
    initInternalDb();
});

// --- Auth Routes ---
app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ message: 'กรุณากรอกชื่อผู้ใช้งานและรหัสผ่าน' });
    const rateLimitKey = `${req.ip}:${username}`;
    if (isLoginRateLimited(rateLimitKey)) {
        return res.status(429).json({ message: 'พยายามเข้าสู่ระบบถี่เกินไป กรุณารอสักครู่แล้วลองใหม่' });
    }
    const result = await verifyUserLogin(username, password);
    if (result.success) {
        resetLoginAttempts(rateLimitKey);
        await writeAuditLog({ user: result.user, ip: req.ip, headers: req.headers }, 'login_success', 'session', username, { role: result.user?.role });
        return res.json(result);
    }
    res.status(401).json({ message: result.message });
});

// Helper to reply LINE message using Flex Report (Free)
async function sendLineReplyFlexSummary(replyToken, queryDate, targetId = null) {
    if (process.env.DISABLE_NOTIFICATIONS === 'true') {
        logger.info('ℹ️ LINE Flex summary reply is globally disabled via DISABLE_NOTIFICATIONS=true.');
        return;
    }
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
    if (!token || token === 'your_line_token_here') {
        logger.error('❌ LINE token not configured.');
        return;
    }
    
    try {
        let total_visits = 0;
        let total_money = 0;
        let not_imported_count = 0;
        let authen_count = 0;
        let rights = [];
        let ucs_total = 0;
        let ucs_departments = [];
        let service_total_count = 0;
        let dbErrorOccurred = false;
        let dataSourceLabel = 'Synced Tracking DB';

        const queryWithTimeout = (promise, ms = 5000) => {
            return Promise.race([
                promise,
                new Promise((_, reject) => setTimeout(() => reject(new Error(`DB Query Timeout (${ms}ms)`)), ms))
            ]);
        };

        // 1. Try live HOSxP DB (Smart Groupinsights) first for real-time up-to-the-minute current data
        if (hosxpPool) {
            try {
                const [
                    [[vRows]],
                    [[sRows]],
                    [[nRows]],
                    [[aRows]],
                    [rRows],
                    [dRows]
                ] = await queryWithTimeout(Promise.all([
                    hosxpPool.query(
                        `SELECT COUNT(DISTINCT v.vn) as total_visits, COALESCE(SUM(v.uc_money), 0) AS total_money
                         FROM vn_stat v
                         LEFT JOIN ovst ov ON ov.vn = v.vn
                         LEFT JOIN temp_authen_code td ON td.cid = v.cid
                            AND td.status_use <> 'C'
                            AND td.dateser = v.vstdate
                            AND td.flag = 'D'
                         LEFT JOIN pttype py ON py.pttype = v.pttype
                         WHERE v.vstdate = ?
                           AND UPPER(py.hipdata_code) = 'UCS'
                           AND COALESCE(ov.pt_subtype, '') <> '1'
                           AND ov.an IS NULL
                           AND (td.claimcode IS NULL OR td.authen_code_type IS NULL OR UPPER(td.authen_code_type) NOT IN ('EP', 'ENDPOINT'))
                           AND COALESCE(v.uc_money, 0) > 0`,
                        [queryDate]
                    ),
                    hosxpPool.query(
                        `SELECT COUNT(DISTINCT v.vn) as service_total 
                         FROM vn_stat v
                         WHERE v.vstdate = ?`,
                        [queryDate]
                    ),
                    hosxpPool.query(
                        `SELECT COUNT(DISTINCT v.vn) AS not_imported_count
                         FROM vn_stat v
                         LEFT JOIN ovst ov ON ov.vn = v.vn
                         LEFT JOIN temp_authen_code td ON td.cid = v.cid
                            AND td.status_use <> 'C'
                            AND td.dateser = v.vstdate
                            AND td.flag = 'D'
                         LEFT JOIN pttype py ON py.pttype = v.pttype
                         WHERE v.vstdate = ?
                           AND UPPER(py.hipdata_code) = 'UCS'
                           AND COALESCE(ov.pt_subtype, '') <> '1'
                           AND ov.an IS NULL
                           AND td.claimcode IS NULL`,
                        [queryDate]
                    ),
                    hosxpPool.query(
                        `SELECT COUNT(DISTINCT v.vn) AS authen_count
                         FROM vn_stat v
                         INNER JOIN temp_authen_code td ON td.cid = v.cid
                            AND td.status_use <> 'C'
                            AND td.dateser = v.vstdate
                            AND td.flag = 'D'
                         LEFT JOIN pttype py ON py.pttype = v.pttype
                         WHERE v.vstdate = ?
                           AND UPPER(py.hipdata_code) = 'UCS'
                           AND td.claimcode IS NOT NULL`,
                        [queryDate]
                    ),
                    hosxpPool.query(
                        `SELECT 
                            CASE 
                                WHEN py.pttype_spp_id = 1 THEN 'เบิกจ่ายตรงกรมบัญชีกลาง'
                                WHEN py.pttype_spp_id = 11 THEN 'เบิกต้นสังกัด'
                                WHEN py.pttype_spp_id = 7 THEN 'เบิกจ่ายตรง อปท.'
                                WHEN py.pttype_spp_id IN (3, 4) THEN 'บัตรทอง'
                                WHEN py.pttype_spp_id IN (5, 8) THEN 'คนต่างด้าว'
                                WHEN py.pttype_spp_id = 10 THEN 'ผู้มีปัญหาสถานะและสิทธิ'
                                WHEN py.pttype_spp_id = 2 THEN 'บัตรประกันสังคม'
                                WHEN py.pttype_spp_id = 9 THEN 'พรบ.ผู้ประสบภัยจากรถ'
                                WHEN py.pttype_spp_id = 6 THEN 'อื่นๆ (ชำระเงินเอง)'
                                ELSE COALESCE(NULLIF(TRIM(CONVERT(py.name USING utf8)), ''), 'ไม่ระบุสิทธิ')
                            END as right_name,
                            COUNT(DISTINCT v.vn) as cnt
                         FROM vn_stat v
                         LEFT OUTER JOIN pttype py ON py.pttype = v.pttype
                         LEFT OUTER JOIN ovst ov ON ov.vn = v.vn
                         WHERE v.vstdate = ?
                           AND COALESCE(ov.pt_subtype, '') <> '1'
                           AND ov.an IS NULL
                         GROUP BY right_name
                         ORDER BY cnt DESC
                         LIMIT 3`,
                        [queryDate]
                    ),
                    hosxpPool.query(
                        `SELECT COALESCE(NULLIF(TRIM(CONVERT(k.department USING utf8)), ''), 'ไม่ระบุจุดบริการ') as dept_name, COUNT(DISTINCT v.vn) as cnt
                         FROM vn_stat v
                         LEFT JOIN ovst ov ON ov.vn = v.vn
                         LEFT JOIN kskdepartment k ON k.depcode = ov.main_dep
                         LEFT JOIN temp_authen_code td ON td.cid = v.cid
                            AND td.status_use <> 'C'
                            AND td.dateser = v.vstdate
                            AND td.flag = 'D'
                         LEFT JOIN pttype py ON py.pttype = v.pttype
                         WHERE v.vstdate = ?
                           AND UPPER(py.hipdata_code) = 'UCS'
                           AND COALESCE(ov.pt_subtype, '') <> '1'
                           AND ov.an IS NULL
                           AND (td.claimcode IS NULL OR td.authen_code_type IS NULL OR UPPER(td.authen_code_type) NOT IN ('EP', 'ENDPOINT'))
                           AND COALESCE(v.uc_money, 0) > 0
                         GROUP BY dept_name
                         ORDER BY cnt DESC
                         LIMIT 3`,
                        [queryDate]
                    )
                ]), 5000);

                service_total_count = sRows?.service_total || 0;
                if (service_total_count > 0 || vRows?.total_visits > 0) {
                    total_visits = vRows?.total_visits || 0;
                    total_money = Number(vRows?.total_money || 0);
                    ucs_total = total_visits;
                    not_imported_count = nRows?.not_imported_count || 0;
                    authen_count = aRows?.authen_count || 0;
                    rights = rRows || [];
                    ucs_departments = dRows || [];
                    dataSourceLabel = 'HOSxP Live DB (Smart Groupinsights)';
                }
            } catch (hosxpErr) {
                logger.warn(`⚠️ HOSxP Live DB query failed in sendLineReplyFlexSummary: ${hosxpErr.stack || hosxpErr.message}`);
                dbErrorOccurred = true;
            }
        }

        // 2. If HOSxP returned no records or failed, fallback to internal visit_tracking table (synced data)
        if (service_total_count === 0) {
            try {
                const [[sRows]] = await queryWithTimeout(trackerPool.query(
                    `SELECT COUNT(*) as service_total FROM visit_tracking WHERE visit_date = ? AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')`,
                    [queryDate]
                ), 3000);
                service_total_count = sRows?.service_total || 0;

                if (service_total_count > 0) {
                    const [
                        [[vRows]],
                        [[mRows]],
                        [[nRows]],
                        [[aRows]],
                        [rRows],
                        [dRows]
                    ] = await queryWithTimeout(Promise.all([
                        trackerPool.query(
                            `SELECT COUNT(*) as total_visits FROM visit_tracking WHERE visit_date = ? AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS') AND color_status IN ('RED', 'YELLOW') AND COALESCE(uc_money, 0) > 0`,
                            [queryDate]
                        ),
                        trackerPool.query(
                            `SELECT COALESCE(SUM(uc_money), 0) AS total_money FROM visit_tracking WHERE visit_date = ? AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS') AND color_status IN ('RED', 'YELLOW') AND COALESCE(uc_money, 0) > 0`,
                            [queryDate]
                        ),
                        trackerPool.query(
                            `SELECT COUNT(*) AS not_imported_count FROM visit_tracking WHERE visit_date = ? AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS') AND color_status = 'RED'`,
                            [queryDate]
                        ),
                        trackerPool.query(
                            `SELECT COUNT(*) AS authen_count FROM visit_tracking WHERE visit_date = ? AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS') AND color_status = 'GREEN'`,
                            [queryDate]
                        ),
                        trackerPool.query(
                            `SELECT 
                                CASE 
                                    WHEN UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS') THEN 'บัตรทอง (UCS)'
                                    WHEN UPPER(COALESCE(pcode, '')) = 'OFC' THEN 'เบิกจ่ายตรงกรมบัญชีกลาง (OFC)'
                                    WHEN UPPER(COALESCE(pcode, '')) = 'LGO' THEN 'เบิกจ่ายตรง อปท. (LGO)'
                                    WHEN UPPER(COALESCE(pcode, '')) = 'SSS' THEN 'บัตรประกันสังคม (SSS)'
                                    ELSE COALESCE(NULLIF(TRIM(pttype), ''), 'อื่นๆ / ไม่ระบุสิทธิ')
                                END as right_name,
                                COUNT(*) as cnt
                             FROM visit_tracking
                             WHERE visit_date = ?
                             GROUP BY right_name
                             ORDER BY cnt DESC
                             LIMIT 3`,
                            [queryDate]
                        ),
                        trackerPool.query(
                            `SELECT COALESCE(NULLIF(TRIM(department), ''), 'ไม่ระบุจุดบริการ') as dept_name, COUNT(*) as cnt FROM visit_tracking WHERE visit_date = ? AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS') AND color_status IN ('RED', 'YELLOW') AND COALESCE(uc_money, 0) > 0 GROUP BY dept_name ORDER BY cnt DESC LIMIT 3`,
                            [queryDate]
                        )
                    ]), 4000);

                    total_visits = vRows?.total_visits || 0;
                    ucs_total = total_visits;
                    total_money = Number(mRows?.total_money || 0);
                    not_imported_count = nRows?.not_imported_count || 0;
                    authen_count = aRows?.authen_count || 0;
                    rights = rRows || [];
                    ucs_departments = dRows || [];
                    dataSourceLabel = 'Synced Tracking DB';
                }
            } catch (dbErr) {
                logger.warn(`⚠️ Tracker DB query failed in sendLineReplyFlexSummary: ${dbErr.stack || dbErr.message}`);
                dbErrorOccurred = true;
            }
        }

        // อปท./การรถไฟ, read from the same source as the figures above.  Its own
        // failure leaves the rest of the report intact.
        let otherRights = null;
        if (service_total_count > 0) {
            const fromHosxp = dataSourceLabel.startsWith('HOSxP');
            otherRights = await queryWithTimeout(
                getOtherRightsPending(fromHosxp ? hosxpPool : trackerPool, queryDate, fromHosxp ? 'hosxp' : 'tracker'), 4000
            ).catch(err => {
                logger.warn(`⚠️ อปท./การรถไฟ summary query failed: ${err.message}`);
                return null;
            });
        }

        // Build right items contents dynamically (Ensure non-empty for LINE Flex schema)
        const safeRights = (Array.isArray(rights) && rights.length > 0) ? rights : [{ right_name: 'ไม่มีข้อมูล', cnt: 0 }];
        const rightsContents = safeRights.map(r => ({
            "type": "box",
            "layout": "horizontal",
            "contents": [
                {
                    "type": "text",
                    "text": String(r.right_name || 'ไม่ระบุสิทธิ'),
                    "color": "#ffffff",
                    "size": "sm"
                },
                {
                    "type": "text",
                    "text": String(r.cnt ?? 0),
                    "color": "#52c41a",
                    "size": "md",
                    "align": "end",
                    "weight": "bold"
                }
            ]
        }));

        // Build UCS department items dynamically (Ensure non-empty for LINE Flex schema)
        const ucsContents = [
            {
                "type": "box",
                "layout": "horizontal",
                "contents": [
                    {
                        "type": "text",
                        "text": "UCS ไม่ได้ปิดสิทธิ",
                        "color": "#ffffff",
                        "size": "sm",
                        "weight": "bold"
                    },
                    {
                        "type": "text",
                        "text": String(ucs_total),
                        "color": "#ff4d4d",
                        "size": "md",
                        "align": "end",
                        "weight": "bold"
                    }
                ]
            }
        ];

        const safeDepts = (Array.isArray(ucs_departments) && ucs_departments.length > 0) ? ucs_departments : [{ dept_name: 'ไม่มีข้อมูลค้างสิทธิ์', cnt: 0 }];
        safeDepts.forEach(d => {
            ucsContents.push({
                "type": "box",
                "layout": "horizontal",
                "contents": [
                    {
                        "type": "text",
                        "text": ` - ${d.dept_name || 'ไม่ระบุจุดบริการ'}`,
                        "color": "#8c8c8c",
                        "size": "xs"
                    },
                    {
                        "type": "text",
                        "text": String(d.cnt ?? 0),
                        "color": "#ffffff",
                        "size": "xs",
                        "align": "end"
                    }
                ]
            });
        });

        // Construct exact bubble
        const formattedDate = new Date(queryDate).toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' });
        const flexBubble = {
            "type": "bubble",
            "size": "giga",
            "body": {
                "type": "box",
                "layout": "vertical",
                "backgroundColor": "#18191a",
                "contents": [
                    {
                        "type": "text",
                        "text": dbErrorOccurred ? "⚠️ Smart Groupinsights (Mock DB)" : "📊 Smart Groupinsights",
                        "weight": "bold",
                        "color": dbErrorOccurred ? "#ffa940" : "#ffffff",
                        "size": "xl"
                    },
                    {
                        "type": "text",
                        "text": `รายงานข้อมูลวันที่ ${formattedDate} • ${dataSourceLabel}`,
                        "size": "xs",
                        "color": "#8c8c8c",
                        "margin": "sm"
                    },
                    {
                        "type": "separator",
                        "margin": "md",
                        "color": "#333333"
                    },
                    {
                        "type": "box",
                        "layout": "vertical",
                        "margin": "md",
                        "spacing": "sm",
                        "contents": [
                            {
                                "type": "text",
                                "text": "📌 ลูกหนี้ UC ค้างปิดสิทธิ์",
                                "color": "#52c41a",
                                "size": "xs",
                                "weight": "bold"
                            },
                            {
                                "type": "box",
                                "layout": "horizontal",
                                "contents": [
                                    {
                                        "type": "text",
                                        "text": "จำนวนครั้ง (count)",
                                        "color": "#ffffff",
                                        "size": "sm",
                                        "gravity": "center"
                                    },
                                    {
                                        "type": "text",
                                        "text": String(total_visits),
                                        "color": "#ff4d4d",
                                        "size": "xl",
                                        "align": "end",
                                        "weight": "bold"
                                    }
                                ]
                            },
                            {
                                "type": "box",
                                "layout": "horizontal",
                                "contents": [
                                    {
                                        "type": "text",
                                        "text": "ค่ารักษาลูกหนี้ (sum)",
                                        "color": "#ffffff",
                                        "size": "sm",
                                        "gravity": "center"
                                    },
                                    {
                                        "type": "text",
                                        "text": Number(total_money).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
                                        "color": "#ff4d4d",
                                        "size": "xl",
                                        "align": "end",
                                        "weight": "bold"
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        "type": "separator",
                        "margin": "md",
                        "color": "#333333"
                    },
                    {
                        "type": "box",
                        "layout": "vertical",
                        "margin": "md",
                        "spacing": "sm",
                        "contents": [
                            {
                                "type": "text",
                                "text": "📋 ภาพรวมรับบริการ & Authen Code",
                                "color": "#8c8c8c",
                                "size": "xs",
                                "weight": "bold"
                            },
                            {
                                "type": "box",
                                "layout": "horizontal",
                                "contents": [
                                    {
                                        "type": "box",
                                        "layout": "vertical",
                                        "contents": [
                                            {
                                                "type": "text",
                                                "text": "รับบริการทั้งหมด",
                                                "color": "#ffffff",
                                                "size": "xs",
                                                "align": "center"
                                            },
                                            {
                                                "type": "text",
                                                "text": String(service_total_count),
                                                "color": "#1890ff",
                                                "size": "md",
                                                "align": "center",
                                                "weight": "bold"
                                            }
                                        ]
                                    },
                                    {
                                        "type": "box",
                                        "layout": "vertical",
                                        "contents": [
                                            {
                                                "type": "text",
                                                "text": "ยังไม่นำเข้า",
                                                "color": "#ffffff",
                                                "size": "xs",
                                                "align": "center"
                                            },
                                            {
                                                "type": "text",
                                                "text": String(not_imported_count),
                                                "color": "#ff4d4d",
                                                "size": "md",
                                                "align": "center",
                                                "weight": "bold"
                                            }
                                        ]
                                    },
                                    {
                                        "type": "box",
                                        "layout": "vertical",
                                        "contents": [
                                            {
                                                "type": "text",
                                                "text": "นำเข้าสำเร็จ",
                                                "color": "#ffffff",
                                                "size": "xs",
                                                "align": "center"
                                            },
                                            {
                                                "type": "text",
                                                "text": String(authen_count),
                                                "color": "#52c41a",
                                                "size": "md",
                                                "align": "center",
                                                "weight": "bold"
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        "type": "separator",
                        "margin": "md",
                        "color": "#333333"
                    },
                    {
                        "type": "box",
                        "layout": "vertical",
                        "margin": "md",
                        "spacing": "sm",
                        "contents": [
                            {
                                "type": "text",
                                "text": "💳 กลุ่มสิทธิลูกหนี้ (Top 3)",
                                "color": "#8c8c8c",
                                "size": "xs",
                                "weight": "bold"
                            },
                            ...rightsContents
                        ]
                    },
                    {
                        "type": "separator",
                        "margin": "md",
                        "color": "#333333"
                    },
                    {
                        "type": "box",
                        "layout": "vertical",
                        "margin": "md",
                        "spacing": "sm",
                        "contents": ucsContents
                    },
                    {
                        "type": "separator",
                        "margin": "md",
                        "color": "#333333"
                    },
                    {
                        "type": "box",
                        "layout": "vertical",
                        "margin": "md",
                        "spacing": "sm",
                        "contents": buildOtherRightsFlexContents(otherRights)
                    }
                ]
            }
        };

        const payload = {
            replyToken: replyToken,
            messages: [
                {
                    type: 'flex',
                    altText: `📊 สรุปข้อมูลการให้บริการ (${queryDate})`,
                    contents: flexBubble
                }
            ]
        };

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);
        let response = null;
        try {
            response = await fetch('https://api.line.me/v2/bot/message/reply', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify(payload),
                signal: controller.signal
            });
        } catch (fetchErr) {
            logger.warn(`⚠️ LINE Reply fetch error: ${fetchErr.message}`);
        } finally {
            clearTimeout(timeoutId);
        }

        const resData = response ? await response.json().catch(() => ({})) : {};
        if (response && response.ok) {
            logger.info('✅ Sent LINE Reply Flex Message successfully.');
        } else {
            logger.error('❌ LINE Reply API returned error:', resData);

            // Fallback to push message if replyToken failed or expired
            const fallbackTarget = targetId || process.env.LINE_GROUP_ID;
            if (fallbackTarget) {
                logger.info(`📲 Attempting fallback Push message to ${fallbackTarget}...`);
                const pushRes = await fetch('https://api.line.me/v2/bot/message/push', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify({
                        to: fallbackTarget,
                        messages: payload.messages
                    })
                });
                const pushData = await pushRes.json().catch(() => ({}));
                if (pushRes.ok) {
                    logger.info('✅ Sent LINE Fallback Push Flex Message successfully.');
                } else {
                    logger.error(`❌ LINE Fallback Push API error: ${JSON.stringify(pushData)}`);
                    alertLineReplyFailed(`รายงานสรุป\n${describeLineError(pushRes.status, pushData)}`);
                }
            } else {
                alertLineReplyFailed(`รายงานสรุป\n${describeLineError(response?.status, resData)}`);
            }
        }
    } catch (error) {
        logger.error(`❌ Error replying to LINE: ${error.stack || error.message}`);
        alertLineReplyFailed(`รายงานสรุป\n${error.message}`);
    }
}

async function sendLineGenericPayload(replyToken, payload) {
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
    if (!token || token === 'your_line_token_here') {
        logger.error('❌ LINE token not configured.');
        return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    try {
        const response = await fetch('https://api.line.me/v2/bot/message/reply', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        const resData = await response.json().catch(() => ({}));
        if (response.ok) {
            logger.info('✅ Sent LINE Reply Message successfully.');
        } else {
            logger.error('❌ LINE Reply API returned error:', resData);
            alertLineReplyFailed(describeLineError(response.status, resData));
        }
    } catch (fetchErr) {
        logger.warn(`⚠️ LINE Reply fetch error: ${fetchErr.message}`);
        alertLineReplyFailed(fetchErr.message);
    } finally {
        clearTimeout(timeoutId);
    }
}

async function sendLineReplyReportLinks(replyToken) {
    const rawPublicUrl = process.env.SERVER_PUBLIC_URL || '';
    const webUrl = (rawPublicUrl && !rawPublicUrl.includes('localhost')) ? rawPublicUrl : 'https://nhsoauthen.nhsotracker.site';
    const flexBubble = {
        type: "bubble", size: "giga",
        body: {
            type: "box", layout: "vertical", backgroundColor: "#0f172a",
            contents: [
                { type: "text", text: "📈 ระบบรายงาน Smart Groupinsights", weight: "bold", color: "#38bdf8", size: "lg" },
                { type: "text", text: "เลือกดูรายงานสรุปผลการดำเนินงานและสิทธิการรักษา", size: "xs", color: "#94a3b8", margin: "xs" },
                { type: "separator", margin: "md", color: "#334155" },
                {
                    type: "box", layout: "vertical", margin: "md", spacing: "sm",
                    contents: [
                        { type: "text", text: "🔗 ลิงก์เข้าใช้งานระบบ", color: "#f8fafc", size: "sm", weight: "bold" },
                        { type: "text", text: "• แดชบอร์ดสรุปรายวัน (Live Dashboard)", color: "#cbd5e1", size: "xs" },
                        { type: "text", text: "• ตรวจสอบลูกหนี้ UC และ Authen Code", color: "#cbd5e1", size: "xs" },
                        { type: "text", text: "• ประวัติการซิงก์ข้อมูล HOSxP", color: "#cbd5e1", size: "xs" }
                    ]
                }
            ]
        },
        footer: {
            type: "box", layout: "vertical", backgroundColor: "#0f172a", spacing: "sm",
            contents: [
                {
                    type: "button", style: "primary", color: "#0284c7", height: "sm",
                    action: { type: "uri", label: "🌐 เปิดหน้าแดชบอร์ดระบบ", uri: webUrl }
                }
            ]
        }
    };

    return sendLineGenericPayload(replyToken, { replyToken, messages: [{ type: 'flex', altText: "📈 ระบบรายงาน Smart Groupinsights", contents: flexBubble }] });
}

async function sendLineReplyDebtorSummary(replyToken, queryDate) {
    const formattedDate = new Date(queryDate).toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' });
    let total_visits = 0;
    let total_money = 0;
    let ucs_departments = [];

    try {
        const [[vRows]] = await hosxpPool.query(
            `SELECT COUNT(DISTINCT v.vn) as total_visits, COALESCE(SUM(v.uc_money), 0) AS total_money
             FROM vn_stat v
             LEFT JOIN ovst ov ON ov.vn = v.vn
             LEFT JOIN temp_authen_code td ON td.cid = v.cid AND td.status_use <> 'C' AND td.dateser = v.vstdate AND td.flag = 'D'
             LEFT JOIN pttype py ON py.pttype = v.pttype
             WHERE v.vstdate = ? AND UPPER(py.hipdata_code) = 'UCS' AND COALESCE(ov.pt_subtype, '') <> '1' AND ov.an IS NULL AND (td.claimcode IS NULL OR td.authen_code_type IS NULL OR UPPER(td.authen_code_type) NOT IN ('EP', 'ENDPOINT')) AND COALESCE(v.uc_money, 0) > 0`,
            [queryDate]
        );
        total_visits = vRows?.total_visits || 0;
        total_money = Number(vRows?.total_money || 0);

        const [dRows] = await hosxpPool.query(
            `SELECT COALESCE(NULLIF(TRIM(CONVERT(k.department USING utf8)), ''), 'ไม่ระบุจุดบริการ') as dept_name, COUNT(DISTINCT v.vn) as cnt
             FROM vn_stat v
             LEFT JOIN ovst ov ON ov.vn = v.vn
             LEFT JOIN kskdepartment k ON k.depcode = ov.main_dep
             LEFT JOIN temp_authen_code td ON td.cid = v.cid AND td.status_use <> 'C' AND td.dateser = v.vstdate AND td.flag = 'D'
             LEFT JOIN pttype py ON py.pttype = v.pttype
             WHERE v.vstdate = ? AND UPPER(py.hipdata_code) = 'UCS' AND COALESCE(ov.pt_subtype, '') <> '1' AND ov.an IS NULL AND (td.claimcode IS NULL OR td.authen_code_type IS NULL OR UPPER(td.authen_code_type) NOT IN ('EP', 'ENDPOINT')) AND COALESCE(v.uc_money, 0) > 0
             GROUP BY dept_name ORDER BY cnt DESC LIMIT 3`,
            [queryDate]
        );
        ucs_departments = dRows || [];
    } catch (err) {
        logger.warn(`⚠️ Query debtor summary error: ${err.message}`);
    }

    const flexBubble = {
        type: "bubble", size: "giga",
        body: {
            type: "box", layout: "vertical", backgroundColor: "#1e1b4b",
            contents: [
                { type: "text", text: "📌 ตรวจสอบลูกหนี้ UC ค้างปิดสิทธิ์", weight: "bold", color: "#a855f7", size: "lg" },
                { type: "text", text: `ประจำวันที่ ${formattedDate}`, size: "xs", color: "#c084fc", margin: "xs" },
                { type: "separator", margin: "md", color: "#4338ca" },
                {
                    type: "box", layout: "vertical", margin: "md", spacing: "sm",
                    contents: [
                        {
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: "จำนวนลูกหนี้ค้างสิทธิ์:", color: "#e0e7ff", size: "sm" },
                                { type: "text", text: `${total_visits} ราย`, color: "#f43f5e", size: "md", align: "end", weight: "bold" }
                            ]
                        },
                        {
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: "ยอดเงินค่ารักษาพยาบาล:", color: "#e0e7ff", size: "sm" },
                                { type: "text", text: `฿${Number(total_money).toLocaleString('th-TH', { minimumFractionDigits: 2 })}`, color: "#f43f5e", size: "md", align: "end", weight: "bold" }
                            ]
                        }
                    ]
                },
                { type: "separator", margin: "md", color: "#4338ca" },
                {
                    type: "box", layout: "vertical", margin: "md", spacing: "xs",
                    contents: [
                        { type: "text", text: "🏥 แผนก/จุดบริการค้างสิทธิ์สูงสุด (Top 3)", color: "#cbd5e1", size: "xs", weight: "bold" },
                        ...ucs_departments.map(d => ({
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: `• ${d.dept_name || 'ไม่ระบุจุดบริการ'}`, color: "#e2e8f0", size: "xs" },
                                { type: "text", text: `${d.cnt || 0} ราย`, color: "#fbbf24", size: "xs", align: "end" }
                            ]
                        }))
                    ]
                }
            ]
        }
    };

    return sendLineGenericPayload(replyToken, { replyToken, messages: [{ type: 'flex', altText: `📌 สรุปลูกหนี้ UC ประจำวันที่ ${queryDate}`, contents: flexBubble }] });
}

async function sendLineReplyAuthenSummary(replyToken, queryDate) {
    const formattedDate = new Date(queryDate).toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' });
    let service_total_count = 0;
    let authen_count = 0;
    let not_imported_count = 0;

    try {
        const [[sRows]] = await hosxpPool.query(`SELECT COUNT(DISTINCT v.vn) as service_total FROM vn_stat v WHERE v.vstdate = ?`, [queryDate]);
        service_total_count = sRows?.service_total || 0;

        const [[aRows]] = await hosxpPool.query(
            `SELECT COUNT(DISTINCT v.vn) AS authen_count FROM vn_stat v INNER JOIN temp_authen_code td ON td.cid = v.cid AND td.status_use <> 'C' AND td.dateser = v.vstdate AND td.flag = 'D' LEFT JOIN pttype py ON py.pttype = v.pttype WHERE v.vstdate = ? AND UPPER(py.hipdata_code) = 'UCS' AND td.claimcode IS NOT NULL`,
            [queryDate]
        );
        authen_count = aRows?.authen_count || 0;

        const [[nRows]] = await hosxpPool.query(
            `SELECT COUNT(DISTINCT v.vn) AS not_imported_count FROM vn_stat v LEFT JOIN ovst ov ON ov.vn = v.vn LEFT JOIN temp_authen_code td ON td.cid = v.cid AND td.status_use <> 'C' AND td.dateser = v.vstdate AND td.flag = 'D' LEFT JOIN pttype py ON py.pttype = v.pttype WHERE v.vstdate = ? AND UPPER(py.hipdata_code) = 'UCS' AND COALESCE(ov.pt_subtype, '') <> '1' AND ov.an IS NULL AND td.claimcode IS NULL`,
            [queryDate]
        );
        not_imported_count = nRows?.not_imported_count || 0;
    } catch (err) {
        logger.warn(`⚠️ Query authen summary error: ${err.message}`);
    }

    // "รับบริการทั้งหมด" counts every right, the other rows only UC; show the rest so the rows add up.
    const other_rights_count = Math.max(0, service_total_count - authen_count - not_imported_count);

    const flexBubble = {
        type: "bubble", size: "giga",
        body: {
            type: "box", layout: "vertical", backgroundColor: "#064e3b",
            contents: [
                { type: "text", text: "🔑 ตรวจสอบ Authen Code (สปสช.)", weight: "bold", color: "#34d399", size: "lg" },
                { type: "text", text: `ประจำวันที่ ${formattedDate}`, size: "xs", color: "#a7f3d0", margin: "xs" },
                { type: "separator", margin: "md", color: "#047857" },
                {
                    type: "box", layout: "vertical", margin: "md", spacing: "sm",
                    contents: [
                        {
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: "รับบริการทั้งหมด:", color: "#ecfdf5", size: "sm" },
                                { type: "text", text: `${service_total_count} ราย`, color: "#60a5fa", size: "md", align: "end", weight: "bold" }
                            ]
                        },
                        {
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: "นำเข้า Authen Code แล้ว:", color: "#ecfdf5", size: "sm" },
                                { type: "text", text: `${authen_count} ราย`, color: "#34d399", size: "md", align: "end", weight: "bold" }
                            ]
                        },
                        {
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: "ยังไม่นำเข้า / ค้างปิดสิทธิ์:", color: "#ecfdf5", size: "sm" },
                                { type: "text", text: `${not_imported_count} ราย`, color: "#f87171", size: "md", align: "end", weight: "bold" }
                            ]
                        },
                        {
                            type: "box", layout: "horizontal",
                            contents: [
                                { type: "text", text: "สิทธิ์อื่น / ไม่เข้าเกณฑ์:", color: "#ecfdf5", size: "sm" },
                                { type: "text", text: `${other_rights_count} ราย`, color: "#94a3b8", size: "md", align: "end", weight: "bold" }
                            ]
                        }
                    ]
                }
            ]
        }
    };

    return sendLineGenericPayload(replyToken, { replyToken, messages: [{ type: 'flex', altText: `🔑 สถานะ Authen Code ประจำวันที่ ${queryDate}`, contents: flexBubble }] });
}

async function sendLineReplyUserManual(replyToken) {
    const rawPublicUrl = process.env.SERVER_PUBLIC_URL || '';
    const webUrl = (rawPublicUrl && !rawPublicUrl.includes('localhost')) ? rawPublicUrl : 'https://nhsoauthen.nhsotracker.site';
    const flexBubble = {
        type: "bubble", size: "giga",
        body: {
            type: "box", layout: "vertical", backgroundColor: "#1e293b",
            contents: [
                { type: "text", text: "📖 คู่มือการใช้งาน Smart Groupinsights", weight: "bold", color: "#fbbf24", size: "md" },
                { type: "separator", margin: "md", color: "#475569" },
                {
                    type: "box", layout: "vertical", margin: "md", spacing: "sm",
                    contents: [
                        { type: "text", text: "1️⃣ นำเข้าข้อมูล: สั่งพิมพ์คำว่า 'นำเข้าข้อมูล' หรือกดปุ่มแรกเพื่อดูสรุปสิทธิและลูกหนี้", color: "#f1f5f9", size: "xs" },
                        { type: "text", text: "2️⃣ ดูรายงาน: ดูแดชบอร์ดเปรียบเทียบ HOSxP และ Authen Code ผ่านระบบเว็บ", color: "#f1f5f9", size: "xs" },
                        { type: "text", text: "3️⃣ ตรวจสอบลูกหนี้: ตรวจสอบรายชื่อและมูลค่าลูกหนี้ UC ค้างปิดสิทธิ์รายวัน", color: "#f1f5f9", size: "xs" },
                        { type: "text", text: "4️⃣ Authen Code: ติดตามจำนวนผู้ขอ Authen Code จาก สปสช.", color: "#f1f5f9", size: "xs" }
                    ]
                }
            ]
        },
        footer: {
            type: "box", layout: "vertical", backgroundColor: "#1e293b",
            contents: [
                {
                    type: "button", style: "secondary", color: "#334155", height: "sm",
                    action: { type: "uri", label: "🌐 เปิดคู่มือและใช้งานระบบเว็บ", uri: webUrl }
                }
            ]
        }
    };

    return sendLineGenericPayload(replyToken, { replyToken, messages: [{ type: 'flex', altText: "📖 คู่มือการใช้งาน Smart Groupinsights", contents: flexBubble }] });
}

async function sendLineReplyAdminContact(replyToken) {
    const flexBubble = {
        type: "bubble", size: "giga",
        body: {
            type: "box", layout: "vertical", backgroundColor: "#0f172a",
            contents: [
                { type: "text", text: "🎧 ติดต่อผู้ดูแลระบบ (Admin Support)", weight: "bold", color: "#38bdf8", size: "md" },
                { type: "separator", margin: "md", color: "#334155" },
                {
                    type: "box", layout: "vertical", margin: "md", spacing: "xs",
                    contents: [
                        { type: "text", text: "ศูนย์เทคโนโลยีสารสนเทศ & งานเวชระเบียน", color: "#f8fafc", size: "xs", weight: "bold" },
                        { type: "text", text: "• ระบบซิงก์ข้อมูล HOSxP & NHSO Tracker", color: "#cbd5e1", size: "xs" },
                        { type: "text", text: "• สอบถามปัญหาการซิงก์หรือขอสิทธิ์เข้าใช้งาน", color: "#cbd5e1", size: "xs" }
                    ]
                }
            ]
        }
    };

    return sendLineGenericPayload(replyToken, { replyToken, messages: [{ type: 'flex', altText: "🎧 ติดต่อผู้ดูแลระบบ", contents: flexBubble }] });
}

// --- LINE Webhook for Group ID Discovery & Commands ---
app.get('/api/line/webhook', (req, res) => {
    res.status(200).send('LINE Webhook Endpoint Active');
});

app.post('/api/line/webhook', (req, res) => {
    const signatureCheck = checkLineSignature(req.rawBody, req.get('x-line-signature'));
    if (!signatureCheck.ok) {
        logger.warn(`⚠️ [LINE Webhook] Rejected request: ${signatureCheck.message}`);
        // Only signed requests: LINE signs every one, passing scanners do not.
        if (req.get('x-line-signature')) {
            alertAdmin('line-signature', `⚠️ LINE webhook ถูกปฏิเสธ บอทจะไม่ตอบแชต\n${signatureCheck.message}\nตรวจ LINE_CHANNEL_SECRET ใน .env ของ server`);
        }
        return res.status(signatureCheck.status).json({ success: false, message: signatureCheck.message });
    }

    const events = req.body?.events || [];
    events.forEach(async (event) => {
        logger.info(`💬 [LINE Webhook Event] Type: ${event.type}`);
        
        let targetId = null;
        if (event.source) {
            logger.info(`   Source Type: ${event.source.type}`);
            if (event.source.groupId) {
                logger.info(`   👉 LINE Group ID: ${event.source.groupId}`);
                targetId = event.source.groupId;
            }
            if (event.source.roomId) {
                logger.info(`   👉 LINE Room ID: ${event.source.roomId}`);
                if (!targetId) targetId = event.source.roomId;
            }
            if (event.source.userId) {
                logger.info(`   👉 LINE User ID: ${event.source.userId}`);
                if (!targetId) targetId = event.source.userId;
            }
        }

        // Listen for Text Messages
        if (event.type === 'message' && event.message && event.message.type === 'text') {
            const text = event.message.text.trim();
            const replyToken = event.replyToken;

            if (/^(|\/)(นำเข้าข้อมูล|นำเข้า|summary|สรุปข้อมูล)/i.test(text)) {
                const queryDate = extractQueryDate(text);
                logger.info(`💬 [LINE Webhook] Command 'นำเข้าข้อมูล' for date: ${queryDate}`);
                sendLineReplyFlexSummary(replyToken, queryDate, targetId).catch(err => {
                    logger.error('❌ Error executing LINE reply handler:', err);
                });
            } else if (/^(|\/)(ดูรายงาน|รายงาน|report)/i.test(text)) {
                logger.info(`💬 [LINE Webhook] Command 'ดูรายงาน'`);
                sendLineReplyReportLinks(replyToken).catch(err => {
                    logger.error('❌ Error executing LINE reply handler:', err);
                });
            } else if (/^(|\/)(ตรวจสอบลูกหนี้|ลูกหนี้|debtor)/i.test(text)) {
                const queryDate = extractQueryDate(text);
                logger.info(`💬 [LINE Webhook] Command 'ตรวจสอบลูกหนี้' for date: ${queryDate}`);
                sendLineReplyDebtorSummary(replyToken, queryDate).catch(err => {
                    logger.error('❌ Error executing LINE reply handler:', err);
                });
            } else if (/^(|\/)(authen code|authen|ออเธน)/i.test(text)) {
                const queryDate = extractQueryDate(text);
                logger.info(`💬 [LINE Webhook] Command 'Authen Code' for date: ${queryDate}`);
                sendLineReplyAuthenSummary(replyToken, queryDate).catch(err => {
                    logger.error('❌ Error executing LINE reply handler:', err);
                });
            } else if (/^(|\/)(คู่มือใช้งาน|คู่มือ|manual|help)/i.test(text)) {
                logger.info(`💬 [LINE Webhook] Command 'คู่มือใช้งาน'`);
                sendLineReplyUserManual(replyToken).catch(err => {
                    logger.error('❌ Error executing LINE reply handler:', err);
                });
            } else if (/^(|\/)(ติดต่อผู้ดูแล|ผู้ดูแล|admin|contact)/i.test(text)) {
                logger.info(`💬 [LINE Webhook] Command 'ติดต่อผู้ดูแล'`);
                sendLineReplyAdminContact(replyToken).catch(err => {
                    logger.error('❌ Error executing LINE reply handler:', err);
                });
            }
        }
    });
    res.sendStatus(200);
});

// --- NHSO Tracking Routes ---

/**
 * Endpoint สำหรับดึงวันที่จากไฟล์ Excel อัตโนมัติ (Date Probing)
 */
app.post('/api/sync/probe-date', authenticateToken, upload.single('excel'), (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: 'กรุณาอัปโหลดไฟล์ Excel' });

        const workbook = xlsx.read(req.file.buffer, { type: 'buffer', cellDates: true });
        const sheetName = workbook.SheetNames[0];
        const excelData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { 
            raw: false, 
            dateNF: 'yyyy-mm-dd' 
        });

        if (excelData.length === 0) {
            return res.status(400).json({ message: 'ไฟล์ Excel ไม่มีข้อมูล' });
        }

        const headers = Object.keys(excelData[0] || {});
        const mapping = inferExcelMapping(headers);
        const missingRequired = getMissingRequiredFields(mapping);

        const dateCounts = {};
        let mostFrequentDate = null;
        let maxCount = 0;

        const mappedData = normalizeExcelRows(excelData, mapping);
        mappedData.forEach(row => {
            let dateStr = row.visitDate || row['วันที่เข้ารับบริการ'] || row['dateser'];
            if (dateStr) {
                if (dateStr instanceof Date) {
                   dateStr = dateStr.toISOString().split('T')[0];
                } else if (typeof dateStr === 'string') {
                   const matchDmy = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
                   const matchYmd = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
                   if (matchDmy) {
                       let [_, d, m, y] = matchDmy;
                       if (parseInt(y) > 2500) y = (parseInt(y) - 543).toString();
                       dateStr = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
                   } else if (matchYmd) {
                       let [_, y, m, d] = matchYmd;
                       if (parseInt(y) > 2500) y = (parseInt(y) - 543).toString();
                       dateStr = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
                   } else {
                       dateStr = dateStr.split(' ')[0];
                   }
                }

                if (dateStr) {
                    dateCounts[dateStr] = (dateCounts[dateStr] || 0) + 1;
                    if (dateCounts[dateStr] > maxCount) {
                        maxCount = dateCounts[dateStr];
                        mostFrequentDate = dateStr;
                    }
                }
            }
        });

        res.json({
            success: true,
            detected_date: mostFrequentDate,
            headers,
            mapping,
            mappingFields: getMappingFields(),
            missingRequired
        });
    } catch (error) {
        logger.error('Probing Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการอ่านไฟล์ Excel' });
    }
});

/**
 * Endpoint สำหรับดึงข้อมูล HOSxP และ Cross-check กับไฟล์ Excel (รวม Import & Process)
 */
app.post('/api/sync/process', authenticateToken, requireAdmin, upload.single('excel'), async (req, res) => {
    let syncRunId = null;
    try {
        const { visit_date } = req.body;
        if (!visit_date) return res.status(400).json({ message: 'กรุณาระบุวันที่ (visit_date)' });
        if (!isValidDateString(visit_date)) return res.status(400).json({ message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        if (!req.file) return res.status(400).json({ message: 'กรุณาอัปโหลดไฟล์ Excel' });
        syncRunId = await createSyncRun('excel-upload', visit_date, req.user.username, req);

        const workbook = xlsx.read(req.file.buffer, { type: 'buffer', cellDates: true });
        const sheetName = workbook.SheetNames[0];
        const excelData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { 
            raw: false, 
            dateNF: 'yyyy-mm-dd hh:mm:ss' 
        });
        const headers = Object.keys(excelData[0] || {});
        let requestedMapping = {};
        if (req.body.excel_mapping) {
            try {
                requestedMapping = JSON.parse(req.body.excel_mapping);
            } catch {
                return res.status(400).json({ message: 'รูปแบบ Excel mapping ไม่ถูกต้อง' });
            }
        }
        const mapping = { ...inferExcelMapping(headers), ...requestedMapping };
        const missingRequired = getMissingRequiredFields(mapping);
        if (missingRequired.length > 0) {
            await finishSyncRun(syncRunId, 'failed', 0, 'Excel mapping required', `Missing mapping: ${missingRequired.map(f => f.label).join(', ')}`, req);
            return res.status(422).json({
                message: 'กรุณาจับคู่คอลัมน์ Excel ให้ครบก่อนประมวลผล',
                headers,
                mapping,
                mappingFields: getMappingFields(),
                missingRequired
            });
        }
        const mappedExcelData = normalizeExcelRows(excelData, mapping);

        await runHosxpSync(mappedExcelData, visit_date);
        const hosxpData = await getHosxpVisits(visit_date);

        if (hosxpData.length === 0) {
            await finishSyncRun(syncRunId, 'success', 0, 'Excel upload saved but no HOSxP visits found', null, req);
            return res.status(404).json({ message: 'บันทึก Log และประมวลผลระบบสำเร็จ แต่ไม่พบข้อมูลผู้ป่วยใน HOSxP สำหรับวันที่ระบุ' });
        }

        const processedData = processCrossCheck(hosxpData, mappedExcelData);
        await saveTrackingResults(processedData);
        await finishSyncRun(syncRunId, 'success', processedData.length, 'Excel upload sync completed', null, req);

        // (Auto-capture disabled in favor of frontend pop-up selection)

        res.json({
            success: true,
            message: `ประมวลผลเสร็จสิ้น ${processedData.length} รายการ และอัปเดตข้อมูลสำเร็จ`,
            data: processedData,
            mapping
        });

    } catch (error) {
        logger.error('Processing Error:', error);
        await finishSyncRun(syncRunId, 'failed', 0, 'Excel upload sync failed', error.message, req);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการประมวลผลข้อมูล' });
    }
});

/**
 * Endpoint สำหรับดึงข้อมูล HOSxP และ Cross-check กับข้อมูล JSON (จาก Clipboard)
 */
app.post('/api/sync/process-json', authenticateToken, requireAdmin, async (req, res) => {
    let syncRunId = null;
    try {
        const { visit_date, data } = req.body;
        if (!visit_date) return res.status(400).json({ message: 'กรุณาระบุวันที่ (visit_date)' });
        if (!isValidDateString(visit_date)) return res.status(400).json({ message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        if (!data || !Array.isArray(data)) return res.status(400).json({ message: 'ข้อมูลไม่ถูกต้อง' });
        syncRunId = await createSyncRun('clipboard-json', visit_date, req.user.username, req);

        const excelData = data; // ใช้ข้อมูลจาก JSON ที่ส่งมาโดยตรง

        await runHosxpSync(excelData, visit_date);
        const hosxpData = await getHosxpVisits(visit_date);

        if (hosxpData.length === 0) {
            await finishSyncRun(syncRunId, 'success', 0, 'Clipboard data saved but no HOSxP visits found', null, req);
            return res.status(404).json({ message: 'บันทึก Log และประมวลผลระบบสำเร็จ แต่ไม่พบข้อมูลผู้ป่วยใน HOSxP สำหรับวันที่ระบุ' });
        }

        const processedData = processCrossCheck(hosxpData, excelData);
        await saveTrackingResults(processedData);
        await finishSyncRun(syncRunId, 'success', processedData.length, 'Clipboard sync completed', null, req);

        // (Auto-capture disabled in favor of frontend pop-up selection)

        res.json({
            success: true,
            message: `ประมวลผล (Paste) เสร็จสิ้น ${processedData.length} รายการ`,
            data: processedData
        });

    } catch (error) {
        logger.error('JSON Processing Error:', error);
        await finishSyncRun(syncRunId, 'failed', 0, 'Clipboard sync failed', error.message, req);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการประมวลผลข้อมูลจาก Clipboard' });
    }
});

/**
 * Endpoint สำหรับดึงข้อมูลจาก NHSO API โดยตรง (Direct API Automation)
 */
app.post('/api/sync/nhso-direct-api', authenticateToken, requireAdmin, async (req, res) => {
    let syncRunId = null;
    try {
        const { visit_date } = req.body;
        if (!visit_date) return res.status(400).json({ message: 'กรุณาระบุวันที่ (visit_date)' });
        if (!isValidDateString(visit_date)) return res.status(400).json({ message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        syncRunId = await createSyncRun('nhso-direct-api', visit_date, req.user.username, req);

        const hosxpData = await getHosxpVisits(visit_date);
        if (hosxpData.length === 0) {
            await finishSyncRun(syncRunId, 'success', 0, 'No HOSxP visits found before NHSO API sync', null, req);
            return res.status(404).json({ message: 'ไม่พบข้อมูลผู้ป่วยใน HOSxP สำหรับวันที่ระบุ' });
        }

        const bearerToken = process.env.NHSO_BEARER_TOKEN;
        const serviceCode = process.env.NHSO_SERVICE_CODE;

        if (!bearerToken || bearerToken === 'YOUR_BEARER_TOKEN_HERE') {
            await finishSyncRun(syncRunId, 'failed', 0, 'NHSO bearer token is not configured', 'Missing NHSO_BEARER_TOKEN', req);
            return res.status(400).json({ message: 'กรุณาตั้งค่า NHSO_BEARER_TOKEN ใน .env ก่อนใช้งานฟีเจอร์นี้' });
        }

        logger.info(`🚀 Starting direct API sync for ${hosxpData.length} patients on ${visit_date}`);
        
        const apiResults = [];
        const batchSize = 5; // เรียกพร้อมกันทีละ 5 รายการ

        for (let i = 0; i < hosxpData.length; i += batchSize) {
            const batch = hosxpData.slice(i, i + batchSize);
            const batchPromises = batch.map(async (patient) => {
                const nhsoInfo = await checkNhsoStatusViaApi(patient.cid, visit_date, serviceCode, bearerToken);
                // ปรับเงื่อนไขตามโครงสร้าง Response ของ NHSO API (จากผลการค้นหา JSON object)
                if (nhsoInfo && (nhsoInfo.authenCode || nhsoInfo.claimCode)) {
                    return {
                        cid: patient.cid,
                        authenCode: nhsoInfo.authenCode || nhsoInfo.claimCode,
                        channel: nhsoInfo.authenticationType || 'API Direct',
                        dateAuthen: nhsoInfo.serviceDate || visit_date,
                        fullName: nhsoInfo.patientName || patient.fullName,
                        visitDate: visit_date,
                        dateser: visit_date,
                        statusUse: 'E'
                    };
                }
                return null;
            });

            const results = await Promise.all(batchPromises);
            apiResults.push(...results.filter(r => r !== null));
            
            // ป้องกันการยิงรัวเกินไป
            if (i + batchSize < hosxpData.length) {
                await new Promise(resolve => setTimeout(resolve, 150));
            }
        }

        if (apiResults.length > 0) {
            await runHosxpSync(apiResults, visit_date);
            const updatedHosxpData = await getHosxpVisits(visit_date);
            const processedData = processCrossCheck(updatedHosxpData, apiResults);
            await saveTrackingResults(processedData);
            await finishSyncRun(syncRunId, 'success', processedData.length, `NHSO API found ${apiResults.length} records`, null, req);
            
            res.json({
                success: true,
                message: `ดึงข้อมูลจาก NHSO API สำเร็จ ${apiResults.length} จาก ${hosxpData.length} รายการ`,
                data: processedData
            });
        } else {
            await finishSyncRun(syncRunId, 'success', 0, `NHSO API connected but found no Authen Code for ${hosxpData.length} patients`, null, req);
            res.json({
                success: true,
                message: `เชื่อมต่อ API สำเร็จ แต่ไม่พบข้อมูล Authen Code ในระบบ สปสช. (${hosxpData.length} ราย)`,
                data: []
            });
        }

    } catch (error) {
        logger.error('Direct API Sync Error:', error);
        await finishSyncRun(syncRunId, 'failed', 0, 'NHSO direct API sync failed', error.message, req);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการเชื่อมต่อกับ NHSO API' });
    }
});

async function getUserNotificationCredentials(username) {
    if (!username) return null;
    const [userRows] = await trackerPool.query(
        'SELECT line_token, line_group_id, telegram_token, telegram_chat_id FROM users WHERE username = ?',
        [username]
    );
    if (userRows.length === 0) {
        logger.warn(`⚠️ User ${username} not found in internal DB. Falling back to system credentials from .env.`);
        return null;
    }

    const user = userRows[0];
    const lineToken = decryptNotificationToken(user.line_token);
    const telegramToken = decryptNotificationToken(user.telegram_token);
    const hasLine = lineToken && user.line_group_id;
    const hasTelegram = telegramToken && user.telegram_chat_id;
    if (!hasLine && !hasTelegram) {
        logger.warn(`⚠️ User ${username} has no notification channels configured in their profile. Falling back to system credentials from .env.`);
        return null;
    }

    logger.info(`📲 Using personal notification credentials for user: ${username} (LINE: ${hasLine ? 'yes' : 'no'}, Telegram: ${hasTelegram ? 'yes' : 'no'})`);
    return {
        line_token: lineToken || null,
        line_group_id: user.line_group_id || null,
        telegram_token: telegramToken || null,
        telegram_chat_id: user.telegram_chat_id || null
    };
}

/**
 * Endpoint สำหรับสั่งบันทึกหน้าจอ Grafana ด้วยตนเอง (Manual Trigger)
 */
app.post('/api/sync/capture-grafana', authenticateToken, requireDashboardModulesEnabled, requireSyncReportsEnabled, requireAdmin, async (req, res) => {
    try {
        const { visit_date, channels, report_types } = req.body;
        if (visit_date && !isValidDateString(visit_date)) return res.status(400).json({ success: false, message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        const normalizedChannels = normalizeChannels(channels);
        const normalizedReportTypes = normalizeReportTypes(report_types);
        const username = req.user.username;
        logger.info(`📸 [Manual Trigger] Grafana Capture requested by user: ${username} for date: ${visit_date || 'today'}`);

        const userCredentials = await getUserNotificationCredentials(username);

        const result = await captureAndNotify(visit_date, normalizedChannels, normalizedReportTypes, userCredentials);
        if (result.skipped) {
            return res.status(409).json({
                success: false,
                message: 'กำลังบันทึกภาพ Dashboard จากคำสั่งอื่นอยู่ กรุณารอสักครู่แล้วลองใหม่'
            });
        }
        if (result.success) {
            res.json({
                success: true,
                message: 'ส่งรายงานเรียบร้อยแล้ว',
                filename: result.filename
            });
        } else {
            res.status(500).json({
                success: false,
                message: `เกิดข้อผิดพลาดในการส่งรายงาน: ${result.error}`
            });
        }
    } catch (error) {
        logger.error('Manual Capture Error:', error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์' });
    }
});

/**
 * Endpoint สำหรับสั่งดาวน์โหลดรายงาน สปสช และ Sync แบบแมนนวลผ่านเว็บ
 */
app.post('/api/sync/nhso-portal-download', authenticateToken, async (req, res) => {
    try {
        const access = await getEndpointAccess(req.user.username).catch(() => null);
        if (!access?.canPortal) {
            return res.status(403).json({ success: false, message: 'บัญชีนี้ยังไม่ได้รับสิทธิ์ดึงข้อมูลจาก Portal (ให้ผู้ดูแลระบบเปิดสิทธิ์)' });
        }
        const visit_date = req.body.visit_date || new Date().toLocaleDateString('sv', { timeZone: 'Asia/Bangkok' });
        if (!isValidDateString(visit_date)) return res.status(400).json({ success: false, message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        logger.info(`📥 [Manual Trigger] NHSO Portal Download requested for date: ${visit_date} by user: ${req.user.username}`);

        // Check if there is already an active run, using timeout check first
        checkSyncStatusTimeout();
        if (currentSyncStatus.status === 'running') {
            return res.status(409).json({
                success: false,
                message: 'มีกระบวนการดาวน์โหลดและประมวลผลข้อมูลกำลังทำงานอยู่ในเบื้องหลังในขณะนี้ กรุณารอให้ระบบทำงานเสร็จก่อน'
            });
        }

        // Initialize state to running
        currentSyncStatus = {
            status: 'running',
            step: 'starting_browser',
            message: 'กำลังเริ่มต้นรันบราวเซอร์เพื่อล็อกอิน สปสช....',
            qrCodeUrl: '',
            error: null,
            visitDate: visit_date,
            startedAt: new Date()
        };

        // Run the sync process in the background to prevent HTTP connection timeouts
        // The ThaiD QR goes to this person's Telegram if linked; it always shows on the web.
        runManualPortalSyncInBackground(visit_date, req.user.username, access.chatId ? [access.chatId] : []).catch(err => {
            logger.error('❌ Error in manual portal background sync:', err);
            currentSyncStatus.status = 'failed';
            currentSyncStatus.step = 'failed';
            currentSyncStatus.message = `เกิดข้อผิดพลาดในการรันระบบเบื้องหลัง: ${err.message}`;
            currentSyncStatus.error = err.message;
        });

        res.json({
            success: true,
            message: 'เริ่มต้นดาวน์โหลดข้อมูลผ่านบอทเรียบร้อยแล้ว'
        });

    } catch (error) {
        logger.error('Manual Portal Download Sync Trigger Error:', error);
        res.status(500).json({ success: false, message: `เกิดข้อผิดพลาดในการประมวลผล: ${error.message}` });
    }
});

/**
 * Endpoint สำหรับดึงสถานะความคืบหน้าการซิงก์ข้อมูล
 */
app.get('/api/sync/status', authenticateToken, (req, res) => {
    checkSyncStatusTimeout();
    res.json(currentSyncStatus);
});

/**
 * Endpoint สำหรับดึงสถานะเซสชัน NHSO/ThaiD ล่าสุด
 */
app.get('/api/nhso/session-status', authenticateToken, (req, res) => {
    try {
        const info = getNhsoSessionStatusInfo();
        res.json({
            success: true,
            ...info
        });
    } catch (error) {
        logger.error('Error fetching NHSO session status:', error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงสถานะเซสชัน' });
    }
});

/**
 * Endpoint สำหรับสั่ง Refresh/Keep-Alive เซสชัน สปสช. ทันทีจากหน้าเว็บ
 */
app.post('/api/nhso/refresh-session', authenticateToken, async (req, res) => {
    try {
        logger.info(`⏰ Manual NHSO Session Refresh triggered by user: ${req.user?.username || 'unknown'}`);
        
        keepAliveNhsoSession().catch(err => {
            logger.error('Manual Session Refresh background error:', err);
        });

        res.json({
            success: true,
            message: 'ส่งคำสั่งรีเฟรชเซสชัน สปสช. ในเบื้องหลังแล้ว'
        });
    } catch (error) {
        logger.error('Error refreshing NHSO session:', error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการส่งคำสั่งรีเฟรชเซสชัน' });
    }
});

async function runManualPortalSyncInBackground(visit_date, username = null, chatIds = []) {
    logger.info(`📥 [Background Portal Sync] Starting for date: ${visit_date}`);
    const syncRunId = await createSyncRun('nhso-portal', visit_date, username);

    try {
        const dlResult = await downloadNhsoReport(visit_date, (step, message, extra = null) => {
            currentSyncStatus.step = step;
            currentSyncStatus.message = message;
            if (step === 'waiting_thaid_scan' && extra) {
                const qr = typeof extra === 'string' ? { qrCodeUrl: extra } : extra;
                currentSyncStatus.qrCodeUrl = qr.qrCodeUrl || '';
                currentSyncStatus.qrRefCode = qr.refCode || null;
                currentSyncStatus.qrExpiresAt = qr.expiresAt || null;
                currentSyncStatus.qrRound = qr.round || null;
            }
        }, { chatIds });
        
        if (!dlResult.success || !dlResult.filePath) {
            logger.error(`❌ [Background Portal Sync] Download failed: ${dlResult.error}`);
            
            currentSyncStatus.status = 'failed';
            currentSyncStatus.step = 'failed';
            currentSyncStatus.message = `ดาวน์โหลดรายงานไม่สำเร็จ: ${dlResult.error || 'ข้อผิดพลาดบราวเซอร์'}`;
            currentSyncStatus.error = dlResult.error;

            await finishSyncRun(syncRunId, 'failed', 0, 'NHSO portal download failed', dlResult.error || 'Download failed');
            return;
        }

        logger.info(`📥 [Background Portal Sync] Reading downloaded file: ${dlResult.filePath}`);
        currentSyncStatus.step = 'importing_database';
        currentSyncStatus.message = 'ดาวน์โหลดรายงานสำเร็จ กำลังอ่านไฟล์และนำเข้าข้อมูลดิบลงตาราง HOSxP...';

        const fileBuffer = fs.readFileSync(dlResult.filePath);
        const workbook = xlsx.read(fileBuffer, { type: 'buffer', cellDates: true });
        const sheetName = workbook.SheetNames[0];
        const excelData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { 
            raw: false, 
            dateNF: 'yyyy-mm-dd hh:mm:ss' 
        });

        // นำเข้าข้อมูลและประมวลผล Sync
        await runHosxpSync(excelData, visit_date);
        
        currentSyncStatus.step = 'cross_checking';
        currentSyncStatus.message = 'นำเข้าข้อมูลดิบสำเร็จ กำลังประมวลผลจับคู่เปรียบเทียบสิทธิ์...';

        const hosxpData = await getHosxpVisits(visit_date);
        const processedData = processCrossCheck(hosxpData, excelData);
        await saveTrackingResults(processedData);
        
        logger.info('✅ [Background Portal Sync] Database sync completed.');
        currentSyncStatus.status = 'success';
        currentSyncStatus.step = 'completed';
        currentSyncStatus.message = `การซิงก์และประมวลผลข้อมูลเปรียบเทียบประจำวันที่ ${visit_date} สำเร็จเสร็จสิ้นแล้ว!`;

        // Keep only the latest Excel download as backup
        cleanOldDownloads(path.join(__dirname, '../downloads'));

        // A user-initiated Sync is intentionally local-only: do not generate
        // a summary or send Telegram/LINE notifications from the server.
        await finishSyncRun(syncRunId, 'success', processedData.length, 'NHSO portal sync completed');

    } catch (err) {
        logger.error('❌ [Background Portal Sync] Crash error:', err);
        currentSyncStatus.status = 'failed';
        currentSyncStatus.step = 'failed';
        currentSyncStatus.message = `การซิงก์ขัดข้อง: ${err.message}`;
        currentSyncStatus.error = err.message;
        await finishSyncRun(syncRunId, 'failed', 0, 'NHSO portal sync crashed', err.message);
    }
}

// --- NHSO endpoint batch (web button) ---
// Same job as the Telegram "endpoint" command; the officer still scans each
// ThaiD QR in Telegram.  Only one batch runs at a time per server process.
let endpointRunStatus = { status: 'idle', dryRun: true, total: 0, done: 0, message: '', results: null, events: [], qr: null, startedAt: null, finishedAt: null };

// What this person may do with endpoints (checked against the database on every
// request, so an admin's change applies at once).
app.get('/api/me/endpoint-access', authenticateToken, async (req, res) => {
    try {
        const { canEndpoint, canPortal, telegramLinked } = await getEndpointAccess(req.user.username);
        res.json({ canEndpoint, canPortal, telegramLinked });
    } catch (error) {
        logger.error({ err: error.message }, 'Endpoint access lookup failed:');
        res.status(500).json({ message: 'ตรวจสอบสิทธิ์ไม่สำเร็จ' });
    }
});

// One-time link: opening it and pressing Start in the bot ties this person's Telegram to the account.
app.post('/api/me/telegram-link', authenticateToken, async (req, res) => {
    try {
        res.json(await createTelegramLink(req.user.username));
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.post('/api/endpoint/run', authenticateToken, async (req, res) => {
    const access = await getEndpointAccess(req.user.username).catch(() => null);
    if (!access?.canEndpoint) {
        return res.status(403).json({ success: false, message: 'บัญชีนี้ยังไม่ได้รับสิทธิ์ทำ Endpoint (ให้ผู้ดูแลระบบเปิดสิทธิ์)' });
    }
    if (!access.telegramLinked) {
        return res.status(400).json({ success: false, message: 'กรุณาเชื่อม Telegram ก่อน เพื่อรับ QR ผู้รับรอง' });
    }
    if (endpointRunStatus.status === 'running') {
        return res.status(409).json({ success: false, message: `${endpointRunStatus.requestedBy || 'มีผู้ใช้'} กำลังทำ Endpoint อยู่ กรุณารอให้เสร็จก่อน` });
    }
    const dryRun = req.body?.dry_run !== false;
    // Optional: only the visits the person ticked in the list.
    const vns = Array.isArray(req.body?.vns) ? req.body.vns.map(String).filter(v => /^\d{6,20}$/.test(v)).slice(0, 50) : null;
    logger.info(`🩺 [Endpoint] Web ${dryRun ? 'dry run' : 'save'} requested by ${req.user?.username}${vns?.length ? ` for ${vns.length} picked visit(s)` : ''}`);
    endpointRunStatus = { status: 'running', dryRun, requestedBy: access.displayName, requesterUsername: req.user.username, total: 0, done: 0, message: 'กำลังเริ่ม...', results: null, events: [], qr: null, startedAt: new Date(), finishedAt: null };

    runEndpointBatch({
        dryRun,
        vns: vns?.length ? vns : null,
        chatIds: [access.chatId],
        requestedBy: req.user.username,
        onProgress: ({ event, qr, ...progress }) => {
            endpointRunStatus = { ...endpointRunStatus, ...progress };
            if (qr !== undefined) endpointRunStatus.qr = qr;
            if (event) endpointRunStatus.events = [...endpointRunStatus.events, { at: new Date(), text: event }].slice(-30);
        }
    })
        .then(results => {
            endpointRunStatus = { ...endpointRunStatus, status: 'done', results, qr: null, finishedAt: new Date() };
        })
        .catch(err => {
            logger.error({ err: err.message }, '❌ [Endpoint] Web batch failed:');
            endpointRunStatus = { ...endpointRunStatus, status: 'failed', message: err.message, qr: null, finishedAt: new Date() };
        });

    res.json({ success: true, message: 'เริ่มงาน Endpoint แล้ว' });
});

// Card-reader route: staff do the endpoint by hand in the NHSO portal on their
// own PC (Agent + reader); these give them today's cases and record each one.
app.get('/api/endpoint/manual-cases', authenticateToken, async (req, res) => {
    const access = await getEndpointAccess(req.user.username).catch(() => null);
    if (!access?.canEndpoint) return res.status(403).json({ message: 'บัญชีนี้ยังไม่ได้รับสิทธิ์ทำ Endpoint' });
    try {
        // now: the server's Bangkok clock, so the helper can correct its PC's clock.
        // helper.minVersion: the oldest helper allowed to start runs ("" = any).
        res.json({
            cases: await listManualEndpointCases(),
            now: bangkokNowHHMM(),
            helper: { minVersion: String(process.env.ENDPOINT_HELPER_MIN_VERSION || '').trim() }
        });
    } catch (error) {
        logger.error({ err: error.message }, 'Manual endpoint list failed:');
        res.status(500).json({ message: 'โหลดรายการไม่สำเร็จ' });
    }
});

// Authen Code at the counter: today's patients without an Authen Code, for the
// Chrome helper to fill the NHSO "behalf" form.  Same permission as endpoints.
app.get('/api/authen/cases', authenticateToken, async (req, res) => {
    const access = await getEndpointAccess(req.user.username).catch(() => null);
    if (!access?.canEndpoint) return res.status(403).json({ message: 'บัญชีนี้ยังไม่ได้รับสิทธิ์ (ให้ผู้ดูแลระบบเปิด "ทำ Endpoint ได้")' });
    try {
        res.json({ cases: await listAuthenCases() });
    } catch (error) {
        logger.error({ err: error.message }, 'Authen case list failed:');
        res.status(500).json({ message: 'โหลดรายการไม่สำเร็จ' });
    }
});

app.post('/api/endpoint/manual-done', authenticateToken, async (req, res) => {
    const access = await getEndpointAccess(req.user.username).catch(() => null);
    if (!access?.canEndpoint) return res.status(403).json({ message: 'บัญชีนี้ยังไม่ได้รับสิทธิ์ทำ Endpoint' });
    const vn = String(req.body?.vn || '');
    if (!/^\d{6,20}$/.test(vn)) return res.status(400).json({ message: 'VN ไม่ถูกต้อง' });
    try {
        const method = req.body?.method === 'extension' ? 'extension' : 'manual';
        const status = req.body?.status === 'unconfirmed' ? 'save_unconfirmed' : 'saved';
        const note = typeof req.body?.note === 'string' ? req.body.note : null;
        const result = await recordManualEndpoint(vn, req.user.username, undefined, method, status, note);
        await writeAuditLog(req, 'endpoint_manual_done', 'visit', vn, { by: req.user.username, method, status, helper: String(req.get('x-helper-version') || '').slice(0, 20) });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});

app.get('/api/endpoint/status', authenticateToken, (req, res) => {
    // The QR is the requester's to scan: other viewers see progress only.
    const { qr, requesterUsername, ...status } = endpointRunStatus;
    res.json({ ...status, isMine: req.user.username === requesterUsername, qr: req.user.username === requesterUsername ? qr : null });
});

app.get('/api/tracking/dashboard', authenticateToken, async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        const { date, status } = req.query;
        let query = 'SELECT * FROM visit_tracking WHERE 1=1';
        const params = [];

        if (date) {
            query += ' AND visit_date = ?';
            params.push(date);
        }
        if (status) {
            query += ' AND color_status = ?';
            params.push(status);
        }

        query += ' ORDER BY color_status ASC, full_name ASC';

        const [rows] = await trackerPool.query(query, params);
        
        let hosxpStats = null;
        if (date) {
            // Optional: without it the page counts the tracked rows itself.
            hosxpStats = await getHosxpTotalVisits(date).catch(() => null);
        }

        res.json({
            trackingData: rows,
            hosxpStats: hosxpStats,
            disableNotifications: process.env.DISABLE_NOTIFICATIONS === 'true',
            syncReportsEnabled: SYNC_REPORTS_ENABLED,
            dashboardModulesEnabled: DASHBOARD_MODULES_ENABLED,
            generated_at: new Date().toISOString()
        });
    } catch (error) {
        logger.error('Dashboard Fetch Error:', error);
        res.status(500).json({ message: 'ไม่สามารถดึงข้อมูล Dashboard ได้' });
    }
});

app.get('/api/tracking/rights-table', authenticateToken, async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');

        const date = req.query.date || new Date().toLocaleDateString('sv', { timeZone: 'Asia/Bangkok' });
        if (!isValidDateString(date)) {
            return res.status(400).json({ message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        }

        const [rows] = await hosxpPool.query(
            `SELECT
                v.vn,
                CONCAT('cid_', v.cid) AS cid_check,
                v.cid,
                vp.pttype,
                v.pttype AS main_pttype,
                py.hipdata_code AS pcode,
                vp.Auth_Code AS authCode,
                vp.claim_code,
                td.claimcode AS nhso_claim_code,
                td.authen_code_type,
                vp.pttype_note,
                vp.staff,
                CASE
                    WHEN td.claimcode IS NULL THEN 'ยังไม่ได้นำเข้า'
                    WHEN NULLIF(TRIM(vp.Auth_Code), '') IS NULL THEN 'ยังไม่เปิด Authen'
                    WHEN (SELECT COUNT(cid) FROM vn_stat WHERE vstdate = v.vstdate AND cid = v.cid) > 1 THEN 'ตรวจสอบ'
                    WHEN vp.claim_code = td.claimcode THEN 'ตรง'
                    ELSE 'ไม่ตรง'
                END AS check_claimcode,
                v.uc_money,
                v.item_money,
                CAST(CONVERT(k.department USING utf8) AS CHAR) AS department,
                COUNT(DISTINCT v.cid) AS cc_cid
             FROM vn_stat v
             LEFT OUTER JOIN visit_pttype vp ON vp.vn = v.vn
             LEFT OUTER JOIN temp_authen_code td ON td.cid = v.cid
                AND td.status_use <> 'C'
                AND td.dateser = v.vstdate
                AND td.flag = 'D'
             LEFT OUTER JOIN pttype py ON py.pttype = v.pttype
             LEFT OUTER JOIN ovst ov ON ov.vn = v.vn
             LEFT JOIN kskdepartment k ON k.depcode = ov.main_dep
             WHERE v.vstdate = ?
               AND ov.an IS NULL
             GROUP BY v.vn
             ORDER BY py.hipdata_code, vp.Auth_Code, vp.claim_code`,
            [date]
        );

        res.json({
            success: true,
            visit_date: date,
            count: rows.length,
            rows: rows.map(row => ({ ...row, endpoint_right: isEndpointRight({ pcode: row.pcode, pttype: row.main_pttype }) })),
            generated_at: new Date().toISOString()
        });
    } catch (error) {
        logger.error('Rights Tracking Table Fetch Error:', error);
        res.status(500).json({ message: 'ไม่สามารถดึงข้อมูลตารางทุกสิทธิได้' });
    }
});

app.get('/api/tracking/group-insights', authenticateToken, async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        const { date, group_by = 'department', hipdata_code } = req.query;
        if (!date) return res.status(400).json({ message: 'กรุณาระบุ date' });
        if (!isValidDateString(date)) return res.status(400).json({ message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        const hipdataCodes = String(hipdata_code || DEFAULT_HIPDATA_SQL_LIST)
            .split(',')
            .map(code => code.trim().replace(/^['"]|['"]$/g, '').toUpperCase())
            .filter(code => /^[A-Z0-9_-]+$/.test(code));
        const safeHipdataCodes = hipdataCodes.length > 0 ? hipdataCodes : DEFAULT_HIPDATA_CODES;
        const groupColumns = {
            department: {
                expression: "COALESCE(NULLIF(TRIM(department), ''), 'ไม่ระบุแผนก')",
                label: 'แผนก'
            },
            subdistrict: {
                expression: "COALESCE(NULLIF(TRIM(subdistrict_name), ''), 'ไม่ระบุตำบล')",
                label: 'ตำบล'
            }
        };
        const groupConfig = groupColumns[group_by] || groupColumns.department;

        let ucPendingByDepartment = [];
        try {
            const hosxpGroupColumns = {
                department: "COALESCE(NULLIF(TRIM(CONVERT(k.department USING utf8)), ''), 'ไม่ระบุแผนก')",
                subdistrict: "COALESCE(NULLIF(TRIM(CONVERT(t.name USING utf8)), ''), 'ไม่ระบุตำบล')"
            };
            const hosxpGroupExpression = hosxpGroupColumns[group_by] || hosxpGroupColumns.department;
            [ucPendingByDepartment] = await hosxpPool.query(
                `SELECT
                    ${hosxpGroupExpression} AS group_key,
                    ${hosxpGroupExpression} AS group_label,
                    COUNT(DISTINCT v.vn) AS count,
                    COALESCE(SUM(v.uc_money), 0) AS total_money,
                    COUNT(DISTINCT CASE WHEN td.claimcode IS NULL THEN v.vn ELSE NULL END) AS red_count,
                    COUNT(DISTINCT CASE WHEN td.claimcode IS NOT NULL THEN v.vn ELSE NULL END) AS yellow_count
                 FROM vn_stat v
                 LEFT JOIN ovst ov ON ov.vn = v.vn
                 LEFT JOIN kskdepartment k ON k.depcode = ov.main_dep
                 LEFT JOIN patient p ON p.hn = v.hn
                 LEFT JOIN thaiaddress t ON t.chwpart = p.chwpart
                    AND t.amppart = p.amppart
                    AND t.tmbpart = p.tmbpart
                 LEFT JOIN temp_authen_code td ON td.cid = v.cid
                    AND td.status_use <> 'C'
                    AND td.dateser = v.vstdate
                    AND td.flag = 'D'
                 LEFT JOIN pttype py ON py.pttype = v.pttype
                 WHERE v.vstdate = ?
                   AND UPPER(py.hipdata_code) = 'UCS'
                   AND COALESCE(ov.pt_subtype, '') <> '1'
                   AND ov.an IS NULL
                   AND (td.claimcode IS NULL OR td.authen_code_type IS NULL OR UPPER(td.authen_code_type) NOT IN ('EP', 'ENDPOINT'))
                   AND COALESCE(v.uc_money, 0) > 0
                 GROUP BY group_key
                 ORDER BY count DESC, total_money DESC
                 LIMIT 10`,
                [date]
            );
        } catch (hosxpError) {
            logger.warn('HOSxP UC pending department summary unavailable:', hosxpError.message);
            [ucPendingByDepartment] = await trackerPool.query(
                `SELECT
                    ${groupConfig.expression} AS group_key,
                    ${groupConfig.expression} AS group_label,
                    COUNT(*) AS count,
                    COALESCE(SUM(uc_money), 0) AS total_money,
                    SUM(color_status = 'RED') AS red_count,
                    SUM(color_status = 'YELLOW') AS yellow_count
                 FROM visit_tracking
                 WHERE visit_date = ?
                   AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')
                   AND color_status IN ('RED', 'YELLOW')
                 GROUP BY group_key
                 ORDER BY count DESC, total_money DESC
                 LIMIT 10`,
                [date]
            );
        }

        const [ucDebtorByDepartment] = await trackerPool.query(
            `SELECT
                ${groupConfig.expression} AS group_key,
                ${groupConfig.expression} AS group_label,
                COUNT(*) AS count,
                COALESCE(SUM(uc_money), 0) AS total_money,
                SUM(color_status = 'RED') AS red_count,
                SUM(color_status = 'YELLOW') AS yellow_count,
                SUM(color_status = 'GREEN') AS green_count
             FROM visit_tracking
             WHERE visit_date = ?
               AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')
               AND COALESCE(uc_money, 0) > 0
             GROUP BY group_key
             ORDER BY total_money DESC, count DESC
             LIMIT 10`,
                [date]
            );

        const [[pendingTotal]] = await trackerPool.query(
            `SELECT COUNT(*) AS count, COALESCE(SUM(uc_money), 0) AS total_money
             FROM visit_tracking
             WHERE visit_date = ?
               AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')
               AND color_status IN ('RED', 'YELLOW')`,
            [date]
        );

        const [[debtorTotal]] = await trackerPool.query(
            `SELECT COUNT(*) AS count, COALESCE(SUM(uc_money), 0) AS total_money
             FROM visit_tracking
             WHERE visit_date = ?
               AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')
               AND COALESCE(uc_money, 0) > 0`,
            [date]
        );

        const [[ucTotal]] = await trackerPool.query(
            `SELECT COUNT(*) AS count, COALESCE(SUM(uc_money), 0) AS total_money
             FROM visit_tracking
             WHERE visit_date = ?
               AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')`,
            [date]
        );

        const [[trackerServiceTotal]] = await trackerPool.query(
            `SELECT COUNT(*) AS count
             FROM visit_tracking
             WHERE visit_date = ?`,
            [date]
        );
        let serviceTotal = {
            count: Number(trackerServiceTotal?.count || 0),
            source: 'visit_tracking'
        };
        let serviceByGroup = [];
        try {
            const hosxpServiceGroupColumns = {
                department: "COALESCE(NULLIF(TRIM(CONVERT(k.department USING utf8)), ''), 'ไม่ระบุแผนก')",
                subdistrict: "COALESCE(NULLIF(TRIM(CONVERT(t.name USING utf8)), ''), 'ไม่ระบุตำบล')"
            };
            const hosxpServiceGroupExpression = hosxpServiceGroupColumns[group_by] || hosxpServiceGroupColumns.department;
            const [[hosxpServiceTotal]] = await hosxpPool.query(
                `SELECT COUNT(DISTINCT v.vn) AS count
                 FROM vn_stat v
                 WHERE v.vstdate = ?`,
                [date]
            );
            serviceTotal = {
                count: Number(hosxpServiceTotal?.count || 0),
                source: 'hosxp_vn_stat'
            };
            [serviceByGroup] = await hosxpPool.query(
                `SELECT
                    ${hosxpServiceGroupExpression} AS group_key,
                    ${hosxpServiceGroupExpression} AS group_label,
                    COUNT(DISTINCT v.vn) AS count
                 FROM vn_stat v
                 LEFT JOIN ovst ov ON ov.vn = v.vn
                 LEFT JOIN kskdepartment k ON k.depcode = ov.main_dep
                 LEFT JOIN patient p ON p.hn = v.hn
                 LEFT JOIN thaiaddress t ON t.chwpart = p.chwpart
                    AND t.amppart = p.amppart
                    AND t.tmbpart = p.tmbpart
                 WHERE v.vstdate = ?
                 GROUP BY group_key
                 ORDER BY count DESC
                 LIMIT 10`,
                [date]
            );
        } catch (hosxpError) {
            logger.warn('HOSxP service total unavailable:', hosxpError.message);
            [serviceByGroup] = await trackerPool.query(
                `SELECT
                    ${groupConfig.expression} AS group_key,
                    ${groupConfig.expression} AS group_label,
                    COUNT(*) AS count
                 FROM visit_tracking
                 WHERE visit_date = ?
                 GROUP BY group_key
                 ORDER BY count DESC
                 LIMIT 10`,
                [date]
            );
        }

        let notImportedTotal = null;
        try {
            const hipdataPlaceholders = safeHipdataCodes.map(() => '?').join(',');
            const [[hosxpNotImportedTotal]] = await hosxpPool.query(
                `SELECT COUNT(DISTINCT v.vn) AS count, COALESCE(SUM(v.uc_money), 0) AS total_money
                 FROM vn_stat v
                 LEFT JOIN ovst ov ON ov.vn = v.vn
                 LEFT JOIN pttype py ON py.pttype = v.pttype
                 LEFT JOIN temp_authen_code td ON td.cid = v.cid
                    AND td.status_use <> 'C'
                    AND td.dateser = v.vstdate
                    AND td.flag = 'D'
                 WHERE v.vstdate = ?
                   AND UPPER(py.hipdata_code) IN (${hipdataPlaceholders})
                   AND COALESCE(ov.pt_subtype, '') <> '1'
                   AND ov.an IS NULL
                   AND td.claimcode IS NULL`,
                [date, ...safeHipdataCodes]
            );
            notImportedTotal = {
                count: Number(hosxpNotImportedTotal?.count || 0),
                total_money: Number(hosxpNotImportedTotal?.total_money || 0),
                source: 'hosxp_temp_authen_code',
                count_type: 'distinct_vn',
                hipdata_codes: safeHipdataCodes,
                condition: 'missing_temp_authen_claimcode'
            };
        } catch (hosxpError) {
            logger.warn('HOSxP temp authencode not-imported summary unavailable:', hosxpError.message);
        }
        if (!notImportedTotal) {
            [[notImportedTotal]] = await trackerPool.query(
            `SELECT COUNT(*) AS count, COALESCE(SUM(uc_money), 0) AS total_money
             FROM visit_tracking
             WHERE visit_date = ?
               AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')
               AND color_status = 'RED'`,
                [date]
            );
        }

        const [ucPendingByRight] = await trackerPool.query(
            `SELECT
                COALESCE(NULLIF(TRIM(pttype_note), ''), NULLIF(TRIM(pttype), ''), 'ไม่ระบุสิทธิ') AS right_name,
                COUNT(*) AS count,
                COALESCE(SUM(uc_money), 0) AS total_money
             FROM visit_tracking
             WHERE visit_date = ?
               AND UPPER(COALESCE(pcode, '')) IN ('UC', 'UCS')
               AND color_status IN ('RED', 'YELLOW')
             GROUP BY right_name
             ORDER BY count DESC, total_money DESC
             LIMIT 9`,
            [date]
        );

        let debtorBySpp = [];
        let hosxpDebtorTotal = null;
        try {
            const rightCardCountColumns = RIGHT_CARD_DEFINITIONS
                .map(buildRightCardCountColumn)
                .join(',\n                    ');
            const [sppRows] = await hosxpPool.query(
                `SELECT
                    ${rightCardCountColumns}
                 FROM vn_stat v
                 LEFT JOIN ovst ov ON ov.vn = v.vn
                 LEFT JOIN pttype py ON py.pttype = v.pttype
                 WHERE v.vstdate = ?
                   AND COALESCE(ov.pt_subtype, '') <> '1'
                   AND ov.an IS NULL`,
                [date]
            );
            const [[hosxpDebtorSummary]] = await hosxpPool.query(
                `SELECT
                    COUNT(DISTINCT CASE WHEN UPPER(py.hipdata_code) = 'UCS' THEN v.vn ELSE NULL END) AS count,
                    COALESCE(SUM(CASE WHEN UPPER(py.hipdata_code) = 'UCS' THEN v.uc_money ELSE 0 END), 0) AS total_money
                 FROM vn_stat v
                 LEFT JOIN ovst ov ON ov.vn = v.vn
                 LEFT JOIN temp_authen_code td ON td.cid = v.cid
                    AND td.status_use <> 'C'
                    AND td.dateser = v.vstdate
                    AND td.flag = 'D'
                 LEFT JOIN pttype py ON py.pttype = v.pttype
                 WHERE v.vstdate = ?
                   AND COALESCE(ov.pt_subtype, '') <> '1'
                   AND ov.an IS NULL
                   AND (td.claimcode IS NULL OR td.authen_code_type IS NULL OR UPPER(td.authen_code_type) NOT IN ('EP', 'ENDPOINT'))
                   AND COALESCE(v.uc_money, 0) > 0`,
                [date]
            );
            const sppSummary = sppRows[0] || {};
            debtorBySpp = RIGHT_CARD_DEFINITIONS.map(definition => ({
                key: definition.key,
                right_name: definition.label,
                count: Number(sppSummary[definition.key] || 0),
                total_money: 0,
                count_type: 'distinct_hn',
                source: 'hosxp_vn_stat',
                group_by: 'pttype_spp_id',
                pttype_spp_ids: definition.pttypeSppIds
            }));
            hosxpDebtorTotal = {
                count: Number(hosxpDebtorSummary?.count || 0),
                total_money: Number(hosxpDebtorSummary?.total_money || 0),
                source: 'hosxp_vn_stat',
                count_type: 'distinct_vn',
                hipdata_codes: ['UCS']
            };
        } catch (hosxpError) {
            logger.warn('HOSxP debtor SPP summary unavailable:', hosxpError.message);
        }

        res.json({
            success: true,
            visit_date: date,
            generated_at: new Date().toISOString(),
            group_by: groupColumns[group_by] ? group_by : 'department',
            group_label: groupConfig.label,
            totals: {
                ucPending: pendingTotal,
                ucDebtor: hosxpDebtorTotal || debtorTotal,
                serviceTotal,
                ucTotal,
                notImported: notImportedTotal
            },
            ucPendingByRight,
            debtorBySpp,
            serviceByGroup,
            ucPendingByDepartment,
            ucDebtorByDepartment
        });
    } catch (error) {
        logger.error('Group insights fetch error:', error);
        res.status(500).json({ message: 'ไม่สามารถดึงข้อมูลกลุ่มสรุปได้' });
    }
});

app.get('/api/hipdata', authenticateToken, async (req, res) => {
    try {
        const [rows] = await hosxpPool.query(
            `SELECT
                UPPER(TRIM(hipdata_code)) AS code,
                COUNT(*) AS pttype_count
             FROM pttype
             WHERE hipdata_code IS NOT NULL
               AND TRIM(hipdata_code) <> ''
             GROUP BY code
             ORDER BY code ASC`
        );
        const codes = rows
            .map(row => String(row.code || '').trim().toUpperCase())
            .filter(code => /^[A-Z0-9_-]+$/.test(code));
        const selectedCodes = codes.length > 0 ? codes : DEFAULT_HIPDATA_CODES;
        res.json({
            success: true,
            codes,
            selected_codes: selectedCodes,
            sql_list: selectedCodes.map(code => `'${code}'`).join(','),
            rows
        });
    } catch (error) {
        logger.error('Hipdata fetch error:', error);
        res.json({
            success: true,
            fallback: true,
            codes: DEFAULT_HIPDATA_CODES,
            selected_codes: DEFAULT_HIPDATA_CODES,
            sql_list: DEFAULT_HIPDATA_SQL_LIST,
            rows: DEFAULT_HIPDATA_CODES.map(code => ({ code, pttype_count: 0 }))
        });
    }
});

/**
 * ดึงข้อมูลสรุปแบบเรียลไทม์ (แผนที่ความหนาแน่นคนไข้รายตำบล + ปริมาณคนไข้ตามแผนก)
 */
app.get('/api/dashboard/live-data', authenticateToken, requireDashboardModulesEnabled, async (req, res) => {
    try {
        const visit_date = req.query.date || new Date().toLocaleDateString('sv', { timeZone: 'Asia/Bangkok' });
        logger.info(`📊 [Live Dashboard] Fetching live data for date: ${visit_date} by user: ${req.user.username}`);
        const data = await getCachedLiveDashboardData(visit_date);
        res.json(data);
    } catch (error) {
        logger.error('❌ Error fetching live dashboard data:', error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูล Dashboard' });
    }
});

/**
 * ดึงไฟล์ GeoJSON ของตำบลในอำเภอคลองหาด
 */
app.get('/api/geojson', authenticateToken, async (req, res) => {
    try {
        const geojsonPath = path.join(__dirname, 'khlonghat.geojson');
        fs.readFile(geojsonPath, 'utf8', (err, data) => {
            if (err) {
                logger.error('Error reading GeoJSON:', err);
                return res.status(500).json({ error: 'ไม่พบไฟล์ขอบเขตแผนที่ระดับตำบล' });
            }
            res.setHeader('Content-Type', 'application/json');
            res.send(data);
        });
    } catch (error) {
        logger.error('❌ Error serving geojson:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการโหลดแผนที่' });
    }
});

/**
 * ดึงข้อมูลสรุปรายวัน (Weekly Summary)
 */
app.get('/api/tracking/summary', authenticateToken, async (req, res) => {
    try {
        const query = `
            SELECT 
                visit_date, 
                SUM(CASE WHEN color_status = 'RED' THEN 1 ELSE 0 END) as red,
                SUM(CASE WHEN color_status = 'YELLOW' THEN 1 ELSE 0 END) as yellow,
                SUM(CASE WHEN color_status = 'GREEN' THEN 1 ELSE 0 END) as green,
                COUNT(*) as total
            FROM visit_tracking 
            WHERE visit_date >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
            GROUP BY visit_date 
            ORDER BY visit_date DESC
        `;
        const [rows] = await trackerPool.query(query);
        res.json(rows);
    } catch (error) {
        res.status(500).json({ message: 'ไม่สามารถดึงข้อมูลสรุปได้' });
    }
});

// --- Grafana-like Custom Query Routes ---

// 1. Endpoint รันคำสั่ง SQL Query
app.post('/api/custom-query', authenticateToken, requireDashboardModulesEnabled, requireAdmin, async (req, res) => {
    try {
        const { query, db_type, visit_date, hipdata_code } = req.body;
        if (!query) return res.status(400).json({ message: 'กรุณาระบุคำสั่ง SQL Query' });
        if (visit_date && !isValidDateString(visit_date)) return res.status(400).json({ message: 'รูปแบบวันที่ไม่ถูกต้อง กรุณาใช้ YYYY-MM-DD' });
        if (db_type && !['hosxp', 'tracker'].includes(db_type)) return res.status(400).json({ message: 'db_type ไม่ถูกต้อง' });
        if (hasMultipleStatements(query)) return res.status(400).json({ message: 'ไม่อนุญาตให้รันหลาย SQL statement ในครั้งเดียว' });

        // ตรวจสอบความปลอดภัยเบื้องต้น
        const isReadQuery = isReadOnlySql(query);

        if (!isReadQuery && (process.env.ALLOW_MUTATING_CUSTOM_QUERY !== 'true' || req.user.role !== 'admin')) {
            return res.status(403).json({ 
                message: 'Forbidden: SQL Panel เปิดให้อ่านข้อมูลเท่านั้น หากต้องการรันคำสั่งแก้ข้อมูลต้องเป็น admin และตั้งค่า ALLOW_MUTATING_CUSTOM_QUERY=true ชั่วคราว'
            });
        }

        // แปลง Grafana Macros
        const processedQuery = replaceGrafanaMacros(query, visit_date, hipdata_code || DEFAULT_HIPDATA_SQL_LIST);
        logger.info(`[SQL Query] DB: ${db_type || 'hosxp'} | User: ${req.user.username} | Role: ${req.user.role}`);

        const pool = db_type === 'tracker' ? trackerPool : hosxpPool;
        const startTime = Date.now();
        const [rows] = await pool.query(processedQuery);
        const executionTimeMs = Date.now() - startTime;
        const rowsCount = Array.isArray(rows) ? rows.length : 0;

        await trackerPool.query(
            `INSERT INTO query_history (username, db_type, query_text, visit_date, hipdata_code, rows_count, execution_time_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [req.user.username || null, db_type || 'hosxp', query, visit_date || null, hipdata_code || null, rowsCount, executionTimeMs]
        );
        await writeAuditLog(req, 'custom_query_run', 'sql_query', null, {
            dbType: db_type || 'hosxp',
            readOnly: isReadQuery,
            rows: rowsCount,
            executionTimeMs
        });

        res.json({
            success: true,
            rows,
            executionTimeMs,
            processedQuery
        });
    } catch (error) {
        logger.error('❌ SQL Query Error:', error.message);
        res.status(500).json({ message: `ข้อผิดพลาด SQL: ${error.message}` });
    }
});

app.get('/api/query-history', authenticateToken, requireDashboardModulesEnabled, async (req, res) => {
    try {
        const [rows] = await trackerPool.query(
            `SELECT id, db_type, query_text, visit_date, hipdata_code, rows_count, execution_time_ms, created_at
             FROM query_history
             WHERE username = ?
             ORDER BY id DESC
             LIMIT 20`,
            [req.user.username || null]
        );
        res.json({ success: true, history: rows });
    } catch (error) {
        logger.error('Query history fetch error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/query-history', authenticateToken, requireDashboardModulesEnabled, async (req, res) => {
    try {
        await trackerPool.query('DELETE FROM query_history WHERE username = ?', [req.user.username || null]);
        await writeAuditLog(req, 'query_history_clear', 'query_history', req.user.username || null);
        res.json({ success: true, message: 'ล้างประวัติคำสั่ง SQL สำเร็จ' });
    } catch (error) {
        logger.error('Query history clear error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 2. ดึงรายการคำสั่งที่บันทึกไว้
app.get('/api/saved-queries', authenticateToken, requireDashboardModulesEnabled, async (req, res) => {
    try {
        const [rows] = await trackerPool.query('SELECT * FROM saved_queries ORDER BY name ASC');
        res.json(rows);
    } catch (error) {
        logger.error('Saved queries fetch error:', error);
        res.json([]);
    }
});

// 3. บันทึกคำสั่ง
app.post('/api/saved-queries', authenticateToken, requireDashboardModulesEnabled, async (req, res) => {
    try {
        const { name, query_text, db_type } = req.body;
        if (!name || !query_text) return res.status(400).json({ message: 'กรุณาระบุชื่อและคำสั่ง SQL' });

        await trackerPool.query(
            'INSERT INTO saved_queries (name, query_text, db_type) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE query_text = VALUES(query_text), db_type = VALUES(db_type)',
            [name, query_text, db_type || 'hosxp']
        );
        await writeAuditLog(req, 'saved_query_upsert', 'saved_query', name, { dbType: db_type || 'hosxp' });
        res.json({ success: true, message: 'บันทึกคำสั่งสำเร็จ' });
    } catch (error) {
        res.status(500).json({ message: `ไม่สามารถบันทึกได้: ${error.message}` });
    }
});

// 4. ลบคำสั่ง
app.delete('/api/saved-queries/:id', authenticateToken, requireDashboardModulesEnabled, async (req, res) => {
    try {
        const { id } = req.params;
        await trackerPool.query('DELETE FROM saved_queries WHERE id = ?', [id]);
        await writeAuditLog(req, 'saved_query_delete', 'saved_query', id);
        res.json({ success: true, message: 'ลบคำสั่งสำเร็จ' });
    } catch (error) {
        res.status(500).json({ message: `ไม่สามารถลบได้: ${error.message}` });
    }
});

// --- Admin User Management CRUD API ---

// Helper middleware to check if user has admin role
function requireAdmin(req, res, next) {
    if (req.user && req.user.role === 'admin') {
        next();
    } else {
        res.status(403).json({ success: false, message: 'Forbidden: Requires admin privileges' });
    }
}

// 1. Get all users
app.get('/api/admin/users', authenticateToken, requireAdmin, async (req, res) => {
    try {
        await ensureUserAccessColumns();
        const [rows] = await trackerPool.query('SELECT id, username, full_name, role, department, line_token, line_group_id, telegram_token, telegram_chat_id, can_endpoint, can_portal, created_at, updated_at FROM users ORDER BY id ASC');
        res.json(rows.map(({ line_token, telegram_token, ...user }) => ({
            ...user,
            has_line_token: Boolean(line_token),
            has_telegram_token: Boolean(telegram_token),
            notification_tokens_encrypted: [line_token, telegram_token].filter(Boolean).every(isEncryptedNotificationToken)
        })));
    } catch (error) {
        logger.error('Fetch users error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 2. Create user
app.post('/api/admin/users', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { username, full_name, role, department, line_token, line_group_id, telegram_token, telegram_chat_id, can_endpoint, can_portal } = req.body;
        if (!username) {
            return res.status(400).json({ success: false, message: 'กรุณากรอก Username' });
        }
        await ensureUserAccessColumns();
        const [result] = await trackerPool.query(
            `INSERT INTO users (username, full_name, role, department, line_token, line_group_id, telegram_token, telegram_chat_id, can_endpoint, can_portal) 
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [username, full_name || '', role || 'user', department || '', encryptNotificationToken(line_token), line_group_id || null, encryptNotificationToken(telegram_token), telegram_chat_id || null, can_endpoint ? 1 : 0, can_portal ? 1 : 0]
        );
        await writeAuditLog(req, 'user_create', 'user', result.insertId, { username, role: role || 'user', department: department || '', can_endpoint: Boolean(can_endpoint), can_portal: Boolean(can_portal) });
        res.json({ success: true, message: 'เพิ่มผู้ใช้งานสำเร็จ' });
    } catch (error) {
        logger.error('Create user error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 3. Update user
app.put('/api/admin/users/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { username, full_name, role, department, line_token, line_group_id, telegram_token, telegram_chat_id, can_endpoint, can_portal } = req.body;
        if (!username) {
            return res.status(400).json({ success: false, message: 'กรุณากรอก Username' });
        }
        await ensureUserAccessColumns();
        const [[existingUser]] = await trackerPool.query('SELECT line_token, telegram_token FROM users WHERE id = ?', [id]);
        if (!existingUser) return res.status(404).json({ success: false, message: 'ไม่พบผู้ใช้งาน' });
        await trackerPool.query(
            `UPDATE users 
             SET username = ?, full_name = ?, role = ?, department = ?, line_token = ?, line_group_id = ?, telegram_token = ?, telegram_chat_id = ?, can_endpoint = ?, can_portal = ? 
             WHERE id = ?`,
            [username, full_name || '', role || 'user', department || '', line_token ? encryptNotificationToken(line_token) : existingUser.line_token, line_group_id || null, telegram_token ? encryptNotificationToken(telegram_token) : existingUser.telegram_token, telegram_chat_id || null, can_endpoint ? 1 : 0, can_portal ? 1 : 0, id]
        );
        await writeAuditLog(req, 'user_update', 'user', id, { username, role: role || 'user', department: department || '', can_endpoint: Boolean(can_endpoint), can_portal: Boolean(can_portal) });
        res.json({ success: true, message: 'แก้ไขข้อมูลผู้ใช้งานสำเร็จ' });
    } catch (error) {
        logger.error('Update user error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 4. Delete user
app.delete('/api/admin/users/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await trackerPool.query('DELETE FROM users WHERE id = ?', [id]);
        await writeAuditLog(req, 'user_delete', 'user', id);
        res.json({ success: true, message: 'ลบผู้ใช้งานสำเร็จ' });
    } catch (error) {
        logger.error('Delete user error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// --- Endpoint history and held cases (admin) ---
// A save the portal never confirmed is "save_unconfirmed" and is never redone on
// its own. After checking "ค้นหา/ลบรายการที่ยืนยันแล้ว" in the NHSO portal an admin
// either confirms it was saved, or releases it so it can be done again.
app.get('/api/admin/endpoint-log', authenticateToken, requireAdmin, async (req, res) => {
    try {
        await ensureEndpointLogTable();
        const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
        const [rows] = await trackerPool.query(
            `SELECT l.id, l.vn, l.amount, l.reason, l.status, l.message, l.requested_by, l.created_at,
                    (l.status = 'save_unconfirmed'
                     AND NOT EXISTS (SELECT 1 FROM nhso_endpoint_log n WHERE n.vn = l.vn AND n.id > l.id AND n.status IN ('saved', 'save_unconfirmed'))) AS is_held
             FROM nhso_endpoint_log l ORDER BY l.id DESC LIMIT ?`,
            [limit]
        );
        res.json({ rows: rows.map(row => ({ ...row, is_held: Boolean(row.is_held) })) });
    } catch (error) {
        logger.error({ err: error.message }, 'Endpoint log fetch failed:');
        res.status(500).json({ message: 'โหลดประวัติ Endpoint ไม่สำเร็จ' });
    }
});

app.post('/api/admin/endpoint-log/:id/resolve', authenticateToken, requireAdmin, async (req, res) => {
    const action = req.body?.action;
    if (!['saved', 'retry'].includes(action)) return res.status(400).json({ message: 'action ต้องเป็น saved หรือ retry' });
    try {
        await ensureEndpointLogTable();
        const [[row]] = await trackerPool.query('SELECT id, vn, status FROM nhso_endpoint_log WHERE id = ?', [Number(req.params.id)]);
        if (!row) return res.status(404).json({ message: 'ไม่พบรายการ' });
        if (row.status !== 'save_unconfirmed') return res.status(409).json({ message: 'รายการนี้ไม่ได้อยู่ในสถานะพักไว้' });
        const note = action === 'saved'
            ? `ผู้ดูแลระบบ ${req.user.username} ตรวจในเว็บ สปสช. แล้วยืนยันว่าบันทึกแล้ว`
            : `ผู้ดูแลระบบ ${req.user.username} ตรวจในเว็บ สปสช. แล้วไม่พบรายการ จึงปลดล็อกให้ทำใหม่`;
        await trackerPool.query(
            'UPDATE nhso_endpoint_log SET status = ?, message = CONCAT(COALESCE(message, \'\'), \' | \', ?) WHERE id = ?',
            [action === 'saved' ? 'saved' : 'released', note, row.id]
        );
        await writeAuditLog(req, 'endpoint_hold_resolved', 'visit', row.vn, { action, by: req.user.username });
        res.json({ success: true });
    } catch (error) {
        logger.error({ err: error.message }, 'Endpoint hold resolve failed:');
        res.status(500).json({ message: 'ดำเนินการไม่สำเร็จ' });
    }
});

app.get('/api/admin/sync-runs', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const [rows] = await trackerPool.query(
            'SELECT id, source, visit_date, status, username, total_records, message, error, started_at, finished_at FROM sync_runs ORDER BY id DESC LIMIT 100'
        );
        const [[summary]] = await trackerPool.query(`
            SELECT
                COUNT(*) AS total_runs,
                SUM(status = 'success') AS success_runs,
                SUM(status = 'failed') AS failed_runs,
                SUM(status = 'running') AS running_runs,
                COALESCE(SUM(total_records), 0) AS total_records
            FROM sync_runs
            WHERE started_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
        `);
        res.json({ success: true, runs: rows, summary });
    } catch (error) {
        logger.error('Fetch sync runs error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/admin/audit-logs', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const [rows] = await trackerPool.query(
            `SELECT id, username, role, action, entity_type, entity_id, details, ip_address, created_at
             FROM audit_logs
             ORDER BY id DESC
             LIMIT 200`
        );
        res.json({ success: true, logs: rows });
    } catch (error) {
        logger.error('Fetch audit logs error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 5. Test Notification
async function handleTestNotification(req, res) {
    try {
        const { type, token, target } = req.body;
        if (!token || !target) {
            return res.status(400).json({ success: false, message: 'กรุณาระบุ Token และ ID ปลายทาง' });
        }

        const testMessage = `🔔 Test Notification from NAE Manages System\n📅 Date: ${new Date().toLocaleString('th-TH')}\n⚙️ Status: Connection OK!`;

        if (type === 'line') {
            logger.info(`📲 Testing LINE message push...`);
            const payload = {
                to: target,
                messages: [
                    {
                        type: 'text',
                        text: testMessage
                    }
                ]
            };

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            const response = await fetch('https://api.line.me/v2/bot/message/push', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify(payload),
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            const data = await response.json().catch(() => ({}));
            if (response.ok) {
                return res.json({ success: true, message: 'ส่งข้อความทดสอบไปยัง LINE สำเร็จ!' });
            } else {
                return res.status(400).json({ success: false, message: `LINE API Error: ${data.message || response.statusText}` });
            }
        } else if (type === 'telegram') {
            logger.info(`📲 Testing Telegram message push...`);
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: target, text: testMessage }),
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            const data = await response.json().catch(() => ({}));
            if (response.ok && data.ok) {
                return res.json({ success: true, message: 'ส่งข้อความทดสอบไปยัง Telegram สำเร็จ!' });
            } else {
                return res.status(400).json({ success: false, message: `Telegram API Error: ${data.description || response.statusText}` });
            }
        } else {
            return res.status(400).json({ success: false, message: 'ไม่รองรับช่องทางนี้' });
        }
    } catch (error) {
        logger.error('Test notification error:', error);
        res.status(500).json({ success: false, message: `เกิดข้อผิดพลาดในการเชื่อมต่อ: ${error.message}` });
    }
}

app.post('/api/admin/users/test-notification', authenticateToken, requireAdmin, handleTestNotification);

app.post('/api/admin/users/:id/test-notification', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { type } = req.body;
        if (!['line', 'telegram'].includes(type)) return res.status(400).json({ success: false, message: 'ไม่รองรับช่องทางนี้' });
        const [[user]] = await trackerPool.query('SELECT line_token, line_group_id, telegram_token, telegram_chat_id FROM users WHERE id = ?', [req.params.id]);
        if (!user) return res.status(404).json({ success: false, message: 'ไม่พบผู้ใช้งาน' });
        const token = type === 'line' ? decryptNotificationToken(user.line_token) : decryptNotificationToken(user.telegram_token);
        const target = type === 'line' ? user.line_group_id : user.telegram_chat_id;
        if (!token || !target) return res.status(400).json({ success: false, message: 'ผู้ใช้นี้ยังตั้งค่า Token หรือปลายทางไม่ครบ' });
        req.body = { type, token, target };
        return handleTestNotification(req, res);
    } catch (error) {
        logger.error('Stored notification test error:', error);
        res.status(500).json({ success: false, message: 'ไม่สามารถอ่านข้อมูลแจ้งเตือนได้' });
    }
});

// --- Cron Schedules CRUD Endpoints ---

// 1. Get all schedules
app.get('/api/admin/schedules', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const [rows] = await trackerPool.query('SELECT * FROM cron_schedules ORDER BY schedule_time ASC');
        const formatted = rows.map(r => {
            const [hh, mm] = r.schedule_time.split(':');
            return {
                id: r.id,
                schedule_time: `${hh.padStart(2, '0')}:${mm.padStart(2, '0')}`,
                is_enabled: !!r.is_enabled
            };
        });
        res.json({ success: true, schedules: formatted });
    } catch (error) {
        logger.error('Get schedules error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 2. Add new schedule
app.post('/api/admin/schedules', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { schedule_time } = req.body; // 'HH:MM'
        if (!schedule_time) return res.status(400).json({ success: false, message: 'กรุณาระบุเวลาทำงาน' });
        if (!isValidTimeString(schedule_time)) return res.status(400).json({ success: false, message: 'รูปแบบเวลาไม่ถูกต้อง กรุณาใช้ HH:MM' });

        const timeWithSeconds = `${schedule_time}:00`;
        const [result] = await trackerPool.query('INSERT INTO cron_schedules (schedule_time, is_enabled) VALUES (?, 1)', [timeWithSeconds]);
        await writeAuditLog(req, 'schedule_create', 'cron_schedule', result.insertId, { schedule_time: timeWithSeconds });
        await reloadSchedules();
        res.json({ success: true, message: 'เพิ่มเวลาทำงานสำเร็จ' });
    } catch (error) {
        logger.error('Add schedule error:', error);
        if (error.code === 'ER_DUP_ENTRY') {
            res.status(400).json({ success: false, message: 'เวลานี้ถูกกำหนดไว้แล้ว' });
        } else {
            res.status(500).json({ success: false, message: error.message });
        }
    }
});

// 3. Toggle or edit schedule
app.put('/api/admin/schedules/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { is_enabled, schedule_time } = req.body;

        if (schedule_time) {
            if (!isValidTimeString(schedule_time)) return res.status(400).json({ success: false, message: 'รูปแบบเวลาไม่ถูกต้อง กรุณาใช้ HH:MM' });
            const timeWithSeconds = `${schedule_time}:00`;
            await trackerPool.query('UPDATE cron_schedules SET schedule_time = ? WHERE id = ?', [timeWithSeconds, id]);
            await writeAuditLog(req, 'schedule_update_time', 'cron_schedule', id, { schedule_time: timeWithSeconds });
        }
        if (is_enabled !== undefined) {
            const enabledVal = is_enabled ? 1 : 0;
            await trackerPool.query('UPDATE cron_schedules SET is_enabled = ? WHERE id = ?', [enabledVal, id]);
            await writeAuditLog(req, 'schedule_toggle', 'cron_schedule', id, { is_enabled: !!is_enabled });
        }

        await reloadSchedules();
        res.json({ success: true, message: 'อัปเดตเวลาทำงานสำเร็จ' });
    } catch (error) {
        logger.error('Update schedule error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 4. Delete schedule
app.delete('/api/admin/schedules/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await trackerPool.query('DELETE FROM cron_schedules WHERE id = ?', [id]);
        await writeAuditLog(req, 'schedule_delete', 'cron_schedule', id);
        await reloadSchedules();
        res.json({ success: true, message: 'ลบเวลาทำงานสำเร็จ' });
    } catch (error) {
        logger.error('Delete schedule error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.code === 'LIMIT_FILE_SIZE') {
        const limitMb = Math.round(getExcelUploadLimitBytes() / (1024 * 1024));
        return res.status(413).json({ success: false, message: `ไฟล์ Excel มีขนาดเกิน ${limitMb} MB` });
    }
    if (error?.type === 'entity.too.large') {
        return res.status(413).json({ success: false, message: 'ข้อมูล JSON มีขนาดเกิน 1 MB' });
    }
    if (error?.code === 'CORS_ORIGIN_DENIED') {
        return res.status(403).json({ success: false, message: 'CORS origin ไม่ได้รับอนุญาต' });
    }
    logger.error('Unhandled request error:', error);
    return res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์' });
});

app.use('/api', (req, res) => {
    res.status(404).json({
        success: false,
        message: `ไม่พบ API endpoint: ${req.method} ${req.originalUrl}`
    });
});

// For any other requests, serve the index.html from the root
app.use((req, res) => {
    if (process.env.NODE_ENV === 'production') {
        res.sendFile(path.join(__dirname, '../dist/index.html'));
    } else {
        res.sendFile(path.join(__dirname, '../frontend/index.html'));
    }
});

// --- Grafana Screen Capture & NHSO Report Downloader Scheduler ---

// ฟังก์ชันดึงรายงานและแคปหน้าจออัตโนมัติแบบต่อเนื่อง (Sequential)
async function handleScheduledSyncAndCapture() {
    logger.info('⏰ [Scheduler] เริ่มต้นกระบวนการดาวน์โหลดข้อมูลและบันทึกหน้าจออัตโนมัติ...');
    const visit_date = new Date().toLocaleDateString('sv', { timeZone: 'Asia/Bangkok' });
    const syncRunId = await createSyncRun('server-scheduler', visit_date, null);
    
    try {
        const dlResult = await downloadNhsoReport();
        if (!dlResult.success || !dlResult.filePath) {
            logger.warn(`⚠️ [Scheduler] การดาวน์โหลดข้อมูลอัตโนมัติไม่สำเร็จ: ${dlResult.error || 'Unknown error'}`);
            await finishSyncRun(syncRunId, 'failed', 0, 'Scheduled NHSO portal download failed', dlResult.error || 'Download failed');
            return;
        }

        logger.info(`📥 [Scheduler] ดาวน์โหลดรายงานสำเร็จจาก สปสช: ${dlResult.filePath}`);
        const fileBuffer = fs.readFileSync(dlResult.filePath);
        const workbook = xlsx.read(fileBuffer, { type: 'buffer', cellDates: true });
        const sheetName = workbook.SheetNames[0];
        const excelData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { raw: false, dateNF: 'yyyy-mm-dd hh:mm:ss' });
        await runHosxpSync(excelData, visit_date);
        const hosxpData = await getHosxpVisits(visit_date);
        const processedData = processCrossCheck(hosxpData, excelData);
        await saveTrackingResults(processedData);
        cleanOldDownloads(path.join(__dirname, '../downloads'));
        logger.info('✅ [Scheduler] อัปเดตข้อมูลและประมวลผลฐานข้อมูลเปรียบเทียบเรียบร้อยแล้ว');

        await finishSyncRun(syncRunId, 'success', processedData.length, 'Scheduled sync completed');
    } catch (err) {
        logger.error('❌ [Scheduler] ข้อผิดพลาดในขั้นตอนดาวน์โหลด/ประมวลผลข้อมูล:', err);
        await finishSyncRun(syncRunId, 'failed', 0, 'Scheduled sync crashed', err.message);
    }
}

// --- Dynamic Cron Scheduler Configurator ---
let activeCronTasks = [];
const schedulerHolderId = createSchedulerHolderId();

async function runScheduledSyncAndCaptureWithLock() {
    const lockKey = 'nhso_sync_and_capture';
    try {
        const acquired = await acquireSchedulerLock(trackerPool, lockKey, schedulerHolderId);
        if (!acquired) {
            logger.warn('ℹ️ [Scheduler] Another process is already running the scheduled sync; skipping this trigger.');
            return;
        }
        await handleScheduledSyncAndCapture();
    } catch (error) {
        logger.error('❌ [Scheduler] Could not acquire scheduled-job lock:', error.message);
    } finally {
        try {
            await releaseSchedulerLock(trackerPool, lockKey, schedulerHolderId);
        } catch (error) {
            logger.error('❌ [Scheduler] Could not release scheduled-job lock:', error.message);
        }
    }
}

async function reloadSchedules() {
    if (process.env.ENABLE_SERVER_BACKGROUND_JOBS !== 'true') {
        logger.info('ℹ️ [Scheduler] Server scheduler disabled; worker process owns background jobs.');
        return;
    }
    logger.info('⏰ [Scheduler] Reloading cron schedules from database...');
    try {
        // Stop and destroy all currently running tasks
        activeCronTasks.forEach(task => {
            if (task && typeof task.stop === 'function') {
                task.stop();
            }
        });
        activeCronTasks = [];

        // Fetch enabled schedules from database
        const [rows] = await trackerPool.query('SELECT schedule_time FROM cron_schedules WHERE is_enabled = TRUE');
        
        logger.info(`⏰ [Scheduler] Found ${rows.length} active schedule(s). Registering tasks...`);
        
        for (const row of rows) {
            const timeStr = row.schedule_time; // format 'HH:MM:SS' or 'HH:MM'
            const [hh, mm] = timeStr.split(':');
            
            // Build standard cron pattern: 'mm hh * * *'
            const cronPattern = `${parseInt(mm, 10)} ${parseInt(hh, 10)} * * *`;
            
            logger.info(`⏰ [Scheduler] Scheduling job at ${hh}:${mm} (Cron pattern: "${cronPattern}")`);
            
            const task = cron.schedule(cronPattern, () => {
                logger.info(`⏰ [Cron Scheduler] Automatically triggering sync and capture task for time: ${timeStr}...`);
                runScheduledSyncAndCaptureWithLock();
            }, {
                scheduled: true,
                timezone: "Asia/Bangkok"
            });
            
            activeCronTasks.push(task);
        }
        logger.info('✅ [Scheduler] Schedules reloaded and registered successfully.');
    } catch (error) {
        logger.error('❌ [Scheduler] Error reloading cron schedules:', error);
    }
}

app.listen(PORT, () => {
    logger.info(`Server is running on http://localhost:${PORT}`);
    if (process.env.ENABLE_SERVER_BACKGROUND_JOBS === 'true') {
        startTelegramBotListener();
        reloadSchedules(); // Initial loading of database schedules
    } else {
        logger.info('ℹ️ [Server] Background jobs are disabled here. Run "npm run worker" for scheduler, Telegram polling, and NHSO keep-alive.');
    }
});

// --- Telegram Bot Command Listener (Polling) ---
let lastUpdateId = 0;

async function startTelegramBotListener() {
    logger.info('🤖 Telegram Bot message listener started (Long Polling)...');
    
    let isPolling = false;
    
    async function poll() {
        if (isPolling) return;
        isPolling = true;
        
        try {
            // Dynamically reload .env configuration changes
            dotenv.config({ override: true });
            
            const token = process.env.TELEGRAM_BOT_TOKEN;
            const chatId = process.env.TELEGRAM_CHAT_ID;
            
            if (!token || !chatId || chatId === 'your_telegram_chat_id_here') {
                isPolling = false;
                setTimeout(poll, 10000);
                return;
            }

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 35000);

            try {
                const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${lastUpdateId + 1}&timeout=30`, {
                    signal: controller.signal
                });
                
                clearTimeout(timeoutId);
                
                if (!response.ok) {
                    isPolling = false;
                    setTimeout(poll, 5000);
                    return;
                }
                
                const data = await response.json();
                if (data.ok && data.result.length > 0) {
                    for (const update of data.result) {
                        lastUpdateId = update.update_id;
                        
                        const message = update.message;
                        if (!message || !message.text) continue;
                        
                        const text = message.text.trim();
                        const fromChatId = message.chat.id.toString();
                        
                        // Split the comma-separated list of allowed chat IDs
                        const allowedChatIds = chatId.split(',').map(id => id.trim()).filter(id => id);
                        
                        if (allowedChatIds.includes(fromChatId)) {
                            if (text === 'เข้าระบบ' || text === 'ดึงข้อมูล' || text.toLowerCase() === '/login' || text.toLowerCase() === '/sync') {
                                logger.info(`🤖 [Telegram Bot] Received command: "${text}" from Chat: ${fromChatId}`);
                                
                                // Send initial acknowledgment
                                await sendTelegramMessage(token, fromChatId, '⏳ กำลังเตรียมการเข้าสู่ระบบ สปสช. และดึง QR Code ของ ThaiD...');
                                await sendLineMessage('⏳ [Telegram Command] กำลังเตรียมการดึงข้อมูลและขอ QR Code สแกนผ่านแอป ThaiD...');
                                
                                // Run the end-to-end sync and capture in the background!
                                runE2EPortalSyncAndCapture(fromChatId).catch(err => {
                                    logger.error('Error running E2E portal sync via telegram command:', err);
                                });
                            }
                        }
                    }
                }
            } catch (fetchError) {
                clearTimeout(timeoutId);
                throw fetchError;
            }
            
            isPolling = false;
            setTimeout(poll, 1000);
            
        } catch (error) {
            isPolling = false;
            
            // Check if it's a network/timeout error to print a cleaner message and avoid log spam
            const isNetworkError = 
                error.code === 'ETIMEDOUT' || 
                error.code === 'ENOTFOUND' || 
                error.code === 'ECONNREFUSED' || 
                error.code === 'EHOSTUNREACH' || 
                error.code === 'ECONNRESET' || 
                error.message?.includes('timeout') || 
                error.message?.includes('fetch failed') ||
                (error.cause && (
                    error.cause.code === 'ETIMEDOUT' || 
                    error.cause.code === 'ENOTFOUND' || 
                    error.cause.code === 'ECONNREFUSED' || 
                    error.cause.code === 'EHOSTUNREACH' || 
                    error.cause.code === 'ECONNRESET' || 
                    error.cause.message?.includes('timeout') || 
                    error.cause.message?.includes('connect') ||
                    (Array.isArray(error.cause.errors) && error.cause.errors.some(e => 
                        e.code === 'ETIMEDOUT' || 
                        e.code === 'ENOTFOUND' || 
                        e.code === 'ECONNREFUSED' || 
                        e.code === 'EHOSTUNREACH' || 
                        e.code === 'ECONNRESET' || 
                        e.message?.includes('timeout') || 
                        e.message?.includes('connect')
                    ))
                ));
                
            if (isNetworkError) {
                let details = error.message;
                if (error.cause) {
                    details = error.cause.message || error.cause.code || error.message;
                    if (Array.isArray(error.cause.errors) && error.cause.errors.length > 0) {
                        details += ` [${error.cause.errors.map(e => e.message || e.code).join(', ')}]`;
                    }
                }
                logger.warn(`⚠️ [Telegram Bot] Network connection/timeout while polling updates: ${details}. Retrying in 30s...`);
                setTimeout(poll, 30000);
            } else {
                logger.error('❌ [Telegram Bot] Error polling Telegram updates:', error);
                setTimeout(poll, 10000);
            }
        }
    }
    
    poll();
}

async function sendTelegramMessage(token, chatId, text) {
    if (process.env.DISABLE_NOTIFICATIONS === 'true') {
        logger.info('ℹ️ Telegram message is globally disabled via DISABLE_NOTIFICATIONS=true.');
        return;
    }
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: text }),
            signal: controller.signal
        });
        clearTimeout(timeoutId);
    } catch (err) {
        logger.error('Error sending message:', err);
    }
}

async function sendLineMessage(text) {
    logger.info('ℹ️ LINE push message is disabled (only replies are allowed). Message not sent:', text);
}

// The detailed summary lives in LINE OA (rich menu button "นำเข้าข้อมูล"),
// so the chat only confirms that the import finished.
function formatSyncSummary(visitDate, processedData) {
    return `✅ นำเข้าข้อมูลวันที่ ${visitDate} สำเร็จ (${processedData.length} ราย)\nดูสรุปได้ที่ LINE OA กดปุ่ม "นำเข้าข้อมูล"`;
}

async function runE2EPortalSyncAndCapture(targetChatId) {
    const visit_date = new Date().toLocaleDateString('sv', { timeZone: 'Asia/Bangkok' });
    try {
        const dlResult = await downloadNhsoReport();
        if (dlResult.success && dlResult.filePath) {
            logger.info(`📥 [Telegram Trigger] ดาวน์โหลดรายงานสำเร็จจาก สปสช: ${dlResult.filePath}`);
            
            // อ่าน Excel
            const fileBuffer = fs.readFileSync(dlResult.filePath);
            const workbook = xlsx.read(fileBuffer, { type: 'buffer', cellDates: true });
            const sheetName = workbook.SheetNames[0];
            const excelData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { 
                raw: false, 
                dateNF: 'yyyy-mm-dd hh:mm:ss' 
            });
            
            // นำเข้าข้อมูลและประมวลผล Sync
            await runHosxpSync(excelData, visit_date);
            const hosxpData = await getHosxpVisits(visit_date);
            const processedData = processCrossCheck(hosxpData, excelData);
            await saveTrackingResults(processedData);
            logger.info('✅ [Telegram Trigger] อัปเดตข้อมูลและประมวลผลฐานข้อมูลเปรียบเทียบเรียบร้อยแล้ว');
            
            // เคลียร์ไฟล์ดาวน์โหลด
            cleanOldDownloads(path.join(__dirname, '../downloads'));
            
            // แจ้งเตือนความสำเร็จ
            await sendTelegramMessage(process.env.TELEGRAM_BOT_TOKEN, targetChatId, formatSyncSummary(visit_date, processedData));
            await sendLineMessage(`✅ ดึงข้อมูลรายงานและประมวลผลข้อมูลประจำวันที่ ${visit_date} สำเร็จแล้ว!`);
        } else {
            logger.warn(`⚠️ [Telegram Trigger] การดาวน์โหลดข้อมูลไม่สำเร็จ: ${dlResult.error || 'Unknown error'}`);
            await sendTelegramMessage(process.env.TELEGRAM_BOT_TOKEN, targetChatId, `❌ ดึงข้อมูลรายงานไม่สำเร็จ: ${dlResult.error || 'ข้อผิดพลาดบราวเซอร์'}`);
            await sendLineMessage(`❌ ดึงข้อมูลรายงานของวันที่ ${visit_date} ไม่สำเร็จ: ${dlResult.error || 'ข้อผิดพลาดบราวเซอร์'}`);
            return;
        }
    } catch (err) {
        logger.error('❌ [Telegram Trigger] ข้อผิดพลาดในขั้นตอนดาวน์โหลด/ประมวลผลข้อมูล:', err);
        await sendTelegramMessage(process.env.TELEGRAM_BOT_TOKEN, targetChatId, `❌ ข้อผิดพลาดภายในเซิร์ฟเวอร์: ${err.message}`);
        await sendLineMessage(`❌ เกิดข้อผิดพลาดในเซิร์ฟเวอร์: ${err.message}`);
        return;
    }
}
