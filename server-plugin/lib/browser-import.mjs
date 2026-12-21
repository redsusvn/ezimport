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
import { parseJanitorCapturePayload, parseJanitorUrl } from './parser.mjs';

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

function getDefaultFingerprintPlatform() {
    if (process.platform === 'darwin') return 'macos';
    if (process.platform === 'linux') return 'linux';
    return 'windows';
}

/* ── Apostate Package & Binary Detection / 1-Click Installer ────────── */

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

    return {
        packageInstalled: pkgInstalled,
        version: pkgVersion,
        chromiumVersion,
        binaryInstalled: Boolean(binary?.found),
        binaryPath: binary?.path || null,
        binarySource: binary?.source || null,
        ready: Boolean(pkgInstalled && binary?.found),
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
    const current = await detectApostate(pluginRoot);

    if (!current.packageInstalled) {
        await runShellCommand(
            npmCmd,
            ['install', '@heretic-tech/apostate', '--no-audit', '--no-fund', '--loglevel=error'],
            pluginRoot,
            180_000
        );
    }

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
}

export function buildApostateLaunchOptions({ headless = true, fingerprint = DEFAULT_FINGERPRINT_SEED } = {}) {
    return {
        headless: Boolean(headless),
        fingerprint,
        fingerprintPlatform: getDefaultFingerprintPlatform(),
        geoip: false,
        args: [
            '--disable-web-security',
            '--allow-running-insecure-content',
            '--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults',
            '--no-first-run',
            '--no-default-browser-check',
        ],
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

export async function startLocalCaptureServer({ charName = '', meta = null } = {}) {
    const apiKey = 'jcap_' + crypto.randomBytes(18).toString('base64url');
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
            const parsed = parseJanitorCapturePayload(payload, charName, meta);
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
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for JanitorAI to send the prompt to local proxy (35s).')), timeoutMs)),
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
        async launch({ headless }) {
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

            const opts = buildApostateLaunchOptions({ headless });
            const context = await apostate.launchPersistentContext(profileDir, opts);
            let closed = false;
            context.on('close', () => { closed = true; });
            let page = context.pages()[0] || await context.newPage();
            page.setDefaultTimeout(20_000);

            async function attachCspBypass(targetPage) {
                try {
                    const cdp = await context.newCDPSession(targetPage);
                    await cdp.send('Page.setBypassCSP', { enabled: true });
                } catch { /* fallback to launch flags */ }
            }
            await attachCspBypass(page);
            context.on('page', (p) => { void attachCspBypass(p); });

            function getActivePage() {
                const openPages = context.pages().filter(p => !p.isClosed());
                if (openPages.length === 0) return null;
                const janitorPage = openPages.find(p => /janitorai\.com/i.test(p.url() || ''));
                page = janitorPage || openPages[openPages.length - 1];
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

                async navigate(url) {
                    const cur = getActivePage() || await context.newPage();
                    await cur.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
                    await sleep(1200);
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
                    const startNewBtn = cur.locator('button').filter({ hasText: /^start a new chat$/i }).first();
                    const chatWithBtn = cur.locator('button').filter({ hasText: /^chat with /i }).first();
                    const continueBtn = cur.locator('button').filter({ hasText: /^continue latest chat$/i }).first();

                    if (await startNewBtn.isVisible().catch(() => false)) {
                        await startNewBtn.click();
                    } else if (await chatWithBtn.isVisible().catch(() => false)) {
                        await chatWithBtn.click();
                    } else if (await continueBtn.isVisible().catch(() => false)) {
                        await continueBtn.click();
                    } else {
                        throw new Error('Could not find "Start a new chat" or "Chat with ..." button on character page.');
                    }

                    await cur.waitForURL(/\/chats\//, { timeout: 25_000 });
                    await cur.locator('textarea[placeholder*="Enter to send"]').first().waitFor({ state: 'visible', timeout: 25_000 });
                    await sleep(900);
                    return cur.url();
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
    profileDir = '',
    sessionFile = '',
    driver = null,
    loginPollMs = 1500,
    loginTimeoutMs = 5 * 60_000,
    settleAfterLoginMs = 2000,
} = {}) {
    const activeDriver = driver || createApostateDriver({ profileDir });
    let activeBrowser = null;
    let activeLocalServer = null;
    let cancelled = false;
    let checkingSession = false;

    function loadSavedSession() {
        const empty = {
            headlessReady: null,
            loggedIn: false,
            challenge: false,
            account: null,
            checkedAt: 0,
            error: '',
        };
        if (!sessionFile || !fs.existsSync(sessionFile)) return empty;
        try {
            const parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
            return { ...empty, ...parsed };
        } catch {
            return empty;
        }
    }

    function saveSession(next) {
        sessionInfo = { ...sessionInfo, ...next };
        if (!sessionFile) return;
        try {
            fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
            fs.writeFileSync(sessionFile, JSON.stringify(sessionInfo, null, 2), 'utf8');
        } catch { /* ignore */ }
    }

    let sessionInfo = loadSavedSession();

    let state = {
        status: 'idle',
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
            session: { ...sessionInfo },
            hasProfile: Boolean(profileDir && fs.existsSync(profileDir) && fs.readdirSync(profileDir).length > 0),
        };
    }

    async function cleanup() {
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

    async function checkSession({ force = false } = {}) {
        if (checkingSession) return { ...sessionInfo };
        if (!force && (state.status === 'running' || state.status === 'waiting_login')) {
            return { ...sessionInfo };
        }

        checkingSession = true;
        let browser = null;
        try {
            browser = await activeDriver.launch({ headless: true });
            await browser.navigate('https://janitorai.com/');
            const chk = await browser.checkLogin();
            saveSession({
                headlessReady: !chk?.challenge,
                loggedIn: Boolean(chk?.loggedIn),
                challenge: Boolean(chk?.challenge),
                account: chk?.loggedIn ? (chk.account || { username: 'JanitorAI User', displayName: 'JanitorAI User', initials: 'J' }) : null,
                checkedAt: Date.now(),
                error: chk?.challenge ? 'Apostate headless hit a browser verification screen (Cloudflare).' : '',
            });
            return { ...sessionInfo };
        } catch (err) {
            saveSession({
                headlessReady: false,
                loggedIn: false,
                challenge: false,
                account: null,
                checkedAt: Date.now(),
                error: err.message || 'Failed to launch Apostate headless.',
            });
            return { ...sessionInfo };
        } finally {
            checkingSession = false;
            if (browser) await browser.close().catch(() => {});
        }
    }

    async function openLoginWindow() {
        cancelled = false;
        // Update status synchronously BEFORE awaiting cleanup() so HTTP response immediately reflects waiting_login
        setStep('Opening Apostate browser window for JanitorAI login...', 20, 'waiting_login');
        await cleanup();

        let detectedInVisible = false;
        let visibleAccount = null;

        try {
            const browser = await activeDriver.launch({ headless: false });
            activeBrowser = browser;
            await browser.navigate('https://janitorai.com/');

            const deadline = Date.now() + loginTimeoutMs;
            while (!cancelled && Date.now() < deadline) {
                if (typeof browser.isClosed === 'function' && browser.isClosed()) {
                    break;
                }
                const chk = await browser.checkLogin({ waitForHydrationMs: 0 }).catch(() => ({ loggedIn: false }));
                if (chk?.loggedIn) {
                    detectedInVisible = true;
                    visibleAccount = chk.account || { username: 'JanitorAI User', displayName: 'JanitorAI User', initials: 'J' };
                    setStep(`Detected "@${visibleAccount.username}"! Flushing cookies & closing login window...`, 75, 'waiting_login');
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
        setStep('Verifying saved session in headless Apostate...', 90, 'running');
        const verified = await checkSession({ force: true });
        if (verified?.loggedIn) {
            const uname = verified.account?.username || visibleAccount?.username || 'JanitorAI User';
            setStep(`Verified "@${uname}" in headless Apostate! Ready for silent background auto-import.`, 100, 'idle');
            return { loggedIn: true, account: verified.account, verified: true };
        }

        if (detectedInVisible) {
            setStep(
                verified?.challenge
                    ? 'Logged in, but headless mode hit a verification screen. Try again or use Proxy (cloudflared).'
                    : 'Login window closed, but session did not persist in headless check. Please try logging in again.',
                0,
                'error'
            );
            state.error = verified?.error || 'Session did not persist after closing login window.';
            return { loggedIn: false, verified: false };
        }

        setStep('Login window closed before signing in.', 0, 'idle');
        return { loggedIn: false, verified: false };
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
        sessionInfo = {
            headlessReady: null,
            loggedIn: false,
            challenge: false,
            account: null,
            checkedAt: 0,
            error: '',
        };
        state = { ...state, status: 'idle', step: 'Saved JanitorAI login session cleared.', error: '', updatedAt: Date.now() };
        return getStatus();
    }

    async function startImport({ url, jannyMeta = null } = {}) {
        const cleanUrl = String(url || '').trim();
        const uInfo = parseJanitorUrl(cleanUrl);
        if (!uInfo) {
            throw new Error('Invalid JanitorAI character URL.');
        }
        const targetUrl = cleanUrl.startsWith('http')
            ? cleanUrl.replace('jannyai.com', 'janitorai.com')
            : `https://janitorai.com/characters/${uInfo.uuid}`;

        cancelled = false;
        const startTime = Date.now();
        // Set running state synchronously BEFORE awaiting cleanup() so POST /browser-import/start returns status='running' immediately for realtime UI polling!
        state = {
            status: 'running',
            step: 'Checking JanitorAI login session in background (Apostate headless)...',
            stepKey: 'session',
            progress: 10,
            startedAt: startTime,
            logs: [{ ts: startTime, pct: 10, text: 'Checking JanitorAI login session in background (Apostate headless)...' }],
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

        let proxyConfigured = false;
        let prevProxyInfo = null;

        try {
            let browser = await activeDriver.launch({ headless: true });
            activeBrowser = browser;
            // Always check login session on https://janitorai.com/ first (fastest & most reliable auth check)
            await browser.navigate('https://janitorai.com/');

            let loginState = await browser.checkLogin();
            if (loginState?.loggedIn) {
                saveSession({
                    headlessReady: true,
                    loggedIn: true,
                    challenge: false,
                    account: loginState.account || sessionInfo.account || { username: 'JanitorAI User', displayName: 'JanitorAI User', initials: 'J' },
                    checkedAt: Date.now(),
                    error: '',
                });
            }
            if (!loginState?.loggedIn) {
                await browser.close();
                activeBrowser = null;
                if (cancelled) return getStatus();

                setStep(
                    loginState?.challenge
                        ? 'JanitorAI requires browser verification / login — please complete it in the opened Apostate window (it will hide automatically)...'
                        : 'Not logged in or session expired — please sign in via the opened Apostate window (it will hide automatically once logged in)...',
                    20,
                    'waiting_login'
                );

                browser = await activeDriver.launch({ headless: false });
                activeBrowser = browser;
                await browser.navigate('https://janitorai.com/');

                const deadline = Date.now() + loginTimeoutMs;
                let ok = false;
                let visibleLogin = null;
                while (!cancelled && Date.now() < deadline) {
                    if (typeof browser.isClosed === 'function' && browser.isClosed()) {
                        throw new Error('Login window was closed before signing in.');
                    }
                    const chk = await browser.checkLogin({ waitForHydrationMs: 0 }).catch(() => ({ loggedIn: false }));
                    if (chk?.loggedIn) {
                        ok = true;
                        visibleLogin = chk;
                        break;
                    }
                    await sleep(loginPollMs);
                }
                if (cancelled) return getStatus();
                if (!ok) throw new Error('Timed out waiting for JanitorAI login (5 minutes).');

                setStep('Login detected! Saving session, hiding window, and continuing in background...', 35, 'running');
                if (settleAfterLoginMs > 0) await sleep(settleAfterLoginMs);
                await browser.close();
                activeBrowser = null;

                browser = await activeDriver.launch({ headless: true });
                activeBrowser = browser;
                await browser.navigate('https://janitorai.com/');
                const recheck = await browser.checkLogin();
                if (!recheck?.loggedIn) {
                    saveSession({
                        headlessReady: false,
                        loggedIn: true,
                        challenge: Boolean(recheck?.challenge),
                        account: visibleLogin?.account || sessionInfo.account,
                        checkedAt: Date.now(),
                        error: 'Headless mode hit a browser verification challenge.',
                    });
                    throw new Error('Session saved, but headless mode hit a browser verification check. Please try again or use the Proxy (cloudflared) tab.');
                }
                saveSession({
                    headlessReady: true,
                    loggedIn: true,
                    challenge: false,
                    account: recheck.account || visibleLogin?.account || sessionInfo.account,
                    checkedAt: Date.now(),
                    error: '',
                });
            }

            if (cancelled) return getStatus();

            setStep('Session active! Opening character page...', 40, 'running', 'read');
            await browser.navigate(targetUrl);

            setStep('Reading character details from JanitorAI...', 45, 'running', 'read');
            const charInfo = await browser.readCharPage();
            if (charInfo?.proxyAllowed === false) {
                throw new Error('This character has "proxy not allowed" on JanitorAI and cannot be imported via Proxy.');
            }
            const resolvedName = charInfo?.name || jannyMeta?.name || 'JanitorAI Character';
            const resolvedAvatar = charInfo?.avatarUrl || jannyMeta?.avatar_url || '';
            state.charName = resolvedName;
            state.avatarUrl = resolvedAvatar;

            setStep('Starting local capture proxy (127.0.0.1)...', 52, 'running', 'local_proxy');
            const localSrv = await startLocalCaptureServer({
                charName: resolvedName,
                meta: {
                    name: resolvedName,
                    creator: charInfo?.creator || jannyMeta?.creator || 'JanitorAI',
                    avatar_url: resolvedAvatar,
                    janitor_url: targetUrl,
                    description_plain: jannyMeta?.description_plain || '',
                    topics: jannyMeta?.topics || ['JanitorAI'],
                },
            });
            activeLocalServer = localSrv;

            setStep(`Starting new chat with "${resolvedName}"...`, 60, 'running', 'chat');
            await browser.startNewChat();
            if (cancelled) return getStatus();

            setStep('Adding temporary localhost proxy (ezimport-temp) and saving...', 70, 'running', 'proxy_cfg');
            prevProxyInfo = await browser.configureTempProxy({
                proxyName: TEMP_PROXY_NAME,
                proxyUrl: localSrv.proxyUrl,
                apiKey: localSrv.apiKey,
                modelName: localSrv.modelName,
            });
            proxyConfigured = true;

            setStep('Reloading chat page to apply proxy settings...', 78, 'running', 'reload');
            await browser.reload();
            if (cancelled) return getStatus();

            setStep('Sending message to capture full character definition...', 85, 'running', 'capture');
            await browser.sendChatMessage('hi');
            let captured = null;
            try {
                captured = await localSrv.waitForCapture(12_000);
            } catch {
                // Retry once if chat composer hadn't finished binding on first click
                if (!cancelled && typeof browser.retrySendIfNeeded === 'function') {
                    setStep('Retrying chat message to trigger local proxy capture...', 87, 'running', 'capture');
                    await browser.retrySendIfNeeded('hello');
                }
                captured = await localSrv.waitForCapture(25_000);
            }

            setStep('Character captured! Deleting temporary proxy (ezimport-temp)...', 93, 'running', 'cleanup');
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
                    personaChars: captured.persona.length,
                    scenarioChars: captured.scenario.length,
                    examplesChars: captured.examples.length,
                    greetingChars: captured.greeting.length,
                    detectedUserName: captured.detectedUserName,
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
                const cleanErr = stripAnsi(err?.message || String(err));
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

    return { startImport, cancel, getStatus, checkSession, openLoginWindow, clearSession, ackImport };
}
