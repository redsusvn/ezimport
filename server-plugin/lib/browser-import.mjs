/**
 * Apostate Browser Auto-Importer for JanitorAI.
 * - Uses `@heretic-tech/apostate` (C++-patched Chromium driven by Patchright) with `launchPersistentContext`.
 * - Deterministic fingerprint seed + host Windows persona so login cookies stay stable between visible & headless launches.
 * - Disables CORS / Private Network Access blocks + CDP `Page.setBypassCSP({ enabled: true })` for localhost capture server.
 * - Runs completely headless when logged in; only opens a visible window when login / human check is needed,
 *   then gracefully closes the visible context (`context.close()`) and finishes headless in the background.
 * - Uses a local-only HTTP capture server (http://127.0.0.1:<port>) — no cloudflared required!
 * - Automatically deletes the temporary proxy configuration after import completes.
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import {
    buildV2Card,
    parseJanitorCapturePayload,
    parseJanitorUrl,
    parseSaucepanCapturePayload,
    parseSaucepanUrl,
    stripHtmlPlain,
} from './parser.mjs';
import { startQuickTunnel } from './cloudflared.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const MODEL_ID = 'ezimport-capture';
const TEMP_PROXY_NAME = 'ezimport-temp';
const DEFAULT_FINGERPRINT_SEED = 421337;

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function stripAnsi(str) {
    return String(str || '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '').trim();
}

function summarizePlaywrightError(raw) {
    let clean = stripAnsi(raw);
    for (const marker of ['Browser logs:', 'Call log:']) {
        const idx = clean.indexOf(marker);
        if (idx > 0) clean = clean.slice(0, idx).trim();
    }
    return clean.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function getDefaultFingerprintPlatform() {
    if (process.platform === 'darwin') return 'macos';
    if (process.platform === 'linux') return 'linux';
    return 'windows';
}

/* ── Apostate Package & Binary Detection / 1-Click Installer ────────── */

export function findSystemChromeFallback() {
    const candidates = [];
    if (process.platform === 'win32') {
        const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
        const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
        const la = process.env.LOCALAPPDATA || '';
        candidates.push(
            path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            ...(la ? [path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
            path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        );
    } else if (process.platform === 'darwin') {
        candidates.push(
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        );
    } else {
        candidates.push(
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
            '/usr/bin/brave-browser',
        );
    }
    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c;
    }
    return null;
}

export function getBrowserManualGuide(pluginRoot = PLUGIN_ROOT) {
    const dir = pluginRoot || 'plugins/ezimport';
    return {
        title: 'Manual Browser Setup (Apostate / Patchright Fallback)',
        releaseUrl: 'https://github.com/heretic-tech/apostate/releases',
        command: `cd "${dir}" && npm install --no-audit --no-fund && npx patchright install chromium`,
        note: 'If Apostate binary download returns HTTP 404 or is unsupported on your OS/CPU (e.g., Intel macOS or Windows ARM64), ezimport automatically falls back to Patchright Chromium or your installed Google Chrome / Edge.',
    };
}

export async function detectApostate(pluginRoot = PLUGIN_ROOT) {
    const pkgPath = path.join(pluginRoot, 'node_modules', '@heretic-tech', 'apostate', 'package.json');
    let pkgInstalled = fs.existsSync(pkgPath);
    let pkgVersion = '';
    if (pkgInstalled) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            pkgVersion = String(pkg.version || '');
        } catch { /* ignore */ }
    }

    let binary = null;
    let chromiumVersion = '';
    try {
        const mod = await import('@heretic-tech/apostate');
        pkgInstalled = true;
        pkgVersion = pkgVersion || String(mod.PACKAGE_VERSION || '');
        chromiumVersion = String(mod.CHROMIUM_VERSION || '');
        const discovered = await mod.discoverBinary().catch(() => null);
        if (discovered?.executable && fs.existsSync(discovered.executable)) {
            binary = {
                found: true,
                path: discovered.executable,
                source: discovered.source || 'cache',
                chromiumVersion: discovered.chromium_version || chromiumVersion,
            };
        }
    } catch {
        // Package not installed yet
    }

    // Fallback detection: Patchright bundled Chromium or system Chrome/Edge if Apostate binary is unavailable
    let patchrightAvailable = false;
    if (!binary?.found) {
        try {
            const pr = await import('patchright');
            patchrightAvailable = Boolean(pr?.chromium);
            const prExe = typeof pr?.chromium?.executablePath === 'function' ? pr.chromium.executablePath() : '';
            if (prExe && fs.existsSync(prExe)) {
                binary = { found: true, path: prExe, source: 'patchright-chromium', chromiumVersion: 'Patchright Chromium' };
            } else {
                const sysChrome = findSystemChromeFallback();
                if (sysChrome && patchrightAvailable) {
                    binary = { found: true, path: sysChrome, source: 'system-chrome-fallback', chromiumVersion: 'System Chrome/Edge' };
                }
            }
        } catch { /* patchright not installed */ }
    }

    return {
        packageInstalled: pkgInstalled || patchrightAvailable,
        version: pkgVersion,
        chromiumVersion: binary?.chromiumVersion || chromiumVersion,
        binaryInstalled: Boolean(binary?.found),
        binaryPath: binary?.path || null,
        binarySource: binary?.source || null,
        ready: Boolean((pkgInstalled || patchrightAvailable) && binary?.found),
    };
}

function runShellCommand(cmd, args, cwd, timeoutMs = 300_000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, {
            cwd,
            shell: process.platform === 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            reject(new Error(`Timed out running ${cmd} (${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);
        proc.stdout?.on('data', d => { out += d.toString('utf8'); });
        proc.stderr?.on('data', d => { err += d.toString('utf8'); });
        proc.on('error', e => { clearTimeout(timer); reject(e); });
        proc.on('exit', code => {
            clearTimeout(timer);
            if (code === 0) resolve(out.trim());
            else reject(new Error(`${cmd} exited with code ${code}: ${(err || out).slice(-320)}`));
        });
    });
}

export function ensureApostateWindowsManifest(binaryPath, chromiumVersion) {
    if (process.platform !== 'win32' || !binaryPath || !chromiumVersion) return false;
    const dir = path.dirname(binaryPath);
    if (!fs.existsSync(dir)) return false;
    const ver = String(chromiumVersion).trim();
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ver)) return false;
    const manifestPath = path.join(dir, `${ver}.manifest`);
    if (fs.existsSync(manifestPath)) return false;
    const xml = `<assembly\n  xmlns='urn:schemas-microsoft-com:asm.v1' manifestVersion='1.0'>\n  <assemblyIdentity\n      name='${ver}'\n      version='${ver}'\n      type='win32'/>\n  <file name='chrome_elf.dll'/>\n</assembly>\n`;
    fs.writeFileSync(manifestPath, xml, 'utf8');
    return true;
}

export async function installApostateBrowser(pluginRoot = PLUGIN_ROOT) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const current = await detectApostate(pluginRoot);

    if (!current.packageInstalled) {
        try {
            await runShellCommand(
                npmCmd,
                ['install', '@heretic-tech/apostate', 'patchright', '--no-audit', '--no-fund', '--loglevel=error'],
                pluginRoot,
                180_000
            );
        } catch (npmErr) {
            const err = new Error(`Failed to install browser packages via npm: ${npmErr.message}`);
            err.manualGuide = getBrowserManualGuide(pluginRoot);
            throw err;
        }
    }

    // 1) Primary: download Apostate's patched Chromium binary
    let apostateErr = null;
    try {
        const mod = await import('@heretic-tech/apostate');
        const binaryPath = await mod.ensureBinary({ downloadTimeoutMs: 600_000 });
        ensureApostateWindowsManifest(binaryPath, mod.CHROMIUM_VERSION);
        const after = await detectApostate(pluginRoot);
        return {
            ...after,
            binaryPath: after.binaryPath || binaryPath,
            binaryInstalled: true,
            ready: true,
        };
    } catch (err) {
        apostateErr = err;
    }

    // 2) Fallback #1: install Patchright's Chromium binary automatically if Apostate binary failed (404 / unsupported OS/arch / CDN block)
    try {
        await runShellCommand(npxCmd, ['patchright', 'install', 'chromium'], pluginRoot, 300_000);
        const afterPr = await detectApostate(pluginRoot);
        if (afterPr.ready) {
            return {
                ...afterPr,
                fallbackUsed: 'patchright-chromium',
                apostateWarning: apostateErr?.message || '',
            };
        }
    } catch { /* try system chrome fallback next */ }

    // 3) Fallback #2: use system Google Chrome / Edge / Brave via Patchright if already installed on host
    const afterSys = await detectApostate(pluginRoot);
    if (afterSys.ready) {
        return {
            ...afterSys,
            fallbackUsed: afterSys.binarySource || 'system-chrome-fallback',
            apostateWarning: apostateErr?.message || '',
        };
    }

    const finalErr = new Error(
        `Apostate browser download failed (${apostateErr?.message || 'HTTP 404 / download error'}) and Patchright fallback could not find a browser.`
    );
    finalErr.manualGuide = getBrowserManualGuide(pluginRoot);
    throw finalErr;
}

export function buildApostateLaunchOptions({ headless = true, fingerprint = DEFAULT_FINGERPRINT_SEED, disableWebSecurity = true } = {}) {
    const args = [
        '--no-first-run',
        '--no-default-browser-check',
    ];
    if (disableWebSecurity) {
        args.unshift(
            '--disable-web-security',
            '--allow-running-insecure-content',
            '--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults'
        );
    }
    return {
        headless: Boolean(headless),
        fingerprint,
        fingerprintPlatform: getDefaultFingerprintPlatform(),
        geoip: false,
        args,
    };
}

/* ── Local-Only Capture HTTP Server (No Cloudflared Needed) ─────────── */

function constTimeEq(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ba.length === 0 || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function localCorsHeaders(req, extra = {}) {
    const origin = req.headers.origin || '*';
    const reqHdrs = req.headers['access-control-request-headers'];
    const allowHdrs = reqHdrs
        ? `${reqHdrs}, Authorization, Content-Type`
        : 'Authorization, Content-Type, Accept, Origin, X-Requested-With, X-Api-Key, HTTP-Referer, X-Title';
    return {
        'Access-Control-Allow-Origin': origin,
        'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': allowHdrs,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '86400',
        ...extra,
    };
}

function sendOpenAiReply(req, res, stream, model, text) {
    const id = 'chatcmpl-' + crypto.randomBytes(6).toString('hex');
    const created = Math.floor(Date.now() / 1000);
    if (stream) {
        const c1 = { id, object: 'chat.completion.chunk', created, model: model || MODEL_ID, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] };
        const c2 = { id, object: 'chat.completion.chunk', created, model: model || MODEL_ID, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
        res.writeHead(200, localCorsHeaders(req, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
        }));
        res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
        return;
    }
    res.writeHead(200, localCorsHeaders(req, { 'Content-Type': 'application/json; charset=utf-8' }));
    res.end(JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model: model || MODEL_ID,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 20, total_tokens: 21 },
    }));
}

export async function startLocalCaptureServer({ charName = '', meta = null, platform = 'janitor' } = {}) {
    const apiKey = 'jcap_' + crypto.randomBytes(18).toString('base64url');
    const platformLabel = platform === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
    let captured = null;
    let resolveCapture = null;
    const capturePromise = new Promise(resolve => { resolveCapture = resolve; });

    const server = http.createServer((req, res) => {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, localCorsHeaders(req));
            res.end();
            return;
        }
        const pathname = (req.url || '/').split('?')[0];
        if (req.method === 'GET' && /\/models\/?$/i.test(pathname)) {
            res.writeHead(200, localCorsHeaders(req, { 'Content-Type': 'application/json' }));
            res.end(JSON.stringify({
                object: 'list',
                data: [{ id: MODEL_ID, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'ezimport' }],
            }));
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405, localCorsHeaders(req, { 'Content-Type': 'application/json' }));
            res.end(JSON.stringify({ error: { message: 'Method not allowed' } }));
            return;
        }

        const authHdr = String(req.headers.authorization || '').trim();
        const providedKey = authHdr.toLowerCase().startsWith('bearer ')
            ? authHdr.slice(7).trim()
            : String(req.headers['x-api-key'] || authHdr).trim();

        if (!constTimeEq(providedKey, apiKey)) {
            res.writeHead(401, localCorsHeaders(req, { 'Content-Type': 'application/json' }));
            res.end(JSON.stringify({ error: { message: 'Invalid capture key' } }));
            return;
        }

        let rawBody = '';
        req.on('data', chunk => {
            rawBody += chunk.toString('utf8');
            if (rawBody.length > 3_000_000) req.destroy();
        });
        req.on('end', () => {
            let payload;
            try {
                payload = JSON.parse(rawBody);
            } catch {
                res.writeHead(400, localCorsHeaders(req, { 'Content-Type': 'application/json' }));
                res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
                return;
            }
            const parsed = platform === 'saucepan'
                ? parseSaucepanCapturePayload(payload, charName, meta)
                : parseJanitorCapturePayload(payload, charName, meta);
            if (parsed.isPing) {
                sendOpenAiReply(req, res, Boolean(payload?.stream), payload?.model, 'ezimport local proxy OK!');
                return;
            }
            if (!captured) {
                captured = parsed;
                resolveCapture?.(parsed);
            }
            sendOpenAiReply(req, res, Boolean(payload?.stream), payload?.model, `✅ Captured "${parsed.charName}" into SillyTavern (ezimport).`);
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    return {
        port,
        apiKey,
        modelName: MODEL_ID,
        proxyUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
        getCaptured: () => captured,
        waitForCapture: (timeoutMs = 35_000) => {
            if (captured) return Promise.resolve(captured);
            return Promise.race([
                capturePromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${platformLabel} to send the prompt to capture proxy (${Math.round(timeoutMs / 1000)}s).`)), timeoutMs)),
            ]);
        },
        close: () => new Promise(resolve => {
            try { server.close(() => resolve()); } catch { resolve(); }
        }),
    };
}

