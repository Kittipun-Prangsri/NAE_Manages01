// Limits what a public hostname can reach.  The Cloudflare tunnel sends the
// "naeline" hostname straight to this server, so everything (login, patient
// data) was reachable through it although only LINE and the ThaiD hand-off
// page need it.  The "nae" hostname goes through the Vite proxy, which rewrites
// the Host header, so the two are told apart here without touching the tunnel.
//
// RESTRICTED_HOSTS=naeline.khostime.site     (comma separated; empty = no limit)
// RESTRICTED_REDIRECT_TO=https://nae.khostime.site
//     where people who still use a restricted hostname for the web app are sent:
//     page requests are redirected there, API calls get a 404 that names it.

const ALWAYS_OPEN_PATHS = ['/api/line/webhook', '/api/thaid-open'];

export function parseRestrictedHosts(value = process.env.RESTRICTED_HOSTS) {
    return String(value || '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
}

/** The origin (no trailing slash) to send people to, or '' when unset, invalid or one of the restricted hosts. */
export function parseRedirectTarget(value = process.env.RESTRICTED_REDIRECT_TO, hosts = parseRestrictedHosts()) {
    try {
        const url = new URL(String(value || '').trim());
        if (!['https:', 'http:'].includes(url.protocol) || hosts.includes(url.hostname.toLowerCase())) return '';
        return url.origin;
    } catch {
        return '';
    }
}

export function createHostGuard({ hosts = parseRestrictedHosts(), publicScreenshots = false, redirectTo } = {}) {
    const restricted = new Set(hosts);
    const target = parseRedirectTarget(redirectTo === undefined ? process.env.RESTRICTED_REDIRECT_TO : redirectTo, hosts);
    const isOpen = path => ALWAYS_OPEN_PATHS.includes(path) || (publicScreenshots && path.startsWith('/screenshots/'));
    const isPageRequest = req => ['GET', 'HEAD'].includes(req.method) && !req.path.startsWith('/api/') && !req.path.startsWith('/screenshots/');

    return function hostGuard(req, res, next) {
        if (restricted.size === 0 || !restricted.has(String(req.hostname || '').toLowerCase()) || isOpen(req.path)) return next();
        if (target && isPageRequest(req)) return res.redirect(302, `${target}${req.originalUrl}`);
        return res.status(404).json({
            success: false,
            message: target ? `Not found — ระบบนี้ย้ายไปที่ ${target} กรุณาเปิดหน้าใหม่จากที่อยู่นั้น` : 'Not found'
        });
    };
}
