// sync.js
import { api } from './api.js';
import { ui } from './ui.js';
import { appState, domRefs } from './state.js';
import { handleApiResponse } from './auth.js';
import { ensureExcelMapping, openExcelMappingModal } from './uploader.js';
import { notify, confirmDialog } from './notify.js';

export async function handleApiSync(onLoadCallbackObj) {
    const visitDate = domRefs.visitDateInput?.value;
    if (!visitDate) {
        notify.warning('กรุณาเลือกวันที่ต้องการตรวจสอบก่อน');
        return;
    }

    if (!await confirmDialog(`ระบบจะดึงข้อมูลจาก สปสช. ผ่าน API โดยอัตโนมัติสำหรับวันที่ ${visitDate}\nขั้นตอนนี้อาจใช้เวลาสักครู่ ขึ้นอยู่กับจำนวนผู้ป่วย\nต้องการเริ่มดำเนินการหรือไม่?`, { title: 'ดึงข้อมูลผ่าน API', confirmText: 'เริ่มดึงข้อมูล' })) {
        return;
    }

    ui.setLoading(true);
    try {
        const response = await api.processSyncDirect(visitDate, appState.token);
        if (handleApiResponse(response)) {
            if (onLoadCallbackObj && typeof onLoadCallbackObj.loadDashboardData === 'function') {
                await onLoadCallbackObj.loadDashboardData();
            }
            if (onLoadCallbackObj && typeof onLoadCallbackObj.loadWeeklySummary === 'function') {
                onLoadCallbackObj.loadWeeklySummary();
            }
            notify.success(response.data.message || 'ดึงข้อมูลสำเร็จ');
        } else if (response.status !== 401 && response.status !== 403) {
            notify.error(response.data.message || 'เกิดข้อผิดพลาดในการเชื่อมต่อ API');
        }
    } catch (error) {
        console.error('API Sync error:', error);
        notify.error('เกิดข้อผิดพลาดในการเชื่อมต่อกับเซิร์ฟเวอร์');
    } finally {
        ui.setLoading(false);
    }
}

export function parseTSV(text) {
    const lines = text.trim().split(/\r?\n/);
    if (lines.length < 1) return [];

    let headerIndex = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('เลขบัตร') || lines[i].includes('CLAIM CODE') || lines[i].includes('CID')) {
            headerIndex = i;
            break;
        }
    }

    if (headerIndex === -1) headerIndex = 0;

    const headers = lines[headerIndex].split('\t').map(h => h.trim());
    const results = [];

    for (let i = headerIndex + 1; i < lines.length; i++) {
        const cells = lines[i].split('\t');
        if (cells.length < headers.length * 0.5) continue;

        const row = {};
        headers.forEach((header, index) => {
            if (header) {
                row[header] = (cells[index] || '').trim();
            }
        });
        results.push(row);
    }
    return results;
}

export async function handlePasteSync(onLoadCallbackObj) {
    const visitDate = domRefs.visitDateInput?.value;
    if (!visitDate) {
        notify.warning('กรุณาเลือกวันที่ต้องการตรวจสอบก่อน');
        return;
    }

    try {
        const text = await navigator.clipboard.readText();
        if (!text || text.trim() === '') {
            notify.warning('ไม่พบข้อมูลใน Clipboard กรุณา Copy ข้อมูลจากหน้าเว็บ สปสช. ก่อน');
            return;
        }

        const jsonData = parseTSV(text);
        if (jsonData.length === 0) {
            notify.error('ไม่สามารถอ่านข้อมูลได้ กรุณาตรวจสอบว่า Copy ตารางมาถูกต้องหรือไม่');
            return;
        }

        if (await confirmDialog(`พบข้อมูล ${jsonData.length} รายการ ต้องการ Sync หรือไม่?`, { title: 'Sync ข้อมูลจาก Clipboard', confirmText: 'เริ่ม Sync' })) {
            ui.setLoading(true);
            const response = await api.processSyncJson(visitDate, jsonData, appState.token);
            if (handleApiResponse(response)) {
                if (onLoadCallbackObj && typeof onLoadCallbackObj.loadDashboardData === 'function') {
                    await onLoadCallbackObj.loadDashboardData();
                }
                if (onLoadCallbackObj && typeof onLoadCallbackObj.loadWeeklySummary === 'function') {
                    onLoadCallbackObj.loadWeeklySummary();
                }
                notify.success(response.data.message || 'นำเข้าข้อมูลสำเร็จ');
            } else if (response.status !== 401 && response.status !== 403) {
                notify.error(response.data.message || 'เกิดข้อผิดพลาดในการประมวลผล');
            }
        }
    } catch (err) {
        console.error('Paste error:', err);
        notify.error('ไม่สามารถเข้าถึง Clipboard ได้ หรือรูปแบบข้อมูลไม่ถูกต้อง');
    } finally {
        ui.setLoading(false);
    }
}