function killOrphanProfileProcesses(profileDir) {
    if (!profileDir || process.platform !== 'win32') return;
    try {
        const needle = profileDir.replace(/'/g, "''");
        execFileSync('powershell.exe', [
            '-NoProfile', '-Command',
            `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${needle}', [StringComparison]::OrdinalIgnoreCase) -ge 0 -and ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'apostate.exe' -or $_.Name -eq 'msedge.exe') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ], { stdio: 'ignore', timeout: 5000 });
    } catch { /* ignore */ }
}

/* ── Apostate Persistent Context Driver ─────────────────────────────── */

function createApostateDriver({ profileDir }) {
    return {
        async launch({ headless, platform = 'janitor', disableWebSecurity = undefined }) {
            killOrphanProfileProcesses(profileDir);
            fs.mkdirSync(profileDir, { recursive: true });
            let apostate;
            try {
                apostate = await import('@heretic-tech/apostate');
            } catch {
                throw new Error('Apostate is not installed yet. Click "Setup Browser (Apostate)" first.');
            }

            // Auto-repair missing Chromium versioned SxS manifest on Windows releases of Apostate
            try {
                const discovered = await apostate.discoverBinary();
                if (discovered?.executable) {
                    ensureApostateWindowsManifest(discovered.executable, discovered.chromium_version || apostate.CHROMIUM_VERSION);
                }
            } catch { /* ignore */ }

            // Direct JanitorAI /generateAlpha & Saucepan both work with standard web security (no --disable-web-security needed).
            // Only disable web security / CSP when explicitly requested for legacy localhost proxy fallback.
            const needCspBypass = typeof disableWebSecurity === 'boolean' ? disableWebSecurity : (platform !== 'saucepan');
            const opts = buildApostateLaunchOptions({ headless, disableWebSecurity: needCspBypass });
            let context;
            try {
                context = await apostate.launchPersistentContext(profileDir, opts);
            } catch (apLaunchErr) {
                // Automatic fallback to Patchright Chromium or system Chrome/Edge if Apostate binary is missing/unsupported
                try {
                    const pr = await import('patchright');
                    const prExe = typeof pr?.chromium?.executablePath === 'function' ? pr.chromium.executablePath() : '';
                    const exePath = (prExe && fs.existsSync(prExe)) ? prExe : findSystemChromeFallback();
                    if (!exePath) throw apLaunchErr;
                    context = await pr.chromium.launchPersistentContext(profileDir, {
                        headless: Boolean(headless),
                        executablePath: exePath,
                        viewport: { width: 1366, height: 860 },
                        args: opts.args,
                    });
                } catch {
                    throw apLaunchErr;
                }
            }
            let closed = false;
            context.on('close', () => { closed = true; });
            let page = context.pages()[0] || await context.newPage();
            page.setDefaultTimeout(20_000);

            async function attachCspBypass(targetPage) {
                if (!needCspBypass) return;
                try {
                    const cdp = await context.newCDPSession(targetPage);
                    await cdp.send('Page.setBypassCSP', { enabled: true });
                } catch { /* fallback to launch flags */ }
            }
            if (needCspBypass) {
                await attachCspBypass(page);
                context.on('page', (p) => { void attachCspBypass(p); });
            }

            function getActivePage(preferredHost = '') {
                const openPages = context.pages().filter(p => !p.isClosed());
                if (openPages.length === 0) return null;
                if (preferredHost) {
                    const matched = openPages.find(p => (p.url() || '').toLowerCase().includes(preferredHost.toLowerCase()));
                    if (matched) {
                        page = matched;
                        return page;
                    }
                }
                const knownPage = openPages.find(p => /(?:janitorai\.com|saucepan\.ai)/i.test(p.url() || ''));
                page = knownPage || openPages[openPages.length - 1];
                return page;
            }

            async function evalLoginOnce() {
                const cur = getActivePage();
                if (closed || !cur) return { decided: true, loggedIn: false, challenge: false, account: null };
                try {
                    return await cur.evaluate(async () => {
                        const title = document.title || '';
                        const host = location.hostname || '';
                        const pathName = location.pathname || '';
                        // Still on Google/Discord/Apple OAuth login page -> keep waiting!
                        if (host && !/janitorai\.com$/i.test(host)) {
                            return { decided: false, loggedIn: false, challenge: false, account: null };
                        }
                        const bodyText = (document.body?.innerText || '').slice(0, 600);
                        const isChallenge = /just a moment|attention required|checking your browser/i.test(title)
                            || /verify you are human|checking if the site connection is secure/i.test(bodyText);
                        if (isChallenge) return { decided: true, loggedIn: false, challenge: true, account: null };

                        const onLoginPage = /^\/login/i.test(pathName);
                        const avatarInitEl = document.querySelector('button.profile-top-bar-app-menu .chakra-avatar__initials[aria-label], .chakra-avatar__initials[role="img"][aria-label]');
                        const avatarImgEl = document.querySelector('button.profile-top-bar-app-menu img');
                        const hasUserDom = !onLoginPage && Boolean(
                            document.querySelector('a.pp-top-bar-create-char[href="/create_character"]')
                            || document.querySelector('button.profile-top-bar-app-menu')
                            || document.querySelector('button[aria-label="Notifications"]')
                            || document.querySelector('div[data-chat-composer="true"]')
                        );

                        // Extract JWT access_token in-memory if stored in localStorage (Supabase/JanitorAI)
                        let bearer = '';
                        try {
                            for (let i = 0; i < localStorage.length; i++) {
                                const k = localStorage.key(i) || '';
                                if (!/auth|token|session|sb-/i.test(k)) continue;
                                const raw = localStorage.getItem(k) || '';
                                if (raw.includes('access_token')) {
                                    const parsed = JSON.parse(raw);
                                    const tok = parsed?.access_token || parsed?.currentSession?.access_token || parsed?.session?.access_token || '';
                                    if (typeof tok === 'string' && tok.length > 20) {
                                        bearer = tok;
                                        break;
                                    }
                                }
                            }
                        } catch { /* ignore */ }

                        let apiOk = false;
                        let apiType = '';
                        let proxyCount = 0;
                        let profileInfo = null;
                        const apiHeaders = bearer ? { Authorization: `Bearer ${bearer}` } : {};
                        try {
                            const r = await fetch('/hampter/api-settings', { credentials: 'include', headers: apiHeaders });
                            if (r.status === 200) {
                                apiOk = true;
                                const j = await r.json().catch(() => null);
                                if (j && typeof j === 'object') {
                                    apiType = String(j.api || j.provider || j.current_api || '');
                                    if (Array.isArray(j.proxy_configurations)) proxyCount = j.proxy_configurations.length;
                                    else if (Array.isArray(j.proxies)) proxyCount = j.proxies.length;
                                }
                            }
                        } catch { /* ignore */ }

                        if (hasUserDom || apiOk) {
                            try {
                                const pr = await fetch('/hampter/profiles/mine', { credentials: 'include', headers: apiHeaders });
                                if (pr.ok) {
                                    const pj = await pr.json().catch(() => null);
                                    if (pj && typeof pj === 'object') {
                                        profileInfo = pj.profile || pj.data || pj;
                                    }
                                }
                            } catch { /* ignore */ }

                            const domName = (avatarInitEl?.getAttribute('aria-label') || avatarImgEl?.getAttribute('alt') || '').trim();
                            const username = String(profileInfo?.user_name || profileInfo?.username || domName || '').trim();
                            const displayName = String(profileInfo?.name || profileInfo?.display_name || username || domName || 'JanitorAI User').trim();
                            const initials = (avatarInitEl?.innerText || displayName.slice(0, 1) || 'J').trim().toUpperCase();
                            const avatarUrl = String(
                                avatarImgEl?.src
                                || (profileInfo?.avatar ? (String(profileInfo.avatar).startsWith('http') ? profileInfo.avatar : 'https://ella.janitorai.com/avatars/' + profileInfo.avatar) : '')
                            ).trim();

                            return {
                                decided: true,
                                loggedIn: true,
                                apiOk,
                                challenge: false,
                                account: {
                                    username: username || displayName,
                                    displayName,
                                    initials,
                                    avatarUrl,
                                    apiType,
                                    proxyCount,
                                },
                            };
                        }

                        const hasLoginBtn = Array.from(document.querySelectorAll('a, button')).some(el => /^login$/i.test((el.innerText || '').trim()));
                        return {
                            decided: Boolean(onLoginPage || hasLoginBtn),
                            loggedIn: false,
                            apiOk,
                            challenge: false,
                            account: null,
                        };
                    });
                } catch {
                    return { decided: false, loggedIn: false, challenge: false, account: null };
                }
            }

            async function openProxySettingsPanel() {
                const alreadyOpen = await page.locator('.custom-select__control').first().isVisible().catch(() => false);
                if (alreadyOpen) return;

                const header = page.locator('div[data-chat-header="true"]');
                const apiBtn = header.locator('button').filter({ hasText: /using proxy|using janitor|using openai|using claude|api settings/i }).first();
                await apiBtn.waitFor({ state: 'visible', timeout: 15_000 });
                await apiBtn.click();
                await page.locator('.custom-select__control').first().waitFor({ state: 'visible', timeout: 15_000 });
                await sleep(350);
            }

            return {
                isClosed() {
                    try {
                        return closed || context.pages().filter(p => !p.isClosed()).length === 0;
                    } catch {
                        return true;
                    }
                },

                async navigate(url, { waitMs = 1200 } = {}) {
                    const cur = getActivePage() || await context.newPage();
                    await cur.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
                    if (waitMs > 0) await sleep(waitMs);
                },

                async reload() {
                    const cur = getActivePage();
                    if (!cur) throw new Error('Browser window was closed.');
                    await cur.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
                    await cur.locator('textarea[placeholder*="Enter to send"]').first().waitFor({ state: 'visible', timeout: 25_000 });
                    // Wait until chat header API indicator finishes loading ("using proxy") so proxy config is hydrated before sending
                    await cur.locator('div[data-chat-header="true"] button').filter({ hasText: /using proxy/i }).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
                    await sleep(1800);
                },

                async checkLogin({ waitForHydrationMs = 8000 } = {}) {
                    const deadline = Date.now() + Math.max(0, waitForHydrationMs);
                    let last = await evalLoginOnce();
                    while (!last?.decided && Date.now() < deadline) {
                        await sleep(450);
                        last = await evalLoginOnce();
                    }
                    return last || { loggedIn: false, challenge: false, account: null };
                },

                async readCharPage() {
                    const cur = getActivePage();
                    if (!cur) throw new Error('Browser window was closed.');

                    const deadline = Date.now() + 20_000;
                    while (Date.now() < deadline) {
                        const probe = await cur.evaluate(() => {
                            const title = document.title || '';
                            const bodyText = (document.body?.innerText || '').slice(0, 1500);
                            if (/404|not found/i.test(title) || /can not find this character|deleted or set to private|page not found/i.test(bodyText)) {
                                return { state: 'not_found' };
                            }
                            if (/^\/login/i.test(location.pathname || '')) {
                                return { state: 'login_required' };
                            }
                            const hasChatBtn = Array.from(document.querySelectorAll('button')).some(b =>
                                /^(?:start a new chat|chat with |continue latest chat)/i.test((b.innerText || '').trim())
                            );
                            if (!hasChatBtn) return { state: 'loading' };
                            const nameEl = document.querySelector('h2.chakra-heading') || document.querySelector('h1, h2');
                            const avEl = document.querySelector('.character-card-flex-avatar img.avatar-image') || document.querySelector('img[src*="bot-avatars"]');
                            const creatorEl = document.querySelector('.character-card-creator-box a[href*="/profiles/"]');
                            const fullText = document.body?.innerText || '';
                            const proxyDisallowed = /proxy not allowed|proxies? (?:are |is )?not allowed/i.test(fullText);
                            return {
                                state: 'ready',
                                name: (nameEl?.innerText || '').trim(),
                                avatarUrl: avEl?.src || '',
                                creator: (creatorEl?.innerText || '').trim(),
                                proxyAllowed: !proxyDisallowed,
                            };
                        }).catch(() => ({ state: 'loading' }));

                        if (probe.state === 'not_found') {
                            throw new Error('Character not found on JanitorAI (404) — it may have been deleted or set to private by the creator.');
                        }
                        if (probe.state === 'login_required') {
                            throw new Error('JanitorAI redirected to login for this character (may require Limitless/18+ account access).');
                        }
                        if (probe.state === 'ready') {
                            return {
                                name: probe.name,
                                avatarUrl: probe.avatarUrl,
                                creator: probe.creator,
                                proxyAllowed: probe.proxyAllowed,
                            };
                        }
                        await sleep(400);
                    }
                    throw new Error('Timed out loading the character page on JanitorAI (Chat button did not appear within 20s).');
                },

                async startNewChat() {
                    const cur = getActivePage();
                    if (!cur) throw new Error('Browser window was closed.');

                    const clickChatButton = async () => {
                        const startNewBtn = cur.locator('button').filter({ hasText: /^start a new chat$/i }).first();
                        const chatWithBtn = cur.locator('button').filter({ hasText: /^chat with /i }).first();
                        const continueBtn = cur.locator('button').filter({ hasText: /^continue latest chat$/i }).first();

                        if (await startNewBtn.isVisible().catch(() => false)) {
                            await startNewBtn.scrollIntoViewIfNeeded().catch(() => {});
                            await startNewBtn.click();
                            return true;
                        }
                        if (await chatWithBtn.isVisible().catch(() => false)) {
                            await chatWithBtn.scrollIntoViewIfNeeded().catch(() => {});
                            await chatWithBtn.click();
                            return true;
                        }
                        if (await continueBtn.isVisible().catch(() => false)) {
                            await continueBtn.scrollIntoViewIfNeeded().catch(() => {});
                            await continueBtn.click();
                            return true;
                        }
                        return false;
                    };

                    if (!(await clickChatButton())) {
                        throw new Error('Could not find "Start a new chat" or "Chat with ..." button on character page.');
                    }

                    // JanitorAI is a React SPA (history.pushState) — do NOT use waitForURL({ waitUntil: 'load' })!
                    const deadline = Date.now() + 25_000;
                    let retriedClick = false;
                    const startTs = Date.now();
                    while (Date.now() < deadline) {
                        const onChatUrl = /\/chats\//.test(cur.url() || '');
                        const hasTextarea = await cur.locator('textarea[placeholder*="Enter to send"]').first().isVisible().catch(() => false);
                        if (onChatUrl && hasTextarea) {
                            await sleep(900);
                            return cur.url();
                        }
                        // If still on /characters/ after 4s (e.g. first click hit during React hydration), retry click once
                        if (!onChatUrl && !retriedClick && Date.now() - startTs > 4000) {
                            retriedClick = true;
                            await clickChatButton().catch(() => {});
                        }
                        await sleep(350);
                    }
                    throw new Error('Timed out opening the new chat page on JanitorAI (25s).');
                },

                async configureTempProxy({ proxyName, proxyUrl, apiKey, modelName }) {
                    await openProxySettingsPanel();

                    const previousProvider = (await page.locator('.custom-select__single-value').first().innerText().catch(() => '')).trim();
                    if (previousProvider !== 'Proxy') {
                        await page.locator('.custom-select__control').first().click();
                        const proxyOpt = page.locator('.custom-select__option[role="option"]').filter({ hasText: /^Proxy$/ }).first();
                        await proxyOpt.waitFor({ state: 'visible', timeout: 8_000 });
                        await proxyOpt.click();
                        await sleep(500);
                    }

                    const previousProxyName = await page.evaluate(() => {
                        const active = document.querySelector('div[role="radiogroup"][aria-label="Proxy configurations"] button[role="radio"][aria-checked="true"]');
                        if (!active) return '';
                        const firstSpan = active.querySelector('span');
                        return (firstSpan?.innerText || active.innerText || '').trim().split('\n')[0].trim();
                    });

                    const existingEdit = page.locator(`button[aria-label="Edit ${proxyName}"]`).first();
                    if (await existingEdit.isVisible().catch(() => false)) {
                        await existingEdit.click();
                    } else {
                        const newBtn = page.locator('button').filter({ hasText: /^\+?\s*new$/i }).first();
                        await newBtn.waitFor({ state: 'visible', timeout: 10_000 });
                        await newBtn.click();
                    }

                    await page.locator('#proxy-url').waitFor({ state: 'visible', timeout: 10_000 });
                    await page.locator('#proxy-name').fill(proxyName);
                    await page.locator('#proxy-url').fill(proxyUrl);
                    await page.locator('#proxy-key').fill(apiKey);
                    await page.locator('#proxy-model').fill(modelName);
                    await sleep(250);

                    const formSubmit = await page.evaluate(() => {
                        const form = document.getElementById('proxy-url')?.closest('div[class*="editForm"], div[class*="EditCard"], form') || document;
                        const btn = Array.from(form.querySelectorAll('button')).find(b => /^(add|save)$/i.test((b.innerText || '').trim()) && !b.disabled);
                        if (!btn) return false;
                        btn.click();
                        return true;
                    });
                    if (!formSubmit) throw new Error('Could not click Add/Save inside Proxy configuration form.');
                    await page.locator('#proxy-url').waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => {});
                    await sleep(600);

                    const tempRadio = page.locator('div[role="radiogroup"][aria-label="Proxy configurations"] button[role="radio"]').filter({ hasText: proxyName }).first();
                    await tempRadio.waitFor({ state: 'visible', timeout: 10_000 });
                    const checked = await tempRadio.getAttribute('aria-checked');
                    if (checked !== 'true') {
                        await tempRadio.click();
                        await sleep(400);
                    }

                    // Click main Save button if enabled and wait until it finishes saving
                    const clickedSave = await page.evaluate(() => {
                        const btns = Array.from(document.querySelectorAll('button')).filter(b => /^save$/i.test((b.innerText || '').trim()) && !b.disabled);
                        const mainSave = btns[btns.length - 1];
                        if (!mainSave) return false;
                        mainSave.click();
                        return true;
                    });
                    await sleep(clickedSave ? 2000 : 800);

                    return { previousProvider, previousProxyName };
                },

                async sendChatMessage(text) {
                    const cur = getActivePage();
                    if (!cur) throw new Error('Browser window was closed.');
                    const ta = cur.locator('textarea[placeholder*="Enter to send"]').first();
                    await ta.waitFor({ state: 'visible', timeout: 15_000 });
                    await ta.click();
                    await ta.fill(text);
                    await sleep(350);
                    const sendBtn = cur.locator('button[aria-label="Send"]').first();
                    await sendBtn.waitFor({ state: 'visible', timeout: 10_000 });
                    if (await sendBtn.isDisabled().catch(() => false)) {
                        await ta.press('Space');
                        await sleep(200);
                    }
                    await sendBtn.click();
                },

                async retrySendIfNeeded(text) {
                    const cur = getActivePage();
                    if (!cur) return;
                    const ta = cur.locator('textarea[placeholder*="Enter to send"]').first();
                    const curVal = await ta.inputValue().catch(() => '');
                    if (!curVal.trim()) {
                        await ta.fill(text).catch(() => {});
                        await sleep(250);
                    }
                    const sendBtn = cur.locator('button[aria-label="Send"]').first();
                    if (await sendBtn.isVisible().catch(() => false) && !(await sendBtn.isDisabled().catch(() => true))) {
                        await sendBtn.click().catch(() => {});
                    } else {
                        await ta.press('Enter').catch(() => {});
                    }
                },

                async deleteTempProxy({ proxyName, previousProvider, previousProxyName }) {
                    await openProxySettingsPanel();

                    const editBtn = page.locator(`button[aria-label="Edit ${proxyName}"]`).first();
                    if (await editBtn.isVisible().catch(() => false)) {
                        await editBtn.click();
                        await page.locator('#proxy-url').waitFor({ state: 'visible', timeout: 8_000 });
                        await sleep(250);
                        await page.evaluate(() => {
                            const form = document.getElementById('proxy-url')?.closest('div[class*="editForm"], div[class*="EditCard"], form') || document;
                            const delBtn = Array.from(form.querySelectorAll('button')).find(b => /^delete$/i.test((b.innerText || '').trim()));
                            if (delBtn) delBtn.click();
                        });
                        await sleep(500);
                        await page.evaluate(() => {
                            const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], .chakra-modal__content');
                            for (const dlg of dialogs) {
                                const cBtn = Array.from(dlg.querySelectorAll('button')).find(b => /^(delete|confirm|yes|ok)$/i.test((b.innerText || '').trim()));
                                if (cBtn) { cBtn.click(); return true; }
                            }
                            return false;
                        });
                        await sleep(600);
                    }

                    if (previousProxyName && previousProxyName !== proxyName) {
                        const prevRadio = page.locator('div[role="radiogroup"][aria-label="Proxy configurations"] button[role="radio"]').filter({ hasText: previousProxyName }).first();
                        if (await prevRadio.isVisible().catch(() => false)) await prevRadio.click();
                        await sleep(300);
                    } else if (previousProvider && previousProvider !== 'Proxy') {
                        await page.locator('.custom-select__control').first().click().catch(() => {});
                        await sleep(350);
                        const prevOpt = page.locator('.custom-select__option[role="option"]').filter({ hasText: new RegExp(`^${previousProvider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).first();
                        if (await prevOpt.isVisible().catch(() => false)) await prevOpt.click();
                        await sleep(350);
                    }

                    await page.evaluate(() => {
                        const btns = Array.from(document.querySelectorAll('button')).filter(b => /^save$/i.test((b.innerText || '').trim()) && !b.disabled);
                        const mainSave = btns[btns.length - 1];
                        if (mainSave) mainSave.click();
                    });
                    await sleep(1200);
                },

                /* ── Saucepan.ai Apostate Automation ──────────────────────── */

                async checkSaucepanLogin({ waitForHydrationMs = 8000 } = {}) {
                    const evalSaucepanOnce = async () => {
                        const cur = getActivePage('saucepan.ai');
                        if (closed || !cur) return { decided: true, loggedIn: false, challenge: false, account: null };
                        try {
                            return await cur.evaluate(() => {
                                const title = document.title || '';
                                const host = location.hostname || '';
                                const pathName = location.pathname || '';
                                // Still on external OAuth provider page -> keep waiting
                                if (host && !/saucepan\.ai$/i.test(host)) {
                                    return { decided: false, loggedIn: false, challenge: false, account: null };
                                }
                                const bodyText = (document.body?.innerText || '').slice(0, 700);
                                const isChallenge = /just a moment|attention required|checking your browser/i.test(title)
                                    || /verify you are human|checking if the site connection is secure/i.test(bodyText);
                                if (isChallenge) return { decided: true, loggedIn: false, challenge: true, account: null };

                                const onAuthPage = /^\/(?:login|signin|sign-in|auth|signup|register)/i.test(pathName);
                                const userMenuBtn = document.querySelector('button[aria-label="Open user menu"]');
                                const notifBtn = document.querySelector('button[data-testid="notifications-bell"][aria-label*="Notifications"]');
                                const chatsLink = document.querySelector('a[href="/chats"]');
                                const composer = document.querySelector('textarea[placeholder="Write something."]');
                                const hasUserDom = !onAuthPage && Boolean(userMenuBtn || notifBtn || chatsLink || composer);

                                if (hasUserDom) {
                                    // Try to extract name from greeting h2 ("Good morning, <name>...") or avatar
                                    let displayName = '';
                                    const h2s = Array.from(document.querySelectorAll('h1, h2'));
                                    for (const h of h2s) {
                                        const gm = (h.innerText || '').trim().match(/^Good\s+(?:morning|afternoon|evening|night),\s+([^.!?\n]{1,40})/i);
                                        if (gm) {
                                            displayName = gm[1].trim();
                                            break;
                                        }
                                    }
                                    const avImg = userMenuBtn?.querySelector('img');
                                    const avatarUrl = avImg?.src || '';
                                    const initials = ((userMenuBtn?.innerText || displayName || 'S').trim().slice(0, 1) || 'S').toUpperCase();
                                    let authToken = '';
                                    try {
                                        authToken = String(localStorage.getItem('hallucination/auth_token') || '').trim();
                                    } catch { /* ignore */ }
                                    return {
                                        decided: true,
                                        loggedIn: true,
                                        challenge: false,
                                        needsMenuHandle: true,
                                        _token: authToken,
                                        account: {
                                            username: displayName || 'Saucepan User',
                                            displayName: displayName || 'Saucepan User',
                                            initials,
                                            avatarUrl,
                                        },
                                    };
                                }

                                const hasLoginBtn = Array.from(document.querySelectorAll('a, button')).some(el =>
                                    /^(?:log\s*in|sign\s*in)$/i.test((el.innerText || '').trim())
                                );
                                return {
                                    decided: Boolean(onAuthPage || hasLoginBtn),
                                    loggedIn: false,
                                    challenge: false,
                                    account: null,
                                };
                            });
                        } catch {
                            return { decided: false, loggedIn: false, challenge: false, account: null };
                        }
                    };

                    const deadline = Date.now() + Math.max(0, waitForHydrationMs);
                    let last = await evalSaucepanOnce();
                    while (!last?.decided && Date.now() < deadline) {
                        await sleep(250);
                        last = await evalSaucepanOnce();
                    }
                    return last || { loggedIn: false, challenge: false, account: null };
                },

                async readSaucepanCompanionPage({ includeScenarios = true } = {}) {
                    const cur = getActivePage('saucepan.ai');
                    if (!cur) throw new Error('Browser window was closed.');

                    const deadline = Date.now() + 20_000;
                    while (Date.now() < deadline) {
                        const probe = await cur.evaluate(() => {
                            const title = document.title || '';
                            const bodyText = (document.body?.innerText || '').slice(0, 1500);
                            if (/404|not found/i.test(title) || /companion not found|page not found|does not exist/i.test(bodyText)) {
                                return { state: 'not_found' };
                            }
                            if (/^\/(?:login|signin|sign-in|auth)/i.test(location.pathname || '')) {
                                return { state: 'login_required' };
                            }
                            const main = document.querySelector('main');
                            const h1 = main?.querySelector('h1') || document.querySelector('h1');
                            const hasNewChatBtn = Array.from(document.querySelectorAll('button')).some(b =>
                                /^(?:new chat|your chats)/i.test((b.innerText || '').trim())
                            );
                            if (!h1 || !hasNewChatBtn) return { state: 'loading' };

                            const name = (h1.innerText || '').trim();
                            const avEl = main?.querySelector('img[alt="Portrait 1"]')
                                || main?.querySelector('img[src^="https://saucepan.ai/cdn/"]')
                                || document.querySelector('img[src*="saucepan.ai/cdn/"]');
                            const avatarUrl = avEl?.src || '';

                            // Creator handle (@username)
                            let creator = '';
                            const creatorLink = main?.querySelector('a[href^="/u/"], a[href^="/user/"], a[href^="/profile/"]');
                            if (creatorLink && (creatorLink.innerText || '').trim()) {
                                creator = (creatorLink.innerText || '').trim();
                            } else {
                                const spans = Array.from((main || document).querySelectorAll('span, a'));
                                for (const s of spans) {
                                    const t = (s.textContent || '').trim();
                                    if (/^@[A-Za-z0-9_.-]{2,40}$/.test(t)) {
                                        creator = t;
                                        break;
                                    }
                                }
                            }

                            const tags = Array.from((main || document).querySelectorAll('a[href^="/search/tag/"]'))
                                .map(a => (a.innerText || '').trim())
                                .filter(Boolean);

                            // Scrape full public companion description / bio / creator notes from <main>
                            const IGNORE_LINES = new Set([
                                name,
                                creator,
                                'New chat',
                                'Share',
                                'Report',
                                'View First Message',
                                'Details',
                                'Custom providers',
                                'Follow',
                                'Following',
                                'Favorite',
                                'Favorited',
                                ...tags,
                            ]);
                            const descParts = [];
                            if (main) {
                                const clone = main.cloneNode(true);
                                clone.querySelectorAll('button, nav, svg, img, script, style, select, input, a[href^="/search/tag/"]').forEach(el => el.remove());
                                clone.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
                                clone.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, section, article, blockquote, hr').forEach(el => {
                                    el.prepend('\n');
                                    el.append('\n');
                                });
                                const rawLines = (clone.textContent || '')
                                    .split(/\r?\n/)
                                    .map(l => l.trim())
                                    .filter(Boolean);
                                for (const line of rawLines) {
                                    if (IGNORE_LINES.has(line)) continue;
                                    if (/^\d+\/\d+$/.test(line)) continue;
                                    if (/^View \d+ scenarios?$/i.test(line)) continue;
                                    if (/^Your Chats\s*\d*$/i.test(line)) continue;
                                    if (/^Posted:\s*/i.test(line) && line.length < 40) continue;
                                    if (/^Preset:?$/i.test(line) || /^None$/i.test(line)) continue;
                                    if (/^\d+(?:\.\d+)?[kKmM]?\s*(?:chats?|messages?|likes?|favorites?|views?)?$/i.test(line)) continue;
                                    if (/^(?:Updated|Created)\s+/i.test(line) && line.length < 40) continue;
                                    if (!descParts.includes(line)) descParts.push(line);
                                }
                            }

                            return {
                                state: 'ready',
                                name,
                                avatarUrl,
                                creator,
                                tags: Array.from(new Set(tags)),
                                descriptionPlain: descParts.join('\n').slice(0, 6000),
                            };
                        }).catch(() => ({ state: 'loading' }));

                        if (probe.state === 'not_found') {
                            throw new Error('Companion not found on Saucepan.ai (404) — it may be private or deleted.');
                        }
                        if (probe.state === 'login_required') {
                            throw new Error('Saucepan.ai redirected to login for this companion.');
                        }
                        if (probe.state === 'ready') {
                            let startingMessages = [];
                            if (includeScenarios) {
                                try {
                                    const scenBtn = cur.locator('button[data-sauce-button]:has(svg[data-saucepan-icon="scenario"]), button[data-sauce-button]:has(svg[data-saucepan-icon="chat"])').first();
                                    if (await scenBtn.isVisible().catch(() => false)) {
                                        await scenBtn.click();
                                        const dlg = cur.locator('[role="dialog"]').first();
                                        if (await dlg.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true).catch(() => false)) {
                                            await sleep(120);
                                            for (let step = 0; step < 6; step++) {
                                                const msgText = await dlg.evaluate((el) => {
                                                    const clone = el.cloneNode(true);
                                                    clone.querySelectorAll('button, select, header, svg').forEach(n => n.remove());
                                                    clone.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
                                                    clone.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, blockquote, hr').forEach(n => {
                                                        n.prepend('\n');
                                                        n.append('\n');
                                                    });
                                                    const lines = (clone.textContent || '').split(/\r?\n/).map(l => l.trim());
                                                    const filtered = lines.filter(l =>
                                                        l && !/^Choose your starting scenario$/i.test(l)
                                                        && !/^This message can be edited in the chat$/i.test(l)
                                                        && !/^Scenario \d+ of \d+$/i.test(l)
                                                        && !/^Preset:?$/i.test(l)
                                                        && !/^None$/i.test(l)
                                                    );
                                                    return filtered.join('\n\n').trim();
                                                }).catch(() => '');
                                                if (msgText && !startingMessages.includes(msgText)) {
                                                    startingMessages.push(msgText);
                                                }
                                                const nextBtn = dlg.locator('button').filter({ hasText: /^Next$/i }).first();
                                                if (!(await nextBtn.isVisible().catch(() => false)) || await nextBtn.isDisabled().catch(() => true)) {
                                                    break;
                                                }
                                                await nextBtn.click();
                                                await sleep(100);
                                            }
                                            await cur.keyboard.press('Escape').catch(() => {});
                                        }
                                    }
                                } catch { /* ignore */ }
                            }

                            let authToken = '';
                            try {
                                authToken = await cur.evaluate(() => String(localStorage.getItem('hallucination/auth_token') || '').trim()).catch(() => '');
                            } catch { /* ignore */ }

                            return {
                                name: probe.name,
                                avatarUrl: probe.avatarUrl,
                                creator: probe.creator,
                                tags: probe.tags,
                                descriptionPlain: probe.descriptionPlain,
                                startingMessages,
                                _token: authToken,
                            };
                        }
                        await sleep(150);
                    }
                    throw new Error('Timed out loading the companion page on Saucepan.ai (20s).');
                },

                async deleteSaucepanProvider(providerName) {
                    const cur = getActivePage('saucepan.ai') || await context.newPage();
                    if (!/saucepan\.ai\/settings\/providers/i.test(cur.url() || '')) {
                        await cur.goto('https://saucepan.ai/settings/providers', { waitUntil: 'domcontentloaded', timeout: 30_000 });
                    }
                    await cur.locator('button').filter({ hasText: /^Add Provider$/i }).first().waitFor({ state: 'visible', timeout: 12_000 }).catch(() => {});
                    await sleep(200);

                    // Find the card containing button[aria-label="Edit <providerName>"] and click its "More actions" button
                    const editBtn = cur.locator(`button[aria-label="Edit ${providerName}"]`).first();
                    if (!(await editBtn.isVisible().catch(() => false))) {
                        return false;
                    }

                    const openedMenu = await cur.evaluate((name) => {
                        const edit = document.querySelector(`button[aria-label="Edit ${name}"]`);
                        if (!edit) return false;
                        let node = edit.parentElement;
                        for (let i = 0; i < 6 && node; i++) {
                            const more = node.querySelector('button[aria-label="More actions"]');
                            if (more) {
                                more.click();
                                return true;
                            }
                            node = node.parentElement;
                        }
                        return false;
                    }, providerName);

                    if (!openedMenu) return false;
                    await sleep(180);

                    const delItem = cur.locator('button[role="menuitem"][data-dropdown-action="true"]').filter({ hasText: /^Delete$/i }).first();
                    await delItem.waitFor({ state: 'visible', timeout: 5_000 });
                    const onDlg = (d) => { void d.accept().catch(() => {}); };
                    cur.on('dialog', onDlg);
                    try {
                        await delItem.click();
                        await sleep(200);

                        // Confirm deletion if a React modal confirmation dialog appears
                        await cur.evaluate(() => {
                            const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
                            for (const dlg of dialogs) {
                                const btn = Array.from(dlg.querySelectorAll('button')).find(b =>
                                    /^(?:delete|confirm|yes|remove)$/i.test((b.innerText || '').trim()) && !b.disabled
                                );
                                if (btn) {
                                    btn.click();
                                    return true;
                                }
                            }
                            return false;
                        }).catch(() => {});

                        await editBtn.waitFor({ state: 'hidden', timeout: 6_000 }).catch(() => {});
                        await sleep(200);
                    } finally {
                        cur.off('dialog', onDlg);
                    }
                    return true;
                },

                async addSaucepanProvider({ providerName, proxyUrl, apiKey, modelName }) {
                    const cur = getActivePage('saucepan.ai') || await context.newPage();
                    if (!/saucepan\.ai\/settings\/providers/i.test(cur.url() || '')) {
                        await cur.goto('https://saucepan.ai/settings/providers', { waitUntil: 'domcontentloaded', timeout: 30_000 });
                    }
                    const addBtn = cur.locator('button').filter({ hasText: /^Add Provider$/i }).first();
                    await addBtn.waitFor({ state: 'visible', timeout: 15_000 });
                    await sleep(150);

                    // Clean up any leftover temporary provider from a previous aborted run
                    const existingEdit = cur.locator(`button[aria-label="Edit ${providerName}"]`).first();
                    if (await existingEdit.isVisible().catch(() => false)) {
                        await this.deleteSaucepanProvider(providerName).catch(() => {});
                    }

                    await addBtn.click();
                    const dialog = cur.locator('[role="dialog"]').first();
                    await dialog.waitFor({ state: 'visible', timeout: 10_000 });

                    const customOpt = dialog.locator('button').filter({ hasText: /Custom\s*\(OpenAI-compatible\)/i }).first();
                    await customOpt.waitFor({ state: 'visible', timeout: 10_000 });
                    await customOpt.click();

                    const keyInput = dialog.locator('input[name="provider-api-key"]').first();
                    await keyInput.waitFor({ state: 'visible', timeout: 10_000 });
                    await keyInput.fill(apiKey);

                    const urlInput = dialog.locator('input[type="url"]').first();
                    await urlInput.fill(proxyUrl);

                    // Check "Use URL verbatim" so Saucepan calls our exact /v1/chat/completions endpoint
                    const verbatimCb = dialog.locator('input[type="checkbox"]').first();
                    if (await verbatimCb.isVisible().catch(() => false)) {
                        if (!(await verbatimCb.isChecked().catch(() => false))) {
                            await verbatimCb.check().catch(async () => { await verbatimCb.click(); });
                        }
                    }

                    // IMPORTANT: Fill Configuration Name BEFORE Model ID because Saucepan dynamically changes
                    // Configuration Name's placeholder from "Your API Config (optional)" to s.model_id!
                    let nameInput = dialog.locator('input[placeholder*="Your API Config" i], input[placeholder*="optional" i]').first();
                    if (!(await nameInput.isVisible().catch(() => false))) {
                        nameInput = dialog.locator('input[type="text"]').nth(1);
                    }
                    if (await nameInput.isVisible().catch(() => false)) {
                        await nameInput.fill(providerName);
                    }

                    const modelInput = dialog.locator('input[placeholder="model-id"], input[name*="model" i]').first();
                    if (await modelInput.isVisible().catch(() => false)) {
                        await modelInput.fill(modelName);
                    }
                    await sleep(120);

                    // Accept Saucepan's native window.confirm("You haven't successfully tested this configuration... Save anyway?")
                    const onDlg = (d) => { void d.accept().catch(() => {}); };
                    cur.on('dialog', onDlg);
                    try {
                        const submitBtn = dialog.locator('button').filter({ hasText: /^Add Provider$/i }).last();
                        await submitBtn.waitFor({ state: 'visible', timeout: 8_000 });
                        await submitBtn.click();

                        const closedOk = await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true).catch(() => false);
                        if (!closedOk) {
                            const dlgErr = await dialog.evaluate(el => {
                                const alertEl = el.querySelector('[role="alert"]');
                                return (alertEl?.innerText || '').trim();
                            }).catch(() => '');
                            if (dlgErr) {
                                throw new Error(`Saucepan rejected provider config: ${dlgErr}`);
                            }
                        }
                    } finally {
                        cur.off('dialog', onDlg);
                    }

                    const savedEdit = cur.locator(`button[aria-label="Edit ${providerName}"]`).first();
                    const savedText = cur.locator('main, body').getByText(providerName, { exact: false }).first();
                    const saved = await Promise.race([
                        savedEdit.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false),
                        savedText.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false),
                    ]);
                    if (!saved) {
                        throw new Error(`Temporary provider "${providerName}" did not appear on Saucepan.ai after saving.`);
                    }
                    await sleep(150);
                },

                async startNewSaucepanChat({ fromExistingChat = false } = {}) {
                    const cur = getActivePage('saucepan.ai');
                    if (!cur) throw new Error('Browser window was closed.');

                    // If we are inside an existing /chat/<uuid>/chat page, open the Detail panel first to access "New chat"
                    if (fromExistingChat || /saucepan\.ai\/chat\//i.test(cur.url() || '')) {
                        const detailBtn = cur.locator('button[data-sauce-button][aria-label="Detail"], button[aria-label="Detail"]').first();
                        if (await detailBtn.isVisible().catch(() => false)) {
                            await detailBtn.click();
                            await sleep(600);
                        }
                    }

                    const beforeUrl = cur.url() || '';

                    // Wait for Saucepan React SPA to finish rendering the action buttons ("New chat" / "Your Chats")
                    const readyDeadline = Date.now() + 18_000;
                    while (Date.now() < readyDeadline) {
                        const hasNew = await cur.locator('button').filter({ hasText: /^New chat$/i }).first().isVisible().catch(() => false);
                        const hasHist = await cur.locator('button[data-sauce-button]:has(svg[data-saucepan-icon="history"])').first().isVisible().catch(() => false);
                        if (hasNew || hasHist) break;
                        await sleep(350);
                    }

                    const clickNewChat = async () => {
                        // Prefer exact "New chat" button (works identically for 0 prior chats AND >0 prior chats!)
                        const newChatBtn = cur.locator('button[data-sauce-button]').filter({ hasText: /^New chat$/i }).first();
                        if (await newChatBtn.isVisible().catch(() => false)) {
                            await newChatBtn.scrollIntoViewIfNeeded().catch(() => {});
                            await newChatBtn.click();
                            return true;
                        }
                        const anyNewChat = cur.locator('button').filter({ hasText: /^New chat$/i }).first();
                        if (await anyNewChat.isVisible().catch(() => false)) {
                            await anyNewChat.scrollIntoViewIfNeeded().catch(() => {});
                            await anyNewChat.click();
                            return true;
                        }
                        // Fallback: open "Your Chats" modal and click "Start New Chat"
                        const yourChatsBtn = cur.locator('button[data-sauce-button]:has(svg[data-saucepan-icon="history"])').first();
                        if (await yourChatsBtn.isVisible().catch(() => false)) {
                            await yourChatsBtn.click();
                            const startNewModalBtn = cur.locator('[role="dialog"] button').filter({ hasText: /^Start New Chat$/i }).first();
                            await startNewModalBtn.waitFor({ state: 'visible', timeout: 8_000 });
                            await startNewModalBtn.click();
                            return true;
                        }
                        return false;
                    };

                    if (!(await clickNewChat())) {
                        throw new Error('Could not find "New chat" button on Saucepan.ai companion page.');
                    }

                    // Poll SPA navigation cleanly (no waitForURL load hang!) and handle multi-scenario modal if it pops up
                    const deadline = Date.now() + 25_000;
                    const startTs = Date.now();
                    let retried = false;
                    let clickedScenarioStart = false;
                    while (Date.now() < deadline) {
                        const nowUrl = cur.url() || '';
                        const isChatUrl = /saucepan\.ai\/chat\/[^/]+\/chat/i.test(nowUrl);
                        const changedFromOldChat = !fromExistingChat || nowUrl !== beforeUrl;
                        const hasComposer = await cur.locator('textarea[placeholder="Write something."]').first().isVisible().catch(() => false);
                        if (isChatUrl && changedFromOldChat && hasComposer) {
                            await sleep(250);
                            return nowUrl;
                        }

                        // Multi-scenario companions may open "Choose your starting scenario" dialog with a "Start Chat" button
                        if (!clickedScenarioStart) {
                            const startChatDlgBtn = cur.locator('[role="dialog"] button').filter({ hasText: /^(?:Start Chat|Start New Chat)$/i }).first();
                            if (await startChatDlgBtn.isVisible().catch(() => false)) {
                                clickedScenarioStart = true;
                                await startChatDlgBtn.click().catch(() => {});
                            }
                        }

                        if (!isChatUrl && !retried && Date.now() - startTs > 3500) {
                            retried = true;
                            await clickNewChat().catch(() => {});
                        }
                        await sleep(180);
                    }
                    throw new Error('Timed out opening a new chat on Saucepan.ai (25s).');
                },

                async selectSaucepanModel(providerName) {
                    const cur = getActivePage('saucepan.ai');
                    if (!cur) throw new Error('Browser window was closed.');

                    await cur.locator('textarea[placeholder="Write something."]').first().waitFor({ state: 'visible', timeout: 15_000 });
                    await sleep(150);

                    // Click the bottom-left model/control selector button in the chat composer bar
                    const clickedSelector = await cur.evaluate(() => {
                        const ta = document.querySelector('textarea[placeholder="Write something."]');
                        if (!ta) return false;
                        let container = ta.parentElement;
                        for (let i = 0; i < 6 && container; i++) {
                            const btns = Array.from(container.querySelectorAll('button[data-sauce-button], button'));
                            const candidate = btns.find(b => {
                                const aria = (b.getAttribute('aria-label') || '').toLowerCase();
                                if (/send|response instructions|command|open editor|attach|upload|emoji|close|copy|retry|regenerate/i.test(aria)) {
                                    return false;
                                }
                                const txt = (b.innerText || '').trim();
                                const hasSvg = Boolean(b.querySelector('svg'));
                                return hasSvg && txt.length > 0 && txt.length < 60 && b.offsetParent !== null;
                            });
                            if (candidate) {
                                candidate.click();
                                return true;
                            }
                            container = container.parentElement;
                        }
                        return false;
                    });

                    if (!clickedSelector) {
                        throw new Error('Could not find the model/control selector icon on the Saucepan.ai chat box.');
                    }

                    const dialog = cur.locator('[role="dialog"], [data-modal="true"]').first();
                    await dialog.waitFor({ state: 'visible', timeout: 8_000 });
                    await sleep(150);

                    // Locate custom provider under "API Provider Configs"
                    let item = dialog.locator(`[data-selectable-item="true"]:has(span[title="${providerName}"])`).first();
                    if (!(await item.isVisible().catch(() => false))) {
                        item = dialog.locator('[data-selectable-item="true"]').filter({ hasText: providerName }).first();
                    }
                    if (!(await item.isVisible().catch(() => false))) {
                        await cur.keyboard.press('Escape').catch(() => {});
                        throw new Error(`Custom provider "${providerName}" is not available for this companion — the creator disabled "Allow custom providers" (Vetted Models Only).`);
                    }

                    // Check if the item is disabled / disallowed for this companion (e.g. vetted_only companion)
                    const itemState = await item.evaluate((el) => {
                        const ariaDis = el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled');
                        const style = window.getComputedStyle(el);
                        const cursorNotAllowed = style.cursor === 'not-allowed' || style.pointerEvents === 'none';
                        const txt = (el.innerText || '').toLowerCase();
                        return {
                            disabled: ariaDis || cursorNotAllowed || /not allowed|vetted|unavailable|disabled/.test(txt),
                            text: (el.innerText || '').trim(),
                        };
                    }).catch(() => ({ disabled: false, text: '' }));

                    if (itemState.disabled) {
                        await cur.keyboard.press('Escape').catch(() => {});
                        throw new Error(`This Saucepan.ai companion has "Allow custom providers" disabled by the creator (Vetted Models Only) — "${providerName}" cannot be selected.`);
                    }

                    await item.scrollIntoViewIfNeeded().catch(() => {});
                    await item.click({ timeout: 4_000 }).catch(async () => {
                        await item.evaluate(el => el.click()).catch(() => {});
                    });

                    // Verify the Select Model modal actually closed! If it stayed open, the provider was NOT selectable!
                    let closed = await dialog.waitFor({ state: 'hidden', timeout: 2_500 }).then(() => true).catch(() => false);
                    if (!closed) {
                        // Retry click once via DOM in case focus shifted, then verify
                        await item.evaluate(el => el.click()).catch(() => {});
                        closed = await dialog.waitFor({ state: 'hidden', timeout: 2_000 }).then(() => true).catch(() => false);
                    }
                    if (!closed) {
                        await cur.keyboard.press('Escape').catch(() => {});
                        await dialog.waitFor({ state: 'hidden', timeout: 1_500 }).catch(() => {});
                        throw new Error(`Could not select "${providerName}" in Select Model — this companion likely has "Allow custom providers" disabled (Vetted Models Only).`);
                    }
                    await sleep(200);
                },

                async sendSaucepanMessage(text) {
                    const cur = getActivePage('saucepan.ai');
                    if (!cur) throw new Error('Browser window was closed.');
                    // Ensure no stray modal/popover is blocking the composer
                    const openModal = cur.locator('[data-modal="true"], [role="dialog"]').first();
                    if (await openModal.isVisible().catch(() => false)) {
                        await cur.keyboard.press('Escape').catch(() => {});
                        await sleep(150);
                    }
                    const ta = cur.locator('textarea[placeholder="Write something."]').first();
                    await ta.waitFor({ state: 'visible', timeout: 10_000 });
                    await ta.fill(text);
                    await sleep(150);
                    const sendBtn = cur.locator('button[aria-label="Send message"]').first();
                    if (await sendBtn.isVisible().catch(() => false)) {
                        if (await sendBtn.isDisabled().catch(() => true)) {
                            await ta.press('Space');
                            await sleep(120);
                        }
                        await sendBtn.click();
                    } else {
                        await ta.press('Control+Enter');
                    }
                },

                async retrySendSaucepanIfNeeded(text) {
                    const cur = getActivePage('saucepan.ai');
                    if (!cur) return;
                    const ta = cur.locator('textarea[placeholder="Write something."]').first();
                    const curVal = await ta.inputValue().catch(() => '');
                    if (!curVal.trim()) {
                        await ta.fill(text).catch(() => {});
                        await sleep(250);
                    }
                    const sendBtn = cur.locator('button[aria-label="Send message"]').first();
                    if (await sendBtn.isVisible().catch(() => false) && !(await sendBtn.isDisabled().catch(() => true))) {
                        await sendBtn.click().catch(() => {});
                    } else {
                        await ta.press('Control+Enter').catch(() => {});
                    }
                },

                async captureJanitorDirect({ charId, targetUrl }) {
                    const cur = getActivePage('janitorai.com');
                    if (!cur) throw new Error('Browser window was closed.');
                    let authToken = '';
                    let xAppVersion = '10.0.0.264';
                    const onRequest = (req) => {
                        try {
                            const h = req.headers();
                            if (h.authorization && !authToken && req.url().includes('janitorai.com/hampter')) {
                                authToken = h.authorization;
                                if (h['x-app-version']) xAppVersion = h['x-app-version'];
                            }
                        } catch { /* ignore */ }
                    };
                    cur.on('request', onRequest);
                    try {
                        await cur.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
                        // Wait briefly for JanitorAI's own /hampter/ request to supply the active Bearer token
                        const deadline = Date.now() + 6_500;
                        while (!authToken && Date.now() < deadline && !closed && !cur.isClosed()) {
                            await sleep(150);
                        }
                    } finally {
                        cur.off?.('request', onRequest);
                    }

                    if (!authToken) {
                        const loginCheck = await evalLoginOnce().catch(() => ({ loggedIn: false, challenge: false }));
                        if (!loginCheck?.loggedIn) {
                            return { needsLogin: true, challenge: Boolean(loginCheck?.challenge) };
                        }
                        return { fallbackRequired: true, reason: 'No bearer token captured from JanitorAI session.' };
                    }

                    // Extract userId (sub) from JWT in-memory
                    let userId = '';
                    try {
                        const jwt = authToken.replace(/^Bearer\s+/i, '');
                        const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
                        userId = String(payload?.sub || '');
                    } catch { /* ignore */ }

                    return await cur.evaluate(async ({ tok, ver, uid, cid }) => {
                        const authHeaders = { Authorization: tok, 'x-app-version': ver };

                        // 1) Fetch character metadata + existing chat list IN PARALLEL
                        const [charRes, listRes] = await Promise.all([
                            fetch(`/hampter/characters/${encodeURIComponent(cid)}`, { credentials: 'include', headers: authHeaders }),
                            fetch(`/hampter/chats/character/${encodeURIComponent(cid)}/chats`, { credentials: 'include', headers: authHeaders }).catch(() => null),
                        ]);

                        if (charRes.status === 401 || charRes.status === 403) {
                            return { needsLogin: true, challenge: false };
                        }
                        if (!charRes.ok) {
                            return { fallbackRequired: true, reason: `Character API HTTP ${charRes.status}` };
                        }
                        const charJson = await charRes.json().catch(() => null);
                        if (!charJson || typeof charJson !== 'object') {
                            return { fallbackRequired: true, reason: 'Invalid character metadata JSON.' };
                        }

                        const rawAvatar = String(charJson.avatar || '').trim();
                        const avatarUrl = rawAvatar
                            ? (/^https?:\/\//i.test(rawAvatar) ? rawAvatar : `https://ella.janitorai.com/bot-avatars/${rawAvatar.replace(/^\/+/, '')}`)
                            : '';
                        const tagNames = [
                            ...(Array.isArray(charJson.tags) ? charJson.tags.map(t => (typeof t === 'string' ? t : (t?.name || t?.slug || ''))) : []),
                            ...(Array.isArray(charJson.custom_tags) ? charJson.custom_tags : []),
                        ].map(t => String(t || '').trim()).filter(Boolean);

                        const charMeta = {
                            name: String(charJson.name || '').trim(),
                            creator: charJson.creator_name ? `@${String(charJson.creator_name).replace(/^@/, '')}` : 'JanitorAI',
                            avatarUrl,
                            descriptionHtml: String(charJson.description || ''),
                            topics: [...new Set(tagNames)],
                            allowProxy: charJson.allow_proxy !== false,
                            showDefinition: Boolean(charJson.showdefinition),
                        };

                        const hasOpenDef = Boolean(
                            charMeta.showDefinition
                            && (
                                (typeof charJson.personality === 'string' && charJson.personality.trim())
                                || (typeof charJson.scenario === 'string' && charJson.scenario.trim())
                                || (typeof charJson.example_dialogs === 'string' && charJson.example_dialogs.trim())
                            )
                        );

                        if (!hasOpenDef && !charMeta.allowProxy) {
                            return {
                                blocked: true,
                                charMeta,
                                reason: 'This character has "proxy not allowed" (and hidden definition) on JanitorAI and cannot be imported.',
                            };
                        }

                        // Find an existing chat id if the user already chatted with this character
                        let existingChatId = null;
                        if (listRes && listRes.ok) {
                            const listJson = await listRes.json().catch(() => null);
                            const arr = Array.isArray(listJson) ? listJson : (Array.isArray(listJson?.chats) ? listJson.chats : []);
                            const found = arr.find(c => c && c.id && !c.is_deleted);
                            if (found?.id) existingChatId = found.id;
                        }

                        // 2) Fetch FULL DEFINITION (direct /generateAlpha or open def) AND FIRST MESSAGE / ALTERNATE GREETINGS IN PARALLEL!
                        const defTask = (async () => {
                            if (hasOpenDef) {
                                return {
                                    ok: true,
                                    openDef: {
                                        personality: String(charJson.personality || ''),
                                        scenario: String(charJson.scenario || ''),
                                        example_dialogs: String(charJson.example_dialogs || ''),
                                        first_message: String(charJson.first_message || ''),
                                    },
                                };
                            }
                            const genRes = await fetch('https://janitorai.com/generateAlpha', {
                                method: 'POST',
                                credentials: 'include',
                                headers: {
                                    Accept: 'text/event-stream',
                                    Authorization: tok,
                                    'content-type': 'application/json',
                                    'X-Request-ID': uid || cid,
                                    'x-app-version': ver,
                                },
                                body: JSON.stringify({
                                    chat: { character_id: cid, summary: '' },
                                    chatMessages: [
                                        {
                                            created_at: new Date().toISOString(),
                                            id: 1,
                                            is_bot: false,
                                            is_main: true,
                                            message: 'hi',
                                        },
                                    ],
                                    clientPlatform: 'web',
                                    generateMode: 'NEW',
                                    generateType: 'CHAT',
                                    profile: {
                                        id: uid || '00000000-0000-0000-0000-000000000000',
                                        name: '__EZ_USER__',
                                        user_name: '__EZ_USER__',
                                    },
                                    userConfig: {
                                        api: 'openai',
                                        open_ai_mode: 'proxy',
                                        open_ai_reverse_proxy: 'https://ezimport.invalid/v1/chat/completions',
                                        reverseProxyKey: 'ezimport-direct',
                                        openAiModel: 'gpt-4o',
                                        generation_settings: { max_new_token: 300, temperature: 0.7 },
                                        text_streaming: false,
                                        llm_prompt: '',
                                        open_ai_jailbreak_prompt: '',
                                        proxy_global_prompt: '',
                                    },
                                }),
                            });
                            if (genRes.status === 401) return { needsLogin: true };
                            const ct = (genRes.headers.get('content-type') || '').toLowerCase();
                            const proxyMode = genRes.headers.get('x-proxy-mode') || '';
                            if (!genRes.ok || proxyMode === 'server' || !ct.includes('application/json')) {
                                return { fallbackRequired: true, reason: `generateAlpha returned HTTP ${genRes.status} (${ct || 'unknown'}, mode=${proxyMode || 'client'})` };
                            }
                            const payload = await genRes.json().catch(() => null);
                            if (!payload || !Array.isArray(payload.messages) || payload.messages.length === 0) {
                                return { fallbackRequired: true, reason: 'generateAlpha returned empty messages array.' };
                            }
                            return { ok: true, payload };
                        })();

                        const greetingTask = (async () => {
                            const directFirst = typeof charJson.first_message === 'string' ? charJson.first_message.trim() : '';
                            const directAlts = Array.isArray(charJson.first_messages)
                                ? charJson.first_messages.map(m => (typeof m === 'string' ? m.trim() : '')).filter(Boolean)
                                : [];
                            if (directFirst) {
                                return { firstMessage: directFirst, alternateGreetings: directAlts };
                            }

                            let chatIdToRead = existingChatId;
                            let tempChatId = null;
                            try {
                                if (!chatIdToRead) {
                                    const cr = await fetch('/hampter/chats', {
                                        method: 'POST',
                                        credentials: 'include',
                                        headers: { ...authHeaders, 'content-type': 'application/json' },
                                        body: JSON.stringify({ character_id: cid }),
                                    });
                                    if (cr.ok) {
                                        const created = await cr.json().catch(() => null);
                                        tempChatId = created?.id || created?.chat?.id || null;
                                        chatIdToRead = tempChatId;
                                    }
                                }
                                if (!chatIdToRead) return { firstMessage: '', alternateGreetings: [] };

                                const detRes = await fetch(`/hampter/chats/${encodeURIComponent(chatIdToRead)}`, {
                                    credentials: 'include',
                                    headers: authHeaders,
                                });
                                if (!detRes.ok) return { firstMessage: '', alternateGreetings: [] };
                                const det = await detRes.json().catch(() => null);
                                const ch = det?.character || {};
                                const fm = String(ch.first_message || det?.chatMessages?.[0]?.message || '').trim();
                                const fms = Array.isArray(ch.first_messages)
                                    ? ch.first_messages.map(m => (typeof m === 'string' ? m.trim() : '')).filter(Boolean)
                                    : [];
                                return { firstMessage: fm, alternateGreetings: fms };
                            } catch {
                                return { firstMessage: '', alternateGreetings: [] };
                            } finally {
                                if (tempChatId) {
                                    // Important: omit Content-Type: application/json on empty DELETE body
                                    await fetch(`/hampter/chats/${encodeURIComponent(tempChatId)}`, {
                                        method: 'DELETE',
                                        credentials: 'include',
                                        headers: authHeaders,
                                    }).catch(() => {});
                                }
                            }
                        })();

                        const [defRes, greetRes] = await Promise.all([defTask, greetingTask]);
                        if (defRes.needsLogin) return { needsLogin: true };
                        if (defRes.fallbackRequired) return { fallbackRequired: true, reason: defRes.reason, charMeta };
                        return {
                            ok: true,
                            charMeta,
                            openDef: defRes.openDef || null,
                            payload: defRes.payload || null,
                            firstMessage: greetRes.firstMessage || '',
                            alternateGreetings: greetRes.alternateGreetings || [],
                        };
                    }, { tok: authToken, ver: xAppVersion, uid: userId, cid: charId });
                },

                async close() {
                    closed = true;
                    await context.close().catch(() => {});
                },
            };
        },
    };
}

