import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import {
    parseJanitorUrl,
    parseChubUrl,
    parseJanitorCapturePayload,
    buildV2Card,
    extractCharaFromPng,
    embedCharaIntoPng,
    createMinimalPng,
} from '../lib/parser.mjs';
import { getCloudflaredDownloadInfo, createCaptureManager } from '../lib/cloudflared.mjs';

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
