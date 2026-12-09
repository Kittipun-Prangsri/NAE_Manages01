// Rules of the helper that decide what is safe to do, kept apart from the page
// code so they can be tested.  Loaded before content.js (a classic script).
// backend/portalMessages.js carries the same wording rules for the server bot.
(() => {
    // The portal's own failure wording.  "ไม่สำเร็จ" contains "สำเร็จ", so a failure
    // must be recognised before anything is read as success.
    const SAVE_FAILURE = /ไม่สำเร็จ|ล้มเหลว|ผิดพลาด|ไม่สามารถ|ไม่สมบูรณ์|ไม่ถูกต้อง|\b(error|fail|failed)\b/i;

    const isSaveFailureText = text => SAVE_FAILURE.test(String(text || ''));
    const isSaveSuccessText = text => !isSaveFailureText(text) && /พิมพ์|สำเร็จ/.test(String(text || ''));

    // A run that made no progress for this long is abandoned, never resumed.
    const MAX_IDLE_MS = 10 * 60 * 1000;

    /**
     * What this tab may do with the stored run.
     *   continue: its own run, started today, still moving
     *   expire:   a run from another day or silent too long: stop it for good
     *   otherTab: another tab is running it: leave it alone
     *   idle:     nothing running
     */
    function decideRun({ run, tabId, today, now }) {
        if (!run?.running) return { action: 'idle' };
        if (run.date !== today) return { action: 'expire', reason: 'เป็นงานของวันก่อน' };
        const idle = now - (run.updatedAt || run.startedAt || 0);
        if (idle > MAX_IDLE_MS) return { action: 'expire', reason: `ไม่มีความคืบหน้ามา ${Math.round(idle / 60000)} นาที` };
        return run.holder === tabId ? { action: 'continue' } : { action: 'otherTab' };
    }

    /**
     * Outcome of telling NHSO Tracker that a case was done.
     *   recorded:   the server has it
     *   not-listed: the server no longer lists the VN (the sync already saw it), nothing to record
     *   login:      the sign-in expired: retrying cannot help
     *   retry:      network or server trouble
     */
    function recordOutcome(response) {
        if (response?.ok) return 'recorded';
        if (response?.status === 400 && /ไม่พบ VN/.test(response?.data?.message || '')) return 'not-listed';
        if (response?.status === 401) return 'login';
        return 'retry';
    }

    // ---- clock -------------------------------------------------------------------
    // Claim times are Bangkok times.  The PC's own timezone and clock are not trusted:
    // the Bangkok clock is read from the PC, then corrected by how far it differed
    // from the server's clock the last time the server told us.

    const toMinutes = hhmm => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };

    function bangkokParts(date) {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Bangkok', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
        }).formatToParts(date).map(part => [part.type, part.value]));
        return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
    }

    /** Minutes to add to this PC's Bangkok clock to match the server's (HH:MM), within +-12 h. */
    function clockSkew(serverHHMM, pcDate) {
        if (!/^\d{1,2}:\d{2}$/.test(String(serverHHMM || ''))) return 0;
        const diff = toMinutes(serverHHMM) - bangkokParts(pcDate).minutes;
        return ((diff + 720 + 1440) % 1440) - 720;
    }

    /** Whether the claim time (HH:MM, Bangkok) has been reached. */
    function isClaimReady(claimHHMM, pcDate, skewMinutes = 0) {
        if (!/^\d{1,2}:\d{2}$/.test(String(claimHHMM || ''))) return false;
        const now = (bangkokParts(pcDate).minutes + skewMinutes + 1440) % 1440;
        return toMinutes(claimHHMM) <= now;
    }

    // ---- versions ----------------------------------------------------------------
    function compareVersions(a, b) {
        const left = String(a || '0').split('.').map(Number);
        const right = String(b || '0').split('.').map(Number);
        for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
            const diff = (left[i] || 0) - (right[i] || 0);
            if (diff) return Math.sign(diff);
        }
        return 0;
    }
    /** True when the server asks for a newer helper than this one (no minimum = never). */
    const needsUpdate = (current, minimum) => Boolean(minimum) && compareVersions(current, minimum) < 0;

    globalThis.NaeRules = {
        isSaveFailureText, isSaveSuccessText, decideRun, recordOutcome, MAX_IDLE_MS,
        bangkokDay: date => bangkokParts(date).day, clockSkew, isClaimReady, compareVersions, needsUpdate
    };
})();
