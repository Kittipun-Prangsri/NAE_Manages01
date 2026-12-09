import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs the real scripts/deploy.sh against a throwaway "GitHub" and "server" repository,
// with fake npm and pm2 and a fake health endpoint.  Nothing outside the temp folder is touched.

const SCRIPT = fileURLToPath(new URL('../scripts/deploy.sh', import.meta.url));
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim();

const FAKE_NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$FAKE_LOG"
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
    [ -n "$FAKE_BUILD_FAIL" ] && { echo "build exploded" >&2; exit 1; }
    out="$5"   # run build -- --outDir <dir>
    mkdir -p "\${out#../}"
    echo "NEW-$(git rev-parse --short HEAD)" > "\${out#../}/index.html"
fi
exit 0
`;
const FAKE_PM2 = `#!/usr/bin/env bash
echo "pm2 $*" >> "$FAKE_LOG"
if [ "$1" = "jlist" ]; then
    worker=online; [ -n "$FAKE_PM2_DOWN" ] && worker=errored
    echo '[{"name":"nae-frontend","pm2_env":{"status":"online"}},{"name":"nae-server","pm2_env":{"status":"online"}},{"name":"nae-worker","pm2_env":{"status":"'$worker'"}}]'
fi
exit 0
`;

async function startFakeServer() {
    const state = { health: 'ok', guard: true };
    const server = http.createServer((req, res) => {
        const host = String(req.headers.host || '');
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/health') {
            if (host.startsWith('naeline') && state.guard) { res.statusCode = 404; return res.end('{"success":false}'); }
            res.statusCode = state.health === 'ok' ? 200 : 503;
            return res.end(JSON.stringify({ success: state.health === 'ok', database: { tracker: true, hosxp: state.health === 'ok' } }));
        }
        if (req.url === '/api/line/webhook') { res.statusCode = 401; return res.end('{}'); }
        res.statusCode = 200;
        res.end('<html></html>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { state, port: server.address().port, close: () => server.close() };
}

async function setup(t, { envFile = 'JWT_SECRET=x\nRESTRICTED_HOSTS=naeline.khostime.site\n' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-test-'));
    const fake = await startFakeServer();
    t.after(() => { fake.close(); fs.rmSync(root, { recursive: true, force: true }); });

    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const server = path.join(root, 'server');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
    execFileSync('git', ['clone', '-q', origin, seed]);
    fs.mkdirSync(path.join(seed, 'scripts'));
    fs.writeFileSync(path.join(seed, 'package.json'), '{"name":"x"}\n');
    fs.writeFileSync(path.join(seed, 'scripts/check-config.js'), 'process.exit(process.env.FAKE_CONFIG_FAIL ? 1 : 0);\n');
    fs.writeFileSync(path.join(seed, '.gitignore'), '.env\ndist\ndist.new\ndist.prev\n');
    fs.writeFileSync(path.join(seed, 'app.txt'), 'v1\n');
    git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'first'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
    execFileSync('git', ['clone', '-q', origin, server]);
    fs.writeFileSync(path.join(server, '.env'), envFile);
    fs.mkdirSync(path.join(server, 'dist'));
    fs.writeFileSync(path.join(server, 'dist/index.html'), 'OLD-BUILD\n');

    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    for (const [name, body] of [['npm', FAKE_NPM], ['pm2', FAKE_PM2]]) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    fs.mkdirSync(path.join(root, 'backup'));
    const log = path.join(root, 'calls.log');
    fs.writeFileSync(log, '');

    const publish = (file, content) => {
        fs.writeFileSync(path.join(seed, file), content);
        git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', `change ${file}`); git(seed, 'push', '-q', 'origin', 'HEAD:main');
    };
    const run = (args = [], extraEnv = {}) => new Promise(resolve => {
        const child = spawn('bash', [SCRIPT, ...args], {
            cwd: root,
            env: {
                ...process.env, ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, NAE_DEPLOY_DIR: server, NAE_DEPLOY_ANYTIME: '1', NAE_HEALTH_TIMEOUT: '3',
                NAE_BACKUP_DIR: path.join(root, 'backup'), NAE_HEALTH_URL: `http://127.0.0.1:${fake.port}/api/health`, NAE_FRONTEND_URL: `http://127.0.0.1:${fake.port}/`, FAKE_LOG: log, ...extraEnv
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.on('close', code => resolve({ code, output }));
    });
    return {
        fake, server, run, publish, backupDir: path.join(root, 'backup'),
        calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
        head: () => git(server, 'rev-parse', '--short', 'HEAD'),
        originHead: () => git(origin, 'rev-parse', '--short', 'main'),
        dist: () => fs.readFileSync(path.join(server, 'dist/index.html'), 'utf8').trim(),
        file: name => path.join(server, name)
    };
}