export async function handleSyncProcess(onLoadCallbackObj) {
    const visitDate = domRefs.visitDateInput?.value;
    const file = domRefs.excelFileInput?.files[0];

    if (!visitDate || !file) {
        notify.warning('กรุณาเลือกวันที่และอัปโหลดไฟล์ Excel');
        return;
    }

    const excelMapping = await ensureExcelMapping();
    if (!excelMapping) return;

    ui.setLoading(true);
    try {
        let response = await api.processSync(visitDate, file, appState.token, excelMapping);
        if (response.status === 422) {
            ui.setLoading(false);
            const updatedMapping = await openExcelMappingModal(response.data, response.data.message);
            if (!updatedMapping) return;
            ui.setLoading(true);
            response = await api.processSync(visitDate, file, appState.token, updatedMapping);
        }
        if (handleApiResponse(response)) {
            if (onLoadCallbackObj && typeof onLoadCallbackObj.loadDashboardData === 'function') {
                await onLoadCallbackObj.loadDashboardData();
            }
            if (onLoadCallbackObj && typeof onLoadCallbackObj.loadWeeklySummary === 'function') {
                onLoadCallbackObj.loadWeeklySummary();
            }
            notify.success(response.data.message || 'ซิงก์ข้อมูลสำเร็จ');
        } else if (response.status !== 401 && response.status !== 403) {
            notify.error(response.data.message || 'เกิดข้อผิดพลาดในการประมวลผล');
        }
    } catch (error) {
        notify.error('เกิดข้อผิดพลาดในการเชื่อมต่อกับเซิร์ฟเวอร์');
    } finally {
        ui.setLoading(false);
    }
}

/** Shows the Portal button only to people an admin enabled for portal pulls. */
export async function applyPortalAccess(onLoadCallbackObj) {
    const button = document.getElementById('auto-portal-btn');
    if (!button) return;
    try {
        const response = await api.fetchEndpointAccess(appState.token);
        const canPortal = response.ok && response.data.canPortal;
        button.classList.toggle('hidden', !canPortal);
        if (canPortal) resumePortalSyncIfRunning(onLoadCallbackObj);
    } catch (err) {
        console.error('Failed to load portal access:', err);
    }
}

export async function handleAutoPortalSync(onLoadCallbackObj) {
    const visitDate = domRefs.visitDateInput?.value;
    if (!visitDate) {
        notify.warning('กรุณาเลือกวันที่ต้องการดึงข้อมูลก่อน');
        return;
    }

    if (!await confirmDialog(`คุณต้องการสั่งให้บอทดาวน์โหลดรายงานจากเว็บ สปสช. ของวันที่ ${visitDate} และประมวลผล Sync ข้อมูลโดยอัตโนมัติใช่หรือไม่?\n(คุณสามารถสแกน QR Code เพื่อล็อกอินผ่านทางหน้าจอนี้ หรือห้องแชท Telegram/LINE)`, { title: 'ดาวน์โหลดรายงานจาก Portal', confirmText: 'เริ่มดาวน์โหลด' })) {
        return;
    }

    const response = await api.triggerPortalSync(visitDate, appState.token);
    if (response.status === 409) {
        // Someone's run is already going: show its progress instead of just refusing.
        notify.warning(response.data.message || 'ระบบกำลังทำงานอยู่แล้ว');
        if (response.data.current) await monitorPortalSync(onLoadCallbackObj);
        return;
    }
    if (!response.ok) {
        notify.error(response.data.message || 'เกิดข้อผิดพลาดในการเริ่มต้นดาวน์โหลดรายงาน');
        return;
    }
    await monitorPortalSync(onLoadCallbackObj);
}

