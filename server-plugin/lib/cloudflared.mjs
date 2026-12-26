/**
 * Cloudflared detector, automatic installer, and JanitorAI Proxy Capture lifecycle manager.
 * Guarantees cloudflared & the local capture HTTP server automatically stop after import completes.
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { parseJanitorCapturePayload, parseSaucepanCapturePayload } from './parser.mjs';

const MODEL_ID = 'ezimport-capture';

export function getCloudflaredDownloadInfo(platform = process.platform, arch = process.arch) {
    const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
    if (platform === 'win32') {
        const asset = arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
        return { url: `${base}/${asset}`, filename: 'cloudflared.exe', archive: false };
    }
    if (platform === 'linux') {
        const map = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' };
        const a = map[arch] || 'amd64';
        return { url: `${base}/cloudflared-linux-${a}`, filename: 'cloudflared', archive: false };
    }
    if (platform === 'darwin') {
        const a = arch === 'arm64' ? 'arm64' : 'amd64';
        return { url: `${base}/cloudflared-darwin-${a}.tgz`, filename: 'cloudflared', archive: true };
    }
    throw new Error(`Unsupported platform: ${platform}/${arch}`);
}

export function findCloudflared(binDir) {
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const candidates = [];
    if (binDir) candidates.push(path.join(binDir, exeName));

    if (process.platform === 'win32') {
        candidates.push(
            'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
            'C:\\Program Files\\cloudflared\\cloudflared.exe',
        );
    }

    for (const c of candidates) {
        if (fs.existsSync(c)) {
            return { found: true, path: c, source: binDir && c.startsWith(binDir) ? 'local' : 'system' };
        }
    }

    // Check PATH via `where` / `which`
    try {
        const cmd = process.platform === 'win32' ? 'where' : 'which';
        const out = execFileSync(cmd, ['cloudflared'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const first = out.split(/\r?\n/)[0]?.trim();
        if (first && fs.existsSync(first)) {
            return { found: true, path: first, source: 'path' };
        }
    } catch { /* not in PATH */ }

    return { found: false, path: null, source: null };
}

export function getCloudflaredVersion(binaryPath) {
    if (!binaryPath) return '';
    try {
        return execFileSync(binaryPath, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch {
        return '';
    }
}

export async function installCloudflared(binDir) {
    const info = getCloudflaredDownloadInfo();
    if (info.archive) {
        throw new Error('macOS requires `brew install cloudflared` (archive download not auto-extracted).');
    }
    fs.mkdirSync(binDir, { recursive: true });
    const targetPath = path.join(binDir, info.filename);
    const tmpPath = targetPath + '.download';

    const res = await fetch(info.url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'SillyTavern-ezimport' },
    });
    if (!res.ok) {
        throw new Error(`Tải cloudflared thất bại (HTTP ${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_000_000) {
        throw new Error('File cloudflared tải về không hợp lệ (kích thước quá nhỏ).');
    }
    fs.writeFileSync(tmpPath, buf);
    if (process.platform !== 'win32') {
        fs.chmodSync(tmpPath, 0o755);
    }
    fs.renameSync(tmpPath, targetPath);
    const version = getCloudflaredVersion(targetPath);
    return { path: targetPath, version };
}

export async function startSshFallbackTunnel(localPort, { spawnFn = spawn, timeoutMs = 15_000 } = {}) {
    let proc = null;
    let stopped = false;

    const stop = async () => {
        if (stopped) return;
        stopped = true;
        if (proc) {
            const p = proc;
            proc = null;
            try { p.kill('SIGTERM'); } catch { /* ignore */ }
            setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, 1200).unref?.();
        }
    };

    const tunnelUrl = await new Promise((resolve, reject) => {
        proc = spawnFn('ssh', [
            '-o', 'StrictHostKeyChecking=no',
            '-o', 'UserKnownHostsFile=/dev/null',
            '-o', 'ConnectTimeout=8',
            '-o', 'ServerAliveInterval=15',
            '-R', `80:127.0.0.1:${localPort}`,
            'nokey@localhost.run',
            '--', '--output', 'json',
        ], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let settled = false;
        let logs = '';

        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                reject(new Error(`Timed out waiting for SSH fallback tunnel (${Math.round(timeoutMs / 1000)}s).`));
            }
        }, timeoutMs);

        const onChunk = (buf) => {
            const s = buf.toString('utf8');
            logs += s;
            const jsonMatch = s.match(/"address"\s*:\s*"([a-z0-9.-]+\.[a-z]{2,})"/i);
            const urlMatch = jsonMatch ? `https://${jsonMatch[1]}` : (s.match(/https:\/\/[a-z0-9-]+\.(?:app\.)?lhr\.life/i)?.[0] || '');
            if (urlMatch && !settled) {
                settled = true;
                clearTimeout(timer);
                resolve(urlMatch);
            }
        };

        proc.stdout?.on('data', onChunk);
        proc.stderr?.on('data', onChunk);
        proc.on('error', (err) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(err);
            }
        });
        proc.on('exit', (code) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(`SSH fallback tunnel exited early (code ${code}). ${logs.slice(-200)}`));
            }
        });
    }).catch(async (err) => {
        await stop();
        throw err;
    });

    if (spawnFn === spawn) {
        const probeDeadline = Date.now() + 5_000;
        while (Date.now() < probeDeadline) {
            try {
                const r = await fetch(`${tunnelUrl}/v1/models`, { signal: AbortSignal.timeout(2000) });
                if (r.ok) break;
            } catch { /* wait */ }
            await new Promise(r => setTimeout(r, 400));
        }
    }

    return {
        provider: 'localhost.run',
        tunnelUrl,
        proxyUrl: `${tunnelUrl}/v1/chat/completions`,
        publicProxyUrl: `${tunnelUrl}/v1/chat/completions`,
        stop,
    };
}

