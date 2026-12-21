/**
 * ezimport — SillyTavern UI Extension (English default)
 * - Icon placed natively inside the Character List panel (#rm_buttons_container)
 * - Automatic Resource Readiness Check on open + 1-Click Install & Setup Browser (Patchright)
 * - Tab 1: Discover AI Characters (Chub.ai, CharaVault, HuggingFace, JanitorAI) with 1-click Import & Chat
 * - Tab 2: JanitorAI Auto Import via Patchright (headless background + visible login handoff + localhost proxy + auto delete temp proxy)
 * - Tab 3: JanitorAI Manual Proxy via cloudflared (auto-shutdown after import) + Troubleshoot guide
 */

import { importCardToSillyTavern } from './lib/importer.js';

const EXTENSION_FOLDER = new URL('.', import.meta.url).pathname
    .replace(/^.*\/scripts\/extensions\//, '')
    .replace(/\/$/, '');

const API_BASE = '/api/plugins/ezimport';
const CSP_EXT_URL = 'https://chromewebstore.google.com/detail/disable-content-security/eckgajjlhojckchohogcblfjhpfdmoge';

const state = {
    tab: 'discover',
    page: 1,
    items: [],
    loading: false,
    tagsLoaded: false,
    previewData: null,
    pollTimer: null,
    autoPollTimer: null,
    importedCaptureKey: localStorage.getItem('ezimport_last_cap_sig') || '',
    importedAutoKey: localStorage.getItem('ezimport_last_auto_sig') || '',
    lastResources: null,
    wasAutoBusy: false,
};

function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function authHeaders(json = true) {
    const ctx = SillyTavern.getContext();
    const hdrs = ctx.getRequestHeaders ? ctx.getRequestHeaders() : {};
    return json ? { ...hdrs, 'Content-Type': 'application/json' } : hdrs;
}

async function apiGet(path) {
    const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders(false) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

async function apiPost(path, body = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

function toast(type, msg) {
    if (window.toastr && typeof window.toastr[type] === 'function') {
        window.toastr[type](msg, 'ezimport');
    } else {
        console.log(`[ezimport:${type}]`, msg);
    }
}

async function copyText(val, label) {
    if (!val) return;
    try {
        await navigator.clipboard.writeText(val);
        toast('success', `Copied ${label}`);
    } catch {
        toast('info', `Please copy manually: ${val}`);
    }
}

function buildModalHtml() {
    return `
<div id="ezimport-backdrop">
  <div class="ez-modal" role="dialog" aria-label="ezimport">
    <div class="ez-header">
      <div class="ez-brand">
        <i class="fa-solid fa-compass" style="color:#818cf8;"></i>
        <span>ezimport</span>
        <button type="button" id="ez-res-pill" class="ez-res-pill" title="Check & setup required resources (Apostate Browser / cloudflared)">
          <span class="ez-status-dot"></span>
          <span>Checking resources...</span>
        </button>
        <button type="button" id="ez-header-login-btn" class="ez-btn ez-btn-success ez-btn-sm" style="display:none;" title="Open browser window to log into JanitorAI">
          <i class="fa-solid fa-right-to-bracket"></i> Log in to JanitorAI
        </button>
      </div>
      <div class="ez-tabs">
        <button type="button" class="ez-tab ez-active" data-ez-tab="discover">
          <i class="fa-solid fa-compass"></i> Discover
        </button>
        <button type="button" class="ez-tab" data-ez-tab="auto">
          <i class="fa-solid fa-robot"></i> JanitorAI Auto Import
        </button>
        <button type="button" class="ez-tab" data-ez-tab="capture">
          <i class="fa-solid fa-cloud-arrow-down"></i> Proxy (cloudflared)
        </button>
      </div>
      <button type="button" class="ez-close" id="ez-close-btn" title="Close">✕</button>
    </div>

    <!-- Live Global Import Progress Bar (visible across all tabs while running) -->
    <div id="ez-global-progress" class="ez-global-progress">
      <i class="fa-solid fa-spinner fa-spin" style="color:#a5b4fc;"></i>
      <span id="ez-global-step" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Importing...</span>
      <span id="ez-global-pct" class="ez-pct-badge">0%</span>
      <button type="button" class="ez-btn ez-btn-sm" id="ez-global-view-btn">View</button>
    </div>

    <!-- Missing Resources 1-Click Install Banner -->
    <div id="ez-res-banner" class="ez-res-banner">
      <div id="ez-res-banner-text">
        <i class="fa-solid fa-circle-exclamation"></i> Missing required resources for ezimport.
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <button type="button" class="ez-btn ez-btn-warn ez-btn-sm" id="ez-install-all-btn">
          <i class="fa-solid fa-bolt"></i> 1-Click Install Missing
        </button>
        <button type="button" class="ez-btn ez-btn-sm" id="ez-res-details-btn">Details</button>
      </div>
    </div>

    <!-- Expandable Resource Manager Drawer -->
    <div id="ez-res-drawer" class="ez-res-drawer">
      <div class="ez-res-items">
        <div class="ez-res-card">
          <div>
            <div style="font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px;">
              <span id="ez-res-br-dot" class="ez-status-dot"></span> Apostate Browser
            </div>
            <div id="ez-res-br-info" style="font-size:11.5px;opacity:0.75;margin-top:2px;">Checking...</div>
          </div>
          <button type="button" class="ez-btn ez-btn-primary ez-btn-sm" id="ez-res-br-install">Setup Browser</button>
        </div>
        <div class="ez-res-card">
          <div>
            <div style="font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px;">
              <span id="ez-res-cf-dot" class="ez-status-dot"></span> Cloudflared Tunnel
            </div>
            <div id="ez-res-cf-info" style="font-size:11.5px;opacity:0.75;margin-top:2px;">Checking...</div>
          </div>
          <button type="button" class="ez-btn ez-btn-primary ez-btn-sm" id="ez-res-cf-install">Install cloudflared</button>
        </div>
      </div>
    </div>

    <div class="ez-body">
      <!-- TAB 1: DISCOVER -->
      <div class="ez-panel ez-active" id="ez-panel-discover">
        <div class="ez-url-bar">
          <i class="fa-solid fa-link" style="color:#818cf8;"></i>
          <input id="ez-direct-url" class="ez-input ez-input-grow" type="text" placeholder="Paste a Chub.ai or JanitorAI character URL (https://janitorai.com/characters/...) to import directly..." />
          <button type="button" class="ez-btn ez-btn-primary" id="ez-direct-import-btn">
            <i class="fa-solid fa-download"></i> Import &amp; Chat
          </button>
        </div>

        <div class="ez-toolbar">
          <input id="ez-q" class="ez-input ez-input-grow" type="text" placeholder="Search AI characters (name, anime, genre, OC)..." />
          <input id="ez-user" class="ez-input" style="width:140px;" type="text" placeholder="Creator (optional)" />
          <select id="ez-source" class="ez-select">
            <option value="all">All Sources</option>
            <option value="chub">Chub.ai</option>
            <option value="janitor">JanitorAI (JannyAI)</option>
            <option value="charavault">CharaVault</option>
            <option value="huggingface">HuggingFace Mirror</option>
          </select>
          <select id="ez-tag" class="ez-select">
            <option value="">All Tags</option>
          </select>
          <select id="ez-sort" class="ez-select">
            <option value="random">Random</option>
            <option value="star_count">Most Stars</option>
            <option value="download_count">Most Downloads</option>
            <option value="last_activity_at">Recently Updated</option>
          </select>
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;">
            <input type="checkbox" id="ez-nsfw" /> NSFW
          </label>
          <button type="button" class="ez-btn ez-btn-primary" id="ez-search-btn">
            <i class="fa-solid fa-magnifying-glass"></i> Search
          </button>
          <button type="button" class="ez-btn" id="ez-shuffle-btn" title="Shuffle results">
            <i class="fa-solid fa-shuffle"></i>
          </button>
        </div>

        <div id="ez-discover-notice" class="ez-notice" style="display:none;"></div>
        <div class="ez-meta-bar">
          <span id="ez-discover-meta">Ready to discover AI characters...</span>
          <span style="opacity:0.7;">JanitorAI cards support 1-click background Auto Import via Patchright (no cloudflared needed).</span>
        </div>

        <div id="ez-grid" class="ez-grid"></div>

        <div class="ez-pager">
          <button type="button" class="ez-btn ez-btn-sm" id="ez-prev-page">← Previous</button>
          <span id="ez-page-label" style="font-size:12.5px;">Page 1</span>
          <button type="button" class="ez-btn ez-btn-sm" id="ez-next-page">Next →</button>
        </div>
      </div>

      <!-- TAB 2: JANITORAI AUTO IMPORT (PATCHRIGHT HEADLESS, LOCALHOST PROXY) -->
      <div class="ez-panel" id="ez-panel-auto">
        <div class="ez-capture-grid">
          <div>
            <!-- Apostate Headless Browser Status Card -->
            <div class="ez-box">
              <h3><i class="fa-brands fa-chrome" style="color:#818cf8;"></i> Apostate Browser Status (Headless)</h3>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                <div style="font-size:13px;min-width:0;flex:1;">
                  <div style="display:flex;align-items:center;gap:7px;">
                    <span id="ez-hl-dot" class="ez-status-dot"></span>
                    <strong id="ez-hl-status-text">Checking Apostate browser...</strong>
                  </div>
                  <div id="ez-hl-detail" style="font-size:11.5px;opacity:0.75;margin-top:3px;word-break:break-all;"></div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button type="button" class="ez-btn ez-btn-sm" id="ez-hl-check-btn">
                    <i class="fa-solid fa-stethoscope"></i> Check Headless
                  </button>
                  <button type="button" class="ez-btn ez-btn-primary ez-btn-sm" id="ez-hl-install-btn">
                    <i class="fa-solid fa-wrench"></i> Setup Browser
                  </button>
                </div>
              </div>
            </div>

            <div class="ez-box">
              <h3><i class="fa-solid fa-robot" style="color:#818cf8;"></i> JanitorAI Auto Import (Background — No cloudflared)</h3>
              <p style="font-size:12.5px;opacity:0.82;margin:0 0 12px;line-height:1.5;">
                Launches Apostate headless (C++-patched Chromium, CORS &amp; CSP disabled), checks your JanitorAI session, only opens a visible window if login is needed (auto-hides once logged in), then starts a new chat, adds a temporary <code>127.0.0.1</code> proxy, captures the full prompt, and <strong>automatically deletes the temporary proxy</strong> afterward.
              </p>
              <div class="ez-kv">
                <label>JanitorAI URL</label>
                <input id="ez-auto-url" class="ez-input" type="text" placeholder="https://janitorai.com/characters/..." />
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;flex-wrap:wrap;">
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;">
                  <input type="checkbox" id="ez-auto-open-chat" checked /> Open chat immediately after import
                </label>
                <div style="display:flex;gap:8px;">
                  <button type="button" class="ez-btn ez-btn-success" id="ez-auto-start-btn">
                    <i class="fa-solid fa-bolt"></i> Auto Import Now
                  </button>
                  <button type="button" class="ez-btn ez-btn-danger" id="ez-auto-cancel-btn" disabled>
                    <i class="fa-solid fa-stop"></i> Cancel
                  </button>
                </div>
              </div>
            </div>

            <div class="ez-box">
              <h3 style="justify-content:space-between;">
                <span style="display:flex;align-items:center;gap:8px;min-width:0;">
                  <span id="ez-auto-dot" class="ez-status-dot"></span>
                  <span id="ez-auto-step" style="overflow:hidden;text-overflow:ellipsis;">Ready for auto-import</span>
                </span>
                <span id="ez-auto-pct" class="ez-pct-badge">0%</span>
              </h3>
              <div class="ez-progress-track">
                <div id="ez-auto-progress" class="ez-progress-bar"></div>
              </div>
              <div class="ez-stepper" id="ez-auto-stepper">
                <div class="ez-step-chip" data-pct="10"><i class="fa-regular fa-circle"></i> 1. Session</div>
                <div class="ez-step-chip" data-pct="45"><i class="fa-regular fa-circle"></i> 2. Read Card</div>
                <div class="ez-step-chip" data-pct="52"><i class="fa-regular fa-circle"></i> 3. Local Proxy</div>
                <div class="ez-step-chip" data-pct="60"><i class="fa-regular fa-circle"></i> 4. New Chat</div>
                <div class="ez-step-chip" data-pct="70"><i class="fa-regular fa-circle"></i> 5. Set Proxy</div>
                <div class="ez-step-chip" data-pct="78"><i class="fa-regular fa-circle"></i> 6. Reload</div>
                <div class="ez-step-chip" data-pct="85"><i class="fa-regular fa-circle"></i> 7. Capture</div>
                <div class="ez-step-chip" data-pct="93"><i class="fa-regular fa-circle"></i> 8. Cleanup</div>
              </div>
              <div id="ez-auto-result" style="font-size:12.5px;opacity:0.9;"></div>
              <div id="ez-auto-log" class="ez-live-log" style="display:none;"></div>
            </div>
          </div>

          <div>
            <!-- JanitorAI Logged-in Account Card -->
            <div class="ez-box">
              <h3><i class="fa-solid fa-user-shield"></i> JanitorAI Account Session</h3>
              <div class="ez-acct-card">
                <div class="ez-acct-avatar" id="ez-acct-avatar">?</div>
                <div class="ez-acct-meta">
                  <div class="ez-acct-name">
                    <span id="ez-acct-dot" class="ez-status-dot"></span>
                    <span id="ez-acct-name">Session not checked yet</span>
                  </div>
                  <div class="ez-acct-sub" id="ez-acct-sub">Click "Check Session" or "Log in to JanitorAI" to verify your account.</div>
                  <div class="ez-acct-sub" id="ez-acct-extra" style="opacity:0.65;"></div>
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" class="ez-btn ez-btn-sm" id="ez-auto-check-btn">
                  <i class="fa-solid fa-rotate"></i> Check Session
                </button>
                <button type="button" class="ez-btn ez-btn-success ez-btn-sm" id="ez-auto-login-btn">
                  <i class="fa-solid fa-right-to-bracket"></i> Log in to JanitorAI
                </button>
                <button type="button" class="ez-btn ez-btn-danger ez-btn-sm" id="ez-auto-logout-btn">
                  <i class="fa-solid fa-trash"></i> Clear Session
                </button>
              </div>
            </div>

            <div class="ez-box">
              <h3><i class="fa-solid fa-circle-info"></i> How Auto Import Works</h3>
              <ol style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.55;opacity:0.88;">
                <li>Checks your saved JanitorAI session silently in headless Apostate.</li>
                <li>If not logged in or expired → opens a visible window for you to log in, saves cookies cleanly, then hides the window.</li>
                <li>Opens the character link → creates a new chat → opens <strong>Using Proxy</strong> → adds temporary proxy <code>ezimport-temp</code> pointing to <code>127.0.0.1</code> and saves.</li>
                <li>Reloads the chat page → sends a message to capture the full character definition.</li>
                <li>Re-opens Proxy settings, <strong>deletes <code>ezimport-temp</code></strong>, restores your previous proxy, and imports the card straight into SillyTavern!</li>
              </ol>
            </div>
          </div>
        </div>
      </div>

      <!-- TAB 3: MANUAL JANITORAI PROXY CAPTURE (CLOUDFLARED) -->
      <div class="ez-panel" id="ez-panel-capture">
        <div class="ez-capture-grid">
          <div>
            <div class="ez-box">
              <h3><i class="fa-solid fa-server"></i> Cloudflared Status</h3>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                <div style="font-size:13px;">
                  <span id="ez-cf-dot" class="ez-status-dot"></span>
                  <strong id="ez-cf-status-text">Checking...</strong>
                  <div id="ez-cf-path" style="font-size:11.5px;opacity:0.7;margin-top:3px;"></div>
                </div>
                <div style="display:flex;gap:8px;">
                  <button type="button" class="ez-btn ez-btn-sm" id="ez-cf-refresh-btn">
                    <i class="fa-solid fa-rotate"></i> Refresh
                  </button>
                  <button type="button" class="ez-btn ez-btn-primary ez-btn-sm" id="ez-cf-install-btn">
                    <i class="fa-solid fa-download"></i> Install cloudflared
                  </button>
                </div>
              </div>
            </div>

            <div class="ez-box">
              <h3><i class="fa-solid fa-bolt"></i> Start Manual Capture API via Cloudflared</h3>
              <p style="font-size:12.5px;opacity:0.8;margin:0 0 10px;">
                Use this if you want to configure the proxy manually from an external browser/device. <strong>Once the character is imported, the cloudflared tunnel stops automatically.</strong>
              </p>
              <div class="ez-kv">
                <label>JanitorAI URL</label>
                <input id="ez-cap-url" class="ez-input" type="text" placeholder="(Optional) Paste janitorai.com/characters/... to prefill avatar &amp; tags" />
              </div>
              <div class="ez-kv">
                <label>Character Name</label>
                <input id="ez-cap-name" class="ez-input" type="text" placeholder="(Optional) Auto-detected from JanitorAI prompt if blank" />
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;flex-wrap:wrap;">
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;">
                  <input type="checkbox" id="ez-cap-auto-chat" checked /> Open chat immediately after import
                </label>
                <div style="display:flex;gap:8px;">
                  <button type="button" class="ez-btn ez-btn-success" id="ez-cap-start-btn">
                    <i class="fa-solid fa-play"></i> Start Cloudflared &amp; Create API
                  </button>
                  <button type="button" class="ez-btn ez-btn-danger" id="ez-cap-stop-btn" disabled>
                    <i class="fa-solid fa-stop"></i> Stop Tunnel
                  </button>
                </div>
              </div>
            </div>

            <div class="ez-box">
              <h3>
                <span id="ez-cap-dot" class="ez-status-dot"></span>
                <span id="ez-cap-state-label">Tunnel not started</span>
              </h3>
              <div class="ez-kv">
                <label>Proxy URL</label>
                <input id="ez-cap-proxy-url" class="ez-input" type="text" readonly placeholder="Click 'Start Cloudflared & Create API' to generate URL..." />
                <button type="button" class="ez-btn ez-btn-sm" data-ez-copy="ez-cap-proxy-url">Copy</button>
              </div>
              <div class="ez-kv">
                <label>Model Name</label>
                <input id="ez-cap-model" class="ez-input" type="text" readonly value="ezimport-capture" />
                <button type="button" class="ez-btn ez-btn-sm" data-ez-copy="ez-cap-model">Copy</button>
              </div>
              <div class="ez-kv">
                <label>One-Time Key</label>
                <input id="ez-cap-key" class="ez-input" type="text" readonly placeholder="Auto-destroyed after import completes" />
                <button type="button" class="ez-btn ez-btn-sm" data-ez-copy="ez-cap-key">Copy</button>
              </div>
              <div id="ez-cap-result-msg" style="font-size:12.5px;margin-top:8px;"></div>
            </div>
          </div>

          <div>
            <div class="ez-box">
              <h3><i class="fa-solid fa-list-ol"></i> Manual Steps on JanitorAI</h3>
              <ol style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.55;">
                <li>Click <strong>Start Cloudflared &amp; Create API</strong> on the left.</li>
                <li>Open your character on <strong>JanitorAI</strong> → open <strong>Using Proxy</strong>.</li>
                <li>Paste the <strong>Proxy URL</strong>, <strong>Model Name</strong>, and <strong>One-Time Key</strong> → click <strong>Save</strong>.</li>
                <li>Send <strong>any message</strong> in the JanitorAI chat box → the character imports automatically into SillyTavern and <strong>cloudflared shuts down</strong>.</li>
              </ol>
            </div>

            <div class="ez-troubleshoot">
              <h3><i class="fa-solid fa-triangle-exclamation"></i> Troubleshoot (If Import Fails)</h3>
              <ol>
                <li><strong>Reload the JanitorAI page</strong> (F5 / Refresh).</li>
                <li>Open <strong>Using Proxy</strong> and click <strong>Test Model</strong>.</li>
                <li>If <strong>Test Model fails</strong>, install the <strong>Disable Content-Security-Policy</strong> Chrome extension to disable CSP:<br />
                  <a href="${CSP_EXT_URL}" target="_blank" rel="noopener noreferrer">${CSP_EXT_URL}</a>
                </li>
                <li><strong>Enable the extension</strong> by clicking its icon on the browser toolbar, then <strong>reload the JanitorAI page</strong> and click <strong>Test Model</strong> again.</li>
                <li>Once <strong>Test Model succeeds</strong>, it is ready to import — simply <strong>send anything in the JanitorAI chat box</strong> and the character will automatically import into SillyTavern (and <code>cloudflared</code> will stop automatically).</li>
              </ol>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>

<!-- Preview Overlay -->
<div id="ezimport-preview-overlay">
  <div class="ez-preview-box">
    <div class="ez-header">
      <div class="ez-brand"><i class="fa-solid fa-id-card"></i> <span id="ez-prev-title">Character Preview</span></div>
      <button type="button" class="ez-close" id="ez-prev-close">✕</button>
    </div>
    <div class="ez-preview-body" id="ez-prev-body"></div>
    <div class="ez-preview-footer" id="ez-prev-footer"></div>
  </div>
</div>
`;
}

function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.ez-tab').forEach(el => {
        el.classList.toggle('ez-active', el.dataset.ezTab === tab);
    });
    document.getElementById('ez-panel-discover')?.classList.toggle('ez-active', tab === 'discover');
    document.getElementById('ez-panel-auto')?.classList.toggle('ez-active', tab === 'auto');
    document.getElementById('ez-panel-capture')?.classList.toggle('ez-active', tab === 'capture');

    if (tab === 'discover' && state.items.length === 0 && !state.loading) {
        void loadDiscover(1, true);
    }
    if (tab === 'capture' || tab === 'auto') {
        void refreshStatus();
    }
}

