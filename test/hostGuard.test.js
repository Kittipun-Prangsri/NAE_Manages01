import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createHostGuard, parseRestrictedHosts } from '../backend/hostGuard.js';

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
                response.on('end', () => resolve({ status: response.statusCode, body }));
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