let cloudflaredRateLimitedUntil = 0;

export async function startQuickTunnel(localPort, { binDir = '', cloudflaredPath = null, spawnFn = spawn, timeoutMs = 25_000, allowSshFallback = true } = {}) {
    const cfBin = cloudflaredPath || findCloudflared(binDir).path;
    if (!cfBin || (allowSshFallback && spawnFn === spawn && Date.now() < cloudflaredRateLimitedUntil)) {
        if (allowSshFallback && spawnFn === spawn) {
            return await startSshFallbackTunnel(localPort, { spawnFn });
        }
        if (!cfBin) {
            throw new Error('cloudflared is not installed yet. Click "Install cloudflared" or "1-Click Install Missing" first.');
        }
    }

    let proc = null;
    let stopped = false;

    const stop = async () => {
        if (stopped) return;
        stopped = true;
        if (proc) {
            const p = proc;
            proc = null;
            try { p.kill('SIGTERM'); } catch { /* ignore */ }
            setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref?.();
        }
    };

    try {
        const tunnelUrl = await new Promise((resolve, reject) => {
            proc = spawnFn(cfBin, ['tunnel', '--url', `http://127.0.0.1:${localPort}`, '--no-autoupdate'], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            let settled = false;
            let logs = '';

            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    reject(new Error(`Timed out waiting for cloudflared tunnel URL (${Math.round(timeoutMs / 1000)}s).`));
                }
            }, timeoutMs);

            const onChunk = (buf) => {
                const s = buf.toString('utf8');
                logs += s;
                const m = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
                if (m && !settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(m[0]);
                }
            };

            proc.stdout?.on('data', onChunk);
            proc.stderr?.on('data', onChunk);
            proc.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            });
            proc.on('exit', (code) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    if (/429 Too Many Requests|error code:\s*1015/i.test(logs)) {
                        cloudflaredRateLimitedUntil = Date.now() + 5 * 60_000;
                        reject(new Error('Cloudflare Quick Tunnel rate-limited (429 Too Many Requests). Please wait ~60 seconds and try again.'));
                    } else {
                        reject(new Error(`cloudflared exited early (code ${code}). ${logs.slice(-240)}`));
                    }
                }
            });
        });

        // Wait briefly for Cloudflare quick-tunnel DNS & routing to become reachable (real tunnels only)
        if (spawnFn === spawn) {
            const probeDeadline = Date.now() + 6_000;
            while (Date.now() < probeDeadline) {
                try {
                    const r = await fetch(`${tunnelUrl}/v1/models`, { signal: AbortSignal.timeout(2000) });
                    if (r.ok) break;
                } catch { /* DNS propagating */ }
                await new Promise(r => setTimeout(r, 450));
            }
        }

        return {
            provider: 'cloudflared',
            tunnelUrl,
            proxyUrl: `${tunnelUrl}/v1/chat/completions`,
            publicProxyUrl: `${tunnelUrl}/v1/chat/completions`,
            stop,
        };
    } catch (cfErr) {
        await stop();
        // Automatically fall back to built-in SSH tunnel (localhost.run) if cloudflared is rate-limited (429) or fails!
        if (allowSshFallback && spawnFn === spawn) {
            try {
                return await startSshFallbackTunnel(localPort, { spawnFn });
            } catch {
                // Throw original cloudflared error if SSH fallback also unavailable
            }
        }
        throw cfErr;
    }
}