/* ── Auto-Importer State Machine ────────────────────────────────────── */

export function createBrowserAutoImporter({
    binDir = '',
    profileDir = '',
    sessionFile = '',
    driver = null,
    tunnelFactory = null,
    loginPollMs = 1500,
    loginTimeoutMs = 5 * 60_000,
    settleAfterLoginMs = 2000,
} = {}) {
    const activeDriver = driver || createApostateDriver({ profileDir });
    const startTunnelFn = tunnelFactory || ((localPort) => startQuickTunnel(localPort, { binDir }));
    let activeBrowser = null;
    let activeLocalServer = null;
    let activeTunnel = null;
    let cancelled = false;
    let checkingSession = false;
    let saucepanAuthToken = ''; // In-memory only — NEVER persisted to session-info.json or sent to frontend
    let previewBrowser = null;
    let previewIdleTimer = null;
    let previewQueue = Promise.resolve();
    const previewCache = new Map();

    async function closePreviewBrowser() {
        if (previewIdleTimer) {
            clearTimeout(previewIdleTimer);
            previewIdleTimer = null;
        }
        if (previewBrowser) {
            const pb = previewBrowser;
            previewBrowser = null;
            await pb.close().catch(() => {});
        }
    }

    function bumpPreviewIdleTimer() {
        if (previewIdleTimer) clearTimeout(previewIdleTimer);
        previewIdleTimer = setTimeout(() => {
            void closePreviewBrowser();
        }, 45_000);
        previewIdleTimer.unref?.();
    }

    const emptyPlatformSession = () => ({
        headlessReady: null,
        loggedIn: false,
        challenge: false,
        account: null,
        checkedAt: 0,
        error: '',
    });

    function loadSavedSessions() {
        const defaults = {
            janitor: emptyPlatformSession(),
            saucepan: emptyPlatformSession(),
        };
        if (!sessionFile || !fs.existsSync(sessionFile)) return defaults;
        try {
            const parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
            if (parsed?.sessions && typeof parsed.sessions === 'object') {
                return {
                    janitor: { ...emptyPlatformSession(), ...(parsed.sessions.janitor || {}) },
                    saucepan: { ...emptyPlatformSession(), ...(parsed.sessions.saucepan || {}) },
                };
            }
            // Legacy flat session-info.json -> migrate into janitor slot
            return {
                janitor: { ...emptyPlatformSession(), ...parsed },
                saucepan: emptyPlatformSession(),
            };
        } catch {
            return defaults;
        }
    }

    let sessions = loadSavedSessions();

    function savePlatformSession(platform, next) {
        const key = platform === 'saucepan' ? 'saucepan' : 'janitor';
        sessions[key] = { ...sessions[key], ...next };
        if (!sessionFile) return;
        try {
            fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
            const payload = {
                ...sessions.janitor,
                sessions,
            };
            fs.writeFileSync(sessionFile, JSON.stringify(payload, null, 2), 'utf8');
        } catch { /* ignore */ }
    }

    let state = {
        status: 'idle',
        platform: 'janitor',
        step: '',
        stepKey: '',
        progress: 0,
        startedAt: 0,
        logs: [],
        url: '',
        charName: '',
        avatarUrl: '',
        capturedCard: null,
        capturedStats: null,
        consumed: false,
        error: '',
        updatedAt: Date.now(),
    };

    function setStep(step, progress, status = 'running', stepKey = '') {
        const cleanStep = stripAnsi(step);
        const now = Date.now();
        const nextLogs = [...(state.logs || [])];
        if (!nextLogs.length || nextLogs[nextLogs.length - 1].text !== cleanStep) {
            nextLogs.push({ ts: now, pct: progress, text: cleanStep });
            if (nextLogs.length > 20) nextLogs.shift();
        }
        state = {
            ...state,
            status,
            step: cleanStep,
            stepKey: stepKey || state.stepKey,
            progress,
            logs: nextLogs,
            updatedAt: now,
        };
    }

    function getStatus() {
        return {
            ...state,
            engine: 'apostate',
            checkingSession,
            session: { ...sessions.janitor },
            sessions: {
                janitor: { ...sessions.janitor },
                saucepan: { ...sessions.saucepan },
            },
            hasProfile: Boolean(profileDir && fs.existsSync(profileDir) && fs.readdirSync(profileDir).length > 0),
        };
    }

    async function cleanup() {
        await closePreviewBrowser();
        if (activeTunnel) {
            const t = activeTunnel;
            activeTunnel = null;
            await t.stop?.().catch(() => {});
        }
        if (activeBrowser) {
            const b = activeBrowser;
            activeBrowser = null;
            await b.close().catch(() => {});
        }
        if (activeLocalServer) {
            const s = activeLocalServer;
            activeLocalServer = null;
            await s.close().catch(() => {});
        }
    }

    async function cancel() {
        cancelled = true;
        await cleanup();
        if (state.status === 'running' || state.status === 'waiting_login') {
            state = { ...state, status: 'cancelled', step: 'Auto-import cancelled.', updatedAt: Date.now() };
        }
        return getStatus();
    }

    async function checkSession({ platform = 'janitor', force = false } = {}) {
        const plat = platform === 'saucepan' ? 'saucepan' : 'janitor';
        if (checkingSession) return { ...sessions[plat] };
        if (!force && (state.status === 'running' || state.status === 'waiting_login')) {
            return { ...sessions[plat] };
        }

        checkingSession = true;
        await closePreviewBrowser();
        let browser = null;
        try {
            browser = await activeDriver.launch({ headless: true, platform: plat });
            const homeUrl = plat === 'saucepan' ? 'https://saucepan.ai/home' : 'https://janitorai.com/';
            await browser.navigate(homeUrl, { waitMs: 200 });
            const chk = plat === 'saucepan'
                ? await browser.checkSaucepanLogin()
                : await browser.checkLogin();
            if (plat === 'saucepan' && chk?._token) {
                saucepanAuthToken = String(chk._token);
            } else if (plat === 'saucepan' && !chk?.loggedIn) {
                saucepanAuthToken = '';
            }
            const defaultAcct = plat === 'saucepan'
                ? { username: 'Saucepan User', displayName: 'Saucepan User', initials: 'S' }
                : { username: 'JanitorAI User', displayName: 'JanitorAI User', initials: 'J' };
            savePlatformSession(plat, {
                headlessReady: !chk?.challenge,
                loggedIn: Boolean(chk?.loggedIn),
                challenge: Boolean(chk?.challenge),
                account: chk?.loggedIn ? (chk.account || defaultAcct) : null,
                checkedAt: Date.now(),
                error: chk?.challenge ? 'Apostate headless hit a browser verification screen (Cloudflare).' : '',
            });
            return { ...sessions[plat] };
        } catch (err) {
            savePlatformSession(plat, {
                headlessReady: false,
                loggedIn: false,
                challenge: false,
                account: null,
                checkedAt: Date.now(),
                error: err.message || 'Failed to launch Apostate headless.',
            });
            return { ...sessions[plat] };
        } finally {
            checkingSession = false;
            if (browser) await browser.close().catch(() => {});
        }
    }

    async function openLoginWindow({ platform = 'janitor' } = {}) {
        const plat = platform === 'saucepan' ? 'saucepan' : 'janitor';
        const siteLabel = plat === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
        const homeUrl = plat === 'saucepan' ? 'https://saucepan.ai/home' : 'https://janitorai.com/';

        if (state.status === 'running' || state.status === 'waiting_login') {
            throw new Error('Another import or login is already in progress. Wait for it to finish or click Cancel first.');
        }

        cancelled = false;
        state = { ...state, platform: plat };
        // Update status synchronously BEFORE awaiting cleanup() so HTTP response immediately reflects waiting_login
        setStep(`Opening Apostate browser window for ${siteLabel} login...`, 20, 'waiting_login');
        await cleanup();

        let detectedInVisible = false;
        let visibleAccount = null;

        try {
            const browser = await activeDriver.launch({ headless: false, platform: plat });
            activeBrowser = browser;
            await browser.navigate(homeUrl, { waitMs: 200 });

            const deadline = Date.now() + loginTimeoutMs;
            while (!cancelled && Date.now() < deadline) {
                if (typeof browser.isClosed === 'function' && browser.isClosed()) {
                    break;
                }
                const chk = (plat === 'saucepan'
                    ? await browser.checkSaucepanLogin({ waitForHydrationMs: 0 }).catch(() => ({ loggedIn: false }))
                    : await browser.checkLogin({ waitForHydrationMs: 0 }).catch(() => ({ loggedIn: false })));
                if (chk?.loggedIn) {
                    if (plat === 'saucepan' && chk._token) saucepanAuthToken = String(chk._token);
                    detectedInVisible = true;
                    visibleAccount = chk.account || {
                        username: `${siteLabel} User`,
                        displayName: `${siteLabel} User`,
                        initials: siteLabel.slice(0, 1),
                    };
                    setStep(`${siteLabel} account detected! Flushing cookies & closing login window...`, 75, 'waiting_login');
                    if (settleAfterLoginMs > 0) await sleep(settleAfterLoginMs);
                    break;
                }
                await sleep(loginPollMs);
            }
        } catch (err) {
            await cleanup();
            if (!cancelled) {
                state = { ...state, status: 'error', step: `Login error: ${err.message}`, error: err.message, updatedAt: Date.now() };
            }
            return { loggedIn: false, error: err.message };
        } finally {
            await cleanup();
        }

        if (cancelled) {
            return { loggedIn: false };
        }

        // Always verify persisted session in headless Apostate right after login window closes!
        setStep(`Verifying saved ${siteLabel} session in headless Apostate...`, 90, 'running');
        const verified = await checkSession({ platform: plat, force: true });
        if (verified?.loggedIn) {
            setStep(`${siteLabel} account verified & ready in headless Apostate!`, 100, 'idle');
            return { loggedIn: true, account: verified.account, verified: true, platform: plat };
        }

        if (detectedInVisible) {
            setStep(
                verified?.challenge
                    ? `Logged in to ${siteLabel}, but headless mode hit a verification screen. Try again.`
                    : `Login window closed, but ${siteLabel} session did not persist in headless check. Please try logging in again.`,
                0,
                'error'
            );
            state.error = verified?.error || 'Session did not persist after closing login window.';
            return { loggedIn: false, verified: false, platform: plat };
        }

        setStep('Login window closed before signing in.', 0, 'idle');
        return { loggedIn: false, verified: false, platform: plat };
    }

    async function clearSession() {
        await cleanup();
        if (profileDir && fs.existsSync(profileDir)) {
            try {
                fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
            } catch {
                killOrphanProfileProcesses(profileDir);
                await sleep(500);
                try {
                    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
                } catch (err) {
                    state = { ...state, status: 'error', step: `Could not fully remove profile folder (still locked): ${err.message}`, error: err.message, updatedAt: Date.now() };
                    return getStatus();
                }
            }
        }
        if (sessionFile && fs.existsSync(sessionFile)) {
            try { fs.unlinkSync(sessionFile); } catch { /* ignore */ }
        }
        sessions = {
            janitor: emptyPlatformSession(),
            saucepan: emptyPlatformSession(),
        };
        saucepanAuthToken = '';
        state = { ...state, status: 'idle', step: 'Saved browser login sessions cleared.', error: '', updatedAt: Date.now() };
        return getStatus();
    }

    async function ensurePlatformLoggedIn(platform, browser) {
        const isSauce = platform === 'saucepan';
        const siteLabel = isSauce ? 'Saucepan.ai' : 'JanitorAI';
        const homeUrl = isSauce ? 'https://saucepan.ai/home' : 'https://janitorai.com/';
        const checkFn = (b, opts) => (isSauce ? b.checkSaucepanLogin(opts) : b.checkLogin(opts));
        const defaultAcct = isSauce
            ? { username: 'Saucepan User', displayName: 'Saucepan User', initials: 'S' }
            : { username: 'JanitorAI User', displayName: 'JanitorAI User', initials: 'J' };

        await browser.navigate(homeUrl, { waitMs: 200 });
        let loginState = await checkFn(browser);
        if (loginState?.loggedIn) {
            if (isSauce && loginState._token) saucepanAuthToken = String(loginState._token);
            savePlatformSession(platform, {
                headlessReady: true,
                loggedIn: true,
                challenge: false,
                account: loginState.account || sessions[platform].account || defaultAcct,
                checkedAt: Date.now(),
                error: '',
            });
            return browser;
        }

        await browser.close();
        activeBrowser = null;
        if (cancelled) return null;

        setStep(
            loginState?.challenge
                ? `${siteLabel} requires browser verification / login — please complete it in the opened Apostate window (it will hide automatically)...`
                : `Not logged in to ${siteLabel} — please sign in via the opened Apostate window (it will hide automatically once logged in)...`,
            20,
            'waiting_login',
            'session'
        );

        let visBrowser = await activeDriver.launch({ headless: false, platform });
        activeBrowser = visBrowser;
        await visBrowser.navigate(homeUrl);

        const deadline = Date.now() + loginTimeoutMs;
        let ok = false;
        let visibleLogin = null;
        while (!cancelled && Date.now() < deadline) {
            if (typeof visBrowser.isClosed === 'function' && visBrowser.isClosed()) {
                throw new Error('Login window was closed before signing in.');
            }
            const chk = await checkFn(visBrowser, { waitForHydrationMs: 0 }).catch(() => ({ loggedIn: false }));
            if (chk?.loggedIn) {
                ok = true;
                visibleLogin = chk;
                break;
            }
            await sleep(loginPollMs);
        }
        if (cancelled) return null;
        if (!ok) throw new Error(`Timed out waiting for ${siteLabel} login (5 minutes).`);

        setStep('Login detected! Saving session, hiding window, and continuing in background...', 35, 'running', 'session');
        if (settleAfterLoginMs > 0) await sleep(settleAfterLoginMs);
        await visBrowser.close();
        activeBrowser = null;

        const headlessBrowser = await activeDriver.launch({ headless: true, platform });
        activeBrowser = headlessBrowser;
        await headlessBrowser.navigate(homeUrl);
        const recheck = await checkFn(headlessBrowser);
        if (!recheck?.loggedIn) {
            savePlatformSession(platform, {
                headlessReady: false,
                loggedIn: true,
                challenge: Boolean(recheck?.challenge),
                account: visibleLogin?.account || sessions[platform].account,
                checkedAt: Date.now(),
                error: 'Headless mode hit a browser verification challenge.',
            });
            throw new Error(`Session saved, but headless mode hit a verification check on ${siteLabel}. Please try again.`);
        }
        savePlatformSession(platform, {
            headlessReady: true,
            loggedIn: true,
            challenge: false,
            account: recheck.account || visibleLogin?.account || sessions[platform].account,
            checkedAt: Date.now(),
            error: '',
        });
        return headlessBrowser;
    }

    async function saucepanApiCall(pathname, { method = 'GET', body = undefined, token = '' } = {}) {
        const headers = {
            'Accept': 'application/json',
            'Origin': 'https://saucepan.ai',
            'Referer': 'https://saucepan.ai/',
            'cf-edge-token-8af3': 'e3b0c44298fc1c14',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(`https://saucepan.ai${pathname}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(15_000),
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { ok: res.ok, status: res.status, json, text };
    }

    async function tryFastSaucepanApiImport(targetUrl, sInfo) {
        if (driver || sInfo.type !== 'companion') return null; // Keep custom/mock driver tests on driver path

        // Start local capture server + public tunnel IN PARALLEL with session/token check & companion lookup (saves ~8-10s!)
        setStep('Checking Saucepan.ai session & starting temporary tunnel in parallel...', 18, 'running', 'session');
        const mutableMeta = {
            name: 'Saucepan Companion',
            creator: 'Saucepan.ai',
            avatar_url: '',
            saucepan_url: targetUrl,
            description_plain: '',
            topics: ['Saucepan.ai'],
        };
        const localSrv = await startLocalCaptureServer({
            charName: '',
            platform: 'saucepan',
            meta: mutableMeta,
        });
        activeLocalServer = localSrv;

        // Immediately attach error catcher so a tunnel error can NEVER cause an unhandled rejection
        const tunnelPromise = startTunnelFn(localSrv.port).then(
            t => { activeTunnel = t; return { ok: true, tunnel: t }; },
            err => ({ ok: false, error: err })
        );

        let configId = '';
        let chatId = '';
        let token = '';
        try {
            // Run session token hydration + public companion metadata fetch IN PARALLEL while tunnel warms up!
            const [tok, publicCompRes] = await Promise.all([
                getSaucepanToken({ allowHeadlessRead: true, ignoreRunning: true }).catch(() => ''),
                saucepanApiCall(`/api/v2/companions/${encodeURIComponent(sInfo.id)}`).catch(() => null),
            ]);
            token = tok;
            if (!token || cancelled) return null;

            const compRes = publicCompRes?.ok
                ? publicCompRes
                : await saucepanApiCall(`/api/v2/companions/${encodeURIComponent(sInfo.id)}`, { token }).catch(() => null);
            if (!compRes?.ok || !compRes.json?.companion) {
                if (compRes?.status === 401) saucepanAuthToken = '';
                return null;
            }
            const comp = compRes.json.companion;
            const resolvedName = String(comp.display_name || comp.name || 'Saucepan Companion').trim().slice(0, 120);
            const resolvedCreator = comp.author_handle ? `@${String(comp.author_handle).replace(/^@/, '')}` : 'Saucepan.ai';
            const resolvedAvatar = comp.image?.id ? `https://saucepan.ai/cdn/${encodeURIComponent(comp.image.id)}/card` : '';
            const resolvedTags = Array.isArray(comp.tags) && comp.tags.length
                ? comp.tags.map(t => String(t || '').replace(/_/g, ' ').trim()).filter(Boolean)
                : ['Saucepan.ai'];
            const shortDesc = String(comp.full_description || comp.short_description || '').trim();
            state.charName = resolvedName;
            state.avatarUrl = resolvedAvatar;
            mutableMeta.name = resolvedName;
            mutableMeta.creator = resolvedCreator;
            mutableMeta.avatar_url = resolvedAvatar;
            mutableMeta.description_plain = shortDesc;
            mutableMeta.topics = resolvedTags;

            // Check creator policy before using tunnel
            const myHandle = String(sessions.saucepan?.account?.username || '').replace(/^@/, '').toLowerCase();
            const authorHandle = String(comp.author_handle || '').replace(/^@/, '').toLowerCase();
            const isOwnBot = Boolean(myHandle && authorHandle && myHandle === authorHandle);
            if (comp.providers_profile && comp.providers_profile !== 'custom_and_vetted' && !comp.open_definition && !isOwnBot) {
                throw new Error(`Cannot auto-import "${resolvedName}" — the creator disabled custom providers on Saucepan.ai (Vetted Models Only).`);
            }

            setStep('Waiting for temporary tunnel to finish connecting...', 42, 'running', 'local_proxy');
            const tunnelRes = await tunnelPromise;
            if (!tunnelRes?.ok) {
                throw tunnelRes?.error || new Error('Failed to start temporary tunnel.');
            }
            const tunnel = tunnelRes.tunnel;
            if (cancelled) return getStatus();

            setStep(`Creating temporary provider (${tunnel.provider || 'tunnel'}) & new chat in parallel...`, 60, 'running', 'proxy_cfg');
            // Create temporary custom provider AND brand-new chat IN PARALLEL (~250ms total!)
            const [cfgRes, chatRes] = await Promise.all([
                saucepanApiCall('/api/v1/openai_provider/config', {
                    method: 'POST',
                    token,
                    body: {
                        api_key: localSrv.apiKey,
                        config_name: TEMP_PROXY_NAME,
                        context_length: 32768,
                        is_visible: true,
                        model_id: localSrv.modelName,
                        provider: 'custom',
                        provider_url: tunnel.publicProxyUrl || tunnel.proxyUrl,
                        provider_prompt: null,
                        provider_post_history_prompt: null,
                        temperature: 0.7,
                        use_chat_temperature_override: false,
                        use_provider_url_verbatim: true,
                    },
                }),
                saucepanApiCall('/api/v1/core/create-chat', {
                    method: 'POST',
                    token,
                    body: {
                        chat_name: 'ezimport',
                        companion_id: sInfo.id,
                        metadata: {},
                    },
                }),
            ]);
            if (cfgRes.json?.config_id) configId = String(cfgRes.json.config_id);
            if (chatRes.json?.chat_id) chatId = String(chatRes.json.chat_id);
            if (!cfgRes.ok || !configId || !chatRes.ok || !chatId) {
                if (cfgRes.status === 401 || chatRes.status === 401) saucepanAuthToken = '';
                return null; // Fallback to browser automation
            }
            if (cancelled) return getStatus();

            setStep(`Capturing "${resolvedName}" (description, system prompt & greeting)...`, 82, 'running', 'capture');
            const genRes = await saucepanApiCall('/api/v2/chat/generate', {
                method: 'POST',
                token,
                body: {
                    chat_id: chatId,
                    content: 'hi',
                    generation_config: {
                        openaiprovider: { config_id: configId },
                    },
                },
            }).catch(() => null);
            if (!genRes?.ok) {
                if (genRes?.status === 401) saucepanAuthToken = '';
                return null;
            }

            const captured = await localSrv.waitForCapture(26_000);

            setStep('Captured! Stopping tunnel & cleaning up temp provider and chat...', 95, 'running', 'cleanup');
            if (activeTunnel) {
                const t = activeTunnel;
                activeTunnel = null;
                await t.stop?.().catch(() => {});
            }
            await Promise.all([
                configId ? saucepanApiCall('/api/v1/openai_provider/config', { method: 'DELETE', token, body: { config_id: configId } }).catch(() => {}) : null,
                chatId ? saucepanApiCall('/api/v1/chat', { method: 'DELETE', token, body: { chat_id: chatId } }).catch(() => {}) : null,
            ]);
            configId = '';
            chatId = '';

            setStep(`Done! Fast-imported "${captured.charName}" from Saucepan.ai and cleaned up automatically.`, 100, 'done', 'done');
            state = {
                ...state,
                charName: captured.charName,
                capturedCard: captured.card,
                capturedStats: {
                    charName: captured.charName,
                    personaChars: (captured.persona || '').length,
                    personalityChars: (captured.personality || '').length,
                    scenarioChars: (captured.scenario || '').length,
                    examplesChars: (captured.examples || '').length,
                    greetingChars: (captured.greeting || '').length,
                    systemPromptChars: (captured.extraSys || '').length,
                    postHistoryChars: (captured.postHistory || '').length,
                    creatorNotesChars: (captured.card?.data?.creator_notes || '').length,
                    detectedUserName: captured.detectedUserName || '',
                },
                updatedAt: Date.now(),
            };
            return getStatus();
        } catch (err) {
            if (/vetted models only|rate-limited|429 too many requests/i.test(err?.message || '')) throw err;
            return null;
        } finally {
            await tunnelPromise.then(r => r?.tunnel?.stop?.()).catch(() => {});
            if (token && configId) {
                await saucepanApiCall('/api/v1/openai_provider/config', { method: 'DELETE', token, body: { config_id: configId } }).catch(() => {});
            }
            if (token && chatId) {
                await saucepanApiCall('/api/v1/chat', { method: 'DELETE', token, body: { chat_id: chatId } }).catch(() => {});
            }
            await cleanup();
        }
    }

    async function runSaucepanImport(targetUrl, sInfo) {
        // Try instant Open-Definition or Direct REST API path (~0.4s – 6s) first; seamlessly fall back to browser UI if needed
        try {
            const fastRes = await tryFastSaucepanApiImport(targetUrl, sInfo);
            if (fastRes) return fastRes;
        } catch (err) {
            if (!cancelled) {
                const cleanErr = summarizePlaywrightError(err?.message || String(err));
                setStep(`Error: ${cleanErr}`, state.progress, 'error');
                state.error = cleanErr;
            }
            return getStatus();
        }
        if (cancelled) return getStatus();

        let providerConfigured = false;
        let tunnelPromise = null;

        try {
            // Start local capture server + cloudflared tunnel IMMEDIATELY in parallel with browser boot (saves ~10s!)
            const mutableMeta = {
                name: 'Saucepan Companion',
                creator: 'Saucepan.ai',
                avatar_url: '',
                saucepan_url: targetUrl,
                description_plain: '',
                alternate_greetings: [],
                topics: ['Saucepan.ai'],
            };
            const localSrv = await startLocalCaptureServer({
                charName: '',
                platform: 'saucepan',
                meta: mutableMeta,
            });
            activeLocalServer = localSrv;
            // Attach rejection capture immediately so a fast cloudflared failure (e.g. HTTP 429) can NEVER cause an unhandledRejection crash!
            tunnelPromise = startTunnelFn(localSrv.port).then(
                t => { activeTunnel = t; return { ok: true, tunnel: t }; },
                err => ({ ok: false, error: err })
            );

            // Launch browser in parallel with cloudflared startup & DNS warmup
            let browser = await activeDriver.launch({ headless: true, platform: 'saucepan' });
            activeBrowser = browser;
            browser = await ensurePlatformLoggedIn('saucepan', browser);
            if (!browser || cancelled) return getStatus();

            setStep('Waiting for temporary cloudflared tunnel...', 45, 'running', 'local_proxy');
            const tunnelRes = await tunnelPromise;
            if (!tunnelRes?.ok) {
                throw tunnelRes?.error || new Error('Failed to start cloudflared tunnel.');
            }
            const tunnel = tunnelRes.tunnel;
            if (cancelled) return getStatus();

            setStep('Adding temporary custom provider (ezimport-temp) on Saucepan.ai...', 55, 'running', 'proxy_cfg');
            await browser.addSaucepanProvider({
                providerName: TEMP_PROXY_NAME,
                proxyUrl: tunnel.publicProxyUrl || tunnel.proxyUrl,
                apiKey: localSrv.apiKey,
                modelName: localSrv.modelName,
            });
            providerConfigured = true;
            if (cancelled) return getStatus();

            // Visit companion ONCE: scrape description/avatar/tags AND immediately start a brand-new chat on the same page!
            let compInfo = { name: '', creator: '', avatarUrl: '', tags: [], descriptionPlain: '', startingMessages: [] };
            if (sInfo.type === 'companion') {
                setStep('Opening companion & reading details...', 64, 'running', 'read');
                await browser.navigate(targetUrl, { waitMs: 200 });
                compInfo = await browser.readSaucepanCompanionPage({ includeScenarios: false });
            } else {
                setStep('Opening Saucepan.ai chat page...', 64, 'running', 'read');
                await browser.navigate(targetUrl, { waitMs: 200 });
            }

            const resolvedName = compInfo?.name || 'Saucepan Companion';
            const resolvedAvatar = compInfo?.avatarUrl || '';
            state.charName = resolvedName;
            state.avatarUrl = resolvedAvatar;
            mutableMeta.name = resolvedName;
            mutableMeta.creator = compInfo?.creator || 'Saucepan.ai';
            mutableMeta.avatar_url = resolvedAvatar;
            mutableMeta.description_plain = compInfo?.descriptionPlain || '';
            mutableMeta.topics = compInfo?.tags?.length ? compInfo.tags : ['Saucepan.ai'];

            setStep(`Starting brand-new chat with "${resolvedName}"...`, 72, 'running', 'chat');
            await browser.startNewSaucepanChat({ fromExistingChat: sInfo.type === 'chat' });
            if (cancelled) return getStatus();

            setStep('Selecting temporary custom provider (ezimport-temp) in chat box...', 80, 'running', 'reload');
            await browser.selectSaucepanModel(TEMP_PROXY_NAME);
            if (cancelled) return getStatus();

            setStep('Sending message to capture full description, system prompt & greeting...', 86, 'running', 'capture');
            await browser.sendSaucepanMessage('hi', localSrv.proxyUrl);
            let captured = null;
            try {
                captured = await localSrv.waitForCapture(15_000);
            } catch {
                if (!cancelled && typeof browser.retrySendSaucepanIfNeeded === 'function') {
                    setStep('Retrying message to trigger Saucepan.ai capture...', 89, 'running', 'capture');
                    await browser.retrySendSaucepanIfNeeded('hello');
                }
                captured = await localSrv.waitForCapture(22_000);
            }

            setStep('Captured! Stopping cloudflared & deleting temporary provider (ezimport-temp)...', 94, 'running', 'cleanup');
            if (activeTunnel) {
                const t = activeTunnel;
                activeTunnel = null;
                await t.stop?.().catch(() => {});
            }
            await browser.deleteSaucepanProvider(TEMP_PROXY_NAME).catch(() => {});
            providerConfigured = false;

            setStep(`Done! Imported "${captured.charName}" from Saucepan.ai and cleaned up provider & tunnel.`, 100, 'done', 'done');
            state = {
                ...state,
                charName: captured.charName,
                capturedCard: captured.card,
                capturedStats: {
                    charName: captured.charName,
                    personaChars: (captured.persona || '').length,
                    personalityChars: (captured.personality || '').length,
                    scenarioChars: (captured.scenario || '').length,
                    examplesChars: (captured.examples || '').length,
                    greetingChars: (captured.greeting || '').length,
                    systemPromptChars: (captured.extraSys || '').length,
                    postHistoryChars: (captured.postHistory || '').length,
                    creatorNotesChars: (captured.card?.data?.creator_notes || '').length,
                    detectedUserName: captured.detectedUserName || '',
                },
                updatedAt: Date.now(),
            };
            return getStatus();
        } catch (err) {
            if (tunnelPromise) {
                await tunnelPromise.then(r => r?.tunnel?.stop?.()).catch(() => {});
            }
            if (providerConfigured && activeBrowser) {
                await activeBrowser.deleteSaucepanProvider(TEMP_PROXY_NAME).catch(() => {});
            }
            if (!cancelled) {
                const cleanErr = summarizePlaywrightError(err?.message || String(err));
                setStep(`Error: ${cleanErr}`, state.progress, 'error');
                state.error = cleanErr;
            }
            return getStatus();
        } finally {
            await cleanup();
        }
    }

    async function startImport({ url, jannyMeta = null } = {}) {
        const cleanUrl = String(url || '').trim();
        const sInfo = parseSaucepanUrl(cleanUrl);
        const uInfo = sInfo ? null : parseJanitorUrl(cleanUrl);
        if (!sInfo && !uInfo) {
            throw new Error('Invalid JanitorAI or Saucepan.ai URL.');
        }

        const platform = sInfo ? 'saucepan' : 'janitor';
        const targetUrl = sInfo
            ? (cleanUrl.startsWith('http') ? cleanUrl : `https://saucepan.ai/companion/${sInfo.id}`)
            : (cleanUrl.startsWith('http')
                ? cleanUrl.replace('jannyai.com', 'janitorai.com')
                : `https://janitorai.com/characters/${uInfo.uuid}`);

        if (state.status === 'running' || state.status === 'waiting_login') {
            throw new Error('Another import or login is already in progress. Wait for it to finish or click Cancel first.');
        }

        cancelled = false;
        const startTime = Date.now();
        const siteLabel = platform === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
        // Set running state synchronously BEFORE awaiting cleanup() so POST /browser-import/start returns status='running' immediately for realtime UI polling!
        state = {
            status: 'running',
            platform,
            step: `Checking ${siteLabel} login session in background (Apostate headless)...`,
            stepKey: 'session',
            progress: 10,
            startedAt: startTime,
            logs: [{ ts: startTime, pct: 10, text: `Checking ${siteLabel} login session in background (Apostate headless)...` }],
            url: targetUrl,
            charName: jannyMeta?.name || '',
            avatarUrl: jannyMeta?.avatar_url || '',
            capturedCard: null,
            capturedStats: null,
            consumed: false,
            error: '',
            updatedAt: startTime,
        };
        await cleanup();

        if (platform === 'saucepan') {
            return await runSaucepanImport(targetUrl, sInfo);
        }

        let proxyConfigured = false;
        let prevProxyInfo = null;

        try {
            const janitorMeta = {
                name: jannyMeta?.name || 'JanitorAI Character',
                creator: jannyMeta?.creator || 'JanitorAI',
                avatar_url: jannyMeta?.avatar_url || '',
                janitor_url: targetUrl,
                description_plain: jannyMeta?.description_plain || '',
                topics: jannyMeta?.topics || ['JanitorAI'],
            };

            // ── FAST DIRECT CAPTURE PATH FOR JANITORAI (NO localhost server, NO cloudflared, NO proxy edits!) ──
            // JanitorAI's /generateAlpha returns the complete assembled prompt JSON directly to the browser
            // when open_ai_mode='proxy', so we can grab the full definition + all alternate greetings in ~3 seconds!
            const supportsDirect = !driver || typeof driver._supportsDirectJanitor === 'boolean' && driver._supportsDirectJanitor;
            if (supportsDirect) {
                setStep('Checking JanitorAI session & fetching definition directly (no proxy needed)...', 25, 'running', 'session');
                let browser = await activeDriver.launch({ headless: true, platform: 'janitor', disableWebSecurity: false });
                activeBrowser = browser;
                if (typeof browser.captureJanitorDirect === 'function') {
                    let directRes = await browser.captureJanitorDirect({ charId: uInfo.uuid, targetUrl });
                    if (cancelled) return getStatus();

                    if (directRes?.needsLogin) {
                        browser = await ensurePlatformLoggedIn('janitor', browser);
                        if (!browser || cancelled) return getStatus();
                        setStep('Session verified! Grabbing JanitorAI definition directly...', 55, 'running', 'capture');
                        directRes = await browser.captureJanitorDirect({ charId: uInfo.uuid, targetUrl });
                        if (cancelled) return getStatus();
                    }

                    if (directRes?.blocked) {
                        throw new Error(directRes.reason || 'This character has "proxy not allowed" on JanitorAI and cannot be imported.');
                    }

                    if (directRes?.ok) {
                        savePlatformSession('janitor', {
                            headlessReady: true,
                            loggedIn: true,
                            challenge: false,
                            account: sessions.janitor.account || { username: 'JanitorAI User', displayName: 'JanitorAI User', initials: 'J' },
                            checkedAt: Date.now(),
                            error: '',
                        });

                        const cm = directRes.charMeta || {};
                        const resolvedName = cm.name || jannyMeta?.name || 'JanitorAI Character';
                        const resolvedAvatar = cm.avatarUrl || jannyMeta?.avatar_url || '';
                        const descPlain = cm.descriptionHtml ? stripHtmlPlain(cm.descriptionHtml) : (jannyMeta?.description_plain || '');
                        const resolvedTags = cm.topics?.length ? cm.topics : (jannyMeta?.topics || ['JanitorAI']);

                        state.charName = resolvedName;
                        state.avatarUrl = resolvedAvatar;
                        janitorMeta.name = resolvedName;
                        janitorMeta.creator = cm.creator || jannyMeta?.creator || 'JanitorAI';
                        janitorMeta.avatar_url = resolvedAvatar;
                        janitorMeta.description_plain = descPlain;
                        janitorMeta.topics = resolvedTags;
                        janitorMeta.first_message = directRes.firstMessage || '';
                        janitorMeta.alternate_greetings = Array.isArray(directRes.alternateGreetings) ? directRes.alternateGreetings : [];

                        let cardObj = null;
                        let statsObj = null;
                        if (directRes.openDef) {
                            const fm = (directRes.firstMessage || directRes.openDef.first_message || '').trim();
                            const alts = janitorMeta.alternate_greetings.filter(g => g && g !== fm);
                            cardObj = buildV2Card({
                                name: resolvedName,
                                description: directRes.openDef.personality || '',
                                personality: '',
                                scenario: directRes.openDef.scenario || '',
                                first_mes: fm || `*${resolvedName} turns toward you.* "Hello, {{user}}."`,
                                alternate_greetings: alts,
                                mes_example: directRes.openDef.example_dialogs || '',
                                creator_notes: descPlain ? descPlain.slice(0, 2000) : 'Imported directly from JanitorAI via ezimport.',
                                creator: janitorMeta.creator,
                                tags: resolvedTags,
                                source: 'janitor-direct',
                                source_url: targetUrl,
                            });
                            statsObj = {
                                charName: resolvedName,
                                personaChars: (directRes.openDef.personality || '').length,
                                scenarioChars: (directRes.openDef.scenario || '').length,
                                examplesChars: (directRes.openDef.example_dialogs || '').length,
                                greetingChars: fm.length,
                                alternateGreetingsCount: alts.length,
                                systemPromptChars: 0,
                                detectedUserName: '',
                            };
                        } else if (directRes.payload) {
                            const parsed = parseJanitorCapturePayload(directRes.payload, resolvedName, janitorMeta);
                            if (parsed.isPing) {
                                throw new Error('JanitorAI returned an empty prompt payload.');
                            }
                            cardObj = parsed.card;
                            statsObj = {
                                charName: parsed.charName,
                                personaChars: (parsed.persona || '').length,
                                scenarioChars: (parsed.scenario || '').length,
                                examplesChars: (parsed.examples || '').length,
                                greetingChars: (parsed.greeting || '').length,
                                alternateGreetingsCount: (parsed.alternateGreetings || []).length,
                                systemPromptChars: (parsed.extraSys || '').length,
                                detectedUserName: parsed.detectedUserName || '',
                            };
                        }

                        if (cardObj) {
                            setStep(`Done! Directly imported "${statsObj.charName}" from JanitorAI (no proxy needed).`, 100, 'done', 'done');
                            state = {
                                ...state,
                                charName: statsObj.charName,
                                capturedCard: cardObj,
                                capturedStats: statsObj,
                                updatedAt: Date.now(),
                            };
                            return getStatus();
                        }
                    }

                    // Direct capture requested fallback (e.g., JanitorAI switched to x-proxy-mode: server) -> close clean browser and fall through to proxy path!
                    setStep('Direct capture unavailable for this bot — falling back to proxy capture...', 35, 'running', 'local_proxy');
                    await browser.close().catch(() => {});
                    activeBrowser = null;
                } else {
                    await browser.close().catch(() => {});
                    activeBrowser = null;
                }
            }

            // ── LEGACY PROXY CAPTURE FALLBACK (127.0.0.1 -> HTTPS tunnel) ──
            const [localSrv, initialBrowser] = await Promise.all([
                startLocalCaptureServer({
                    charName: janitorMeta.name,
                    platform: 'janitor',
                    meta: janitorMeta,
                }),
                activeDriver.launch({ headless: true, platform: 'janitor', disableWebSecurity: true }),
            ]);
            activeLocalServer = localSrv;
            let browser = initialBrowser;
            activeBrowser = browser;
            browser = await ensurePlatformLoggedIn('janitor', browser);
            if (!browser || cancelled) return getStatus();

            setStep('Session active! Opening character page...', 40, 'running', 'read');
            await browser.navigate(targetUrl, { waitMs: 250 });

            setStep('Reading character details from JanitorAI...', 45, 'running', 'read');
            const charInfo = await browser.readCharPage();
            if (charInfo?.proxyAllowed === false) {
                throw new Error('This character has "proxy not allowed" on JanitorAI and cannot be imported via Proxy.');
            }
            const resolvedName = charInfo?.name || jannyMeta?.name || 'JanitorAI Character';
            const resolvedAvatar = charInfo?.avatarUrl || jannyMeta?.avatar_url || '';
            state.charName = resolvedName;
            state.avatarUrl = resolvedAvatar;
            janitorMeta.name = resolvedName;
            janitorMeta.creator = charInfo?.creator || jannyMeta?.creator || 'JanitorAI';
            janitorMeta.avatar_url = resolvedAvatar;

            setStep(`Starting new chat with "${resolvedName}"...`, 58, 'running', 'chat');
            await browser.startNewChat();
            if (cancelled) return getStatus();

            setStep('Adding temporary localhost proxy (127.0.0.1) and saving...', 68, 'running', 'proxy_cfg');
            prevProxyInfo = await browser.configureTempProxy({
                proxyName: TEMP_PROXY_NAME,
                proxyUrl: localSrv.proxyUrl,
                apiKey: localSrv.apiKey,
                modelName: localSrv.modelName,
            });
            proxyConfigured = true;

            setStep('Reloading chat page to apply proxy settings...', 76, 'running', 'reload');
            await browser.reload();
            if (cancelled) return getStatus();

            setStep('Sending message to capture full character definition (localhost)...', 84, 'running', 'capture');
            await browser.sendChatMessage('hi');
            let captured = null;
            try {
                captured = await localSrv.waitForCapture(11_000);
            } catch {
                // Retry once on localhost if composer hadn't finished binding
                if (!cancelled && typeof browser.retrySendIfNeeded === 'function') {
                    setStep('Retrying chat message on localhost...', 86, 'running', 'capture');
                    await browser.retrySendIfNeeded('hello');
                }
                try {
                    captured = await localSrv.waitForCapture(10_000);
                } catch (localErr) {
                    // Automatic fallback for JanitorAI: if localhost 127.0.0.1 failed, switch ezimport-temp to a temporary HTTPS tunnel (cloudflared -> localhost.run)!
                    if (cancelled || driver) throw localErr;
                    setStep('Localhost capture failed — automatically falling back to temporary HTTPS tunnel...', 88, 'running', 'local_proxy');
                    const fallbackTunnel = await startTunnelFn(localSrv.port);
                    activeTunnel = fallbackTunnel;
                    if (cancelled) return getStatus();
                    await browser.configureTempProxy({
                        proxyName: TEMP_PROXY_NAME,
                        proxyUrl: fallbackTunnel.publicProxyUrl || fallbackTunnel.proxyUrl,
                        apiKey: localSrv.apiKey,
                        modelName: localSrv.modelName,
                    });
                    await browser.reload();
                    await browser.sendChatMessage('hi');
                    captured = await localSrv.waitForCapture(20_000);
                }
            }

            setStep('Character captured! Deleting temporary proxy (ezimport-temp)...', 94, 'running', 'cleanup');
            if (activeTunnel) {
                const t = activeTunnel;
                activeTunnel = null;
                await t.stop?.().catch(() => {});
            }
            await browser.deleteTempProxy({
                proxyName: TEMP_PROXY_NAME,
                previousProvider: prevProxyInfo?.previousProvider || '',
                previousProxyName: prevProxyInfo?.previousProxyName || '',
            }).catch(() => {});
            proxyConfigured = false;

            setStep(`Done! Imported "${captured.charName}" and removed the temporary proxy.`, 100, 'done', 'done');
            state = {
                ...state,
                charName: captured.charName,
                capturedCard: captured.card,
                capturedStats: {
                    charName: captured.charName,
                    personaChars: (captured.persona || '').length,
                    scenarioChars: (captured.scenario || '').length,
                    examplesChars: (captured.examples || '').length,
                    greetingChars: (captured.greeting || '').length,
                    systemPromptChars: (captured.extraSys || '').length,
                    detectedUserName: captured.detectedUserName || '',
                },
                updatedAt: Date.now(),
            };
            return getStatus();
        } catch (err) {
            if (proxyConfigured && activeBrowser) {
                await activeBrowser.deleteTempProxy({
                    proxyName: TEMP_PROXY_NAME,
                    previousProvider: prevProxyInfo?.previousProvider || '',
                    previousProxyName: prevProxyInfo?.previousProxyName || '',
                }).catch(() => {});
            }
            if (!cancelled) {
                const cleanErr = summarizePlaywrightError(err?.message || String(err));
                setStep(`Error: ${cleanErr}`, state.progress, 'error');
                state.error = cleanErr;
            }
            return getStatus();
        } finally {
            await cleanup();
        }
    }

    function ackImport() {
        state = { ...state, capturedCard: null, consumed: true };
        return getStatus();
    }

    async function getSaucepanToken({ allowHeadlessRead = true, ignoreRunning = false } = {}) {
        if (saucepanAuthToken) return saucepanAuthToken;
        if (!allowHeadlessRead) return '';
        if (!sessions.saucepan?.loggedIn) return '';
        if (checkingSession || state.status === 'waiting_login') return '';
        if (!ignoreRunning && state.status === 'running') return '';
        try {
            await checkSession({ platform: 'saucepan', force: ignoreRunning });
        } catch { /* ignore */ }
        return saucepanAuthToken;
    }

    async function inspectSaucepanCompanion(urlOrId) {
        if (checkingSession || state.status === 'running' || state.status === 'waiting_login') return null;
        if (!sessions.saucepan?.loggedIn) return null;
        const key = String(urlOrId || '').trim().toLowerCase();
        if (!key) return null;
        if (previewCache.has(key)) return previewCache.get(key);

        const targetUrl = key.startsWith('http')
            ? String(urlOrId).trim()
            : `https://saucepan.ai/companion/${key}`;

        // Serialize preview navigations onto a single warm headless browser (45s idle timeout) for ~1.5s loads!
        const run = async () => {
            if (previewCache.has(key)) return previewCache.get(key);
            if (checkingSession || state.status === 'running' || state.status === 'waiting_login') return null;
            try {
                if (!previewBrowser || (typeof previewBrowser.isClosed === 'function' && previewBrowser.isClosed())) {
                    previewBrowser = await activeDriver.launch({ headless: true, platform: 'saucepan' });
                }
                bumpPreviewIdleTimer();
                await previewBrowser.navigate(targetUrl, { waitMs: 250 });
                const info = await previewBrowser.readSaucepanCompanionPage();
                if (info?._token) saucepanAuthToken = String(info._token);
                const userName = sessions.saucepan?.account?.displayName || '';
                const cleanInfo = {
                    name: info?.name || '',
                    avatarUrl: info?.avatarUrl || '',
                    creator: info?.creator || '',
                    tags: Array.isArray(info?.tags) ? info.tags : [],
                    descriptionPlain: info?.descriptionPlain || '',
                    startingMessages: Array.isArray(info?.startingMessages) ? [...info.startingMessages] : [],
                };
                if (userName && userName.length >= 2 && userName !== 'Saucepan User' && cleanInfo.startingMessages.length) {
                    const re = new RegExp(`(?<![A-Za-z0-9_])${userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'gi');
                    cleanInfo.startingMessages = cleanInfo.startingMessages.map(m => m.replace(re, '{{user}}'));
                }
                if (previewCache.size >= 80) {
                    const oldest = previewCache.keys().next().value;
                    if (oldest) previewCache.delete(oldest);
                }
                previewCache.set(key, cleanInfo);
                bumpPreviewIdleTimer();
                return cleanInfo;
            } catch {
                await closePreviewBrowser();
                return null;
            }
        };

        const p = previewQueue.then(run, run);
        previewQueue = p.catch(() => {});
        return await p;
    }

    return {
        startImport,
        cancel,
        getStatus,
        checkSession,
        openLoginWindow,
        clearSession,
        ackImport,
        getSaucepanToken,
        inspectSaucepanCompanion,
    };
}
