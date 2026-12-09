// Limits what a public hostname can reach.  The Cloudflare tunnel sends the
// "naeline" hostname straight to this server, so everything (login, patient
// data) was reachable through it although only LINE and the ThaiD hand-off
// page need it.  The "nae" hostname goes through the Vite proxy, which rewrites
// the Host header, so the two are told apart here without touching the tunnel.
//
// RESTRICTED_HOSTS=naeline.khostime.site   (comma separated; empty = no limit)

const ALWAYS_OPEN_PATHS = ['/api/line/webhook', '/api/thaid-open'];

export function parseRestrictedHosts(value = process.env.RESTRICTED_HOSTS) {
    return String(value || '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
}

export function createHostGuard({ hosts = parseRestrictedHosts(), publicScreenshots = false } = {}) {
    const restricted = new Set(hosts);
    const isOpen = path => ALWAYS_OPEN_PATHS.includes(path) || (publicScreenshots && path.startsWith('/screenshots/'));
    return function hostGuard(req, res, next) {
        if (restricted.size === 0 || !restricted.has(String(req.hostname || '').toLowerCase()) || isOpen(req.path)) return next();
        return res.status(404).json({ success: false, message: 'Not found' });
    };
}
