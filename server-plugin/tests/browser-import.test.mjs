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

    // Saucepan mode must NOT disable web security (avoids breaking origin/security checks)
    const sauceOpts = buildApostateLaunchOptions({ headless: true, disableWebSecurity: false });
    assert.equal(sauceOpts.args.includes('--disable-web-security'), false);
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

test('BrowserAutoImporter imports Saucepan.ai companion via cloudflared tunnel, selects custom provider, and cleans up provider & tunnel', async () => {
    const actions = [];
    let tunnelStopped = false;

    const fakeTunnelFactory = async (localPort) => {
        actions.push(['startTunnel', localPort]);
        return {
            tunnelUrl: 'https://sauce-test-123.trycloudflare.com',
            proxyUrl: `http://127.0.0.1:${localPort}/v1/chat/completions`, // test calls local server directly
            publicProxyUrl: 'https://sauce-test-123.trycloudflare.com/v1/chat/completions',
            async stop() {
                tunnelStopped = true;
                actions.push(['stopTunnel']);
            },
        };
    };

    const fakeDriver = {
        async launch({ headless }) {
            actions.push(['launch', headless]);
            return {
                async navigate(url) { actions.push(['navigate', url]); },
                async checkSaucepanLogin() {
                    return { loggedIn: true, challenge: false, account: { username: 'redsus', displayName: 'redsus', initials: 'R' } };
                },
                async readSaucepanCompanionPage() {
                    return {
                        name: 'Aria the Barista',
                        creator: '@Barrett_',
                        avatarUrl: 'https://saucepan.ai/cdn/test/highres',
                        tags: ['Fantasy', 'Slice of Life'],
                    };
                },
                async addSaucepanProvider({ providerName, proxyUrl, apiKey, modelName }) {
                    actions.push(['addSaucepanProvider', providerName, proxyUrl, modelName]);
                    this._cfg = { apiKey, modelName };
                },
                async startNewSaucepanChat() {
                    actions.push(['startNewSaucepanChat']);
                    return 'https://saucepan.ai/chat/11111111-2222-3333-4444-555555555555/chat';
                },
                async selectSaucepanModel(providerName) {
                    actions.push(['selectSaucepanModel', providerName]);
                },
                async sendSaucepanMessage(text, localProxyUrl) {
                    actions.push(['sendSaucepanMessage', text]);
                    await fetch(localProxyUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${this._cfg.apiKey}`,
                        },
                        body: JSON.stringify({
                            model: this._cfg.modelName,
                            messages: [
                                { role: 'system', content: 'Aria is a kind alchemist barista in a cozy corner cafe.\n<scenario>Rainy night.</scenario>' },
                                { role: 'assistant', content: '*Aria waves warmly.* "Welcome back!"' },
                                { role: 'user', content: text },
                            ],
                        }),
                    });
                },
                async deleteSaucepanProvider(providerName) {
                    actions.push(['deleteSaucepanProvider', providerName]);
                },
                async close() { actions.push(['close']); },
            };
        },
    };

    const importer = createBrowserAutoImporter({
        driver: fakeDriver,
        tunnelFactory: fakeTunnelFactory,
        settleAfterLoginMs: 0,
    });

    const res = await importer.startImport({
        url: 'https://saucepan.ai/companion/60bc2b51-6fa1-46c3-b584-02146055f544',
    });

    assert.equal(res.status, 'done');
    assert.equal(res.platform, 'saucepan');
    assert.equal(res.capturedCard.data.name, 'Aria the Barista');
    assert.equal(tunnelStopped, true, 'cloudflared tunnel must auto-stop after Saucepan capture');
    assert.ok(actions.some(a => a[0] === 'addSaucepanProvider' && a[1] === 'ezimport-temp' && a[2].includes('trycloudflare.com')));
    assert.ok(actions.some(a => a[0] === 'startNewSaucepanChat'));
    assert.ok(actions.some(a => a[0] === 'selectSaucepanModel' && a[1] === 'ezimport-temp'));
    assert.ok(actions.some(a => a[0] === 'deleteSaucepanProvider' && a[1] === 'ezimport-temp'));
});

test('BrowserAutoImporter directly grabs JanitorAI definition via /generateAlpha without localhost proxy or proxy edits', async () => {
    const actions = [];
    const directDriver = {
        _supportsDirectJanitor: true,
        async launch({ headless, disableWebSecurity }) {
            actions.push(['launch', headless, disableWebSecurity]);
            return {
                async captureJanitorDirect({ charId }) {
                    actions.push(['captureJanitorDirect', charId]);
                    return {
                        ok: true,
                        charMeta: {
                            name: 'THE FUCKROOMS',
                            creator: '@Androski',
                            avatarUrl: 'https://ella.janitorai.com/bot-avatars/abc.webp',
                            descriptionHtml: '<p>A liminal RPG sandbox.</p>',
                            topics: ['RPG', 'Horror'],
                            allowProxy: true,
                            showDefinition: false,
                        },
                        payload: {
                            messages: [
                                {
                                    role: 'system',
                                    content: "<THE FUCKROOMS's Persona>An endless liminal maze trapping __EZ_USER__.</THE FUCKROOMS's Persona>\n<Scenario>__EZ_USER__ just noclipped into Level 0.</Scenario>\n<example_dialogs>__EZ_USER__: Hello?\nBot: The lights buzz.</example_dialogs>",
                                },
                                { role: 'user', content: 'hi' },
                            ],
                        },
                        firstMessage: 'Welcome to Level 0, {{user}}.',
                        alternateGreetings: ['Welcome to Level 0, {{user}}.', 'Alternate start in Level 1, __EZ_USER__.', 'Alternate start in Level 2.'],
                    };
                },
                async configureTempProxy() { throw new Error('Must NOT touch proxy settings in direct capture mode!'); },
                async close() { actions.push(['close']); },
            };
        },
    };

    const importer = createBrowserAutoImporter({ driver: directDriver, settleAfterLoginMs: 0 });
    const res = await importer.startImport({
        url: 'https://janitorai.com/characters/22b33843-36ce-43a6-ac2d-e4c2a75f49ea_character-the-fuckrooms',
    });

    assert.equal(res.status, 'done');
    assert.equal(res.capturedCard.data.name, 'THE FUCKROOMS');
    assert.equal(res.capturedCard.data.description, 'An endless liminal maze trapping {{user}}.');
    assert.equal(res.capturedCard.data.scenario, '{{user}} just noclipped into Level 0.');
    assert.equal(res.capturedCard.data.mes_example, '{{user}}: Hello?\nBot: The lights buzz.');
    assert.equal(res.capturedCard.data.first_mes, 'Welcome to Level 0, {{user}}.');
    assert.deepEqual(res.capturedCard.data.alternate_greetings, ['Alternate start in Level 1, {{user}}.', 'Alternate start in Level 2.']);
    assert.equal(res.capturedCard.data.creator_notes, 'A liminal RPG sandbox.');
    assert.deepEqual(actions[0], ['launch', true, false], 'Direct capture must launch with standard web security (no --disable-web-security)');
});
