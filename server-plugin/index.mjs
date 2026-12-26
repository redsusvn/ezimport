/**
 * SillyTavern Server Plugin: ezimport
 * - Resource readiness checker + 1-click installer (Apostate Chromium & cloudflared)
 * - Multi-source character discovery/fetching (Chub.ai, CharaVault, HuggingFace, JanitorAI/JannyAI)
 * - JanitorAI Browser Auto-Importer (Apostate persistent context, localhost proxy, auto login handoff, auto proxy cleanup)
 * - JanitorAI Cloudflared Quick Tunnel manual capture (auto-shutdown after import)
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { parseJanitorUrl, parseSaucepanUrl } from './lib/parser.mjs';
import { JANNY_TAGS, browsePublicChars, fetchFullCard, fetchAvatarSafe, lookupJannyByUuid, fetchSaucepanPublicMeta, fetchSaucepanCompanionApi } from './lib/sources.mjs';
import { findCloudflared, getCloudflaredVersion, installCloudflared, createCaptureManager } from './lib/cloudflared.mjs';
import {
    detectApostate,
    installApostateBrowser,
    createBrowserAutoImporter,
} from './lib/browser-import.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.join(__dirname, 'bin');
const PROFILE_DIR = path.join(__dirname, 'apostate-profile');
const SESSION_FILE = path.join(__dirname, 'session-info.json');

export const info = {
    id: 'ezimport',
    name: 'ezimport',
    description: 'Multi-source AI character discovery, Apostate auto-importer (JanitorAI & Saucepan.ai), and cloudflared proxy capture.',
};

const captureManager = createCaptureManager({ binDir: BIN_DIR });
const browserImporter = createBrowserAutoImporter({ binDir: BIN_DIR, profileDir: PROFILE_DIR, sessionFile: SESSION_FILE });

let installingCloudflared = false;
let installingBrowser = false;

async function buildResourcesStatus() {
    const cf = findCloudflared(BIN_DIR);
    const cfVersion = cf.found ? getCloudflaredVersion(cf.path) : '';
    const ap = await detectApostate(__dirname);

    const missing = [];
    if (!ap.ready) missing.push('apostate');
    if (!cf.found) missing.push('cloudflared');

    return {
        allReady: missing.length === 0,
        missing,
        apostate: {
            packageInstalled: ap.packageInstalled,
            binaryInstalled: ap.binaryInstalled,
            ready: ap.ready,
            version: ap.version,
            chromiumVersion: ap.chromiumVersion,
            path: ap.binaryPath,
            source: ap.binarySource,
            installing: installingBrowser,
        },
        browser: {
            installed: ap.ready,
            ready: ap.ready,
            path: ap.binaryPath,
            source: ap.binarySource,
            name: 'Apostate Chromium',
            version: ap.chromiumVersion || ap.version,
            engine: 'apostate',
            installing: installingBrowser,
        },
        cloudflared: {
            installed: cf.found,
            path: cf.path,
            source: cf.source,
            version: cfVersion,
            installing: installingCloudflared,
        },
    };
}

export async function init(router) {
    router.use(express.json({ limit: '5mb' }));

    router.get('/status', async (_req, res) => {
        const resources = await buildResourcesStatus();
        res.json({
            ok: true,
            plugin: info.id,
            ...resources,
            capture: captureManager.getStatus(),
            browserImport: browserImporter.getStatus(),
        });
    });

    router.get('/tags', (_req, res) => {
        res.json({ ok: true, tags: JANNY_TAGS });
    });

    /* ── 1-Click Resource & Browser Setup ───────────────────────────── */

    router.post('/cloudflared/install', async (_req, res) => {
        if (installingCloudflared) {
            return res.status(409).json({ ok: false, error: 'cloudflared installation is already in progress...' });
        }
        installingCloudflared = true;
        try {
            const result = await installCloudflared(BIN_DIR);
            res.json({ ok: true, installed: true, path: result.path, version: result.version });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Failed to install cloudflared', manualGuide: err.manualGuide || null });
        } finally {
            installingCloudflared = false;
        }
    });

    router.post('/browser/install', async (_req, res) => {
        if (installingBrowser) {
            return res.status(409).json({ ok: false, error: 'Apostate browser setup is already running...' });
        }
        installingBrowser = true;
        try {
            const result = await installApostateBrowser(__dirname);
            res.json({ ok: true, installed: true, apostate: result });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Apostate browser setup failed', manualGuide: err.manualGuide || null });
        } finally {
            installingBrowser = false;
        }
    });

    router.post('/resources/install-all', async (_req, res) => {
        if (installingCloudflared || installingBrowser) {
            return res.status(409).json({ ok: false, error: 'Resource installation is already running...' });
        }
        const results = {};
        const errors = [];
        const manualGuides = [];
        const before = await buildResourcesStatus();

        if (!before.cloudflared.installed) {
            installingCloudflared = true;
            try {
                results.cloudflared = await installCloudflared(BIN_DIR);
            } catch (err) {
                errors.push(`cloudflared: ${err.message}`);
                if (err.manualGuide) manualGuides.push(err.manualGuide);
            } finally {
                installingCloudflared = false;
            }
        }
        if (!before.apostate.ready) {
            installingBrowser = true;
            try {
                results.apostate = await installApostateBrowser(__dirname);
            } catch (err) {
                errors.push(`apostate: ${err.message}`);
                if (err.manualGuide) manualGuides.push(err.manualGuide);
            } finally {
                installingBrowser = false;
            }
        }

        const after = await buildResourcesStatus();
        res.status(errors.length ? 500 : 200).json({
            ok: errors.length === 0,
            results,
            error: errors.join('; '),
            manualGuides,
            ...after,
        });
    });

    /* ── Multi-Source Discover & Card Fetch ─────────────────────────── */

    router.post('/browse', async (req, res) => {
        try {
            const payload = { ...(req.body || {}) };
            const src = payload.source || 'all';
            if (src === 'all' || src === 'saucepan') {
                const spTok = await browserImporter.getSaucepanToken({ allowHeadlessRead: src === 'saucepan' && Boolean(payload.query || payload.username) }).catch(() => '');
                if (spTok) payload._saucepanToken = spTok;
            }
            const data = await browsePublicChars(payload);
            res.json(data);
        } catch (err) {
            res.status(502).json({ success: false, error: err.message || 'Could not load public characters' });
        }
    });

    router.post('/fetch-card', async (req, res) => {
        try {
            const payload = { ...(req.body || {}) };
            const isSauce = payload.source === 'saucepan' || Boolean(parseSaucepanUrl(payload.url || payload.saucepan_url || ''));
            if (isSauce) {
                // Only use already-cached in-memory token so Preview responds instantly (<250ms)!
                const spTok = await browserImporter.getSaucepanToken({ allowHeadlessRead: false }).catch(() => '');
                if (spTok) payload._saucepanToken = spTok;
            }
            const data = await fetchFullCard(payload);
            res.json({ success: true, ...data });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message || 'Could not fetch character card' });
        }
    });

    router.post('/saucepan/preview-details', async (req, res) => {
        try {
            const raw = String(req.body?.url || req.body?.saucepan_id || '').trim();
            if (!raw) return res.status(400).json({ ok: false, error: 'Missing Saucepan companion URL or ID.' });
            const info = await browserImporter.inspectSaucepanCompanion(raw);
            if (!info) {
                return res.json({ ok: false, loggedInRequired: true });
            }
            const msgs = Array.isArray(info.startingMessages) ? info.startingMessages : [];
            res.json({
                ok: true,
                description: info.descriptionPlain || '',
                first_mes: msgs[0] || '',
                alternate_greetings: msgs.slice(1),
                tags: info.tags || [],
                creator: info.creator || '',
                avatar_url: info.avatarUrl || '',
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Could not load Saucepan preview details' });
        }
    });

    router.get('/avatar', async (req, res) => {
        try {
            const { buf, contentType } = await fetchAvatarSafe(req.query.url);
            res.setHeader('Content-Type', contentType);
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.send(buf);
        } catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    /* ── JanitorAI & Saucepan.ai Apostate Auto-Importer ─────────────── */

    router.post('/browser-import/start', async (req, res) => {
        try {
            const curSt = browserImporter.getStatus();
            if (curSt.status === 'running' || curSt.status === 'waiting_login') {
                return res.status(409).json({ ok: false, error: 'An import or login is already running. Wait for it to finish or click Cancel first.' });
            }
            const body = req.body || {};
            const url = String(body.url || '').trim();
            const sInfo = parseSaucepanUrl(url);
            const uInfo = sInfo ? null : parseJanitorUrl(url);
            if (!sInfo && !uInfo) {
                return res.status(400).json({ ok: false, error: 'Please paste a valid JanitorAI (janitorai.com/characters/...) or Saucepan.ai (saucepan.ai/companion/...) URL.' });
            }
            const ap = await detectApostate(__dirname);
            if (!ap.ready) {
                return res.status(400).json({ ok: false, error: 'Apostate browser is not set up yet. Click "Setup Browser" first.' });
            }
            if (sInfo) {
                // Instant pre-flight check (~300ms): fail immediately if creator disabled custom providers (Vetted Models Only) instead of waiting!
                if (sInfo.type === 'companion') {
                    const spTok = await browserImporter.getSaucepanToken({ allowHeadlessRead: false }).catch(() => '');
                    const pre = await fetchSaucepanCompanionApi(sInfo.id, spTok).catch(() => null);
                    const comp = pre?.companion;
                    const myHandle = String(browserImporter.getStatus()?.sessions?.saucepan?.account?.username || '').replace(/^@/, '').toLowerCase();
                    const authorHandle = String(comp?.author_handle || '').replace(/^@/, '').toLowerCase();
                    const isOwnBot = Boolean(myHandle && authorHandle && myHandle === authorHandle);
                    if (comp && comp.providers_profile && comp.providers_profile !== 'custom_and_vetted' && !comp.open_definition && !isOwnBot) {
                        const botTitle = comp.display_name || comp.name || 'This companion';
                        return res.status(400).json({
                            ok: false,
                            code: 'saucepan_vetted_only',
                            error: `Cannot auto-import "${botTitle}" — the creator disabled custom providers on Saucepan.ai (Vetted Models Only).`,
                        });
                    }
                }
            }

            let jannyMeta = body.janny_meta && typeof body.janny_meta === 'object' ? body.janny_meta : null;
            if (!jannyMeta && uInfo) {
                jannyMeta = await lookupJannyByUuid(uInfo.uuid, uInfo.slug).catch(() => null);
            }

            void browserImporter.startImport({ url, jannyMeta }).catch(() => {});
            res.json({ ok: true, state: browserImporter.getStatus() });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Could not start auto-import' });
        }
    });

    router.get('/browser-import/status', (_req, res) => {
        res.json({ ok: true, state: browserImporter.getStatus() });
    });

    router.post('/browser-import/check-session', async (req, res) => {
        try {
            const platform = req.body?.platform === 'saucepan' ? 'saucepan' : 'janitor';
            const session = await browserImporter.checkSession({ platform });
            res.json({ ok: true, platform, session, state: browserImporter.getStatus() });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Session check failed' });
        }
    });

    router.post('/browser-import/ack', (_req, res) => {
        res.json({ ok: true, state: browserImporter.ackImport() });
    });

    router.post('/browser-import/cancel', async (_req, res) => {
        try {
            const st = await browserImporter.cancel();
            res.json({ ok: true, state: st });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Cancel failed' });
        }
    });

    router.post('/browser-import/login', async (req, res) => {
        try {
            const ap = await detectApostate(__dirname);
            if (!ap.ready) {
                return res.status(400).json({ ok: false, error: 'Apostate browser is not set up yet. Click "Setup Browser" first.' });
            }
            const platform = req.body?.platform === 'saucepan' ? 'saucepan' : 'janitor';
            void browserImporter.openLoginWindow({ platform });
            res.json({ ok: true, platform, state: browserImporter.getStatus() });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Could not open login window' });
        }
    });

    router.post('/browser-import/logout', async (_req, res) => {
        try {
            const st = await browserImporter.clearSession();
            res.json({ ok: true, state: st });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Clear session failed' });
        }
    });

    /* ── Manual Cloudflared Capture (JanitorAI & Saucepan.ai) ───────── */

    router.post('/capture/start', async (req, res) => {
        try {
            const body = req.body || {};
            let meta = body.janny_meta && typeof body.janny_meta === 'object' ? body.janny_meta : (body.saucepan_meta && typeof body.saucepan_meta === 'object' ? body.saucepan_meta : null);
            const rawUrl = String(body.url || '').trim();
            const sInfo = parseSaucepanUrl(rawUrl);
            let platform = body.platform === 'saucepan' || Boolean(sInfo) ? 'saucepan' : 'janitor';

            if (!meta && rawUrl) {
                if (sInfo) {
                    meta = await fetchSaucepanPublicMeta(rawUrl).catch(() => null);
                    if (!meta) {
                        meta = { name: body.char_name || '', saucepan_url: rawUrl, topics: ['Saucepan.ai'] };
                    }
                } else {
                    const jInfo = parseJanitorUrl(rawUrl);
                    if (jInfo) {
                        meta = await lookupJannyByUuid(jInfo.uuid, jInfo.slug).catch(() => null);
                        if (!meta) {
                            meta = {
                                name: jInfo.slug ? jInfo.slug.replace(/\b\w/g, c => c.toUpperCase()) : '',
                                janitor_url: `https://janitorai.com/characters/${jInfo.uuid}`,
                            };
                        }
                    }
                }
            }
            const session = await captureManager.start({
                charName: body.char_name || '',
                meta,
                platform,
            });
            res.json({ ok: true, session });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Could not start cloudflared tunnel' });
        }
    });

    router.get('/capture/status', (_req, res) => {
        res.json({ ok: true, session: captureManager.getStatus() });
    });

    router.post('/capture/ack', (_req, res) => {
        res.json({ ok: true, session: captureManager.ackCapture() });
    });

    router.post('/capture/stop', async (_req, res) => {
        const session = await captureManager.stop('stopped');
        res.json({ ok: true, session });
    });

    console.log('[ezimport] Server plugin initialized at /api/plugins/ezimport (Apostate engine)');
}

export async function exit() {
    await Promise.allSettled([
        captureManager.stop('stopped'),
        browserImporter.cancel(),
    ]);
    console.log('[ezimport] Server plugin cleaned up.');
}
