import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import {
    parseJanitorUrl,
    parseSaucepanUrl,
    parseChubUrl,
    parseJanitorCapturePayload,
    parseSaucepanCapturePayload,
    buildV2Card,
    extractCharaFromPng,
    embedCharaIntoPng,
    createMinimalPng,
} from '../lib/parser.mjs';
import { getCloudflaredDownloadInfo, installCloudflared, createCaptureManager } from '../lib/cloudflared.mjs';

test('parseJanitorUrl parses full URLs and bare UUIDs', () => {
    const u1 = parseJanitorUrl('https://janitorai.com/characters/12345678-1234-1234-1234-123456789abc_character-alice-wonderland');
    assert.deepEqual(u1, { uuid: '12345678-1234-1234-1234-123456789abc', slug: 'alice wonderland' });

    const u2 = parseJanitorUrl('https://jannyai.com/characters/12345678-1234-1234-1234-123456789abc_bob');
    assert.deepEqual(u2, { uuid: '12345678-1234-1234-1234-123456789abc', slug: 'bob' });

    const u3 = parseJanitorUrl('12345678-1234-1234-1234-123456789abc');
    assert.deepEqual(u3, { uuid: '12345678-1234-1234-1234-123456789abc', slug: '' });

    assert.equal(parseJanitorUrl('https://chub.ai/characters/foo/bar'), null);
});

test('parseChubUrl parses chub.ai and venus.chub.ai URLs', () => {
    assert.equal(parseChubUrl('https://chub.ai/characters/creator/my-char-123'), 'creator/my-char-123');
    assert.equal(parseChubUrl('https://venus.chub.ai/characters/creator/my-char-123?tab=chat'), 'creator/my-char-123');
    assert.equal(parseChubUrl('https://janitorai.com/characters/abc'), null);
});

test('parseSaucepanUrl parses companion and chat URLs', () => {
    const c1 = parseSaucepanUrl('https://saucepan.ai/companion/60bc2b51-6fa1-46c3-b584-02146055f544');
    assert.deepEqual(c1, { type: 'companion', id: '60bc2b51-6fa1-46c3-b584-02146055f544' });

    const c2 = parseSaucepanUrl('https://saucepan.ai/chat/a88a6690-9398-4538-a799-9de44ad99e7c/chat');
    assert.deepEqual(c2, { type: 'chat', id: 'a88a6690-9398-4538-a799-9de44ad99e7c' });

    assert.equal(parseSaucepanUrl('https://janitorai.com/characters/123'), null);
});

test('parseSaucepanCapturePayload extracts V2 card fields and ignores short Test Connection pings', () => {
    const ping = parseSaucepanCapturePayload({
        messages: [{ role: 'user', content: 'Say hello' }],
    });
    assert.equal(ping.isPing, true);

    const full = parseSaucepanCapturePayload({
        messages: [
            {
                role: 'system',
                content: 'You are Aria, a playful café barista who secretly practices alchemy.\n\n<scenario>Rainy evening at the corner café.</scenario>',
            },
            { role: 'assistant', content: '*Aria slides a steaming mug across the counter.* "Late night again?"' },
            { role: 'user', content: 'hi' },
        ],
    }, 'Aria', {
        creator: '@Barrett_',
        topics: ['Slice of Life', 'Fantasy'],
        description_plain: 'A cozy fantasy slice-of-life companion set in an alchemist café.',
        saucepan_url: 'https://saucepan.ai/companion/60bc2b51-6fa1-46c3-b584-02146055f544',
    });

    assert.equal(full.isPing, false);
    assert.equal(full.charName, 'Aria');
    assert.equal(full.card.spec, 'chara_card_v2');
    assert.equal(full.card.data.name, 'Aria');
    assert.match(full.card.data.description, /playful café barista/);
    assert.match(full.card.data.scenario, /Rainy evening/);
    assert.match(full.card.data.first_mes, /Aria slides a steaming mug/);
    assert.match(full.card.data.creator_notes, /alchemist café/);
    assert.equal(full.card.data.extensions.ezimport.source, 'saucepan-capture');

    // Multi-system prompt + trailing post-history instructions + user persona normalization
    const multiSys = parseSaucepanCapturePayload({
        messages: [
            { role: 'system', content: 'Follow immersive roleplay rules. Never speak for Alex.' },
            {
                role: 'system',
                content: '<character_description>Kael is a rogue clockmaker watching over Alex.</character_description><personality>Sarcastic, loyal</personality><example_dialogs>{{char}}: "Watch the gears, Alex."</example_dialogs><user_persona>Name: Alex\nTime traveler.</user_persona>',
            },
            { role: 'assistant', content: '*Kael adjusts his goggles.* "You are late, Alex."' },
            { role: 'user', content: 'Alex: hi' },
            { role: 'system', content: 'Write at least two descriptive paragraphs in third-person perspective.' },
        ],
    }, 'Kael', { creator: '@Clockwork', description_plain: 'Public companion overview for Kael.' });

    assert.equal(multiSys.isPing, false);
    assert.equal(multiSys.detectedUserName, 'Alex');
    assert.match(multiSys.card.data.description, /rogue clockmaker watching over \{\{user\}\}/);
    assert.match(multiSys.card.data.personality, /Sarcastic, loyal/);
    assert.match(multiSys.card.data.mes_example, /Watch the gears, \{\{user\}\}/);
    assert.match(multiSys.card.data.system_prompt, /immersive roleplay rules\. Never speak for \{\{user\}\}/);
    assert.match(multiSys.card.data.post_history_instructions, /two descriptive paragraphs/);
    assert.match(multiSys.card.data.first_mes, /You are late, \{\{user\}\}/);
    assert.equal(multiSys.card.data.creator_notes, 'Public companion overview for Kael.');

    // Saucepan default "[ User Description ]" section MUST be stripped and user name restored to {{user}}
    const withUserDesc = parseSaucepanCapturePayload({
        messages: [
            {
                role: 'system',
                content: `Enro approaches james with his characteristic smug grin.\nThe roleplay revolves around Enro's relationship with James.\n\n[ User Description ]\nName: james\nYour best friend`,
            },
            { role: 'assistant', content: '*Enro smirks at james.* "Hey James, over here."' },
            { role: 'user', content: 'hi' },
        ],
    }, 'Enro');

    assert.equal(withUserDesc.isPing, false);
    assert.equal(withUserDesc.detectedUserName, 'james');
    assert.doesNotMatch(withUserDesc.card.data.description, /User Description/i);
    assert.doesNotMatch(withUserDesc.card.data.description, /Your best friend/i);
    assert.doesNotMatch(withUserDesc.card.data.description, /\bjames\b/i);
    assert.match(withUserDesc.card.data.description, /approaches \{\{user\}\} with his characteristic smug grin/);
    assert.match(withUserDesc.card.data.description, /relationship with \{\{user\}\}/);
    assert.match(withUserDesc.card.data.first_mes, /smirks at \{\{user\}\}.*"Hey \{\{user\}\}, over here\."/);
});