test('with nothing new it says so and touches nothing', async t => {
    const s = await setup(t);
    const before = s.head();
    const result = await s.run(['--yes']);

    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /เป็นเวอร์ชันล่าสุดอยู่แล้ว/);
    assert.deepEqual(s.calls(), []);
    assert.equal(s.head(), before);
});

test('a new commit is pulled, built beside the live site, swapped in, restarted and checked, in that order', async t => {
    const s = await setup(t);
    const before = s.head();
    s.publish('app.txt', 'v2\n');
    const result = await s.run(['--yes']);

    assert.equal(result.code, 0, result.output);
    assert.equal(s.head(), s.originHead());
    assert.notEqual(s.head(), before);
    assert.equal(s.dist(), `NEW-${s.head()}`);
    assert.equal(fs.readFileSync(s.file('dist.prev/index.html'), 'utf8').trim(), 'OLD-BUILD', 'the old site is kept for rollback');
    assert.deepEqual(s.calls().filter(call => !call.startsWith('pm2 jlist')), ['npm run build -- --outDir ../dist.new', 'npm run pm2:restart']);
    assert.match(result.output, /deploy เสร็จที่/);
    assert.match(result.output, /ข้อจำกัดของโดเมน naeline\.khostime\.site ทำงาน/);
    assert.match(result.output, /LINE webhook ผ่านโดเมน/);
});

test('without --yes and without a terminal it refuses and changes nothing', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    const before = s.head();
    const result = await s.run([]);

    assert.notEqual(result.code, 0);
    assert.match(result.output, /ต้องใส่ --yes/);
    assert.equal(s.head(), before);
    assert.deepEqual(s.calls(), []);
});

test('--dry-run shows the commits and changes nothing', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    const before = s.head();
    const result = await s.run(['--dry-run']);

    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /commit ใหม่ที่จะได้รับ/);
    assert.match(result.output, /change app\.txt/);
    assert.equal(s.head(), before);
    assert.deepEqual(s.calls(), []);
    assert.equal(s.dist(), 'OLD-BUILD');
});

test('files edited on the server stop the deploy', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    fs.writeFileSync(s.file('app.txt'), 'edited on the server\n');
    const before = s.head();
    const result = await s.run(['--yes']);

    assert.notEqual(result.code, 0);
    assert.match(result.output, /มีไฟล์ที่ถูกแก้บนเซิร์ฟเวอร์/);
    assert.match(result.output, /app\.txt/);
    assert.equal(s.head(), before);
    assert.deepEqual(s.calls(), []);

    // The message tells how to back the change up and put the file back; doing that unblocks the deploy.
    const backup = /git diff > (\S+\.patch)/.exec(result.output)?.[1];
    assert.ok(backup, 'the message names the backup file');
    assert.match(result.output, /git checkout -- \./);
    assert.ok(backup.startsWith(path.dirname(s.file('.env')) === s.server ? s.backupDir : ''), 'backup goes to the backup folder');
    execFileSync('bash', ['-c', `git diff > "${backup}" && git checkout -- .`], { cwd: s.server });
    assert.match(fs.readFileSync(backup, 'utf8'), /edited on the server/, 'the change is kept in the backup');

    const again = await s.run(['--yes']);
    assert.equal(again.code, 0, again.output);
    assert.equal(s.head(), s.originHead());
});

