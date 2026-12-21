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

import { parseJanitorUrl } from './lib/parser.mjs';
import { JANNY_TAGS, browsePublicChars, fetchFullCard, fetchAvatarSafe, lookupJannyByUuid } from './lib/sources.mjs';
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
    description: 'Multi-source AI character discovery, Apostate JanitorAI auto-importer, and cloudflared proxy capture.',
};

const captureManager = createCaptureManager({ binDir: BIN_DIR });
const browserImporter = createBrowserAutoImporter({ profileDir: PROFILE_DIR, sessionFile: SESSION_FILE });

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
            res.status(500).json({ ok: false, error: err.message || 'Failed to install cloudflared' });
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
            res.status(500).json({ ok: false, error: err.message || 'Apostate browser setup failed' });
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
        const before = await buildResourcesStatus();

        if (!before.cloudflared.installed) {
            installingCloudflared = true;
            try {
                results.cloudflared = await installCloudflared(BIN_DIR);
            } catch (err) {
                errors.push(`cloudflared: ${err.message}`);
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
            } finally {
                installingBrowser = false;
            }
        }

        const after = await buildResourcesStatus();
        res.status(errors.length ? 500 : 200).json({
            ok: errors.length === 0,
            results,
            error: errors.join('; '),
            ...after,
        });
    });

    /* ── Multi-Source Discover & Card Fetch ─────────────────────────── */

    router.post('/browse', async (req, res) => {
        try {
            const data = await browsePublicChars(req.body || {});
            res.json(data);
        } catch (err) {
            res.status(502).json({ success: false, error: err.message || 'Could not load public characters' });
        }
    });

    router.post('/fetch-card', async (req, res) => {
        try {
            const data = await fetchFullCard(req.body || {});
            res.json({ success: true, ...data });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message || 'Could not fetch character card' });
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

    /* ── JanitorAI Apostate Auto-Importer (No Cloudflared) ──────────── */

    router.post('/browser-import/start', async (req, res) => {
        try {
            const body = req.body || {};
            const url = String(body.url || '').trim();
            const uInfo = parseJanitorUrl(url);
            if (!uInfo) {
                return res.status(400).json({ ok: false, error: 'Please paste a valid JanitorAI character URL (janitorai.com/characters/...).' });
            }
            const ap = await detectApostate(__dirname);
            if (!ap.ready) {
                return res.status(400).json({ ok: false, error: 'Apostate browser is not set up yet. Click "Setup Browser" first.' });
            }

            let jannyMeta = body.janny_meta && typeof body.janny_meta === 'object' ? body.janny_meta : null;
            if (!jannyMeta) {
                jannyMeta = await lookupJannyByUuid(uInfo.uuid, uInfo.slug).catch(() => null);
            }

            void browserImporter.startImport({ url, jannyMeta });
            res.json({ ok: true, state: browserImporter.getStatus() });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message || 'Could not start auto-import' });
        }
    });

    router.get('/browser-import/status', (_req, res) => {
        res.json({ ok: true, state: browserImporter.getStatus() });
    });

    router.post('/browser-import/check-session', async (_req, res) => {
        try {
            const session = await browserImporter.checkSession();
            res.json({ ok: true, session, state: browserImporter.getStatus() });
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

    router.post('/browser-import/login', async (_req, res) => {
        try {
            const ap = await detectApostate(__dirname);
            if (!ap.ready) {
                return res.status(400).json({ ok: false, error: 'Apostate browser is not set up yet. Click "Setup Browser" first.' });
            }
            void browserImporter.openLoginWindow();
            res.json({ ok: true, state: browserImporter.getStatus() });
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

    /* ── JanitorAI Cloudflared Manual Capture ───────────────────────── */

    router.post('/capture/start', async (req, res) => {
        try {
            const body = req.body || {};
            let meta = body.janny_meta && typeof body.janny_meta === 'object' ? body.janny_meta : null;
            const rawUrl = String(body.url || '').trim();
            if (!meta && rawUrl) {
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
            const session = await captureManager.start({
                charName: body.char_name || '',
                meta,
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