test('parseJanitorCapturePayload detects Test Model ping vs full chat payload', () => {
    const ping = parseJanitorCapturePayload({
        messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(ping.isPing, true);

    const full = parseJanitorCapturePayload({
        messages: [
            {
                role: 'system',
                content: `<Hoshino's Persona>Sleepy tactical senior from Abydos who protects Kenji.</Hoshino's Persona>
<Scenario>Afternoon in the Foreclosure Task Force clubroom with Kenji.</Scenario>
<example_dialogs>{{char}}: "Uhe~ Kenji, let's nap."</example_dialogs>
<UserPersona>Name: Kenji\nA calm teacher.</UserPersona>`,
            },
            { role: 'assistant', content: '*Hoshino yawns.* "Hey Kenji, ready for patrol?"' },
            { role: 'user', content: 'Kenji: hello' },
        ],
    });

    assert.equal(full.isPing, false);
    assert.equal(full.charName, 'Hoshino');
    assert.equal(full.detectedUserName, 'Kenji');
    assert.match(full.persona, /\{\{user\}\}/);
    assert.match(full.scenario, /\{\{user\}\}/);
    assert.match(full.greeting, /\{\{user\}\}/);
    assert.equal(full.card.spec, 'chara_card_v2');
    assert.equal(full.card.data.name, 'Hoshino');
    assert.match(full.card.data.first_mes, /Hoshino yawns/);

    // RPG bots often use "." as internal persona tag name — must keep real page title & never produce "."
    const dotBot = parseJanitorCapturePayload({
        messages: [
            { role: 'system', content: `<.'s Persona>Supernatural sandbox RPG world.</.'s Persona>` },
            { role: 'assistant', content: 'Welcome to the world!' },
            { role: 'user', content: 'hi' },
        ],
    }, 'SUPERNATURAL Life Rpg');
    assert.equal(dotBot.charName, 'SUPERNATURAL Life Rpg');
    assert.equal(dotBot.card.data.name, 'SUPERNATURAL Life Rpg');

    const dotFallback = buildV2Card({ name: '.' });
    assert.equal(dotFallback.data.name, 'Imported Character');
});

test('embedCharaIntoPng and extractCharaFromPng round-trip V2 card JSON', () => {
    const card = buildV2Card({
        name: 'Seraphina',
        description: 'A test description with Unicode: Tiếng Việt 🎉',
        personality: 'Kind',
        scenario: 'Tavern',
        first_mes: 'Hello {{user}}!',
        tags: ['fantasy', 'test'],
    });
    const basePng = createMinimalPng();
    const embedded = embedCharaIntoPng(basePng, card);
    const extracted = extractCharaFromPng(embedded);
    assert.equal(extracted.spec, 'chara_card_v2');
    assert.equal(extracted.data.name, 'Seraphina');
    assert.equal(extracted.data.description, 'A test description with Unicode: Tiếng Việt 🎉');
    assert.deepEqual(extracted.data.tags, ['fantasy', 'test']);
});

test('getCloudflaredDownloadInfo returns valid official GitHub release URLs', () => {
    const win = getCloudflaredDownloadInfo('win32', 'x64');
    assert.equal(win.filename, 'cloudflared.exe');
    assert.match(win.url, /cloudflared-windows-amd64\.exe$/);

    const lin = getCloudflaredDownloadInfo('linux', 'arm64');
    assert.equal(lin.filename, 'cloudflared');
    assert.match(lin.url, /cloudflared-linux-arm64$/);
});

test('captureManager handles Test Model ping without closing, then captures & auto-stops cloudflared', async () => {
    let killed = false;
    const fakeSpawn = () => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {
            killed = true;
            proc.emit('exit', 0, null);
        };
        setTimeout(() => {
            proc.stderr.emit('data', Buffer.from('INF |  https://demo-test-1234.trycloudflare.com  |\n'));
        }, 20);
        return proc;
    };

    const mgr = createCaptureManager({
        cloudflaredPath: 'fake-cloudflared',
        spawnFn: fakeSpawn,
        ttlMs: 60_000,
    });

    const session = await mgr.start({ charName: 'TestBot' });
    assert.equal(session.status, 'waiting');
    assert.equal(session.tunnelUrl, 'https://demo-test-1234.trycloudflare.com');
    assert.match(session.proxyUrl, /^https:\/\/demo-test-1234\.trycloudflare\.com\/v1\/chat\/completions$/);
    assert.match(session.apiKey, /^jcap_/);
    assert.equal(killed, false);

    // 1. Send Test Model ping directly to local capture server
    const localUrl = `http://127.0.0.1:${session.localPort}/v1/chat/completions`;
    const pingRes = await fetch(localUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.apiKey}`,
        },
        body: JSON.stringify({ model: 'ezimport-capture', messages: [{ role: 'user', content: 'test' }] }),
    });
    assert.equal(pingRes.status, 200);
    const pingJson = await pingRes.json();
    assert.match(pingJson.choices[0].message.content, /OK/i);
    // Tunnel MUST still be running after Test Model!
    assert.equal(killed, false);
    assert.equal(mgr.getStatus().status, 'waiting');

    // 2. Send real JanitorAI chat payload -> should capture AND auto-stop cloudflared!
    const capRes = await fetch(localUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.apiKey}`,
        },
        body: JSON.stringify({
            model: 'ezimport-capture',
            messages: [
                { role: 'system', content: `<Luna's Persona>Starlight mage who loves tea.</Luna's Persona><Scenario>Observatory tower at midnight.</Scenario>` },
                { role: 'assistant', content: '*Luna pours tea.* "Welcome, {{user}}."' },
                { role: 'user', content: 'hi' },
            ],
        }),
    });
    assert.equal(capRes.status, 200);
    const capJson = await capRes.json();
    assert.match(capJson.choices[0].message.content, /Luna/);

    // Wait briefly for auto-shutdown hook after response finishes
    await new Promise(r => setTimeout(r, 120));
    assert.equal(killed, true, 'cloudflared must auto-stop after capture completes');
    const st = mgr.getStatus();
    assert.equal(st.status, 'captured');
    assert.equal(st.tunnelRunning, false);
    assert.equal(st.capturedCard.data.name, 'Luna');
});