function openModal(tab = 'discover') {
    const el = document.getElementById('ezimport-backdrop');
    if (el) el.classList.add('ez-open');
    void refreshStatus();
    switchTab(tab);
    if (!state.tagsLoaded) void loadTags();
}

function closeModal() {
    document.getElementById('ezimport-backdrop')?.classList.remove('ez-open');
    closePreview();
}

function closePreview() {
    document.getElementById('ezimport-preview-overlay')?.classList.remove('ez-open');
    state.previewData = null;
}

/* ── Resource Readiness UI ──────────────────────────────────────────── */

function renderResources(data) {
    state.lastResources = data;
    const pill = document.getElementById('ez-res-pill');
    const banner = document.getElementById('ez-res-banner');
    const bannerText = document.getElementById('ez-res-banner-text');
    const installAllBtn = document.getElementById('ez-install-all-btn');

    const ap = data.apostate || {};
    const br = data.browser || {};
    const cf = data.cloudflared || {};
    const missing = Array.isArray(data.missing) ? data.missing : [];

    if (pill) {
        const acct = data.browserImport?.session?.loggedIn ? data.browserImport?.session?.account : null;
        const acctTag = acct?.username ? ` · JanitorAI: @${acct.username}` : '';
        pill.className = 'ez-res-pill ' + (missing.length === 0 ? 'ok' : 'warn');
        pill.innerHTML = missing.length === 0
            ? `<span class="ez-status-dot ok"></span><span>Ready (Apostate + cloudflared${esc(acctTag)})</span>`
            : `<span class="ez-status-dot wait"></span><span>Missing ${missing.length} resource(s) — Click to setup</span>`;
    }

    if (banner && bannerText) {
        if (missing.length > 0) {
            const labels = [];
            if (!ap.ready) labels.push('Apostate Browser');
            if (!cf.installed) labels.push('cloudflared');
            bannerText.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> Missing resources: <strong>${labels.join(', ')}</strong>. Click 1-Click Install to set up automatically.`;
            banner.classList.add('ez-show');
        } else {
            banner.classList.remove('ez-show');
        }
    }
    if (installAllBtn) {
        installAllBtn.disabled = Boolean(br.installing || cf.installing);
    }

    // Drawer cards
    const brDot = document.getElementById('ez-res-br-dot');
    const brInfo = document.getElementById('ez-res-br-info');
    const brBtn = document.getElementById('ez-res-br-install');
    const brReady = Boolean(ap.ready);
    if (brDot) brDot.className = 'ez-status-dot ' + (brReady ? 'ok' : 'err');
    if (brInfo) {
        brInfo.textContent = brReady
            ? `Apostate v${ap.version || '?'} (Chromium ${ap.chromiumVersion || '?'})`
            : (!ap.packageInstalled ? 'Apostate package not installed' : 'Apostate browser binary not downloaded');
    }
    if (brBtn) {
        brBtn.textContent = brReady ? 'Re-setup Browser' : 'Setup Browser';
        brBtn.disabled = Boolean(br.installing);
    }

    // Apostate Browser Status card in Tab 2
    const hlDot = document.getElementById('ez-hl-dot');
    const hlText = document.getElementById('ez-hl-status-text');
    const hlDetail = document.getElementById('ez-hl-detail');
    const hlInstallBtn = document.getElementById('ez-hl-install-btn');
    const hlCheckBtn = document.getElementById('ez-hl-check-btn');
    const sess = data.browserImport?.session || {};
    const checking = Boolean(data.browserImport?.checkingSession);
    if (hlInstallBtn) {
        hlInstallBtn.innerHTML = brReady
            ? '<i class="fa-solid fa-wrench"></i> Setup Browser'
            : '<i class="fa-solid fa-download"></i> Setup Browser (1-Click)';
        hlInstallBtn.disabled = Boolean(br.installing);
    }
    if (hlCheckBtn) hlCheckBtn.disabled = checking || !brReady;
    if (hlDot && hlText && hlDetail) {
        hlDot.className = 'ez-status-dot';
        if (!brReady) {
            hlDot.classList.add('err');
            hlText.textContent = 'Apostate browser not set up — Click "Setup Browser"';
            hlDetail.textContent = 'Click Setup Browser to install @heretic-tech/apostate and download Apostate Chromium automatically.';
        } else if (checking) {
            hlDot.classList.add('wait');
            hlText.textContent = 'Checking Apostate headless & JanitorAI session...';
            hlDetail.textContent = `Apostate v${ap.version || '?'} · Chromium ${ap.chromiumVersion || ''}`;
        } else if (sess.headlessReady === true) {
            hlDot.classList.add('ok');
            hlText.textContent = `Apostate Headless Ready (v${ap.version || '?'} · Chromium ${ap.chromiumVersion || '?'})`;
            hlDetail.textContent = `Binary: ${ap.path || 'Apostate cache'}`;
        } else if (sess.headlessReady === false) {
            hlDot.classList.add('err');
            hlText.textContent = sess.challenge
                ? 'Headless hit verification screen (will open visible window when importing)'
                : `Headless error: ${sess.error || 'Failed to launch'}`;
            hlDetail.textContent = `Binary: ${ap.path || 'Apostate cache'}`;
        } else {
            hlDot.classList.add('ok');
            hlText.textContent = `Apostate v${ap.version || '?'} Installed (Chromium ${ap.chromiumVersion || '?'})`;
            hlDetail.textContent = `${ap.path || 'Apostate cache'} — Click "Check Headless" to verify live status & JanitorAI account.`;
        }
    }

    const cfResDot = document.getElementById('ez-res-cf-dot');
    const cfResInfo = document.getElementById('ez-res-cf-info');
    const cfResBtn = document.getElementById('ez-res-cf-install');
    if (cfResDot) cfResDot.className = 'ez-status-dot ' + (cf.installed ? 'ok' : 'err');
    if (cfResInfo) cfResInfo.textContent = cf.installed ? `${cf.version || 'cloudflared'} (${cf.path})` : 'cloudflared not installed';
    if (cfResBtn) {
        cfResBtn.textContent = cf.installed ? 'Reinstall local' : 'Install cloudflared';
        cfResBtn.disabled = Boolean(cf.installing);
    }

    // Cloudflared box in Tab 3
    const cfDot = document.getElementById('ez-cf-dot');
    const cfText = document.getElementById('ez-cf-status-text');
    const cfPath = document.getElementById('ez-cf-path');
    const installBtn = document.getElementById('ez-cf-install-btn');
    if (cfDot) cfDot.className = 'ez-status-dot ' + (cf.installed ? 'ok' : 'err');
    if (cfText) cfText.textContent = cf.installed ? `Ready (${cf.version || 'cloudflared'})` : 'cloudflared is not installed';
    if (cfPath) cfPath.textContent = cf.installed ? `Path: ${cf.path}` : 'Click "Install cloudflared" to download the official binary automatically (no Admin needed).';
    if (installBtn) {
        installBtn.textContent = cf.installed ? 'Reinstall local binary' : 'Install cloudflared';
        installBtn.disabled = Boolean(cf.installing);
    }
}

async function handleInstallAllResources() {
    const btn = document.getElementById('ez-install-all-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Installing...';
    }
    toast('info', 'Installing all missing resources (Patchright / Browser / cloudflared)...');
    try {
        await apiPost('/resources/install-all');
        toast('success', 'All required resources are now installed!');
    } catch (err) {
        toast('error', `Resource setup failed: ${err.message}`);
    } finally {
        if (btn) btn.innerHTML = '<i class="fa-solid fa-bolt"></i> 1-Click Install Missing';
        await refreshStatus();
    }
}

async function handleSetupBrowser() {
    const btns = [
        document.getElementById('ez-res-br-install'),
        document.getElementById('ez-hl-install-btn'),
        document.getElementById('ezimport_setup_browser'),
    ];
    btns.forEach(b => { if (b) { b.disabled = true; b.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Setting up...'; } });
    toast('info', 'Setting up Apostate Chromium browser (downloading binary if needed)...');
    try {
        const res = await apiPost('/browser/install');
        toast('success', `Apostate v${res.apostate?.version || ''} (Chromium ${res.apostate?.chromiumVersion || ''}) setup complete!`);
    } catch (err) {
        toast('error', `Browser setup failed: ${err.message}`);
    } finally {
        const settingsBtn = document.getElementById('ezimport_setup_browser');
        if (settingsBtn) {
            settingsBtn.disabled = false;
            settingsBtn.innerHTML = '<i class="fa-solid fa-wrench"></i> Setup Browser (Apostate)';
        }
        await refreshStatus();
    }
}

async function handleInstallCloudflared() {
    const btns = [document.getElementById('ez-cf-install-btn'), document.getElementById('ez-res-cf-install')];
    btns.forEach(b => { if (b) { b.disabled = true; b.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Installing...'; } });
    toast('info', 'Downloading official cloudflared binary from GitHub Releases...');
    try {
        const res = await apiPost('/cloudflared/install');
        toast('success', `cloudflared installed! (${res.version || res.path})`);
    } catch (err) {
        toast('error', `cloudflared install failed: ${err.message}`);
    } finally {
        await refreshStatus();
    }
}

/* ── Discover Page ──────────────────────────────────────────────────── */

async function loadTags() {
    try {
        const res = await apiGet('/tags');
        const sel = document.getElementById('ez-tag');
        if (!sel || !res.tags) return;
        const entries = Object.entries(res.tags).sort((a, b) => a[1].localeCompare(b[1]));
        for (const [id, name] of entries) {
            const opt = document.createElement('option');
            opt.value = id;
            opt.textContent = name;
            sel.appendChild(opt);
        }
        state.tagsLoaded = true;
    } catch { /* ignore */ }
}

function renderGrid() {
    const grid = document.getElementById('ez-grid');
    if (!grid) return;

    if (state.loading) {
        grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:42px 0;opacity:0.75;"><i class="fa-solid fa-spinner fa-spin"></i> Loading characters from public sources...</div>`;
        return;
    }

    if (!state.items.length) {
        grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:42px 0;opacity:0.7;">No matching characters found. Try another keyword, switch to "All Sources", or enable NSFW.</div>`;
        return;
    }

    grid.innerHTML = state.items.map((item, idx) => {
        const avSrc = item.avatar_url ? `${API_BASE}/avatar?url=${encodeURIComponent(item.avatar_url)}` : '';
        const initials = (item.name || 'AI').trim().slice(0, 2).toUpperCase();
        const tagsHtml = (item.topics || []).slice(0, 3).map(t => `<span class="ez-tag">${esc(t)}</span>`).join('');
        const tokensLabel = item.nTokens ? `${item.nTokens} tok` : '';
        const isJanitor = item.source === 'janitor';
        return `
<div class="ez-card" data-ez-idx="${idx}">
  <div class="ez-card-img-wrap">
    ${avSrc
        ? `<img class="ez-card-img" loading="lazy" src="${esc(avSrc)}" alt="${esc(item.name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" /><div class="ez-card-monogram" style="display:none;">${esc(initials)}</div>`
        : `<div class="ez-card-monogram">${esc(initials)}</div>`}
    <span class="ez-source-pill">${esc(item.source_label || item.source)}</span>
    ${item.isNsfw ? `<span class="ez-nsfw-pill">NSFW</span>` : ''}
  </div>
  <div class="ez-card-body">
    <div class="ez-card-title" title="${esc(item.name)}">${esc(item.name)}</div>
    <div class="ez-card-sub">
      <span>${esc(item.creator || item.source_label || '')}</span>
      <span>${esc(tokensLabel)}</span>
    </div>
    <div class="ez-card-desc">${esc(item.tagline || 'No short description.')}</div>
    ${tagsHtml ? `<div class="ez-tags">${tagsHtml}</div>` : ''}
    <div class="ez-card-actions">
      <button type="button" class="ez-btn ez-btn-sm" data-ez-action="preview" data-ez-idx="${idx}">Preview</button>
      ${isJanitor
        ? `<button type="button" class="ez-btn ez-btn-success ez-btn-sm" data-ez-action="auto-import" data-ez-idx="${idx}" title="Auto-import in background with Patchright (no cloudflared)">Auto Import</button>`
        : `<button type="button" class="ez-btn ez-btn-primary ez-btn-sm" data-ez-action="import-chat" data-ez-idx="${idx}">Import &amp; Chat</button>`}
    </div>
  </div>
</div>`;
    }).join('');
}

async function loadDiscover(page = 1, shuffle = false) {
    state.page = Math.max(1, page);
    state.loading = true;
    renderGrid();

    const noticeEl = document.getElementById('ez-discover-notice');
    const metaEl = document.getElementById('ez-discover-meta');
    const pageLabel = document.getElementById('ez-page-label');
    if (noticeEl) noticeEl.style.display = 'none';
    if (pageLabel) pageLabel.textContent = `Page ${state.page}`;

    try {
        const payload = {
            query: document.getElementById('ez-q')?.value || '',
            username: document.getElementById('ez-user')?.value || '',
            source: document.getElementById('ez-source')?.value || 'all',
            tag_id: document.getElementById('ez-tag')?.value || '',
            sort: document.getElementById('ez-sort')?.value || 'random',
            nsfw: Boolean(document.getElementById('ez-nsfw')?.checked),
            page: state.page,
            shuffle,
        };
        const res = await apiPost('/browse', payload);
        state.items = Array.isArray(res.items) ? res.items : [];
        if (metaEl) {
            metaEl.textContent = `Showing ${state.items.length} characters (est. total: ${(res.count || state.items.length).toLocaleString()})`;
        }
        if (res.notice && noticeEl) {
            noticeEl.textContent = res.notice;
            noticeEl.style.display = 'block';
        }
    } catch (err) {
        state.items = [];
        toast('error', `Failed to load catalog: ${err.message}`);
        if (metaEl) metaEl.textContent = `Error: ${err.message}`;
    } finally {
        state.loading = false;
        renderGrid();
    }
}

async function fetchItemCard(item) {
    return await apiPost('/fetch-card', {
        source: item.source,
        full_path: item.fullPath,
        cv_folder: item.cv_folder,
        cv_file: item.cv_file,
        hf_card: item.hf_card,
        janny_id: item.janny_id,
        janny_meta: item.source === 'janitor' ? item : undefined,
        avatar_url: item.avatar_url,
    });
}

async function handleImportItem(item, openChat = true) {
    toast('info', `Importing "${item.name}"...`);
    try {
        const fetched = await fetchItemCard(item);
        const imported = await importCardToSillyTavern({
            card: fetched.card,
            pngBase64: fetched.png_base64 || '',
            avatarUrl: fetched.avatar_url || item.avatar_url || '',
            openChat,
        });
        toast('success', `Imported "${imported.name}" into SillyTavern${openChat ? ' and opened chat!' : '!'}`);
        if (openChat) closeModal();
    } catch (err) {
        toast('error', `Import failed: ${err.message}`);
    }
}

async function handleDirectUrlImport() {
    const input = document.getElementById('ez-direct-url');
    const rawUrl = (input?.value || '').trim();
    if (!rawUrl) {
        toast('warning', 'Please paste a Chub.ai or JanitorAI link first.');
        return;
    }
    if (/janitorai\.com|jannyai\.com/i.test(rawUrl)) {
        const autoInput = document.getElementById('ez-auto-url');
        if (autoInput) autoInput.value = rawUrl;
        switchTab('auto');
        await handleStartAutoImport(rawUrl);
        return;
    }
    toast('info', 'Fetching character card from URL...');
    try {
        const fetched = await apiPost('/fetch-card', { url: rawUrl });
        const imported = await importCardToSillyTavern({
            card: fetched.card,
            pngBase64: fetched.png_base64 || '',
            avatarUrl: fetched.avatar_url || '',
            openChat: true,
        });
        toast('success', `Imported "${imported.name}" into SillyTavern and opened chat!`);
        if (input) input.value = '';
        closeModal();
    } catch (err) {
        toast('error', `URL import failed: ${err.message}`);
    }
}

async function openPreview(item) {
    const overlay = document.getElementById('ezimport-preview-overlay');
    const titleEl = document.getElementById('ez-prev-title');
    const bodyEl = document.getElementById('ez-prev-body');
    const footerEl = document.getElementById('ez-prev-footer');
    if (!overlay || !bodyEl || !footerEl) return;

    titleEl.textContent = item.name || 'Character Preview';
    bodyEl.innerHTML = `<div style="text-align:center;padding:30px;"><i class="fa-solid fa-spinner fa-spin"></i> Loading character card details...</div>`;
    footerEl.innerHTML = '';
    overlay.classList.add('ez-open');

    try {
        const fetched = await fetchItemCard(item);
        state.previewData = { item, fetched };
        const d = fetched.card?.data || {};
        const avSrc = (fetched.avatar_url || item.avatar_url)
            ? `${API_BASE}/avatar?url=${encodeURIComponent(fetched.avatar_url || item.avatar_url)}`
            : '';
        const loreCount = Array.isArray(d.character_book?.entries) ? d.character_book.entries.length : 0;

        bodyEl.innerHTML = `
<div class="ez-preview-top">
  ${avSrc ? `<img class="ez-preview-avatar" src="${esc(avSrc)}" alt="${esc(d.name)}" />` : ''}
  <div style="flex:1;min-width:0;">
    <div style="font-size:17px;font-weight:700;margin-bottom:4px;">${esc(d.name)}</div>
    <div style="font-size:12px;opacity:0.75;margin-bottom:8px;">
      Source: <strong>${esc(item.source_label || item.source)}</strong>
      ${d.creator ? ` · Creator: ${esc(d.creator)}` : ''}
      ${loreCount ? ` · Lorebook: ${loreCount} entries` : ''}
    </div>
    ${fetched.is_metadata_only ? `<div class="ez-notice" style="margin:0 0 8px;">JanitorAI catalog preview only shows public bio. Click <strong>Auto Import (Patchright)</strong> to capture the full hidden Persona/Scenario/Greeting in the background.</div>` : ''}
    <div class="ez-tags">${(d.tags || []).slice(0, 10).map(t => `<span class="ez-tag">${esc(t)}</span>`).join('')}</div>
  </div>
</div>
<div>
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;">Description / Persona</div>
  <div class="ez-preview-block">${esc(d.description || '(Empty)')}</div>
</div>
${d.first_mes ? `<div>
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;">First Message</div>
  <div class="ez-preview-block">${esc(d.first_mes)}</div>
</div>` : ''}
${d.scenario ? `<div>
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;">Scenario</div>
  <div class="ez-preview-block">${esc(d.scenario)}</div>
</div>` : ''}`;

        footerEl.innerHTML = `
<button type="button" class="ez-btn" id="ez-prev-cancel">Close</button>
${item.source === 'janitor'
    ? `<button type="button" class="ez-btn ez-btn-success" id="ez-prev-janitor-auto"><i class="fa-solid fa-robot"></i> Auto Import (Patchright)</button>
       <button type="button" class="ez-btn" id="ez-prev-janitor-cap"><i class="fa-solid fa-cloud-arrow-down"></i> Proxy (cloudflared)</button>`
    : ''}
<button type="button" class="ez-btn" id="ez-prev-import-only"><i class="fa-solid fa-plus"></i> Import Only</button>
<button type="button" class="ez-btn ez-btn-primary" id="ez-prev-import-chat"><i class="fa-solid fa-comments"></i> Import &amp; Chat</button>`;

        document.getElementById('ez-prev-cancel')?.addEventListener('click', closePreview);
        document.getElementById('ez-prev-janitor-auto')?.addEventListener('click', () => {
            closePreview();
            triggerAutoImportForItem(item);
        });
        document.getElementById('ez-prev-janitor-cap')?.addEventListener('click', () => {
            closePreview();
            openCaptureForJanitorItem(item);
        });
        document.getElementById('ez-prev-import-only')?.addEventListener('click', () => importPreviewed(false));
        document.getElementById('ez-prev-import-chat')?.addEventListener('click', () => importPreviewed(true));
    } catch (err) {
        bodyEl.innerHTML = `<div class="ez-notice">Preview failed: ${esc(err.message)}</div>`;
        footerEl.innerHTML = `<button type="button" class="ez-btn" id="ez-prev-cancel">Close</button>`;
        document.getElementById('ez-prev-cancel')?.addEventListener('click', closePreview);
    }
}

async function importPreviewed(openChat) {
    if (!state.previewData) return;
    const { item, fetched } = state.previewData;
    try {
        const imported = await importCardToSillyTavern({
            card: fetched.card,
            pngBase64: fetched.png_base64 || '',
            avatarUrl: fetched.avatar_url || item.avatar_url || '',
            openChat,
        });
        toast('success', `Imported "${imported.name}" into SillyTavern!`);
        closePreview();
        if (openChat) closeModal();
    } catch (err) {
        toast('error', `Import failed: ${err.message}`);
    }
}

function triggerAutoImportForItem(item) {
    const autoUrl = document.getElementById('ez-auto-url');
    const target = item.janitor_url || item.janny_url || '';
    if (autoUrl) autoUrl.value = target;
    switchTab('auto');
    void handleStartAutoImport(target, item);
}

function openCaptureForJanitorItem(item) {
    const urlInput = document.getElementById('ez-cap-url');
    const nameInput = document.getElementById('ez-cap-name');
    if (urlInput) urlInput.value = item.janitor_url || item.janny_url || '';
    if (nameInput) nameInput.value = item.name || '';
    switchTab('capture');
}

/* ── Auto Import (Patchright) UI ────────────────────────────────────── */

function renderAutoState(st) {
    if (!st) return;
    const dot = document.getElementById('ez-auto-dot');
    const stepEl = document.getElementById('ez-auto-step');
    const bar = document.getElementById('ez-auto-progress');
    const resEl = document.getElementById('ez-auto-result');
    const startBtn = document.getElementById('ez-auto-start-btn');
    const cancelBtn = document.getElementById('ez-auto-cancel-btn');

    const sess = st.session || {};
    const acct = sess.account || null;
    const acctAvatar = document.getElementById('ez-acct-avatar');
    const acctDot = document.getElementById('ez-acct-dot');
    const acctName = document.getElementById('ez-acct-name');
    const acctSub = document.getElementById('ez-acct-sub');
    const acctExtra = document.getElementById('ez-acct-extra');
    const checkBtn = document.getElementById('ez-auto-check-btn');
    const loginBtn = document.getElementById('ez-auto-login-btn');
    const logoutBtn = document.getElementById('ez-auto-logout-btn');
    const headerLoginBtn = document.getElementById('ez-header-login-btn');
    if (checkBtn) checkBtn.disabled = Boolean(st.checkingSession || st.status === 'running' || st.status === 'waiting_login');

    if (loginBtn) {
        if (st.status === 'waiting_login') {
            loginBtn.className = 'ez-btn ez-btn-danger ez-btn-sm';
            loginBtn.innerHTML = '<i class="fa-solid fa-xmark"></i> Cancel Login';
            loginBtn.dataset.ezMode = 'cancel';
            loginBtn.disabled = false;
        } else if (sess.loggedIn && acct) {
            loginBtn.className = 'ez-btn ez-btn-sm';
            loginBtn.innerHTML = '<i class="fa-solid fa-repeat"></i> Switch Account';
            loginBtn.dataset.ezMode = 'login';
            loginBtn.disabled = Boolean(st.status === 'running');
        } else {
            loginBtn.className = 'ez-btn ez-btn-success ez-btn-sm';
            loginBtn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> Log in to JanitorAI';
            loginBtn.dataset.ezMode = 'login';
            loginBtn.disabled = Boolean(st.status === 'running');
        }
    }
    if (logoutBtn) {
        logoutBtn.style.display = (sess.loggedIn || st.hasProfile) ? 'inline-flex' : 'none';
    }
    if (headerLoginBtn) {
        headerLoginBtn.style.display = (!sess.loggedIn && st.status !== 'waiting_login') ? 'inline-flex' : 'none';
    }

    if (acctAvatar && acctDot && acctName && acctSub && acctExtra) {
        acctDot.className = 'ez-status-dot';
        if (st.checkingSession) {
            acctDot.classList.add('wait');
            acctAvatar.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
            acctName.textContent = 'Checking JanitorAI account...';
            acctSub.textContent = 'Running Patchright headless to verify session...';
            acctExtra.textContent = '';
        } else if (sess.loggedIn && acct) {
            acctDot.classList.add('ok');
            acctAvatar.innerHTML = acct.avatarUrl
                ? `<img src="${esc(API_BASE + '/avatar?url=' + encodeURIComponent(acct.avatarUrl))}" alt="${esc(acct.username)}" onerror="this.parentElement.textContent='${esc(acct.initials || 'J')}'" />`
                : esc(acct.initials || (acct.username || 'J').slice(0, 1).toUpperCase());
            const uname = acct.username ? `@${acct.username}` : '';
            acctName.textContent = acct.displayName && acct.displayName !== acct.username
                ? `${acct.displayName} (${uname})`
                : (uname || acct.displayName || 'JanitorAI User');
            acctSub.textContent = 'Logged in — Ready for silent background auto-import.';
            const parts = [];
            if (acct.apiType) parts.push(`Provider: ${acct.apiType}`);
            if (typeof acct.proxyCount === 'number' && acct.proxyCount > 0) parts.push(`${acct.proxyCount} proxy config(s)`);
            if (sess.checkedAt) parts.push(`Checked at ${new Date(sess.checkedAt).toLocaleTimeString()}`);
            acctExtra.textContent = parts.join(' · ');
        } else {
            if (sess.checkedAt) acctDot.classList.add('err');
            acctAvatar.textContent = '?';
            acctName.textContent = sess.checkedAt ? 'Not logged in to JanitorAI' : (st.hasProfile ? 'Saved profile found (unchecked)' : 'Not logged in to JanitorAI');
            acctSub.textContent = sess.error
                ? sess.error
                : (st.hasProfile
                    ? 'Click "Check Session" to verify your saved account via Apostate headless.'
                    : 'Click "Log in to JanitorAI" to open the browser window (auto-hides after sign-in).');
            acctExtra.textContent = sess.checkedAt ? `Checked at ${new Date(sess.checkedAt).toLocaleTimeString()}` : '';
        }
    }

    const pct = Math.max(0, Math.min(100, Number(st.progress || 0)));
    if (bar) bar.style.width = `${pct}%`;
    const pctEl = document.getElementById('ez-auto-pct');
    const elapsed = (st.startedAt && (st.status === 'running' || st.status === 'waiting_login'))
        ? ` · ${Math.max(1, Math.round((Date.now() - st.startedAt) / 1000))}s`
        : '';
    if (pctEl) pctEl.textContent = `${pct}%${elapsed}`;
    if (stepEl) stepEl.textContent = st.step || 'Ready for auto-import';

    // Update 8-step visual stepper
    const chips = document.querySelectorAll('#ez-auto-stepper .ez-step-chip');
    let activeAssigned = false;
    chips.forEach((chip) => {
        const threshold = Number(chip.dataset.pct || 0);
        const icon = chip.querySelector('i');
        chip.className = 'ez-step-chip';
        if (st.status === 'done' || pct > threshold) {
            chip.classList.add('done');
            if (icon) icon.className = 'fa-solid fa-check';
        } else if ((st.status === 'running' || st.status === 'waiting_login') && pct >= threshold && !activeAssigned) {
            chip.classList.add('active');
            if (icon) icon.className = 'fa-solid fa-spinner fa-spin';
            activeAssigned = true;
        } else if (st.status === 'error' && pct >= threshold && !activeAssigned) {
            chip.classList.add('err');
            if (icon) icon.className = 'fa-solid fa-xmark';
            activeAssigned = true;
        } else {
            if (icon) icon.className = 'fa-regular fa-circle';
        }
    });

    // Update live step log
    const logEl = document.getElementById('ez-auto-log');
    if (logEl) {
        const logs = Array.isArray(st.logs) ? st.logs : [];
        if (logs.length > 0 && st.status !== 'idle') {
            logEl.style.display = 'block';
            logEl.innerHTML = logs.map(l => `<div>[${new Date(l.ts).toLocaleTimeString()}] <strong>${l.pct}%</strong> — ${esc(l.text)}</div>`).join('');
            logEl.scrollTop = logEl.scrollHeight;
        } else {
            logEl.style.display = 'none';
        }
    }

    // Global banner across tabs
    const gBar = document.getElementById('ez-global-progress');
    const gStep = document.getElementById('ez-global-step');
    const gPct = document.getElementById('ez-global-pct');
    const busy = st.status === 'running' || st.status === 'waiting_login';
    if (gBar && gStep && gPct) {
        gBar.classList.toggle('ez-show', busy);
        gStep.textContent = st.step || 'Importing...';
        gPct.textContent = `${pct}%${elapsed}`;
    }
    if (startBtn) startBtn.disabled = busy;
    if (cancelBtn) cancelBtn.disabled = !busy;

    if (dot) {
        dot.className = 'ez-status-dot';
        if (busy) dot.classList.add('wait');
        else if (st.status === 'done') dot.classList.add('ok');
        else if (st.status === 'error') dot.classList.add('err');
    }

    if (busy) {
        state.wasAutoBusy = true;
        ensureAutoPolling();
        if (resEl) {
            resEl.innerHTML = st.status === 'waiting_login'
                ? `<span style="color:#fcd34d;">Patchright window opened for JanitorAI sign-in. Once logged in, it will hide automatically and continue in the background.</span>`
                : `<span style="opacity:0.8;">Running automated import...</span>`;
        }
    } else {
        stopAutoPolling();
        if (state.wasAutoBusy) {
            state.wasAutoBusy = false;
            void refreshStatus();
        }
        if (st.status === 'done') {
            const stats = st.capturedStats || {};
            if (resEl) {
                resEl.innerHTML = `<span style="color:#34d399;"><strong>Success!</strong> "${esc(st.charName)}" — Persona: ${stats.personaChars || 0} chars · Scenario: ${stats.scenarioChars || 0} chars · Greeting: ${stats.greetingChars || 0} chars. Temporary proxy deleted.</span>`;
            }
            const sig = `${st.charName}:${st.startedAt || st.updatedAt}`;
            if (!st.consumed && st.capturedCard && state.importedAutoKey !== sig) {
                state.importedAutoKey = sig;
                try { localStorage.setItem('ezimport_last_auto_sig', sig); } catch { /* ignore */ }
                const openChat = Boolean(document.getElementById('ez-auto-open-chat')?.checked);
                void apiPost('/browser-import/ack').catch(() => {});
                void importCardToSillyTavern({
                    card: st.capturedCard,
                    avatarUrl: st.avatarUrl || '',
                    openChat,
                }).then(imported => {
                    toast('success', `Imported "${imported.name}" from JanitorAI into SillyTavern!`);
                    if (openChat) closeModal();
                }).catch(err => {
                    toast('error', `Captured card but SillyTavern import failed: ${err.message}`);
                });
            }
        } else if (st.status === 'error') {
            if (resEl) resEl.innerHTML = `<span style="color:#fca5a5;">${esc(st.error || 'Auto-import failed.')}</span>`;
        } else if (resEl) {
            resEl.textContent = '';
        }
    }
}

function ensureAutoPolling() {
    if (state.autoPollTimer) return;
    state.autoPollTimer = setInterval(async () => {
        try {
            const data = await apiGet('/browser-import/status');
            renderAutoState(data.state);
        } catch { /* ignore */ }
    }, 600);
}

function stopAutoPolling() {
    if (state.autoPollTimer) {
        clearInterval(state.autoPollTimer);
        state.autoPollTimer = null;
    }
}

async function handleStartAutoImport(overrideUrl = '', jannyMeta = null) {
    const url = (overrideUrl || document.getElementById('ez-auto-url')?.value || '').trim();
    if (!url) {
        toast('warning', 'Please paste a JanitorAI character URL first.');
        return;
    }
    try {
        const data = await apiPost('/browser-import/start', { url, janny_meta: jannyMeta });
        renderAutoState(data.state);
        ensureAutoPolling();
        toast('info', 'Started JanitorAI Auto Import...');
    } catch (err) {
        toast('error', err.message);
    }
}

async function handleCancelAutoImport() {
    try {
        const data = await apiPost('/browser-import/cancel');
        renderAutoState(data.state);
        toast('info', 'Auto Import cancelled.');
    } catch (err) {
        toast('error', err.message);
    }
}

async function handleCheckSession() {
    const btns = [document.getElementById('ez-hl-check-btn'), document.getElementById('ez-auto-check-btn')];
    btns.forEach(b => { if (b) b.disabled = true; });
    const hlDot = document.getElementById('ez-hl-dot');
    const hlText = document.getElementById('ez-hl-status-text');
    if (hlDot) hlDot.className = 'ez-status-dot wait';
    if (hlText) hlText.textContent = 'Running Patchright headless session check...';
    toast('info', 'Checking Patchright headless & JanitorAI login session...');
    try {
        const data = await apiPost('/browser-import/check-session');
        const sess = data.session || {};
        if (sess.loggedIn) {
            toast('success', `Patchright headless ready! Logged in as @${sess.account?.username || 'User'}`);
        } else if (sess.headlessReady) {
            toast('info', 'Patchright headless is ready, but not logged in to JanitorAI yet.');
        } else {
            toast('warning', sess.error || 'Patchright headless check did not pass.');
        }
    } catch (err) {
        toast('error', `Check failed: ${err.message}`);
    } finally {
        await refreshStatus();
    }
}

async function handleOpenLogin() {
    try {
        const data = await apiPost('/browser-import/login');
        renderAutoState(data.state);
        ensureAutoPolling();
        toast('info', 'Opening Apostate window to JanitorAI (will auto-hide after login)...');
    } catch (err) {
        toast('error', err.message);
    }
}

async function handleLogoutSession() {
    try {
        const data = await apiPost('/browser-import/logout');
        renderAutoState(data.state);
        toast('success', 'Cleared saved JanitorAI session.');
    } catch (err) {
        toast('error', err.message);
    }
}

/* ── Cloudflared Manual Capture UI ──────────────────────────────────── */

function renderCaptureSession(session) {
    if (!session) return;
    const dot = document.getElementById('ez-cap-dot');
    const label = document.getElementById('ez-cap-state-label');
    const proxyInput = document.getElementById('ez-cap-proxy-url');
    const keyInput = document.getElementById('ez-cap-key');
    const modelInput = document.getElementById('ez-cap-model');
    const startBtn = document.getElementById('ez-cap-start-btn');
    const stopBtn = document.getElementById('ez-cap-stop-btn');
    const msgEl = document.getElementById('ez-cap-result-msg');

    if (proxyInput) proxyInput.value = session.proxyUrl || '';
    if (keyInput) keyInput.value = session.apiKey || '';
    if (modelInput) modelInput.value = session.modelName || 'ezimport-capture';

    if (dot) dot.className = 'ez-status-dot';
    if (session.status === 'waiting') {
        dot?.classList.add('wait');
        const minsLeft = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 60_000));
        if (label) label.textContent = `Cloudflared running — Waiting for JanitorAI message (~${minsLeft}m left)`;
        if (startBtn) startBtn.disabled = false;
        if (stopBtn) stopBtn.disabled = false;
        if (msgEl) msgEl.innerHTML = `<span style="color:#fcd34d;">Paste Proxy URL, Model, and One-Time Key into JanitorAI → Test Model → send any message in chat.</span>`;
        ensurePolling();
    } else if (session.status === 'captured') {
        dot?.classList.add('ok');
        if (label) label.textContent = `Imported "${session.charName}" — Cloudflared stopped automatically`;
        if (stopBtn) stopBtn.disabled = true;
        stopPolling();
        const st = session.capturedStats || {};
        if (msgEl) {
            msgEl.innerHTML = `<span style="color:#34d399;"><strong>Success!</strong> Persona: ${st.personaChars || 0} chars · Scenario: ${st.scenarioChars || 0} chars · Greeting: ${st.greetingChars || 0} chars. Cloudflared tunnel stopped.</span>`;
        }
        const capSignature = `${session.charName}:${session.expiresAt}`;
        if (!session.consumed && session.capturedCard && state.importedCaptureKey !== capSignature) {
            state.importedCaptureKey = capSignature;
            try { localStorage.setItem('ezimport_last_cap_sig', capSignature); } catch { /* ignore */ }
            const autoChat = Boolean(document.getElementById('ez-cap-auto-chat')?.checked);
            void apiPost('/capture/ack').catch(() => {});
            void importCardToSillyTavern({
                card: session.capturedCard,
                avatarUrl: session.avatarUrl || '',
                openChat: autoChat,
            }).then(imported => {
                toast('success', `Imported "${imported.name}" from JanitorAI! Cloudflared stopped.`);
                if (autoChat) closeModal();
            }).catch(err => {
                toast('error', `Captured card but SillyTavern import failed: ${err.message}`);
            });
        }
    } else if (session.status === 'error') {
        dot?.classList.add('err');
        if (label) label.textContent = `Tunnel error: ${session.error || 'Unknown error'}`;
        if (stopBtn) stopBtn.disabled = true;
        stopPolling();
    } else if (session.status === 'expired') {
        if (label) label.textContent = 'Capture session expired (cloudflared stopped)';
        if (stopBtn) stopBtn.disabled = true;
        stopPolling();
    } else {
        if (label) label.textContent = 'Tunnel not started (cloudflared idle)';
        if (stopBtn) stopBtn.disabled = true;
        stopPolling();
    }
}

