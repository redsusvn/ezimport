import test from 'node:test';
import assert from 'node:assert/strict';

import {
    detectApostate,
    buildApostateLaunchOptions,
    startLocalCaptureServer,
    createBrowserAutoImporter,
} from '../lib/browser-import.mjs';

test('detectApostate detects installed @heretic-tech/apostate package', async () => {
    const info = await detectApostate();
    assert.equal(info.packageInstalled, true);
    assert.match(info.version, /^\d+\.\d+/);
    assert.match(info.chromiumVersion, /^\d+\./);
});

test('buildApostateLaunchOptions sets deterministic fingerprint, platform, geoip=false, and CORS flags', () => {
    const opts = buildApostateLaunchOptions({ headless: true });
    assert.equal(opts.headless, true);
    assert.equal(typeof opts.fingerprint, 'number');
    assert.equal(opts.geoip, false);
    assert.ok(['windows', 'macos', 'linux'].includes(opts.fingerprintPlatform));
    assert.ok(opts.args.includes('--disable-web-security'));
    assert.ok(opts.args.some(a => a.includes('BlockInsecurePrivateNetworkRequests')));
});

test('startLocalCaptureServer handles Private Network CORS, Test Model ping, and full capture without cloudflared', async () => {
    const srv = await startLocalCaptureServer({ charName: 'Modern Life RPG' });
    try {
        assert.match(srv.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
        assert.match(srv.apiKey, /^jcap_/);

        const optRes = await fetch(srv.proxyUrl, {
            method: 'OPTIONS',
            headers: {
                'Origin': 'https://janitorai.com',
                'Access-Control-Request-Private-Network': 'true',
            },
        });
        assert.equal(optRes.status, 204);
        assert.equal(optRes.headers.get('access-control-allow-private-network'), 'true');
        assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://janitorai.com');

        const pingRes = await fetch(srv.proxyUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${srv.apiKey}` },
            body: JSON.stringify({ model: 'ezimport-capture', messages: [{ role: 'user', content: 'test' }] }),
        });
        assert.equal(pingRes.status, 200);
        assert.equal(srv.getCaptured(), null);

        const capRes = await fetch(srv.proxyUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${srv.apiKey}` },
            body: JSON.stringify({
                model: 'ezimport-capture',
                messages: [
                    { role: 'system', content: `<Modern Life RPG's Persona>Modern day sandbox RPG world.</Modern Life RPG's Persona><Scenario>Year 20XX city.</Scenario>` },
                    { role: 'assistant', content: 'Welcome to Modern Life RPG, {{user}}!' },
                    { role: 'user', content: 'hi' },
                ],
            }),
        });
        assert.equal(capRes.status, 200);
        const cap = await srv.waitForCapture(2000);
        assert.equal(cap.charName, 'Modern Life RPG');
        assert.equal(cap.card.spec, 'chara_card_v2');
    } finally {
        await srv.close();
    }
});

test('BrowserAutoImporter runs headless when already logged in and deletes temp proxy after capture', async () => {
    const launches = [];
    const actions = [];

    const fakeDriver = {
        async launch({ headless }) {
            launches.push({ headless });
            return {
                async navigate(url) { actions.push(['navigate', url]); },
                async checkLogin() { return { loggedIn: true, account: { username: 'vphk8', displayName: 'vphk8', initials: 'V' } }; },
                async readCharPage() {
                    return {
                        name: 'Modern Life RPG',
                        creator: '@Bearkin',
                        avatarUrl: 'https://ella.janitorai.com/bot-avatars/test.webp',
                        proxyAllowed: true,
                    };
                },
                async startNewChat() { actions.push(['startNewChat']); return 'https://janitorai.com/chats/123'; },
                async configureTempProxy({ proxyName, proxyUrl, apiKey, modelName }) {
                    actions.push(['configureTempProxy', proxyName, modelName]);
                    this._proxy = { proxyUrl, apiKey, modelName };
                    return { previousProvider: 'Proxy', previousProxyName: 'MyRealProxy' };
                },
                async reload() { actions.push(['reload']); },
                async sendChatMessage(text) {
                    actions.push(['sendChatMessage', text]);
                    await fetch(this._proxy.proxyUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${this._proxy.apiKey}`,
                        },
                        body: JSON.stringify({
                            model: this._proxy.modelName,
                            messages: [
                                { role: 'system', content: `<Modern Life RPG's Persona>Detailed sandbox persona.</Modern Life RPG's Persona><Scenario>Year 20XX.</Scenario>` },
                                { role: 'assistant', content: 'Starting your modern life!' },
                                { role: 'user', content: text },
                            ],
                        }),
                    });
                },
                async deleteTempProxy({ proxyName, previousProxyName }) {
                    actions.push(['deleteTempProxy', proxyName, previousProxyName]);
                },
                async close() { actions.push(['close']); },
            };
        },
    };

    const importer = createBrowserAutoImporter({
        browserPath: 'fake-chrome',
        driver: fakeDriver,
        settleAfterLoginMs: 0,
    });

    const result = await importer.startImport({
        url: 'https://janitorai.com/characters/fed7572e-c27a-484f-84d4-531106c64f70_character-modern-life-rpg',
    });

    assert.equal(result.status, 'done');
    assert.deepEqual(launches, [{ headless: true }], 'Must stay completely headless when session is active');
    assert.equal(result.capturedCard.data.name, 'Modern Life RPG');
    assert.equal(result.consumed, false);
    const acked = importer.ackImport();
    assert.equal(acked.consumed, true);
    assert.equal(acked.capturedCard, null);
    assert.ok(actions.some(a => a[0] === 'deleteTempProxy' && a[1] === 'ezimport-temp' && a[2] === 'MyRealProxy'));
    assert.ok(actions.some(a => a[0] === 'close'));
});

test('BrowserAutoImporter opens visible window when logged out, hides it after login, and finishes headless', async () => {
    const launches = [];
    let isLoggedIn = false;
    let pollCount = 0;

    const fakeDriver = {
        async launch({ headless }) {
            launches.push({ headless });
            return {
                async navigate() {},
                async checkLogin() {
                    if (!headless) {
                        pollCount++;
                        if (pollCount >= 2) isLoggedIn = true;
                    }
                    return { loggedIn: isLoggedIn };
                },
                async readCharPage() {
                    return { name: 'Modern Life RPG', creator: '@Bearkin', avatarUrl: '', proxyAllowed: true };
                },
                async startNewChat() { return 'https://janitorai.com/chats/999'; },
                async configureTempProxy({ proxyUrl, apiKey, modelName }) {
                    this._proxy = { proxyUrl, apiKey, modelName };
                    return { previousProvider: 'janitor', previousProxyName: '' };
                },
                async reload() {},
                async sendChatMessage(text) {
                    await fetch(this._proxy.proxyUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this._proxy.apiKey}` },
                        body: JSON.stringify({
                            model: this._proxy.modelName,
                            messages: [
                                { role: 'system', content: `<Modern Life RPG's Persona>Full persona.</Modern Life RPG's Persona>` },
                                { role: 'assistant', content: 'Hello!' },
                                { role: 'user', content: text },
                            ],
                        }),
                    });
                },
                async deleteTempProxy() {},
                async close() {},
            };
        },
    };

    const importer = createBrowserAutoImporter({
        browserPath: 'fake-chrome',
        driver: fakeDriver,
        loginPollMs: 15,
        settleAfterLoginMs: 0,
    });

    const result = await importer.startImport({
        url: 'https://janitorai.com/characters/fed7572e-c27a-484f-84d4-531106c64f70_character-modern-life-rpg',
    });

    assert.equal(result.status, 'done');
    assert.deepEqual(
        launches,
        [{ headless: true }, { headless: false }, { headless: true }],
        'Must check headless -> open visible window to login -> close visible window -> finish headless'
    );
    assert.equal(result.capturedCard.data.name, 'Modern Life RPG');
});

