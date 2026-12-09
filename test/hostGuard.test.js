import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createHostGuard, parseRedirectTarget, parseRestrictedHosts } from '../backend/hostGuard.js';

async function ask(guardOptions, host, path, method = 'GET') {
    const app = express();
    app.use(createHostGuard(guardOptions));
    app.use((req, res) => res.json({ reached: req.path }));
    const server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    try {
        return await new Promise((resolve, reject) => {
            const request = http.request({ port: server.address().port, path, method, headers: { Host: host } }, response => {
                let body = '';
                response.on('data', chunk => { body += chunk; });
                response.on('end', () => resolve({ status: response.statusCode, body, location: response.headers.location }));
            });
            request.on('error', reject);
            request.end();
        });
    } finally {
        server.close();
    }
}

const options = { hosts: ['naeline.khostime.site'] };

test('the restricted hostname reaches only the LINE webhook and the ThaiD page', async () => {
    for (const [path, method] of [['/api/line/webhook', 'POST'], ['/api/line/webhook', 'GET'], ['/api/thaid-open?tx=abc', 'GET']]) {
        assert.equal((await ask(options, 'naeline.khostime.site', path, method)).status, 200, `${method} ${path}`);
    }
    for (const path of ['/', '/api/health', '/api/auth/login', '/api/endpoint/manual-cases', '/api/line/webhook/extra', '/api/thaid-open/x', '/screenshots/a.png', '/app.js']) {
        const answer = await ask(options, 'naeline.khostime.site', path);
        assert.equal(answer.status, 404, path);
        assert.equal(answer.body.includes('reached'), false, path);
    }
});

test('other hostnames, the internal one and a port in the Host header are not limited', async () => {
    for (const host of ['nae.khostime.site', '127.0.0.1:3005', 'localhost:3005']) {
        assert.equal((await ask(options, host, '/api/health')).status, 200, host);
    }
    assert.equal((await ask(options, 'NAELINE.khostime.site:443', '/api/health')).status, 404, 'case and port do not get round it');
});

test('screenshots stay closed unless public screenshots are enabled', async () => {
    assert.equal((await ask({ ...options, publicScreenshots: true }, 'naeline.khostime.site', '/screenshots/a.png')).status, 200);
    assert.equal((await ask({ ...options, publicScreenshots: true }, 'naeline.khostime.site', '/api/health')).status, 404);
});

test('with nothing configured nothing changes', async () => {
    assert.deepEqual(parseRestrictedHosts(''), []);
    assert.deepEqual(parseRestrictedHosts(undefined), []);
    assert.deepEqual(parseRestrictedHosts(' Naeline.khostime.site , other.example ,'), ['naeline.khostime.site', 'other.example']);
    assert.equal((await ask({ hosts: [] }, 'naeline.khostime.site', '/api/health')).status, 200);
});

const withRedirect = { hosts: ['naeline.khostime.site'], redirectTo: 'https://nae.khostime.site' };

test('page requests on a restricted hostname are sent to the web app, with their path', async () => {
    const home = await ask(withRedirect, 'naeline.khostime.site', '/');
    assert.equal(home.status, 302);
    assert.equal(home.location, 'https://nae.khostime.site/');
    assert.equal((await ask(withRedirect, 'naeline.khostime.site', '/index.html?date=2026-12-09')).location, 'https://nae.khostime.site/index.html?date=2026-12-09');
    assert.equal((await ask(withRedirect, 'naeline.khostime.site', '//evil.example/x')).location, 'https://nae.khostime.site//evil.example/x', 'stays on the target host');
});

test('API calls are never redirected: they get a 404 that says where the app is', async () => {
    for (const [path, method] of [['/api/sync/nhso-portal-download', 'POST'], ['/api/health', 'GET'], ['/screenshots/a.png', 'GET'], ['/', 'POST']]) {
        const answer = await ask(withRedirect, 'naeline.khostime.site', path, method);
        assert.equal(answer.status, 404, `${method} ${path}`);
        assert.equal(answer.location, undefined, `${method} ${path}`);
        assert.match(answer.body, /https:\/\/nae\.khostime\.site/, `${method} ${path}`);
    }
    // The open paths and the other hostnames are untouched.
    assert.equal((await ask(withRedirect, 'naeline.khostime.site', '/api/line/webhook', 'POST')).status, 200);
    assert.equal((await ask(withRedirect, 'nae.khostime.site', '/')).status, 200);
});

test('a bad redirect target is ignored, so the guard falls back to a plain 404', async () => {
    assert.equal(parseRedirectTarget('https://nae.khostime.site/some/path', []), 'https://nae.khostime.site');
    for (const bad of ['', undefined, 'not a url', 'javascript:alert(1)', 'ftp://x.example', 'https://naeline.khostime.site']) {
        assert.equal(parseRedirectTarget(bad, ['naeline.khostime.site']), '', String(bad));
    }
    const answer = await ask({ hosts: ['naeline.khostime.site'], redirectTo: 'https://naeline.khostime.site' }, 'naeline.khostime.site', '/');
    assert.equal(answer.status, 404, 'no redirect loop');
    assert.equal(answer.location, undefined);
});