async function refreshStatus() {
    try {
        const data = await apiGet('/status');
        renderResources(data);
        renderCaptureSession(data.capture);
        renderAutoState(data.browserImport);
    } catch (err) {
        const pill = document.getElementById('ez-res-pill');
        if (pill) {
            pill.className = 'ez-res-pill warn';
            pill.innerHTML = `<span class="ez-status-dot err"></span><span>Server Plugin ezimport offline</span>`;
        }
        const cfText = document.getElementById('ez-cf-status-text');
        if (cfText) cfText.textContent = `Cannot reach Server Plugin (${err.message})`;
    }
}

function ensurePolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(async () => {
        try {
            const data = await apiGet('/capture/status');
            renderCaptureSession(data.session);
        } catch { /* ignore */ }
    }, 2000);
}

function stopPolling() {
    if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
    }
}

async function handleStartCapture() {
    const startBtn = document.getElementById('ez-cap-start-btn');
    if (startBtn) {
        startBtn.disabled = true;
        startBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Starting cloudflared...';
    }
    try {
        const url = document.getElementById('ez-cap-url')?.value || '';
        const char_name = document.getElementById('ez-cap-name')?.value || '';
        const data = await apiPost('/capture/start', { url, char_name });
        renderCaptureSession(data.session);
        toast('success', 'Cloudflared tunnel started! Paste details into JanitorAI Proxy settings.');
    } catch (err) {
        toast('error', err.message);
    } finally {
        if (startBtn) {
            startBtn.disabled = false;
            startBtn.innerHTML = '<i class="fa-solid fa-play"></i> Start Cloudflared &amp; Create API';
        }
    }
}