function generateCaptureApiKey() {
    return 'jcap_' + crypto.randomBytes(18).toString('base64url');
}

function constTimeEq(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ba.length === 0 || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function corsHeaders(req, extra = {}) {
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
        'Access-Control-Max-Age': '86400',
        ...extra,
    };
}

function sendOpenAiReply(req, res, stream, model, text, onDone) {
    const id = 'chatcmpl-' + crypto.randomBytes(6).toString('hex');
    const created = Math.floor(Date.now() / 1000);
    if (onDone) res.once('finish', onDone);

    if (stream) {
        const c1 = { id, object: 'chat.completion.chunk', created, model: model || MODEL_ID, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] };
        const c2 = { id, object: 'chat.completion.chunk', created, model: model || MODEL_ID, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
        res.writeHead(200, corsHeaders(req, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
        }));
        res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
        return;
    }

    res.writeHead(200, corsHeaders(req, { 'Content-Type': 'application/json; charset=utf-8' }));
    res.end(JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model: model || MODEL_ID,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 24, total_tokens: 25 },
    }));
}

export function createCaptureManager({ binDir = '', cloudflaredPath = null, spawnFn = spawn, ttlMs = 15 * 60_000 } = {}) {
    let activeServer = null;
    let activeProc = null;
    let activeTimer = null;
    let state = {
        status: 'idle', // idle | starting | waiting | captured | stopped | expired | error
        platform: 'janitor', // janitor | saucepan
        providerName: 'ezimport-temp',
        tunnelRunning: false,
        tunnelUrl: '',
        proxyUrl: '',
        modelName: MODEL_ID,
        apiKey: '',
        localPort: 0,
        charName: '',
        meta: null,
        expiresAt: 0,
        capturedCard: null,
        capturedStats: null,
        consumed: false,
        error: '',
    };

    async function stopInfrastructure() {
        if (activeTimer) {
            clearTimeout(activeTimer);
            activeTimer = null;
        }
        if (activeProc) {
            const proc = activeProc;
            activeProc = null;
            try { proc.kill('SIGTERM'); } catch { /* ignore */ }
            setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref?.();
        }
        if (activeServer) {
            const srv = activeServer;
            activeServer = null;
            await new Promise(resolve => {
                try { srv.close(() => resolve()); } catch { resolve(); }
            });
        }
        state.tunnelRunning = false;
    }

    async function stop(reason = 'stopped') {
        await stopInfrastructure();
        if (state.status === 'waiting' || state.status === 'starting') {
            state.status = reason;
            state.apiKey = '';
        }
        return getStatus();
    }

    function getStatus() {
        if (state.status === 'waiting' && state.expiresAt && Date.now() > state.expiresAt) {
            state.status = 'expired';
            state.apiKey = '';
            void stopInfrastructure();
        }
        return {
            status: state.status,
            platform: state.platform || 'janitor',
            providerName: state.providerName || 'ezimport-temp',
            tunnelRunning: state.tunnelRunning,
            tunnelUrl: state.tunnelUrl,
            proxyUrl: state.proxyUrl,
            modelName: state.modelName,
            apiKey: state.status === 'waiting' ? state.apiKey : '',
            localPort: state.localPort,
            charName: state.charName,
            avatarUrl: state.meta?.avatar_url || '',
            janitorUrl: state.meta?.janitor_url || '',
            saucepanUrl: state.meta?.saucepan_url || '',
            expiresAt: state.expiresAt,
            capturedCard: state.capturedCard,
            capturedStats: state.capturedStats,
            consumed: Boolean(state.consumed),
            error: state.error,
        };
    }

    async function start({ charName = '', meta = null, platform = 'janitor' } = {}) {
        await stopInfrastructure();

        const cfBin = cloudflaredPath || findCloudflared(binDir).path;
        if (!cfBin) {
            throw new Error('cloudflared is not installed yet. Click "Install cloudflared" first.');
        }

        const plat = platform === 'saucepan' ? 'saucepan' : 'janitor';
        const apiKey = generateCaptureApiKey();
        const expiresAt = Date.now() + ttlMs;

        state = {
            status: 'starting',
            platform: plat,
            providerName: 'ezimport-temp',
            tunnelRunning: false,
            tunnelUrl: '',
            proxyUrl: '',
            modelName: MODEL_ID,
            apiKey,
            localPort: 0,
            charName: String(meta?.name || charName || '').trim(),
            meta,
            expiresAt,
            capturedCard: null,
            capturedStats: null,
            consumed: false,
            error: '',
        };

        // 1. Start isolated local HTTP capture server on 127.0.0.1:0
        const server = http.createServer((req, res) => {
            if (req.method === 'OPTIONS') {
                res.writeHead(204, corsHeaders(req));
                res.end();
                return;
            }

            const pathname = (req.url || '/').split('?')[0];
            if (req.method === 'GET' && /\/models\/?$/i.test(pathname)) {
                res.writeHead(200, corsHeaders(req, { 'Content-Type': 'application/json' }));
                res.end(JSON.stringify({
                    object: 'list',
                    data: [{ id: MODEL_ID, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'ezimport' }],
                }));
                return;
            }

            if (req.method !== 'POST') {
                res.writeHead(405, corsHeaders(req, { 'Content-Type': 'application/json' }));
                res.end(JSON.stringify({ error: { message: 'Method not allowed' } }));
                return;
            }

            if (state.status !== 'waiting') {
                res.writeHead(410, corsHeaders(req, { 'Content-Type': 'application/json' }));
                res.end(JSON.stringify({ error: { message: 'This one-time capture session has already ended.' } }));
                return;
            }

            const authHdr = String(req.headers.authorization || '').trim();
            const providedKey = authHdr.toLowerCase().startsWith('bearer ')
                ? authHdr.slice(7).trim()
                : String(req.headers['x-api-key'] || authHdr).trim();

            if (!constTimeEq(providedKey, state.apiKey)) {
                res.writeHead(401, corsHeaders(req, { 'Content-Type': 'application/json' }));
                res.end(JSON.stringify({ error: { message: 'Invalid one-time capture API key.' } }));
                return;
            }

            let rawBody = '';
            let aborted = false;
            req.on('data', chunk => {
                rawBody += chunk.toString('utf8');
                if (rawBody.length > 3_000_000) {
                    aborted = true;
                    res.writeHead(413, corsHeaders(req, { 'Content-Type': 'application/json' }));
                    res.end(JSON.stringify({ error: { message: 'Payload too large' } }));
                    req.destroy();
                }
            });

            req.on('end', () => {
                if (aborted) return;
                let payload;
                try {
                    payload = JSON.parse(rawBody);
                } catch {
                    res.writeHead(400, corsHeaders(req, { 'Content-Type': 'application/json' }));
                    res.end(JSON.stringify({ error: { message: 'Invalid JSON payload' } }));
                    return;
                }

                const parsed = state.platform === 'saucepan'
                    ? parseSaucepanCapturePayload(payload, state.charName, state.meta)
                    : parseJanitorCapturePayload(payload, state.charName, state.meta);
                if (parsed.isPing) {
                    sendOpenAiReply(
                        req,
                        res,
                        Boolean(payload?.stream),
                        payload?.model,
                        'Proxy connection OK! Now save the provider, open a new chat, select this provider, and send any message to import into SillyTavern.'
                    );
                    return;
                }

                // Captured! Mark done, burn key, reply, then immediately shut down cloudflared + local server.
                state.status = 'captured';
                state.apiKey = '';
                state.charName = parsed.charName;
                state.capturedCard = parsed.card;
                state.capturedStats = {
                    charName: parsed.charName,
                    personaChars: (parsed.persona || '').length,
                    personalityChars: (parsed.personality || '').length,
                    scenarioChars: (parsed.scenario || '').length,
                    examplesChars: (parsed.examples || '').length,
                    greetingChars: (parsed.greeting || '').length,
                    systemPromptChars: (parsed.extraSys || '').length,
                    postHistoryChars: (parsed.postHistory || '').length,
                    creatorNotesChars: (parsed.card?.data?.creator_notes || '').length,
                    detectedUserName: parsed.detectedUserName || '',
                };

                sendOpenAiReply(
                    req,
                    res,
                    Boolean(payload?.stream),
                    payload?.model,
                    `✅ Imported "${parsed.charName}" into SillyTavern (ezimport)! Cloudflared tunnel and one-time API key have automatically stopped.`,
                    () => {
                        setTimeout(() => { void stopInfrastructure(); }, 30);
                    }
                );
            });
        });

        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve());
        });
        activeServer = server;
        const addr = server.address();
        state.localPort = typeof addr === 'object' && addr ? addr.port : 0;

        // 2. Spawn cloudflared quick tunnel and wait for https://*.trycloudflare.com
        const tunnelUrl = await new Promise((resolve, reject) => {
            const proc = spawnFn(cfBin, ['tunnel', '--url', `http://127.0.0.1:${state.localPort}`, '--no-autoupdate'], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            activeProc = proc;
            let settled = false;
            let logs = '';

            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    reject(new Error('Quá thời gian chờ cloudflared tạo đường dẫn tunnel (25s).'));
                }
            }, 25_000);

            const onChunk = (buf) => {
                const s = buf.toString('utf8');
                logs += s;
                const m = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
                if (m && !settled) {
                    settled = true;
                    clearTimeout(timeout);
                    resolve(m[0]);
                }
            };

            proc.stdout?.on('data', onChunk);
            proc.stderr?.on('data', onChunk);
            proc.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timeout);
                    reject(err);
                }
            });
            proc.on('exit', (code) => {
                state.tunnelRunning = false;
                if (!settled) {
                    settled = true;
                    clearTimeout(timeout);
                    reject(new Error(`cloudflared thoát sớm (code ${code}). ${logs.slice(-240)}`));
                }
            });
        }).catch(async (err) => {
            state.status = 'error';
            state.error = err.message;
            await stopInfrastructure();
            throw err;
        });

        state.tunnelUrl = tunnelUrl;
        state.proxyUrl = `${tunnelUrl}/v1/chat/completions`;
        state.tunnelRunning = true;
        state.status = 'waiting';

        activeTimer = setTimeout(() => {
            if (state.status === 'waiting') {
                void stop('expired');
            }
        }, ttlMs);
        activeTimer.unref?.();

        return getStatus();
    }

    function ackCapture() {
        state.capturedCard = null;
        state.consumed = true;
        return getStatus();
    }

    return { start, stop, getStatus, ackCapture };
}