test('installCloudflared falls back to GitHub Releases API on HTTP 404 and attaches manualGuide if all fail', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezimport-cf-'));
    try {
        const calls = [];
        const fakeBinary = Buffer.alloc(1_200_000, 0x41);
        const mockFetch = async (url) => {
            calls.push(url);
            if (url.includes('/releases/latest/download/')) {
                return { ok: false, status: 404 };
            }
            if (url.includes('api.github.com/repos/cloudflare/cloudflared/releases/latest')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        assets: [{ name: 'cloudflared-windows-amd64.exe', browser_download_url: 'https://mirror.example/cloudflared-windows-amd64.exe' }],
                    }),
                };
            }
            if (url === 'https://mirror.example/cloudflared-windows-amd64.exe') {
                return { ok: true, status: 200, arrayBuffer: async () => fakeBinary };
            }
            return { ok: false, status: 404 };
        };

        const installed = await installCloudflared(tmpDir, { fetchFn: mockFetch, platform: 'win32', arch: 'x64' });
        assert.ok(fs.existsSync(installed.path));
        assert.ok(calls.some(u => u.includes('api.github.com')), 'Must fall back to GitHub Releases API on 404');

        // When every URL returns 404, must attach manualGuide
        const always404 = async () => ({ ok: false, status: 404 });
        let caught = null;
        try {
            await installCloudflared(tmpDir, { fetchFn: always404, platform: 'win32', arch: 'x64' });
        } catch (err) {
            caught = err;
        }
        assert.ok(caught, 'Must throw when all fallbacks fail');
        assert.match(caught.message, /404/);
        assert.ok(caught.manualGuide?.command, 'Must attach manualGuide with command');
        assert.match(caught.manualGuide.releaseUrl, /cloudflare\/cloudflared/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