async function handleStopCapture() {
    try {
        const data = await apiPost('/capture/stop');
        renderCaptureSession(data.session);
        toast('info', 'Cloudflared tunnel stopped.');
    } catch (err) {
        toast('error', err.message);
    }
}

function bindEvents() {
    document.getElementById('ez-close-btn')?.addEventListener('click', closeModal);
    document.getElementById('ez-prev-close')?.addEventListener('click', closePreview);
    document.getElementById('ezimport-backdrop')?.addEventListener('click', (e) => {
        if (e.target.id === 'ezimport-backdrop') closeModal();
    });
    document.getElementById('ezimport-preview-overlay')?.addEventListener('click', (e) => {
        if (e.target.id === 'ezimport-preview-overlay') closePreview();
    });

    const toggleDrawer = () => document.getElementById('ez-res-drawer')?.classList.toggle('ez-show');
    document.getElementById('ez-res-pill')?.addEventListener('click', toggleDrawer);
    document.getElementById('ez-res-details-btn')?.addEventListener('click', toggleDrawer);
    document.getElementById('ez-install-all-btn')?.addEventListener('click', handleInstallAllResources);
    document.getElementById('ez-res-br-install')?.addEventListener('click', handleSetupBrowser);
    document.getElementById('ez-res-cf-install')?.addEventListener('click', handleInstallCloudflared);

    document.querySelectorAll('.ez-tab').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.ezTab));
    });

    document.getElementById('ez-search-btn')?.addEventListener('click', () => loadDiscover(1, false));
    document.getElementById('ez-shuffle-btn')?.addEventListener('click', () => loadDiscover(1, true));
    document.getElementById('ez-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadDiscover(1, false); });
    document.getElementById('ez-user')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadDiscover(1, false); });
    ['ez-source', 'ez-tag', 'ez-sort', 'ez-nsfw'].forEach(id => {
        document.getElementById(id)?.addEventListener('change', () => loadDiscover(1, false));
    });

    document.getElementById('ez-prev-page')?.addEventListener('click', () => {
        if (state.page > 1) loadDiscover(state.page - 1, false);
    });
    document.getElementById('ez-next-page')?.addEventListener('click', () => loadDiscover(state.page + 1, false));

    document.getElementById('ez-direct-import-btn')?.addEventListener('click', handleDirectUrlImport);
    document.getElementById('ez-direct-url')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleDirectUrlImport(); });

    document.getElementById('ez-grid')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ez-action]');
        if (!btn) return;
        const item = state.items[Number(btn.dataset.ezIdx)];
        if (!item) return;
        const action = btn.dataset.ezAction;
        if (action === 'preview') void openPreview(item);
        else if (action === 'import-chat') void handleImportItem(item, true);
        else if (action === 'auto-import') triggerAutoImportForItem(item);
    });

    // Auto Import & Patchright controls
    document.getElementById('ez-global-view-btn')?.addEventListener('click', () => switchTab('auto'));
    document.getElementById('ez-header-login-btn')?.addEventListener('click', () => {
        switchTab('auto');
        void handleOpenLogin();
    });
    document.getElementById('ez-hl-check-btn')?.addEventListener('click', handleCheckSession);
    document.getElementById('ez-hl-install-btn')?.addEventListener('click', handleSetupBrowser);
    document.getElementById('ez-auto-check-btn')?.addEventListener('click', handleCheckSession);
    document.getElementById('ez-auto-start-btn')?.addEventListener('click', () => handleStartAutoImport());
    document.getElementById('ez-auto-url')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleStartAutoImport(); });
    document.getElementById('ez-auto-cancel-btn')?.addEventListener('click', handleCancelAutoImport);
    document.getElementById('ez-auto-login-btn')?.addEventListener('click', (e) => {
        if (e.currentTarget?.dataset?.ezMode === 'cancel') void handleCancelAutoImport();
        else void handleOpenLogin();
    });
    document.getElementById('ez-auto-logout-btn')?.addEventListener('click', handleLogoutSession);

    // Manual Cloudflared Capture controls
    document.getElementById('ez-cf-refresh-btn')?.addEventListener('click', refreshStatus);
    document.getElementById('ez-cf-install-btn')?.addEventListener('click', handleInstallCloudflared);
    document.getElementById('ez-cap-start-btn')?.addEventListener('click', handleStartCapture);
    document.getElementById('ez-cap-stop-btn')?.addEventListener('click', handleStopCapture);

    document.querySelectorAll('[data-ez-copy]').forEach(btn => {
        btn.addEventListener('click', () => {
            const target = document.getElementById(btn.dataset.ezCopy);
            if (target) void copyText(target.value, btn.dataset.ezCopy.replace('ez-cap-', ''));
        });
    });
}