test('a server commit that is not on GitHub stops the deploy', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    fs.writeFileSync(s.file('local.txt'), 'x\n');
    git(s.server, 'add', 'local.txt'); git(s.server, 'commit', '-q', '-m', 'local only');
    const result = await s.run(['--yes']);

    assert.notEqual(result.code, 0);
    assert.match(result.output, /ไม่ใช่ส่วนหน้าของ origin\/main/);
    assert.deepEqual(s.calls(), []);
});

test('a failed build stops before the restart and the live site is untouched', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    const result = await s.run(['--yes'], { FAKE_BUILD_FAIL: '1' });

    assert.notEqual(result.code, 0);
    assert.equal(s.dist(), 'OLD-BUILD');
    assert.equal(s.calls().some(call => call.includes('pm2:restart')), false, 'never restarted');
});

test('a bad .env stops before building or restarting', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    const result = await s.run(['--yes'], { FAKE_CONFIG_FAIL: '1' });

    assert.notEqual(result.code, 0);
    assert.match(result.output, /ค่า \.env ไม่ครบ/);
    assert.deepEqual(s.calls(), []);
    assert.equal(s.dist(), 'OLD-BUILD');
});

test('a system that does not come back is reported with the rollback command', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    s.fake.state.health = 'down';
    const result = await s.run(['--yes']);

    assert.notEqual(result.code, 0);
    assert.match(result.output, /ตรวจผลไม่ผ่านหลัง restart/);
    assert.match(result.output, /deploy\.sh --rollback/);

    const processDown = await setup(t);
    processDown.publish('app.txt', 'v2\n');
    const second = await processDown.run(['--yes'], { FAKE_PM2_DOWN: '1' });
    assert.notEqual(second.code, 0);
    assert.match(second.output, /ไม่ online: nae-worker/);
});

test('a limit that does not work is a warning, not a failure', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    s.fake.state.guard = false;
    const result = await s.run(['--yes']);

    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /ยังไม่ถูกจำกัด/);
    assert.match(result.output, /มีข้อควรตรวจ 1 ข้อ/);
});

test('a .env without a final newline gets one, so the next appended value is not glued on', async t => {
    const s = await setup(t, { envFile: 'JWT_SECRET=x' });
    s.publish('app.txt', 'v2\n');
    const result = await s.run(['--yes']);

    assert.equal(result.code, 0, result.output);
    assert.equal(fs.readFileSync(s.file('.env'), 'utf8'), 'JWT_SECRET=x\n');
});

test('dependencies are installed only when package.json changed', async t => {
    const s = await setup(t);
    s.publish('app.txt', 'v2\n');
    await s.run(['--yes']);
    assert.equal(s.calls().some(call => call.startsWith('npm install')), false);

    s.publish('package.json', '{"name":"x","version":"2"}\n');
    const result = await s.run(['--yes']);
    assert.equal(result.code, 0, result.output);
    assert.equal(s.calls().some(call => call.startsWith('npm install')), true);
});

test('--rollback returns to the previous version and its site, then restarts and checks', async t => {
    const s = await setup(t);
    const first = s.head();
    s.publish('app.txt', 'v2\n');
    await s.run(['--yes']);
    assert.notEqual(s.head(), first);

    const result = await s.run(['--rollback', '--yes']);
    assert.equal(result.code, 0, result.output);
    assert.equal(s.head(), first);
    assert.equal(s.dist(), 'OLD-BUILD', 'the previous site is put back without rebuilding');
    assert.equal(s.calls().filter(call => call.includes('pm2:restart')).length, 2);
    assert.match(result.output, /ย้อนกลับเสร็จ/);

    const again = await s.run(['--rollback', '--yes']);
    assert.equal(again.code, 0, 'rolling back twice goes forward again');
});

test('--rollback with no earlier deploy says so', async t => {
    const s = await setup(t);
    const result = await s.run(['--rollback', '--yes']);
    assert.notEqual(result.code, 0);
    assert.match(result.output, /ไม่มีข้อมูลเวอร์ชันก่อนหน้า/);
});

test('only one deploy runs at a time', async t => {
    const s = await setup(t);
    fs.mkdirSync(s.file('.git/deploy.lock'));
    const result = await s.run(['--yes']);
    assert.notEqual(result.code, 0);
    assert.match(result.output, /มีการ deploy อื่นกำลังทำงานอยู่/);
});