test('BrowserAutoImporter.checkSession reports headlessReady, JanitorAI account info, and clears cleanly', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezimport-sess-'));
    const sessionFile = path.join(tmpDir, 'session-info.json');

    const fakeDriver = {
        async launch({ headless }) {
            assert.equal(headless, true);
            return {
                async navigate() {},
                async checkLogin() {
                    return {
                        loggedIn: true,
                        challenge: false,
                        account: {
                            username: 'vphk8',
                            displayName: 'vphk8',
                            avatarUrl: '',
                            initials: 'V',
                            apiType: 'proxy',
                        },
                    };
                },
                async close() {},
            };
        },
    };

    try {
        const importer = createBrowserAutoImporter({
            browserPath: 'fake-chrome',
            profileDir: path.join(tmpDir, 'profile'),
            sessionFile,
            driver: fakeDriver,
        });

        const res = await importer.checkSession();
        assert.equal(res.headlessReady, true);
        assert.equal(res.loggedIn, true);
        assert.equal(res.account.username, 'vphk8');
        assert.ok(fs.existsSync(sessionFile), 'session-info.json must be persisted');

        const importer2 = createBrowserAutoImporter({
            browserPath: 'fake-chrome',
            profileDir: path.join(tmpDir, 'profile'),
            sessionFile,
            driver: fakeDriver,
        });
        assert.equal(importer2.getStatus().session.account.username, 'vphk8');
        assert.equal(importer2.getStatus().session.headlessReady, true);

        await importer2.clearSession();
        assert.equal(importer2.getStatus().session.loggedIn, false);
        assert.equal(importer2.getStatus().session.account, null);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('openLoginWindow resets state immediately when user closes window or launch throws', async () => {
    const errDriver = {
        async launch() { throw new Error('Profile locked'); },
    };
    const impErr = createBrowserAutoImporter({ browserPath: 'fake', driver: errDriver, loginPollMs: 10 });
    await impErr.openLoginWindow();
    assert.equal(impErr.getStatus().status, 'error');
    assert.match(impErr.getStatus().error, /Profile locked/);

    let checks = 0;
    const closedDriver = {
        async launch({ headless }) {
            return {
                isClosed() { return !headless && checks >= 1; },
                async navigate() {},
                async checkLogin() { checks++; return { loggedIn: false }; },
                async close() {},
            };
        },
    };
    const impClosed = createBrowserAutoImporter({ browserPath: 'fake', driver: closedDriver, loginPollMs: 10, settleAfterLoginMs: 0 });
    await impClosed.openLoginWindow();
    assert.equal(impClosed.getStatus().status, 'idle');

    // Verify openLoginWindow automatically rechecks session in headless mode after visible login completes
    const modes = [];
    const recheckDriver = {
        async launch({ headless }) {
            modes.push(headless);
            return {
                isClosed() { return false; },
                async navigate() {},
                async checkLogin() {
                    return { loggedIn: true, account: { username: 'vphk8', displayName: 'vphk8', initials: 'V' } };
                },
                async close() {},
            };
        },
    };
    const impRecheck = createBrowserAutoImporter({ driver: recheckDriver, loginPollMs: 10, settleAfterLoginMs: 0 });
    const loginRes = await impRecheck.openLoginWindow();
    assert.equal(loginRes.loggedIn, true);
    assert.equal(loginRes.verified, true);
    assert.deepEqual(modes, [false, true], 'Must launch visible login (false) then auto-recheck in headless (true)');
    assert.equal(impRecheck.getStatus().session.account.username, 'vphk8');
});