async function mountExtension() {
    document.getElementById('ezimport-top-btn')?.remove();

    if (!document.getElementById('ezimport-backdrop')) {
        const wrap = document.createElement('div');
        wrap.innerHTML = buildModalHtml();
        document.body.appendChild(wrap);
        bindEvents();
    }

    const charBtnContainer = document.getElementById('rm_buttons_container') || document.getElementById('rm_button_bar');
    if (charBtnContainer && !document.getElementById('ezimport-char-btn')) {
        const btn = document.createElement('div');
        btn.id = 'ezimport-char-btn';
        btn.className = 'menu_button fa-solid fa-compass';
        btn.title = 'ezimport — Discover & Import AI Characters';
        btn.addEventListener('click', () => openModal('discover'));
        charBtnContainer.appendChild(btn);
    }

    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (container && !document.getElementById('ezimport_open_discover')) {
        try {
            const html = await fetch(`/scripts/extensions/${EXTENSION_FOLDER}/settings.html`).then(r => r.text());
            const div = document.createElement('div');
            div.innerHTML = html;
            container.appendChild(div);
            document.getElementById('ezimport_open_discover')?.addEventListener('click', () => openModal('discover'));
            document.getElementById('ezimport_open_auto')?.addEventListener('click', () => openModal('auto'));
            document.getElementById('ezimport_setup_browser')?.addEventListener('click', handleSetupBrowser);
            document.getElementById('ezimport_open_capture')?.addEventListener('click', () => openModal('capture'));
        } catch (err) {
            console.warn('[ezimport] Could not mount settings.html:', err);
        }
    }
}

jQuery(() => {
    void mountExtension();
});