/** Re-opens the progress window if a portal sync is already running (e.g. after a page reload). */
export async function resumePortalSyncIfRunning(onLoadCallbackObj) {
    try {
        const res = await api.fetchSyncStatus(appState.token);
        if (res.ok && res.data.status === 'running') await monitorPortalSync(onLoadCallbackObj);
    } catch (err) {
        console.error('Failed to check running sync:', err);
    }
}

let portalMonitorActive = false;

async function monitorPortalSync(onLoadCallbackObj) {
    if (portalMonitorActive) return;
    portalMonitorActive = true;

    const syncProgressModal = document.getElementById('sync-progress-modal');
    const syncRunInfo = document.getElementById('sync-run-info');
    const syncQueueBanner = document.getElementById('sync-queue-banner');
    const syncQueueText = document.getElementById('sync-queue-text');
    const cancelSyncBtn = document.getElementById('cancel-sync-btn');
    const closeSyncProgressBtn = document.getElementById('close-sync-progress-btn');
    const syncStatusMessage = document.getElementById('sync-status-message');
    const syncProgressIcon = document.getElementById('sync-progress-icon');
    const syncQrContainer = document.getElementById('sync-qr-container');
    const syncQrImage = document.getElementById('sync-qr-image');
    const syncQrMeta = document.getElementById('sync-qr-meta');

    const stepBrowser = document.getElementById('step-browser');
    const stepAuth = document.getElementById('step-auth');
    const stepDownload = document.getElementById('step-download');
    const stepSync = document.getElementById('step-sync');

    const iconBrowser = document.getElementById('icon-browser');
    const iconAuth = document.getElementById('icon-auth');
    const iconDownload = document.getElementById('icon-download');
    const iconSync = document.getElementById('icon-sync');

    closeSyncProgressBtn.disabled = true;
    cancelSyncBtn.classList.add('hidden');
    syncQueueBanner.classList.add('hidden');
    syncQrContainer.classList.add('hidden');
    syncQrImage.src = '';
    syncStatusMessage.textContent = 'กำลังตรวจสอบสถานะงาน...';
    syncProgressIcon.className = 'fas fa-sync-alt animate-spin text-emerald-500';

    const steps = [stepBrowser, stepAuth, stepDownload, stepSync];
    const icons = [iconBrowser, iconAuth, iconDownload, iconSync];
    const originalIconsHTML = [
        '<i class="fas fa-chrome"></i>',
        '<i class="fas fa-key"></i>',
        '<i class="fas fa-cloud-download-alt"></i>',
        '<i class="fas fa-database"></i>'
    ];

    function resetStepsClasses() {
        steps.forEach(s => s.className = 'flex items-center space-x-3 transition-all duration-300 p-2 rounded-xl');
        icons.forEach((ic, idx) => {
            ic.className = 'w-6 h-6 rounded-full border border-slate-300 dark:border-slate-700 flex items-center justify-center text-[10px] bg-slate-50 dark:bg-slate-800';
            ic.innerHTML = originalIconsHTML[idx];
        });
    }

    function setStepState(activeIdx, status) {
        resetStepsClasses();
        for (let i = 0; i < steps.length; i++) {
            if (i < activeIdx) {
                steps[i].classList.add('step-completed');
                icons[i].className = 'w-6 h-6 rounded-full border border-emerald-500 bg-emerald-500 text-white flex items-center justify-center text-[10px]';
                icons[i].innerHTML = '<i class="fas fa-check"></i>';
            } else if (i === activeIdx) {
                if (status === 'failed') {
                    steps[i].classList.add('step-failed');
                    icons[i].className = 'w-6 h-6 rounded-full border border-red-500 bg-red-500 text-white flex items-center justify-center text-[10px]';
                    icons[i].innerHTML = '<i class="fas fa-exclamation-triangle"></i>';
                } else {
                    steps[i].classList.add('step-active');
                    icons[i].className = 'w-6 h-6 rounded-full border border-emerald-500 bg-emerald-500 text-white flex items-center justify-center text-[10px] animate-pulse';
                }
            }
        }
    }

    let pollInterval = null;
    let qrInfo = null;
    let lastData = null;
    let lastActiveIdx = 0;
    let failedPolls = 0;

    const pad = (n) => String(n).padStart(2, '0');
    const formatElapsed = (from) => {
        const secs = Math.max(0, Math.round((Date.now() - new Date(from).getTime()) / 1000));
        return `${Math.floor(secs / 60)}:${pad(secs % 60)}`;
    };

    // Ticks every second so the countdown stays smooth between status polls.
    const renderQrMeta = () => {
        if (!syncQrMeta) return;
        if (!qrInfo) {
            syncQrMeta.textContent = '';
            return;
        }
        const parts = [];
        if (qrInfo.refCode) parts.push(`เลขอ้างอิง ${qrInfo.refCode}`);
        if (qrInfo.expiresAt) {
            const secondsLeft = Math.max(0, Math.round((new Date(qrInfo.expiresAt).getTime() - Date.now()) / 1000));
            parts.push(secondsLeft > 0 ? `หมดอายุใน ${secondsLeft} วิ` : 'กำลังสร้าง QR ใหม่...');
        }
        if (qrInfo.round) parts.push(`รอบที่ ${qrInfo.round}`);
        syncQrMeta.textContent = parts.join(' • ');
    };

    // Who started the run and how long it (and its current step) has been going.
    const renderRunInfo = () => {
        if (!syncRunInfo) return;
        if (!lastData || !lastData.startedAt) {
            syncRunInfo.classList.add('hidden');
            return;
        }
        const parts = [];
        if (lastData.username) parts.push(`สั่งโดย ${lastData.username}`);
        if (lastData.visitDate) parts.push(`ข้อมูลวันที่ ${lastData.visitDate}`);
        const startedAt = new Date(lastData.startedAt);
        parts.push(`เริ่ม ${pad(startedAt.getHours())}:${pad(startedAt.getMinutes())}`);
        if (lastData.status === 'running') {
            parts.push(`ผ่านมา ${formatElapsed(lastData.startedAt)}`);
            if (lastData.stepStartedAt) parts.push(`ขั้นนี้ ${formatElapsed(lastData.stepStartedAt)}`);
        }
        syncRunInfo.textContent = parts.join(' • ');
        syncRunInfo.classList.remove('hidden');
    };

    const tickTimer = setInterval(() => { renderQrMeta(); renderRunInfo(); }, 1000);

    const handleCancel = async () => {
        if (!await confirmDialog('ต้องการยกเลิกงานดึงข้อมูลนี้ใช่หรือไม่?', { title: 'ยกเลิกงาน', confirmText: 'ยกเลิกงาน' })) return;
        cancelSyncBtn.disabled = true;
        try {
            const res = await api.cancelPortalSync(appState.token);
            if (!res.ok) notify.error(res.data.message || 'ยกเลิกงานไม่สำเร็จ');
        } catch (err) {
            notify.error('ยกเลิกงานไม่สำเร็จ: เชื่อมต่อเซิร์ฟเวอร์ไม่ได้');
        } finally {
            cancelSyncBtn.disabled = false;
        }
    };
    cancelSyncBtn.addEventListener('click', handleCancel);

    const handleClose = () => {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }
        clearInterval(tickTimer);
        syncProgressModal.classList.add('hidden');
        syncQueueBanner.classList.add('hidden');
        syncRunInfo.classList.add('hidden');
        cancelSyncBtn.classList.add('hidden');
        cancelSyncBtn.removeEventListener('click', handleCancel);
        closeSyncProgressBtn.removeEventListener('click', handleClose);
        portalMonitorActive = false;
    };
    closeSyncProgressBtn.addEventListener('click', handleClose);

    const stopPolling = () => {
        clearInterval(pollInterval);
        pollInterval = null;
        cancelSyncBtn.classList.add('hidden');
    };

    const pollOnce = async () => {
        try {
            const statusRes = await api.fetchSyncStatus(appState.token);
            if (!statusRes.ok) throw new Error(`HTTP ${statusRes.status}`);
            failedPolls = 0;

            const data = statusRes.data;
            lastData = data;
            syncStatusMessage.textContent = data.message || 'กำลังประมวลผล...';

            // Waiting for another portal job (e.g. the keep-alive) is a queue, not a browser step.
            const queued = data.step === 'waiting_lock' || data.step === 'busy';
            let activeIdx = lastActiveIdx;
            if (queued) {
                activeIdx = -1;
            } else if (data.step === 'starting_browser') {
                activeIdx = 0;
            } else if (data.step === 'checking_session' || data.step === 'session_found' || data.step === 'generating_qr' || data.step === 'waiting_thaid_scan' || data.step === 'auth_success') {
                activeIdx = 1;
            } else if (data.step === 'navigating_report' || data.step === 'searching_data' || data.step === 'downloading_file' || data.step === 'download_complete') {
                activeIdx = 2;
            } else if (data.step === 'importing_database' || data.step === 'cross_checking' || data.step === 'completed') {
                activeIdx = 3;
            }
            if (!queued) lastActiveIdx = Math.max(activeIdx, 0);

            syncQueueBanner.classList.toggle('hidden', !(queued && data.status === 'running'));
            if (queued && syncQueueText) syncQueueText.textContent = data.message || 'รอคิว: มีงาน สปสช. อื่นใช้บราวเซอร์อยู่';

            setStepState(activeIdx, data.status);

            // Cancel is offered while running, but not once the database import started.
            const canCancel = data.status === 'running' && !['importing_database', 'cross_checking'].includes(data.step);
            cancelSyncBtn.classList.toggle('hidden', !canCancel);

            if (data.step === 'waiting_thaid_scan' && data.qrCodeUrl) {
                if (syncQrImage.src !== data.qrCodeUrl) syncQrImage.src = data.qrCodeUrl;
                qrInfo = { refCode: data.qrRefCode, expiresAt: data.qrExpiresAt, round: data.qrRound };
                syncQrContainer.classList.remove('hidden');
            } else {
                qrInfo = null;
                syncQrContainer.classList.add('hidden');
            }
            renderQrMeta();
            renderRunInfo();

            if (data.status === 'idle') {
                stopPolling();
                syncProgressIcon.className = 'fas fa-exclamation-triangle text-yellow-500';
                syncStatusMessage.textContent = 'เซิร์ฟเวอร์รีสตาร์ทหรือกระบวนการซิงก์ถูกรีเซ็ต กรุณาลองใหม่อีกครั้ง';
                closeSyncProgressBtn.disabled = false;
            } else if (data.status === 'success') {
                stopPolling();
                syncProgressIcon.className = 'fas fa-check-circle text-emerald-500';
                setStepState(4, 'success');
                closeSyncProgressBtn.disabled = false;
                if (onLoadCallbackObj && typeof onLoadCallbackObj.loadDashboardData === 'function') {
                    await onLoadCallbackObj.loadDashboardData();
                }
                if (onLoadCallbackObj && typeof onLoadCallbackObj.loadWeeklySummary === 'function') {
                    onLoadCallbackObj.loadWeeklySummary();
                }
            } else if (data.status === 'failed') {
                stopPolling();
                syncProgressIcon.className = data.step === 'cancelled' ? 'fas fa-ban text-slate-500' : 'fas fa-times-circle text-red-500';
                setStepState(lastActiveIdx, 'failed');
                closeSyncProgressBtn.disabled = false;
            }
        } catch (err) {
            console.error('Error polling sync status:', err);
            failedPolls += 1;
            if (failedPolls >= 3) {
                syncStatusMessage.textContent = 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กำลังลองใหม่... (งานบนเซิร์ฟเวอร์อาจยังทำงานอยู่)';
                closeSyncProgressBtn.disabled = false;
            }
        }
    };

    syncProgressModal.classList.remove('hidden');
    pollOnce();
    pollInterval = setInterval(pollOnce, 1500);
}
