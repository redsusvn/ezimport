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
    manualPlatform: 'saucepan',
    saucepanSlide: 0,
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
    lastCaptureSession: null,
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

function buildApiError(res, data) {
    const msg = data?.error || (res.status === 404
        ? 'HTTP 404 — ezimport Server Plugin is not installed or not enabled yet. Install server-plugin/ into <SillyTavern>/plugins/ezimport/, set enableServerPlugins: true in config.yaml, and restart SillyTavern.'
        : `HTTP ${res.status}`);
    const err = new Error(msg);
    err.status = res.status;
    err.isPluginOffline404 = res.status === 404 && !data?.error;
    err.manualGuide = data?.manualGuide || null;
    err.manualGuides = Array.isArray(data?.manualGuides) ? data.manualGuides : null;
    return err;
}

async function apiGet(path) {
    const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders(false) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw buildApiError(res, data);
    return data;
}

async function apiPost(path, body = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw buildApiError(res, data);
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
          <i class="fa-solid fa-robot"></i> Auto Import (Janitor / Saucepan)
        </button>
        <button type="button" class="ez-tab" data-ez-tab="capture">
          <i class="fa-solid fa-cloud-arrow-down"></i> Manual Import (cloudflared)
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
      <div id="ez-res-manual-guide" style="display:none;margin-top:10px;padding:12px;border-radius:10px;border:1px solid rgba(251,191,36,0.38);background:rgba(251,191,36,0.08);font-size:12px;line-height:1.55;"></div>
    </div>

    <div class="ez-body">
      <!-- TAB 1: DISCOVER -->
      <div class="ez-panel ez-active" id="ez-panel-discover">
        <div class="ez-url-bar">
          <i class="fa-solid fa-link" style="color:#818cf8;"></i>
          <input id="ez-direct-url" class="ez-input ez-input-grow" type="text" placeholder="Paste a Chub.ai, JanitorAI, or Saucepan.ai URL (https://saucepan.ai/companion/...) to import..." />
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
            <option value="saucepan">Saucepan.ai</option>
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
          <span id="ez-sp-filter-group" style="display:inline-flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;" title="Saucepan.ai: show only Open Definition companions (instant 0.4s full import!)">
              <input type="checkbox" id="ez-open-def" /> Open Def ⚡
            </label>
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;" title="Saucepan.ai: show only companions that allow custom providers or have open definitions">
              <input type="checkbox" id="ez-custom-only" /> Importable Only
            </label>
          </span>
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
          <span style="opacity:0.7;">JanitorAI &amp; Saucepan.ai links support 1-click background Auto Import via Apostate.</span>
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
              <h3><i class="fa-solid fa-robot" style="color:#818cf8;"></i> Auto Import (JanitorAI &amp; Saucepan.ai)</h3>
              <p style="font-size:12.5px;opacity:0.82;margin:0 0 12px;line-height:1.5;">
                Paste a <strong>JanitorAI</strong> (<code>janitorai.com/characters/...</code>) or <strong>Saucepan.ai</strong> (<code>saucepan.ai/companion/...</code>) link. Launches Apostate headless (only opens a visible window if login is needed), starts a brand-new chat, captures the full character description, system prompt &amp; greeting, and <strong>automatically cleans up the temporary provider &amp; tunnel</strong>.
              </p>
              <div class="ez-kv">
                <label>Character URL</label>
                <input id="ez-auto-url" class="ez-input" type="text" placeholder="https://janitorai.com/characters/... or https://saucepan.ai/companion/..." />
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
                <div class="ez-step-chip" data-pct="52"><i class="fa-regular fa-circle"></i> 3. Proxy/Tunnel</div>
                <div class="ez-step-chip" data-pct="60"><i class="fa-regular fa-circle"></i> 4. Setup</div>
                <div class="ez-step-chip" data-pct="70"><i class="fa-regular fa-circle"></i> 5. New Chat</div>
                <div class="ez-step-chip" data-pct="78"><i class="fa-regular fa-circle"></i> 6. Select Model</div>
                <div class="ez-step-chip" data-pct="85"><i class="fa-regular fa-circle"></i> 7. Capture</div>
                <div class="ez-step-chip" data-pct="93"><i class="fa-regular fa-circle"></i> 8. Cleanup</div>
              </div>
              <div id="ez-auto-result" style="font-size:12.5px;opacity:0.9;"></div>
              <div id="ez-auto-manual-fallback" style="display:none;margin-top:10px;">
                <button type="button" class="ez-btn ez-btn-warn ez-btn-sm" id="ez-cant-login-fallback-btn">
                  <i class="fa-solid fa-hand-pointer"></i> I can't log in — Manual Import (Step-by-Step Guide)
                </button>
              </div>
              <div id="ez-auto-log" class="ez-live-log" style="display:none;"></div>
            </div>
          </div>

          <div>
            <!-- Account Sessions Card (JanitorAI + Saucepan.ai) -->
            <div class="ez-box">
              <h3><i class="fa-solid fa-user-shield"></i> Account Sessions (JanitorAI &amp; Saucepan.ai)</h3>
              <div style="font-size:11.5px;font-weight:700;opacity:0.7;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.04em;">JanitorAI</div>
              <div class="ez-acct-card">
                <div class="ez-acct-avatar" id="ez-acct-avatar">?</div>
                <div class="ez-acct-meta">
                  <div class="ez-acct-name">
                    <span id="ez-acct-dot" class="ez-status-dot"></span>
                    <span id="ez-acct-name">Session not checked yet</span>
                  </div>
                  <div class="ez-acct-sub" id="ez-acct-sub">Click "Check" or "Log in" to verify your JanitorAI account.</div>
                  <div class="ez-acct-sub" id="ez-acct-extra" style="opacity:0.65;"></div>
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
                <button type="button" class="ez-btn ez-btn-sm" id="ez-auto-check-btn">
                  <i class="fa-solid fa-rotate"></i> Check JanitorAI
                </button>
                <button type="button" class="ez-btn ez-btn-success ez-btn-sm" id="ez-auto-login-btn">
                  <i class="fa-solid fa-right-to-bracket"></i> Log in to JanitorAI
                </button>
                <button type="button" class="ez-btn ez-btn-warn ez-btn-sm" id="ez-cant-login-janitor-btn" title="Import from JanitorAI using your own browser via Manual Proxy">
                  <i class="fa-solid fa-person-chalkboard"></i> I can't log in — Manual Import
                </button>
              </div>

              <div style="font-size:11.5px;font-weight:700;opacity:0.7;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.04em;">Saucepan.ai</div>
              <div class="ez-acct-card">
                <div class="ez-acct-avatar" id="ez-sp-acct-avatar">?</div>
                <div class="ez-acct-meta">
                  <div class="ez-acct-name">
                    <span id="ez-sp-acct-dot" class="ez-status-dot"></span>
                    <span id="ez-sp-acct-name">Session not checked yet</span>
                  </div>
                  <div class="ez-acct-sub" id="ez-sp-acct-sub">Click "Check" or "Log in" to verify your Saucepan.ai account.</div>
                  <div class="ez-acct-sub" id="ez-sp-acct-extra" style="opacity:0.65;"></div>
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" class="ez-btn ez-btn-sm" id="ez-sp-check-btn">
                  <i class="fa-solid fa-rotate"></i> Check Saucepan
                </button>
                <button type="button" class="ez-btn ez-btn-success ez-btn-sm" id="ez-sp-login-btn">
                  <i class="fa-solid fa-right-to-bracket"></i> Log in to Saucepan
                </button>
                <button type="button" class="ez-btn ez-btn-warn ez-btn-sm" id="ez-cant-login-btn" title="Import from Saucepan.ai using your own browser via Step-by-Step Slideshow">
                  <i class="fa-solid fa-person-chalkboard"></i> I can't log in — Manual Import
                </button>
                <button type="button" class="ez-btn ez-btn-danger ez-btn-sm" id="ez-auto-logout-btn">
                  <i class="fa-solid fa-trash"></i> Clear Sessions
                </button>
              </div>
            </div>

            <div class="ez-box">
              <h3><i class="fa-solid fa-circle-info"></i> How Auto Import Works</h3>
              <ol style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.55;opacity:0.88;">
                <li><strong>JanitorAI:</strong> Checks session in headless Apostate → directly grabs full definition, scenario, examples &amp; all alternate greetings from JanitorAI's API (<strong>no localhost proxy, no cloudflared, never touches your proxy settings</strong>; auto-falls back if needed).</li>
                <li><strong>Saucepan.ai:</strong> Checks session &amp; starts temporary tunnel in parallel (<code>cloudflared</code> with automatic <code>localhost.run</code> fallback) → fast REST API capture of full description, system prompt &amp; greeting → <strong>deletes temp provider, temp chat &amp; tunnel automatically</strong>.</li>
                <li>If not logged in → opens a visible Apostate window for you to sign in, saves cookies cleanly, then auto-hides and continues in the background.</li>
              </ol>
            </div>
          </div>
        </div>
      </div>

      <!-- TAB 3: MANUAL IMPORT VIA CLOUDFLARED (SAUCEPAN SLIDESHOW + JANITORAI) -->
      <div class="ez-panel" id="ez-panel-capture">
        <div class="ez-manual-plat-bar">
          <button type="button" class="ez-btn ez-btn-sm ez-plat-btn ez-active" data-ez-manual-plat="saucepan">
            <i class="fa-solid fa-fire-burner"></i> Saucepan.ai (Step-by-Step Slideshow)
          </button>
          <button type="button" class="ez-btn ez-btn-sm ez-plat-btn" data-ez-manual-plat="janitor">
            <i class="fa-solid fa-wand-magic-sparkles"></i> JanitorAI (Manual Proxy)
          </button>
        </div>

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

            <div class="ez-box ez-cap-launch-card">
              <div class="ez-cap-launch-head">
                <div>
                  <h3 style="margin:0;"><i class="fa-solid fa-bolt" style="color:#f59e0b;"></i> Manual Capture API (Cloudflared)</h3>
                  <p class="ez-cap-sub">
                    Works in your own regular browser. Paste a <strong>JanitorAI</strong> or <strong>Saucepan.ai</strong> link — tunnel &amp; one-time key shut down automatically after capture.
                  </p>
                </div>
                <span id="ez-cap-detect-pill" class="ez-detect-pill">
                  <i class="fa-solid fa-wand-magic-sparkles"></i> Auto-detects site
                </span>
              </div>

              <div class="ez-field-group">
                <label class="ez-field-label" for="ez-cap-url">
                  <span>Character Link <span class="ez-field-opt">(JanitorAI or Saucepan.ai · optional)</span></span>
                </label>
                <div class="ez-input-icon-wrap">
                  <i class="fa-solid fa-link ez-input-icon"></i>
                  <input id="ez-cap-url" class="ez-input ez-input-with-icon" type="text" placeholder="https://saucepan.ai/companion/... or https://janitorai.com/characters/..." />
                  <button type="button" id="ez-cap-url-clear" class="ez-input-clear" title="Clear link" style="display:none;">✕</button>
                </div>
              </div>

              <div class="ez-field-group">
                <label class="ez-field-label" for="ez-cap-name">
                  <span>Character Name <span class="ez-field-opt">(optional — auto-detected from site &amp; prompt)</span></span>
                </label>
                <div class="ez-input-icon-wrap">
                  <i class="fa-regular fa-id-badge ez-input-icon"></i>
                  <input id="ez-cap-name" class="ez-input ez-input-with-icon" type="text" placeholder="Leave blank to auto-detect name" />
                </div>
              </div>

              <div class="ez-cap-launch-footer">
                <label class="ez-check-toggle">
                  <input type="checkbox" id="ez-cap-auto-chat" checked />
                  <span>Open chat immediately after import</span>
                </label>
                <div class="ez-cap-launch-btns">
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
                <label>Provider URL</label>
                <input id="ez-cap-proxy-url" class="ez-input" type="text" readonly placeholder="Click 'Start Cloudflared & Create API' to generate URL..." />
                <button type="button" class="ez-btn ez-btn-sm" data-ez-copy="ez-cap-proxy-url">Copy</button>
              </div>
              <div class="ez-kv">
                <label>Model ID</label>
                <input id="ez-cap-model" class="ez-input" type="text" readonly value="ezimport-capture" />
                <button type="button" class="ez-btn ez-btn-sm" data-ez-copy="ez-cap-model">Copy</button>
              </div>
              <div class="ez-kv">
                <label>API Key</label>
                <input id="ez-cap-key" class="ez-input" type="text" readonly placeholder="Auto-destroyed after import completes" />
                <button type="button" class="ez-btn ez-btn-sm" data-ez-copy="ez-cap-key">Copy</button>
              </div>
              <div id="ez-cap-result-msg" style="font-size:12.5px;margin-top:8px;"></div>
            </div>
          </div>

          <div>
            <!-- SAUCEPAN.AI INTERACTIVE SLIDESHOW GUIDE -->
            <div id="ez-manual-guide-saucepan">
              <div class="ez-box ez-slide-shell">
                <div class="ez-slide-head">
                  <div>
                    <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#f59e0b;">Saucepan.ai Visual Guide</div>
                    <h3 style="margin:2px 0 0;" id="ez-sp-slide-title">Step 1 of 6 — Open Providers Settings</h3>
                  </div>
                  <span class="ez-pct-badge" id="ez-sp-slide-badge">1 / 6</span>
                </div>

                <div class="ez-slide-dots" id="ez-sp-slide-dots">
                  <button type="button" class="ez-slide-dot ez-active" data-ez-slide="0">1. Providers</button>
                  <button type="button" class="ez-slide-dot" data-ez-slide="1">2. Custom</button>
                  <button type="button" class="ez-slide-dot" data-ez-slide="2">3. Paste Info</button>
                  <button type="button" class="ez-slide-dot" data-ez-slide="3">4. New Chat</button>
                  <button type="button" class="ez-slide-dot" data-ez-slide="4">5. Select &amp; Send</button>
                  <button type="button" class="ez-slide-dot" data-ez-slide="5">6. Delete Temp</button>
                </div>

                <div id="ez-sp-slide-stage" class="ez-slide-stage"></div>

                <div class="ez-slide-nav">
                  <button type="button" class="ez-btn ez-btn-sm" id="ez-sp-prev-slide">
                    <i class="fa-solid fa-arrow-left"></i> Previous
                  </button>
                  <span id="ez-sp-slide-hint" style="font-size:11.5px;opacity:0.75;text-align:center;">Follow the highlighted controls on Saucepan.ai</span>
                  <button type="button" class="ez-btn ez-btn-primary ez-btn-sm" id="ez-sp-next-slide">
                    Next <i class="fa-solid fa-arrow-right"></i>
                  </button>
                </div>
              </div>
            </div>

            <!-- JANITORAI MANUAL PROXY GUIDE -->
            <div id="ez-manual-guide-janitor" style="display:none;">
              <div class="ez-box">
                <h3><i class="fa-solid fa-list-ol"></i> Manual Steps on JanitorAI</h3>
                <ol style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.55;">
                  <li>Click <strong>Start Cloudflared &amp; Create API</strong> on the left.</li>
                  <li>Open your character on <strong>JanitorAI</strong> → start a new chat → open <strong>Using Proxy</strong>.</li>
                  <li>Paste the <strong>Provider URL</strong>, <strong>Model ID</strong>, and <strong>API Key</strong> → click <strong>Save</strong>.</li>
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
        const jReady = Boolean(data.browserImport?.sessions?.janitor?.loggedIn || data.browserImport?.session?.loggedIn);
        const sReady = Boolean(data.browserImport?.sessions?.saucepan?.loggedIn);
        const readyParts = [];
        if (jReady) readyParts.push('JanitorAI Ready');
        if (sReady) readyParts.push('Saucepan Ready');
        const acctTag = readyParts.length ? ` · ${readyParts.join(' · ')}` : '';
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

function showManualInstallGuide({ type = 'plugin404', errorMessage = '', guides = [] } = {}) {
    const drawer = document.getElementById('ez-res-drawer');
    const box = document.getElementById('ez-res-manual-guide');
    if (!box) return;
    if (drawer) drawer.classList.add('ez-show');

    const blocks = [];
    if (type === 'plugin404') {
        const extPathHint = EXTENSION_FOLDER || 'third-party/SillyTavern-ezimport';
        blocks.push(`
<div style="font-weight:700;color:#fcd34d;margin-bottom:6px;"><i class="fa-solid fa-triangle-exclamation"></i> HTTP 404 — Companion Server Plugin Not Installed / Not Enabled</div>
<div style="opacity:0.9;margin-bottom:8px;">Installing via SillyTavern's Extensions menu only installs the UI part. To enable 1-click Browser &amp; cloudflared setup, Discover, and Auto Import, complete Step 2:</div>
<ol style="margin:0 0 8px;padding-left:18px;">
  <li><strong>1-Click Script (Easiest):</strong> Open <code>&lt;SillyTavern&gt;/data/default-user/extensions/${esc(extPathHint)}/</code> and run <code>install-server-plugin.bat</code> (Windows) or <code>./install-server-plugin.sh</code> (macOS/Linux).</li>
  <li><strong>Or Manual Setup:</strong> Copy the <code>server-plugin/</code> folder inside that extension folder to <code>&lt;SillyTavern&gt;/plugins/ezimport/</code>, run <code>npm install --omit=dev</code> inside <code>plugins/ezimport/</code>, set <code>enableServerPlugins: true</code> in <code>config.yaml</code>, then <strong>restart SillyTavern</strong>.</li>
</ol>
<div style="display:flex;gap:8px;flex-wrap:wrap;">
  <button type="button" class="ez-btn ez-btn-sm" data-ez-copy-cmd="cd plugins/ezimport && npm install --omit=dev"><i class="fa-regular fa-copy"></i> Copy npm install cmd</button>
  <button type="button" class="ez-btn ez-btn-sm" data-ez-copy-cmd="enableServerPlugins: true"><i class="fa-regular fa-copy"></i> Copy config.yaml line</button>
</div>`);
    } else {
        const list = Array.isArray(guides) && guides.length ? guides : [
            {
                title: type === 'cloudflared' ? 'Manual cloudflared Installation' : 'Manual Browser Setup (Apostate / Patchright)',
                releaseUrl: type === 'cloudflared'
                    ? 'https://github.com/cloudflare/cloudflared/releases/latest'
                    : 'https://github.com/heretic-tech/apostate/releases',
                command: type === 'cloudflared'
                    ? 'winget install --id Cloudflare.cloudflared'
                    : 'cd plugins/ezimport && npm install && npx patchright install chromium',
                note: type === 'cloudflared'
                    ? 'Download the binary for your OS from GitHub Releases and place it in plugins/ezimport/bin/cloudflared.exe (or cloudflared), OR rely on the built-in SSH fallback.'
                    : 'If Apostate binary download fails (404 / unsupported OS), installing Patchright Chromium or having Google Chrome / Edge installed lets ezimport fall back automatically.',
            },
        ];
        if (errorMessage) {
            blocks.push(`<div style="color:#fca5a5;font-weight:700;margin-bottom:6px;"><i class="fa-solid fa-circle-xmark"></i> ${esc(errorMessage)}</div>`);
        }
        for (const g of list) {
            blocks.push(`
<div style="padding:8px 10px;border-radius:8px;background:rgba(0,0,0,0.22);margin-top:6px;">
  <div style="font-weight:700;color:#fcd34d;margin-bottom:4px;">${esc(g.title || 'Manual Install Guide')}</div>
  ${g.command ? `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:4px 0;"><code style="word-break:break-all;">${esc(g.command)}</code><button type="button" class="ez-btn ez-btn-sm" data-ez-copy-cmd="${esc(g.command)}"><i class="fa-regular fa-copy"></i> Copy</button></div>` : ''}
  ${g.targetPath ? `<div style="opacity:0.85;font-size:11.5px;">Or drop the downloaded binary at: <code>${esc(g.targetPath)}</code></div>` : ''}
  ${g.releaseUrl ? `<div style="margin-top:4px;"><a href="${esc(g.releaseUrl)}" target="_blank" rel="noopener noreferrer" style="color:#93c5fd;text-decoration:underline;">Open Official GitHub Releases ↗</a></div>` : ''}
  ${g.note ? `<div style="opacity:0.8;font-size:11.5px;margin-top:4px;">${esc(g.note)}</div>` : ''}
</div>`);
        }
    }

    box.innerHTML = blocks.join('');
    box.style.display = 'block';
    box.querySelectorAll('[data-ez-copy-cmd]').forEach(b => {
        b.addEventListener('click', () => copyText(b.dataset.ezCopyCmd || '', 'command'));
    });
}

function hideManualInstallGuide() {
    const box = document.getElementById('ez-res-manual-guide');
    if (box) box.style.display = 'none';
}

async function handleInstallAllResources() {
    const btn = document.getElementById('ez-install-all-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Installing...';
    }
    toast('info', 'Installing all missing resources (Apostate Browser / cloudflared)...');
    try {
        await apiPost('/resources/install-all');
        hideManualInstallGuide();
        toast('success', 'All required resources are now installed!');
    } catch (err) {
        toast('error', `Resource setup failed: ${err.message}`);
        showManualInstallGuide({
            type: err.isPluginOffline404 ? 'plugin404' : 'all',
            errorMessage: err.message,
            guides: err.manualGuides || (err.manualGuide ? [err.manualGuide] : []),
        });
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-bolt"></i> 1-Click Install Missing';
        }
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
    toast('info', 'Setting up Apostate Chromium browser (with automatic Patchright fallback)...');
    try {
        const res = await apiPost('/browser/install');
        hideManualInstallGuide();
        const fbNote = res.apostate?.fallbackUsed ? ` (fallback: ${res.apostate.fallbackUsed})` : '';
        toast('success', `Browser ready${fbNote}! ${res.apostate?.chromiumVersion || ''}`);
    } catch (err) {
        toast('error', `Browser setup failed: ${err.message}`);
        showManualInstallGuide({
            type: err.isPluginOffline404 ? 'plugin404' : 'browser',
            errorMessage: err.message,
            guides: err.manualGuide ? [err.manualGuide] : [],
        });
    } finally {
        const brResBtn = document.getElementById('ez-res-br-install');
        if (brResBtn) { brResBtn.disabled = false; brResBtn.textContent = 'Setup Browser'; }
        const hlBtn = document.getElementById('ez-hl-install-btn');
        if (hlBtn) { hlBtn.disabled = false; hlBtn.innerHTML = '<i class="fa-solid fa-wrench"></i> Setup Browser'; }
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
        hideManualInstallGuide();
        toast('success', `cloudflared installed! (${res.version || res.path})`);
    } catch (err) {
        toast('error', `cloudflared install failed: ${err.message}`);
        showManualInstallGuide({
            type: err.isPluginOffline404 ? 'plugin404' : 'cloudflared',
            errorMessage: err.message,
            guides: err.manualGuide ? [err.manualGuide] : [],
        });
    } finally {
        const cfBtn = document.getElementById('ez-cf-install-btn');
        if (cfBtn) { cfBtn.disabled = false; cfBtn.textContent = 'Install cloudflared'; }
        const cfResBtn = document.getElementById('ez-res-cf-install');
        if (cfResBtn) { cfResBtn.disabled = false; cfResBtn.textContent = 'Install cloudflared'; }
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
        const isOpenDefSauce = item.source === 'saucepan' && Boolean(item.openDefinition);
        const isAutoSite = (item.source === 'janitor' || item.source === 'saucepan') && !isOpenDefSauce;
        return `
<div class="ez-card" data-ez-idx="${idx}">
  <div class="ez-card-img-wrap">
    ${avSrc
        ? `<img class="ez-card-img" loading="lazy" src="${esc(avSrc)}" alt="${esc(item.name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" /><div class="ez-card-monogram" style="display:none;">${esc(initials)}</div>`
        : `<div class="ez-card-monogram">${esc(initials)}</div>`}
    <span class="ez-source-pill">${esc(item.source_label || item.source)}${isOpenDefSauce ? ' ⚡' : ''}</span>
    ${item.isNsfw ? `<span class="ez-nsfw-pill">NSFW</span>` : (isOpenDefSauce ? `<span class="ez-opendef-pill">Open Def</span>` : '')}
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
      ${isOpenDefSauce
        ? `<button type="button" class="ez-btn ez-btn-success ez-btn-sm" data-ez-action="auto-import" data-ez-idx="${idx}" title="Instant 1-click full import (Open Definition — no tunnel needed!)">Instant Import ⚡</button>`
        : (isAutoSite
            ? `<button type="button" class="ez-btn ez-btn-success ez-btn-sm" data-ez-action="auto-import" data-ez-idx="${idx}" title="Fast auto-import full character card from ${esc(item.source_label || item.source)}">Auto Import</button>`
            : `<button type="button" class="ez-btn ez-btn-primary ez-btn-sm" data-ez-action="import-chat" data-ez-idx="${idx}">Import &amp; Chat</button>`)}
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
        const srcVal = document.getElementById('ez-source')?.value || 'all';
        const spGrp = document.getElementById('ez-sp-filter-group');
        if (spGrp) spGrp.style.display = (srcVal === 'saucepan' || srcVal === 'all') ? 'inline-flex' : 'none';
        const payload = {
            query: document.getElementById('ez-q')?.value || '',
            username: document.getElementById('ez-user')?.value || '',
            source: srcVal,
            tag_id: document.getElementById('ez-tag')?.value || '',
            sort: document.getElementById('ez-sort')?.value || 'random',
            nsfw: Boolean(document.getElementById('ez-nsfw')?.checked),
            open_definition_only: Boolean(document.getElementById('ez-open-def')?.checked),
            importable_only: Boolean(document.getElementById('ez-custom-only')?.checked),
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
        saucepan_id: item.saucepan_id,
        saucepan_url: item.saucepan_url,
        saucepan_meta: item.source === 'saucepan' ? item : undefined,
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
        toast('warning', 'Please paste a Chub.ai, JanitorAI, or Saucepan.ai link first.');
        return;
    }
    if (/janitorai\.com|jannyai\.com|saucepan\.ai/i.test(rawUrl)) {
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
        const previewToken = Date.now() + ':' + (item.id || item.name || '');
        state.previewData = { item, fetched, previewToken };
        const d = fetched.card?.data || {};
        const avSrc = (fetched.avatar_url || item.avatar_url)
            ? `${API_BASE}/avatar?url=${encodeURIComponent(fetched.avatar_url || item.avatar_url)}`
            : '';
        const loreCount = Array.isArray(d.character_book?.entries) ? d.character_book.entries.length : (fetched.lorebook_count || 0);
        const altCount = Array.isArray(d.alternate_greetings) ? d.alternate_greetings.length : 0;
        const provNote = fetched.open_definition
            ? ' · Open Definition (Full Card)'
            : (fetched.providers_profile === 'vetted_only' ? ' · Vetted Models Only' : '');
        const willHydrateSaucepan = Boolean(
            fetched.needs_browser_preview
            && item.source === 'saucepan'
            && state.lastResources?.browserImport?.sessions?.saucepan?.loggedIn
        );

        bodyEl.innerHTML = `
<div class="ez-preview-top">
  ${avSrc ? `<img class="ez-preview-avatar" src="${esc(avSrc)}" alt="${esc(d.name)}" />` : ''}
  <div style="flex:1;min-width:0;">
    <div style="font-size:17px;font-weight:700;margin-bottom:4px;">${esc(d.name)}</div>
    <div style="font-size:12px;opacity:0.75;margin-bottom:8px;">
      Source: <strong>${esc(item.source_label || item.source)}</strong>
      ${d.creator ? ` · Creator: ${esc(d.creator)}` : ''}
      ${loreCount ? ` · Lorebook: ${loreCount} entries` : ''}
      <span id="ez-prev-scen-badge">${altCount ? ` · ${altCount + 1} Starting Scenarios` : (fetched.scenario_count > 1 ? ` · ${fetched.scenario_count} Scenarios` : '')}</span>
      ${provNote}
    </div>
    ${fetched.is_metadata_only ? `<div class="ez-notice" style="margin:0 0 8px;">${esc(item.source_label || 'Catalog')} preview shows the companion profile &amp; starting message(s). Click <strong>Auto Import</strong> or <strong>Manual Import (Slideshow)</strong> to capture the hidden AI definition &amp; system prompt${fetched.providers_profile === 'vetted_only' ? ' (note: this creator currently set Vetted Models Only)' : ''}.</div>` : ''}
    <div class="ez-tags">${(d.tags || []).slice(0, 10).map(t => `<span class="ez-tag">${esc(t)}</span>`).join('')}</div>
  </div>
</div>
<div>
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;display:flex;align-items:center;justify-content:space-between;gap:8px;">
    <span>Description / Profile</span>
    <span id="ez-prev-hydrate-status" style="font-weight:500;opacity:0.75;font-size:11px;">${willHydrateSaucepan ? '<i class="fa-solid fa-spinner fa-spin"></i> Loading full profile &amp; starting scenarios...' : ''}</span>
  </div>
  <div class="ez-preview-block" id="ez-prev-desc-block">${esc(d.description || '(Empty)')}</div>
</div>
<div id="ez-prev-first-wrap">
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;" id="ez-prev-first-label">First Message${altCount ? ` (Scenario 1 of ${altCount + 1})` : ''}</div>
  <div class="ez-preview-block" id="ez-prev-first-block">${esc(d.first_mes || '')}</div>
</div>
<div id="ez-prev-alt-wrap" style="${altCount ? '' : 'display:none;'}">
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;" id="ez-prev-alt-label">Alternate Starting Scenarios (+${altCount})</div>
  <div class="ez-preview-block" id="ez-prev-alt-block">${altCount ? esc(d.alternate_greetings.map((g, i) => `--- Scenario ${i + 2} ---\n${g}`).join('\n\n')) : ''}</div>
</div>
${d.scenario ? `<div>
  <div style="font-size:12px;font-weight:700;margin-bottom:4px;opacity:0.85;">Scenario</div>
  <div class="ez-preview-block">${esc(d.scenario)}</div>
</div>` : ''}`;

        const isVettedOnly = item.source === 'saucepan' && fetched.providers_profile === 'vetted_only' && !fetched.open_definition;
        const isCapturePlatform = item.source === 'janitor' || item.source === 'saucepan';
        footerEl.innerHTML = `
<button type="button" class="ez-btn" id="ez-prev-cancel">Close</button>
${isCapturePlatform
    ? `<button type="button" class="ez-btn ez-btn-success" id="ez-prev-janitor-auto" ${isVettedOnly ? 'disabled title="Creator disabled custom providers (Vetted Models Only)"' : ''}><i class="fa-solid fa-robot"></i> ${isVettedOnly ? 'Auto Import (Disabled by Creator)' : (fetched.open_definition ? 'Instant Import ⚡' : 'Auto Import')}</button>
       <button type="button" class="ez-btn ez-btn-warn" id="ez-prev-janitor-cap" ${isVettedOnly ? 'disabled title="Creator disabled custom providers (Vetted Models Only)"' : ''}><i class="fa-solid fa-person-chalkboard"></i> Manual Import ${item.source === 'saucepan' ? '(Slideshow)' : '(cloudflared)'}</button>`
    : `<button type="button" class="ez-btn" id="ez-prev-import-only"><i class="fa-solid fa-plus"></i> Import Only</button>
       <button type="button" class="ez-btn ez-btn-primary" id="ez-prev-import-chat"><i class="fa-solid fa-comments"></i> Import &amp; Chat</button>`}`;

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

        // Progressive non-blocking hydration for Saucepan full profile & starting scenarios (cached + warm browser!)
        if (willHydrateSaucepan) {
            void apiPost('/saucepan/preview-details', {
                url: fetched.saucepan_url || item.saucepan_url || '',
                saucepan_id: item.saucepan_id || '',
            }).then(det => {
                if (!state.previewData || state.previewData.previewToken !== previewToken) return;
                const statusEl = document.getElementById('ez-prev-hydrate-status');
                if (!det?.ok) {
                    if (statusEl) statusEl.textContent = '';
                    return;
                }
                if (statusEl) statusEl.innerHTML = '<span style="color:#6ee7b7;"><i class="fa-solid fa-check"></i> Loaded full profile</span>';
                const cardData = state.previewData.fetched.card?.data;
                if (det.description) {
                    if (cardData) {
                        cardData.description = det.description;
                        cardData.creator_notes = det.description;
                        state.previewData.fetched.card.description = det.description;
                    }
                    const descEl = document.getElementById('ez-prev-desc-block');
                    if (descEl) descEl.textContent = det.description;
                }
                if (det.first_mes) {
                    if (cardData) {
                        cardData.first_mes = det.first_mes;
                        state.previewData.fetched.card.first_mes = det.first_mes;
                    }
                    const firstEl = document.getElementById('ez-prev-first-block');
                    if (firstEl) firstEl.textContent = det.first_mes;
                }
                const alts = Array.isArray(det.alternate_greetings) ? det.alternate_greetings : [];
                if (alts.length) {
                    if (cardData) cardData.alternate_greetings = alts;
                    const total = alts.length + 1;
                    const badge = document.getElementById('ez-prev-scen-badge');
                    const firstLbl = document.getElementById('ez-prev-first-label');
                    const altWrap = document.getElementById('ez-prev-alt-wrap');
                    const altLbl = document.getElementById('ez-prev-alt-label');
                    const altBlk = document.getElementById('ez-prev-alt-block');
                    if (badge) badge.textContent = ` · ${total} Starting Scenarios`;
                    if (firstLbl) firstLbl.textContent = `First Message (Scenario 1 of ${total})`;
                    if (altWrap) altWrap.style.display = 'block';
                    if (altLbl) altLbl.textContent = `Alternate Starting Scenarios (+${alts.length})`;
                    if (altBlk) altBlk.textContent = alts.map((g, i) => `--- Scenario ${i + 2} ---\n${g}`).join('\n\n');
                }
            }).catch(() => {
                const statusEl = document.getElementById('ez-prev-hydrate-status');
                if (statusEl) statusEl.textContent = '';
            });
        }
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
    const target = item.saucepan_url || item.janitor_url || item.janny_url || '';
    if (autoUrl) autoUrl.value = target;
    switchTab('auto');
    void handleStartAutoImport(target, item.source === 'janitor' ? item : null);
}

function openCaptureForJanitorItem(item) {
    const isSauce = item.source === 'saucepan';
    const urlInput = document.getElementById('ez-cap-url');
    const nameInput = document.getElementById('ez-cap-name');
    if (urlInput) urlInput.value = item.saucepan_url || item.janitor_url || item.janny_url || '';
    if (nameInput) nameInput.value = item.name || '';
    setManualPlatform(isSauce ? 'saucepan' : 'janitor');
    switchTab('capture');
}

function openManualFallback(preferredPlatform = '') {
    const autoUrlVal = (document.getElementById('ez-auto-url')?.value || '').trim();
    const inferred = preferredPlatform
        || (/saucepan\.ai/i.test(autoUrlVal) ? 'saucepan' : (/janitorai\.com|jannyai\.com/i.test(autoUrlVal) ? 'janitor' : 'saucepan'));
    const capUrlInput = document.getElementById('ez-cap-url');
    if (capUrlInput && autoUrlVal) capUrlInput.value = autoUrlVal;
    setManualPlatform(inferred);
    state.saucepanSlide = 0;
    renderSaucepanSlideshow();
    switchTab('capture');
    toast('info', `Switched to ${inferred === 'saucepan' ? 'Saucepan.ai Step-by-Step Slideshow' : 'JanitorAI Manual Proxy'} — use your own browser!`);
}

/* ── Auto Import (Patchright) UI ────────────────────────────────────── */

function renderAccountBlock({ prefix, siteLabel, sess, st, checkBtnId, loginBtnId, platform }) {
    const acct = sess?.account || null;
    const acctAvatar = document.getElementById(`${prefix}-avatar`);
    const acctDot = document.getElementById(`${prefix}-dot`);
    const acctName = document.getElementById(`${prefix}-name`);
    const acctSub = document.getElementById(`${prefix}-sub`);
    const acctExtra = document.getElementById(`${prefix}-extra`);
    const checkBtn = document.getElementById(checkBtnId);
    const loginBtn = document.getElementById(loginBtnId);
    const isThisWaitingLogin = st.status === 'waiting_login' && (st.platform || 'janitor') === platform;

    if (checkBtn) checkBtn.disabled = Boolean(st.checkingSession || st.status === 'running' || st.status === 'waiting_login');

    if (loginBtn) {
        if (isThisWaitingLogin) {
            loginBtn.className = 'ez-btn ez-btn-danger ez-btn-sm';
            loginBtn.innerHTML = '<i class="fa-solid fa-xmark"></i> Cancel Login';
            loginBtn.dataset.ezMode = 'cancel';
            loginBtn.disabled = false;
        } else if (sess?.loggedIn && acct) {
            loginBtn.className = 'ez-btn ez-btn-sm';
            loginBtn.innerHTML = '<i class="fa-solid fa-repeat"></i> Switch Account';
            loginBtn.dataset.ezMode = 'login';
            loginBtn.disabled = Boolean(st.status === 'running' || st.status === 'waiting_login');
        } else {
            loginBtn.className = 'ez-btn ez-btn-success ez-btn-sm';
            loginBtn.innerHTML = `<i class="fa-solid fa-right-to-bracket"></i> Log in to ${siteLabel}`;
            loginBtn.dataset.ezMode = 'login';
            loginBtn.disabled = Boolean(st.status === 'running' || st.status === 'waiting_login');
        }
    }

    if (acctAvatar && acctDot && acctName && acctSub && acctExtra) {
        acctDot.className = 'ez-status-dot';
        if (st.checkingSession) {
            acctDot.classList.add('wait');
            acctAvatar.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
            acctName.textContent = `Checking ${siteLabel} account...`;
            acctSub.textContent = 'Running Apostate headless to verify session...';
            acctExtra.textContent = '';
        } else if (sess?.loggedIn) {
            acctDot.classList.add('ok');
            acctAvatar.innerHTML = '<i class="fa-solid fa-check"></i>';
            acctName.textContent = 'Account Ready';
            acctSub.textContent = 'Logged in — Ready for silent background auto-import.';
            const parts = [];
            if (sess.checkedAt) parts.push(`Checked at ${new Date(sess.checkedAt).toLocaleTimeString()}`);
            acctExtra.textContent = parts.join(' · ');
        } else {
            if (sess?.checkedAt) acctDot.classList.add('err');
            acctAvatar.innerHTML = '<i class="fa-solid fa-user"></i>';
            acctName.textContent = sess?.checkedAt ? `Not logged in to ${siteLabel}` : (st.hasProfile ? 'Saved profile found (unchecked)' : `Not logged in to ${siteLabel}`);
            acctSub.textContent = sess?.error
                ? sess.error
                : (st.hasProfile
                    ? `Click "Check" to verify your ${siteLabel} session via Apostate headless.`
                    : `Click "Log in to ${siteLabel}" to open the browser window (auto-hides after sign-in).`);
            acctExtra.textContent = sess?.checkedAt ? `Checked at ${new Date(sess.checkedAt).toLocaleTimeString()}` : '';
        }
    }
}

function renderAutoState(st) {
    if (!st) return;
    const dot = document.getElementById('ez-auto-dot');
    const stepEl = document.getElementById('ez-auto-step');
    const bar = document.getElementById('ez-auto-progress');
    const resEl = document.getElementById('ez-auto-result');
    const startBtn = document.getElementById('ez-auto-start-btn');
    const cancelBtn = document.getElementById('ez-auto-cancel-btn');

    const jSess = st.sessions?.janitor || st.session || {};
    const sSess = st.sessions?.saucepan || {};
    renderAccountBlock({
        prefix: 'ez-acct',
        siteLabel: 'JanitorAI',
        sess: jSess,
        st,
        checkBtnId: 'ez-auto-check-btn',
        loginBtnId: 'ez-auto-login-btn',
        platform: 'janitor',
    });
    renderAccountBlock({
        prefix: 'ez-sp-acct',
        siteLabel: 'Saucepan.ai',
        sess: sSess,
        st,
        checkBtnId: 'ez-sp-check-btn',
        loginBtnId: 'ez-sp-login-btn',
        platform: 'saucepan',
    });

    const logoutBtn = document.getElementById('ez-auto-logout-btn');
    const headerLoginBtn = document.getElementById('ez-header-login-btn');
    if (logoutBtn) {
        logoutBtn.style.display = (jSess.loggedIn || sSess.loggedIn || st.hasProfile) ? 'inline-flex' : 'none';
    }
    if (headerLoginBtn) {
        headerLoginBtn.style.display = (!jSess.loggedIn && !sSess.loggedIn && st.status !== 'waiting_login') ? 'inline-flex' : 'none';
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

    const fallbackWrap = document.getElementById('ez-auto-manual-fallback');
    if (fallbackWrap) {
        const isCreatorBlocked = /vetted models only|allow custom providers.*disabled|proxy not allowed/i.test(st.error || '');
        const showFallback = st.status === 'waiting_login' || (st.status === 'error' && !isCreatorBlocked);
        fallbackWrap.style.display = showFallback ? 'block' : 'none';
    }

    if (busy) {
        state.wasAutoBusy = true;
        ensureAutoPolling();
        if (resEl) {
            const siteLabel = st.platform === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
            resEl.innerHTML = st.status === 'waiting_login'
                ? `<span style="color:#fcd34d;">Apostate window opened for ${siteLabel} sign-in. Once logged in, it will hide automatically and continue in the background.</span>`
                : `<span style="opacity:0.8;">Running automated import from ${siteLabel}...</span>`;
        }
    } else {
        stopAutoPolling();
        if (state.wasAutoBusy) {
            state.wasAutoBusy = false;
            void refreshStatus();
        }
        if (st.status === 'done') {
            const stats = st.capturedStats || {};
            const siteLabel = st.platform === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
            if (resEl) {
                const detailParts = [
                    `Description: ${stats.personaChars || 0} chars`,
                    stats.systemPromptChars ? `System Prompt: ${stats.systemPromptChars} chars` : '',
                    stats.scenarioChars ? `Scenario: ${stats.scenarioChars} chars` : '',
                    stats.postHistoryChars ? `Post-History: ${stats.postHistoryChars} chars` : '',
                    `Greeting: ${stats.greetingChars || 0} chars`,
                ].filter(Boolean).join(' · ');
                resEl.innerHTML = `<span style="color:#34d399;"><strong>Success!</strong> "${esc(st.charName)}" (${siteLabel}) — ${detailParts}. Temporary provider cleaned up.</span>`;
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
                    toast('success', `Imported "${imported.name}" from ${siteLabel} into SillyTavern!`);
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
        toast('warning', 'Please paste a JanitorAI or Saucepan.ai character URL first.');
        return;
    }
    const siteLabel = /saucepan\.ai/i.test(url) ? 'Saucepan.ai' : 'JanitorAI';
    try {
        const data = await apiPost('/browser-import/start', { url, janny_meta: jannyMeta });
        renderAutoState(data.state);
        ensureAutoPolling();
        toast('info', `Started ${siteLabel} Auto Import...`);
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

async function handleCheckSession(platform = 'janitor') {
    const plat = platform === 'saucepan' ? 'saucepan' : 'janitor';
    const siteLabel = plat === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
    const btns = [
        document.getElementById('ez-hl-check-btn'),
        document.getElementById('ez-auto-check-btn'),
        document.getElementById('ez-sp-check-btn'),
    ];
    btns.forEach(b => { if (b) b.disabled = true; });
    const hlDot = document.getElementById('ez-hl-dot');
    const hlText = document.getElementById('ez-hl-status-text');
    if (hlDot) hlDot.className = 'ez-status-dot wait';
    if (hlText) hlText.textContent = `Running Apostate headless session check (${siteLabel})...`;
    toast('info', `Checking Apostate headless & ${siteLabel} login session...`);
    try {
        const data = await apiPost('/browser-import/check-session', { platform: plat });
        const sess = data.session || {};
        if (sess.loggedIn) {
            toast('success', `Apostate headless ready! ${siteLabel} Account Ready.`);
        } else if (sess.headlessReady) {
            toast('info', `Apostate headless is ready, but not logged in to ${siteLabel} yet.`);
        } else {
            toast('warning', sess.error || 'Apostate headless check did not pass.');
        }
    } catch (err) {
        toast('error', `Check failed: ${err.message}`);
    } finally {
        await refreshStatus();
    }
}

async function handleOpenLogin(platform = 'janitor') {
    const plat = platform === 'saucepan' ? 'saucepan' : 'janitor';
    const siteLabel = plat === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';
    try {
        const data = await apiPost('/browser-import/login', { platform: plat });
        renderAutoState(data.state);
        ensureAutoPolling();
        toast('info', `Opening Apostate window to ${siteLabel} (will auto-hide after login)...`);
    } catch (err) {
        toast('error', err.message);
    }
}

async function handleLogoutSession() {
    try {
        const data = await apiPost('/browser-import/logout');
        renderAutoState(data.state);
        toast('success', 'Cleared saved browser login sessions.');
    } catch (err) {
        toast('error', err.message);
    }
}

/* ── Manual Import & Saucepan.ai Exact-UI Slideshow ─────────────────── */

function updateManualUrlDetectPill() {
    const url = (document.getElementById('ez-cap-url')?.value || '').trim();
    const pill = document.getElementById('ez-cap-detect-pill');
    const clearBtn = document.getElementById('ez-cap-url-clear');
    if (clearBtn) clearBtn.style.display = url ? 'inline-flex' : 'none';
    if (!pill) return;

    if (/saucepan\.ai/i.test(url)) {
        pill.className = 'ez-detect-pill saucepan';
        pill.innerHTML = '<i class="fa-solid fa-fire-burner"></i> Saucepan.ai detected';
    } else if (/janitorai\.com|jannyai\.com/i.test(url)) {
        pill.className = 'ez-detect-pill janitor';
        pill.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> JanitorAI detected';
    } else {
        pill.className = 'ez-detect-pill';
        pill.innerHTML = state.manualPlatform === 'saucepan'
            ? '<i class="fa-solid fa-fire-burner"></i> Mode: Saucepan.ai'
            : '<i class="fa-solid fa-wand-magic-sparkles"></i> Mode: JanitorAI';
    }
}

function setManualPlatform(platform) {
    state.manualPlatform = platform === 'janitor' ? 'janitor' : 'saucepan';
    document.querySelectorAll('.ez-plat-btn').forEach(btn => {
        btn.classList.toggle('ez-active', btn.dataset.ezManualPlat === state.manualPlatform);
    });
    const spGuide = document.getElementById('ez-manual-guide-saucepan');
    const jGuide = document.getElementById('ez-manual-guide-janitor');
    if (spGuide) spGuide.style.display = state.manualPlatform === 'saucepan' ? 'block' : 'none';
    if (jGuide) jGuide.style.display = state.manualPlatform === 'janitor' ? 'block' : 'none';
    updateManualUrlDetectPill();
    if (state.manualPlatform === 'saucepan') {
        renderSaucepanSlideshow();
    }
}

function renderSaucepanSlideshow() {
    const stage = document.getElementById('ez-sp-slide-stage');
    const titleEl = document.getElementById('ez-sp-slide-title');
    const badgeEl = document.getElementById('ez-sp-slide-badge');
    const hintEl = document.getElementById('ez-sp-slide-hint');
    const prevBtn = document.getElementById('ez-sp-prev-slide');
    const nextBtn = document.getElementById('ez-sp-next-slide');
    if (!stage) return;

    const sess = state.lastCaptureSession || {};
    const isWaiting = sess.status === 'waiting';
    const isCaptured = sess.status === 'captured';
    const proxyUrl = sess.proxyUrl || '';
    const apiKey = sess.apiKey || '';
    const modelName = sess.modelName || 'ezimport-capture';
    const providerName = sess.providerName || 'ezimport-temp';
    const typedUrl = (document.getElementById('ez-cap-url')?.value || '').trim();
    const companionHref = /saucepan\.ai\/(?:companion|chat)\//i.test(typedUrl) ? typedUrl : 'https://saucepan.ai/home';

    const copyBtn = (val, label) => val
        ? `<button type="button" class="ez-sp-copy-btn" data-ez-copy-val="${esc(val)}" data-ez-copy-lbl="${esc(label)}"><i class="fa-regular fa-copy"></i> Copy</button>`
        : `<span class="ez-sp-need-start">Start tunnel first</span>`;

    const slides = [
        {
            title: 'Step 1 of 6 — Start Tunnel & Open Providers Settings',
            hint: 'Click "Start Cloudflared & Create API" on the left, then open Saucepan Providers settings.',
            html: `
<div class="ez-sp-note">
  First click <strong>Start Cloudflared &amp; Create API</strong> on the left ${isWaiting ? '<span style="color:#34d399;font-weight:700;">(✓ Tunnel Running!)</span>' : '<span style="color:#fcd34d;">(not started yet)</span>'}. Then open Saucepan in your own browser and click <strong>Add Provider</strong>:
</div>
<div class="ez-sp-mock">
  <div class="ez-sp-mock-bar">
    <span class="ez-sp-mock-url">https://saucepan.ai/settings/providers</span>
    <a class="ez-btn ez-btn-primary ez-btn-sm" href="https://saucepan.ai/settings/providers" target="_blank" rel="noopener noreferrer">Open Page ↗</a>
  </div>
  <div class="ez-sp-mock-body">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap;">
      <div>
        <div style="font-family:Georgia,serif;font-size:18px;font-weight:700;color:#f5f0eb;">API Providers</div>
        <div style="font-size:11.5px;color:#a8a29e;">Connect external LLM providers for companions</div>
      </div>
      <div class="ez-sp-btn-dark ez-sp-focus">
        <i class="fa-solid fa-plus"></i> Add Provider
        <span class="ez-sp-callout">Click here</span>
      </div>
    </div>
    <div class="ez-sp-card-dim">
      <span style="opacity:0.65;">Your existing providers stay untouched</span>
      <span style="opacity:0.45;">✎ &nbsp; ⋯</span>
    </div>
  </div>
</div>`,
        },
        {
            title: 'Step 2 of 6 — Choose "Custom (OpenAI-compatible)"',
            hint: 'In the Add API Provider modal on Saucepan, pick Custom (OpenAI-compatible).',
            html: `
<div class="ez-sp-note">
  A dialog titled <strong>Add API Provider</strong> will appear. Click <strong>Custom (OpenAI-compatible)</strong>:
</div>
<div class="ez-sp-mock">
  <div class="ez-sp-dialog">
    <div class="ez-sp-dialog-head">
      <span>Add API Provider</span>
      <span style="opacity:0.5;">✕</span>
    </div>
    <div class="ez-sp-provider-list">
      <div class="ez-sp-provider-row ez-sp-dim"><span>OpenRouter</span><span style="opacity:0.5;">›</span></div>
      <div class="ez-sp-provider-row ez-sp-dim"><span>OpenAI</span><span style="opacity:0.5;">›</span></div>
      <div class="ez-sp-provider-row ez-sp-dim"><span>Anthropic</span><span style="opacity:0.5;">›</span></div>
      <div class="ez-sp-provider-row ez-sp-focus">
        <div>
          <div style="font-weight:700;color:#fff;"><i class="fa-solid fa-link" style="margin-right:6px;"></i>Custom (OpenAI-compatible)</div>
          <div style="font-size:11px;color:#a8a29e;">Any OpenAI-compatible chat completions URL</div>
        </div>
        <span class="ez-sp-callout">Click this</span>
      </div>
    </div>
  </div>
</div>`,
        },
        {
            title: 'Step 3 of 6 — Paste Details Into "Add Custom API Provider"',
            hint: 'Copy each field directly into the matching box on Saucepan, and CHECK "Use URL verbatim"!',
            html: `
<div class="ez-sp-note">
  Copy &amp; paste each value into Saucepan's <strong>Add Custom API Provider</strong> form. Make sure <strong>Use URL verbatim</strong> is checked!
</div>
<div class="ez-sp-mock">
  <div class="ez-sp-dialog">
    <div class="ez-sp-dialog-head">
      <span>Add Custom API Provider</span>
      <span style="opacity:0.5;">✕</span>
    </div>
    <div class="ez-sp-field">
      <label>API Key <span style="color:#f87171;">*</span></label>
      <div class="ez-sp-field-row">
        <code class="ez-sp-input-replica">${esc(apiKey || 'sk-... (click Start Cloudflared first)')}</code>
        ${copyBtn(apiKey, 'API Key')}
      </div>
    </div>
    <div class="ez-sp-field">
      <label>Provider URL <span style="color:#f87171;">*</span></label>
      <div class="ez-sp-field-row">
        <code class="ez-sp-input-replica">${esc(proxyUrl || 'https://...trycloudflare.com/v1/chat/completions')}</code>
        ${copyBtn(proxyUrl, 'Provider URL')}
      </div>
    </div>
    <div class="ez-sp-checkbox-row ez-sp-focus">
      <span class="ez-sp-check-box">✓</span>
      <span><strong>Use URL verbatim</strong></span>
      <span class="ez-sp-callout">MUST CHECK!</span>
    </div>
    <div class="ez-sp-field">
      <label>Model ID</label>
      <div class="ez-sp-field-row">
        <code class="ez-sp-input-replica">${esc(modelName)}</code>
        ${copyBtn(modelName, 'Model ID')}
      </div>
    </div>
    <div class="ez-sp-field">
      <label>Configuration Name (Optional)</label>
      <div class="ez-sp-field-row">
        <code class="ez-sp-input-replica">${esc(providerName)}</code>
        ${copyBtn(providerName, 'Configuration Name')}
      </div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap;">
      <span style="font-size:11px;color:#fcd34d;">If asked "Save anyway?", click <strong>OK</strong>.</span>
      <div class="ez-sp-btn-dark ez-sp-focus">Add Provider</div>
    </div>
  </div>
</div>`,
        },
        {
            title: 'Step 4 of 6 — Open Companion & Start a "New chat"',
            hint: 'Always start a brand-new chat (even if you chatted with this bot before) so old messages are not mixed in.',
            html: `
<div class="ez-sp-note">
  Go to the companion you want to import on Saucepan.ai and click <strong>New chat</strong> (never continue an old chat history):
</div>
<div class="ez-sp-mock">
  <div class="ez-sp-mock-bar">
    <span class="ez-sp-mock-url">${esc(companionHref)}</span>
    <a class="ez-btn ez-btn-primary ez-btn-sm" href="${esc(companionHref)}" target="_blank" rel="noopener noreferrer">Open Companion ↗</a>
  </div>
  <div class="ez-sp-mock-body" style="display:flex;flex-direction:column;gap:8px;align-items:center;padding:16px 14px;">
    <div style="font-size:12px;color:#a8a29e;width:100%;text-align:center;">Works for both <strong>brand-new bots</strong> and <strong>previously chatted bots</strong></div>
    <div class="ez-sp-btn-newchat ez-sp-focus" style="width:100%;max-width:260px;">
      <strong>New chat</strong>
      <span class="ez-sp-callout">Click this!</span>
    </div>
    <div class="ez-sp-btn-dark ez-sp-dim" style="width:100%;max-width:260px;justify-content:center;">
      <i class="fa-solid fa-clock-rotate-left"></i> Your Chats <span style="opacity:0.7;">(don't reuse old chat)</span>
    </div>
  </div>
</div>`,
        },
        {
            title: 'Step 5 of 6 — Select "ezimport-temp" in Chat Box & Send "hi"',
            hint: 'Click the sliders icon at bottom-left of the chat box, choose ezimport-temp under API Provider Configs, then send "hi".',
            html: `
<div class="ez-sp-note">
  Inside the new chat, click the <strong>sliders control icon</strong> at bottom-left of the input box, select <strong>${esc(providerName)}</strong> under <strong>API Provider Configs</strong>, then type <code>hi</code> and send!
</div>
<div class="ez-sp-mock">
  <div class="ez-sp-dialog" style="margin-bottom:10px;">
    <div class="ez-sp-dialog-head">
      <span style="font-family:Georgia,serif;font-size:17px;">Select Model</span>
      <span style="opacity:0.5;">✕</span>
    </div>
    <div class="ez-sp-sec-label">Saucepan Models</div>
    <div class="ez-sp-model-row ez-sp-dim"><span><i class="fa-solid fa-mug-hot" style="margin-right:6px;"></i>arita</span><span class="ez-sp-ctx">12k</span></div>
    <div class="ez-sp-model-row ez-sp-dim"><span><i class="fa-solid fa-robot" style="margin-right:6px;"></i>premium-auto</span><span class="ez-sp-ctx">18k</span></div>
    <div class="ez-sp-sec-label" style="margin-top:8px;">API Provider Configs</div>
    <div class="ez-sp-model-row ez-sp-focus">
      <span style="font-weight:700;color:#fff;"><i class="fa-solid fa-link" style="margin-right:6px;"></i>${esc(providerName)}</span>
      <span class="ez-sp-callout">Select this!</span>
    </div>
  </div>
  <div class="ez-sp-composer">
    <div style="color:#a8a29e;font-size:12px;margin-bottom:8px;">Write something. → type <strong style="color:#fff;">hi</strong> &amp; press Send</div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <span class="ez-sp-ctrl-pill ez-sp-focus"><i class="fa-solid fa-sliders"></i> ${esc(providerName)}</span>
      <span style="font-size:11px;color:#78716c;">Ctrl+Enter to send</span>
      <span class="ez-sp-send-pill"><i class="fa-solid fa-arrow-up"></i></span>
    </div>
  </div>
</div>
<div class="ez-sp-live-banner ${isCaptured ? 'ok' : (isWaiting ? 'wait' : '')}">
  ${isCaptured
        ? `<i class="fa-solid fa-circle-check"></i> <strong>Captured "${esc(sess.charName)}" &amp; imported into SillyTavern!</strong> Cloudflared stopped automatically — proceed to Step 6 to delete the temp provider.`
        : (isWaiting
            ? `<i class="fa-solid fa-spinner fa-spin"></i> <strong>Listening on cloudflared...</strong> Send "hi" in Saucepan now to capture full description, system prompt &amp; greeting!`
            : `<i class="fa-solid fa-circle-info"></i> Click <strong>Start Cloudflared &amp; Create API</strong> on the left before sending.`)}
</div>`,
        },
        {
            title: 'Step 6 of 6 — Clean Up: Delete "ezimport-temp"',
            hint: 'Go back to /settings/providers, click ⋯ (More actions) on ezimport-temp, and click Delete.',
            html: `
<div class="ez-sp-note">
  All done! Cloudflared has already shut down automatically. Now remove the temporary <strong>${esc(providerName)}</strong> config from Saucepan:
</div>
<div class="ez-sp-mock">
  <div class="ez-sp-mock-bar">
    <span class="ez-sp-mock-url">https://saucepan.ai/settings/providers</span>
    <a class="ez-btn ez-btn-primary ez-btn-sm" href="https://saucepan.ai/settings/providers" target="_blank" rel="noopener noreferrer">Open Providers ↗</a>
  </div>
  <div class="ez-sp-mock-body">
    <div class="ez-sp-card-active">
      <div>
        <div style="font-weight:700;color:#fff;">${esc(providerName)}</div>
        <div style="font-size:11px;color:#a8a29e;">Custom (OpenAI-compatible) · ${esc(modelName)}</div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="opacity:0.55;"><i class="fa-solid fa-pen"></i></span>
        <span class="ez-sp-more-btn ez-sp-focus"><i class="fa-solid fa-ellipsis"></i></span>
      </div>
    </div>
    <div class="ez-sp-dropdown">
      <div class="ez-sp-drop-item ez-sp-dim"><i class="fa-regular fa-clone"></i> Duplicate</div>
      <div class="ez-sp-drop-item ez-sp-drop-del ez-sp-focus"><i class="fa-solid fa-trash"></i> Delete <span class="ez-sp-callout">Click</span></div>
    </div>
  </div>
</div>`,
        },
    ];

    const idx = Math.max(0, Math.min(slides.length - 1, state.saucepanSlide));
    state.saucepanSlide = idx;
    const cur = slides[idx];

    if (titleEl) titleEl.textContent = cur.title;
    if (badgeEl) badgeEl.textContent = `${idx + 1} / ${slides.length}`;
    if (hintEl) hintEl.textContent = cur.hint;
    if (prevBtn) prevBtn.disabled = idx === 0;
    if (nextBtn) {
        nextBtn.disabled = idx === slides.length - 1;
        nextBtn.innerHTML = idx === slides.length - 1
            ? 'Done <i class="fa-solid fa-check"></i>'
            : 'Next <i class="fa-solid fa-arrow-right"></i>';
    }
    document.querySelectorAll('#ez-sp-slide-dots .ez-slide-dot').forEach(dot => {
        dot.classList.toggle('ez-active', Number(dot.dataset.ezSlide) === idx);
    });
    stage.innerHTML = cur.html;
}

/* ── Cloudflared Manual Capture UI ──────────────────────────────────── */

function renderCaptureSession(session) {
    if (!session) return;
    state.lastCaptureSession = session;
    const dot = document.getElementById('ez-cap-dot');
    const label = document.getElementById('ez-cap-state-label');
    const proxyInput = document.getElementById('ez-cap-proxy-url');
    const keyInput = document.getElementById('ez-cap-key');
    const modelInput = document.getElementById('ez-cap-model');
    const startBtn = document.getElementById('ez-cap-start-btn');
    const stopBtn = document.getElementById('ez-cap-stop-btn');
    const msgEl = document.getElementById('ez-cap-result-msg');

    const siteLabel = (session.platform || state.manualPlatform) === 'saucepan' ? 'Saucepan.ai' : 'JanitorAI';

    if (proxyInput) proxyInput.value = session.proxyUrl || '';
    if (keyInput) keyInput.value = session.apiKey || '';
    if (modelInput) modelInput.value = session.modelName || 'ezimport-capture';

    if (dot) dot.className = 'ez-status-dot';
    if (session.status === 'waiting') {
        dot?.classList.add('wait');
        const minsLeft = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 60_000));
        if (label) label.textContent = `Cloudflared running — Waiting for ${siteLabel} message (~${minsLeft}m left)`;
        if (startBtn) startBtn.disabled = false;
        if (stopBtn) stopBtn.disabled = false;
        if (msgEl) {
            msgEl.innerHTML = siteLabel === 'Saucepan.ai'
                ? `<span style="color:#fcd34d;">Follow Steps 1–5 in the Saucepan.ai Slideshow on the right → paste details into <code>/settings/providers</code> → select <code>ezimport-temp</code> in a new chat → send "hi".</span>`
                : `<span style="color:#fcd34d;">Paste Provider URL, Model ID, and API Key into JanitorAI → Test Model → send any message in chat.</span>`;
        }
        ensurePolling();
    } else if (session.status === 'captured') {
        dot?.classList.add('ok');
        if (label) label.textContent = `Imported "${session.charName}" (${siteLabel}) — Cloudflared stopped automatically`;
        if (stopBtn) stopBtn.disabled = true;
        stopPolling();
        const st = session.capturedStats || {};
        if (msgEl) {
            const parts = [
                `Description: ${st.personaChars || 0} chars`,
                st.systemPromptChars ? `System Prompt: ${st.systemPromptChars} chars` : '',
                st.scenarioChars ? `Scenario: ${st.scenarioChars} chars` : '',
                st.postHistoryChars ? `Post-History: ${st.postHistoryChars} chars` : '',
                `Greeting: ${st.greetingChars || 0} chars`,
            ].filter(Boolean).join(' · ');
            msgEl.innerHTML = `<span style="color:#34d399;"><strong>Success!</strong> ${parts}. Cloudflared tunnel stopped.</span>`;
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
                toast('success', `Imported "${imported.name}" from ${siteLabel}! Cloudflared stopped.`);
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

    if (state.manualPlatform === 'saucepan') {
        renderSaucepanSlideshow();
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
            pill.innerHTML = `<span class="ez-status-dot err"></span><span>Server Plugin ezimport offline (Setup needed)</span>`;
        }
        const cfText = document.getElementById('ez-cf-status-text');
        if (cfText) cfText.textContent = `Cannot reach Server Plugin (${err.message})`;
        const brInfo = document.getElementById('ez-res-br-info');
        if (brInfo) brInfo.textContent = 'Server Plugin offline (HTTP 404)';
        const cfInfo = document.getElementById('ez-res-cf-info');
        if (cfInfo) cfInfo.textContent = 'Server Plugin offline (HTTP 404)';
        if (err.isPluginOffline404) {
            showManualInstallGuide({ type: 'plugin404', errorMessage: err.message });
        }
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
        const platform = /saucepan\.ai/i.test(url) ? 'saucepan' : (/janitorai\.com|jannyai\.com/i.test(url) ? 'janitor' : state.manualPlatform);
        setManualPlatform(platform);
        const data = await apiPost('/capture/start', { url, char_name, platform });
        renderCaptureSession(data.session);
        toast('success', platform === 'saucepan'
            ? 'Cloudflared tunnel started! Follow the Saucepan.ai Slideshow on the right.'
            : 'Cloudflared tunnel started! Paste details into JanitorAI Proxy settings.');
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
    ['ez-source', 'ez-tag', 'ez-sort', 'ez-nsfw', 'ez-open-def', 'ez-custom-only'].forEach(id => {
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

    // Auto Import & Apostate controls
    document.getElementById('ez-global-view-btn')?.addEventListener('click', () => switchTab('auto'));
    document.getElementById('ez-header-login-btn')?.addEventListener('click', () => {
        switchTab('auto');
        void handleOpenLogin('janitor');
    });
    document.getElementById('ez-hl-check-btn')?.addEventListener('click', () => handleCheckSession('janitor'));
    document.getElementById('ez-hl-install-btn')?.addEventListener('click', handleSetupBrowser);
    document.getElementById('ez-auto-check-btn')?.addEventListener('click', () => handleCheckSession('janitor'));
    document.getElementById('ez-sp-check-btn')?.addEventListener('click', () => handleCheckSession('saucepan'));
    document.getElementById('ez-auto-start-btn')?.addEventListener('click', () => handleStartAutoImport());
    document.getElementById('ez-auto-url')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleStartAutoImport(); });
    document.getElementById('ez-auto-cancel-btn')?.addEventListener('click', handleCancelAutoImport);
    document.getElementById('ez-auto-login-btn')?.addEventListener('click', (e) => {
        if (e.currentTarget?.dataset?.ezMode === 'cancel') void handleCancelAutoImport();
        else void handleOpenLogin('janitor');
    });
    document.getElementById('ez-sp-login-btn')?.addEventListener('click', (e) => {
        if (e.currentTarget?.dataset?.ezMode === 'cancel') void handleCancelAutoImport();
        else void handleOpenLogin('saucepan');
    });
    document.getElementById('ez-auto-logout-btn')?.addEventListener('click', handleLogoutSession);
    document.getElementById('ez-cant-login-janitor-btn')?.addEventListener('click', () => openManualFallback('janitor'));
    document.getElementById('ez-cant-login-btn')?.addEventListener('click', () => openManualFallback('saucepan'));
    document.getElementById('ez-cant-login-fallback-btn')?.addEventListener('click', () => openManualFallback(''));

    // Manual Cloudflared Capture & Saucepan Slideshow controls
    document.querySelectorAll('.ez-plat-btn').forEach(btn => {
        btn.addEventListener('click', () => setManualPlatform(btn.dataset.ezManualPlat));
    });
    document.getElementById('ez-sp-prev-slide')?.addEventListener('click', () => {
        if (state.saucepanSlide > 0) {
            state.saucepanSlide--;
            renderSaucepanSlideshow();
        }
    });
    document.getElementById('ez-sp-next-slide')?.addEventListener('click', () => {
        if (state.saucepanSlide < 5) {
            state.saucepanSlide++;
            renderSaucepanSlideshow();
        }
    });
    document.getElementById('ez-sp-slide-dots')?.addEventListener('click', (e) => {
        const dot = e.target.closest('[data-ez-slide]');
        if (!dot) return;
        state.saucepanSlide = Number(dot.dataset.ezSlide || 0);
        renderSaucepanSlideshow();
    });
    document.getElementById('ez-sp-slide-stage')?.addEventListener('click', (e) => {
        const cBtn = e.target.closest('[data-ez-copy-val]');
        if (!cBtn) return;
        void copyText(cBtn.dataset.ezCopyVal || '', cBtn.dataset.ezCopyLbl || 'value');
    });
    document.getElementById('ez-cap-url')?.addEventListener('input', () => {
        const val = (document.getElementById('ez-cap-url')?.value || '').trim();
        if (/saucepan\.ai/i.test(val) && state.manualPlatform !== 'saucepan') {
            setManualPlatform('saucepan');
            return;
        }
        if (/janitorai\.com|jannyai\.com/i.test(val) && state.manualPlatform !== 'janitor') {
            setManualPlatform('janitor');
            return;
        }
        updateManualUrlDetectPill();
        if (state.manualPlatform === 'saucepan') renderSaucepanSlideshow();
    });
    document.getElementById('ez-cap-url-clear')?.addEventListener('click', () => {
        const inp = document.getElementById('ez-cap-url');
        if (inp) {
            inp.value = '';
            inp.focus();
        }
        updateManualUrlDetectPill();
        if (state.manualPlatform === 'saucepan') renderSaucepanSlideshow();
    });
    document.getElementById('ez-cf-refresh-btn')?.addEventListener('click', refreshStatus);
    document.getElementById('ez-cf-install-btn')?.addEventListener('click', handleInstallCloudflared);
    document.getElementById('ez-cap-start-btn')?.addEventListener('click', handleStartCapture);
    document.getElementById('ez-cap-stop-btn')?.addEventListener('click', handleStopCapture);

    setManualPlatform('saucepan');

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
