# ezimport for SillyTavern

**ezimport** is an all-in-one, **mobile-responsive** SillyTavern UI Extension + Server Plugin for discovering AI characters across multiple public hubs and importing full Character Card V2 definitions directly into SillyTavern — including **silent background auto-import from JanitorAI** (no `cloudflared` required), **background auto-import from Saucepan.ai** (full description, system prompt, scenario, post-history instructions & greeting with automatic `cloudflared` + temporary provider cleanup), and **manual `cloudflared` proxy capture**.

---

## Features

- **Native Character Panel Integration**
  - Adds a clean compass icon inside SillyTavern's Character List toolbar (`#rm_buttons_container`), right beside the built-in Create / Import / Group buttons.
- **Multi-Source Character Discover Hub**
  - Browse, search, filter by creator/tag/sort/shuffle, toggle NSFW, preview full cards, and **1-click Import & Chat** from:
    - **Chub.ai** (with automatic fallback from `api.chub.ai` → `gateway.chub.ai` → HuggingFace mirror if upstream blocks requests)
    - **JanitorAI / JannyAI**
    - **Saucepan.ai** (live trending/popular/search companion discovery with **`Open Def ⚡`** and **`Importable Only`** filters)
    - **CharaVault**
    - **HuggingFace Mirror** (`raincandy-u/chub-ai-cards`)
  - Direct URL bar for pasting any **Chub.ai**, **JanitorAI**, or **Saucepan.ai** character link.
  - Builds clean **Character Card V2 PNGs** (embedding UTF-8 `chara` metadata + lorebooks + converted high-res avatars) and imports directly via `/api/characters/import`.
  - **Mobile-Responsive Modal UI:** Adapts seamlessly to phones and tablets (full-screen sheet, scrollable tabs, stacked inputs, 2-column/1-column card grid).
- **JanitorAI & Saucepan.ai Background Auto Import (Apostate Browser)**
  - Powered by [`@heretic-tech/apostate`](https://github.com/heretic-tech/apostate) (C++-patched Chromium driven by Patchright) with a deterministic OS fingerprint and persistent profile.
  - **Smart Visible/Headless Handoff:**
    - Runs completely silently in headless mode when your JanitorAI or Saucepan.ai session is active.
    - Only opens a visible browser window when you need to log in (or complete a verification prompt); once login is detected, cookies are flushed cleanly, the window hides automatically, and the session is verified in headless mode.
  - **JanitorAI Direct Capture Flow (No Localhost Proxy, No `cloudflared`, ~3–4 Seconds):**
    1. Launches headless Apostate with standard web security (no `--disable-web-security` needed) and reads your active JanitorAI session.
    2. Directly fetches character metadata (`/hampter/characters/<id>`) and grabs the complete assembled definition directly from JanitorAI's `/generateAlpha` response (or open definition if visible) **without starting a localhost server, without `cloudflared`, and without ever touching your JanitorAI proxy settings**.
    3. Fetches the original `first_message` and **all alternate greetings (`first_messages`)** cleanly (reusing an existing chat if present, or creating and immediately deleting a throwaway chat via `DELETE /hampter/chats/<id>`), restoring `{{user}}` losslessly.
    4. Automatically falls back to the localhost (`127.0.0.1`) → HTTPS tunnel proxy flow only if JanitorAI ever changes to server-side proxy mode.
  - **Saucepan.ai Fast-Path Automated Flow (Parallel Tunnel + Auto-Cleanup):**
    1. Runs an instant pre-flight check to reject creator-locked (`vetted_only`) companions in under 1 second instead of making you wait.
    2. Checks your saved Saucepan.ai session **in parallel** with starting the local capture server + temporary HTTPS tunnel (`cloudflared` primary, with automatic zero-install **`localhost.run` SSH fallback** if Cloudflare returns `429 Too Many Requests` or `cloudflared` is missing).
    3. Uses Saucepan's authenticated REST API fast-path (with automatic Apostate UI fallback) to create temporary provider `ezimport-temp` and a brand-new chat in parallel, trigger a single capture request, and extract the **full description, personality, scenario, system prompt, post-history instructions, creator notes, and first message** (automatically stripping `[ User Description ]` blocks and restoring your persona name to `{{user}}`).
    4. **Automatically shuts down the temporary tunnel and deletes both `ezimport-temp` and the throwaway chat**, then imports the complete Character Card V2 into SillyTavern.
  - **Live 8-Step Progress UI:** Real-time percentage badge (`0%–100%`), elapsed timer, 8-step visual stepper, timestamped step log, and a global progress bar visible across all tabs.
- **Manual Import (`cloudflared`) + Interactive Saucepan.ai Slideshow**
  - Built-in **1-click `cloudflared` installer** for machines that don't have `cloudflared` installed (downloads the official GitHub release binary into `plugins/ezimport/bin/` without admin privileges).
  - Includes a **"I can't log in — Manual Import"** fallback button on the Auto Import tab if site anti-bot login checks block automated browser sign-in.
  - Features a **6-step visual Slideshow** replicating the exact Saucepan.ai interface (Providers settings, `Custom (OpenAI-compatible)`, `Add Custom API Provider` with 1-click Copy buttons + `Use URL verbatim` callout, `New chat`, `Select Model` → `API Provider Configs` → `ezimport-temp`, and cleanup) so you can import from your own regular browser.
  - Spawns a temporary `trycloudflare.com` quick tunnel + one-time API key (15-minute TTL) and **shuts down `cloudflared` automatically** once the character is captured.
- **Automatic Resource Check & 1-Click Setup**
  - Automatically checks whether **Apostate Browser** and **cloudflared** are ready every time you open `ezimport`, with **Setup Browser** and **1-Click Install Missing** buttons built right into the UI.

---

## Requirements

- **SillyTavern** `1.19.0` or newer
- **Node.js** `22+` (recommended `22` or `24`)
- `enableServerPlugins: true` in SillyTavern's `config.yaml`

---

## Installation

`ezimport` consists of two parts included in this repository:
1. **UI Extension** (files at the repository root)
2. **Server Plugin** (files inside `server-plugin/`)

### Step 1 — Install the UI Extension
1. Open **SillyTavern** → **Extensions** → **Install extension**.
2. Paste this repository URL:
   ```text
   https://github.com/<your-username>/SillyTavern-ezimport
   ```
3. Click **Install**.

### Step 2 — Install the Companion Server Plugin

#### Option A: 1-Click Script (Recommended)
Open the installed extension folder (usually `<SillyTavern>/data/default-user/extensions/third-party/SillyTavern-ezimport/` or `<SillyTavern>/data/default-user/extensions/SillyTavern-ezimport/`) and run:
- **Windows:** double-click `install-server-plugin.bat`
- **Linux / macOS:**
  ```bash
  chmod +x install-server-plugin.sh
  ./install-server-plugin.sh
  ```
The script copies `server-plugin/` to `<SillyTavern>/plugins/ezimport/`, installs npm dependencies, and enables `enableServerPlugins: true` in `config.yaml`.

#### Option B: Manual Setup
1. Copy the `server-plugin/` folder to `<SillyTavern>/plugins/ezimport/`.
2. Install dependencies inside the plugin directory:
   ```bash
   cd <SillyTavern>/plugins/ezimport
   npm install --omit=dev
   ```
3. Open `<SillyTavern>/config.yaml` and set:
   ```yaml
   enableServerPlugins: true
   ```
4. **Restart SillyTavern.** You should see `[ezimport] Server plugin initialized at /api/plugins/ezimport (Apostate engine)` in the console.

### Step 3 — 1-Click Resource Setup Inside SillyTavern
1. Reload SillyTavern (`Ctrl+F5`), open the **Character List** panel, and click the **ezimport** compass icon.
2. If **Apostate Browser** or **cloudflared** is not yet downloaded on your machine, click **1-Click Install Missing** (or **Setup Browser** inside the **JanitorAI Auto Import** tab).

---

## Usage

### 1. Discover & Import (Chub.ai, CharaVault, HuggingFace, JanitorAI)
- Open the **Discover** tab to browse or search characters across all sources.
- Click **Preview** to inspect the character's description, first message, scenario, and lorebook count.
- Click **Import & Chat** to save the character as a V2 PNG card and immediately open a chat in SillyTavern.
- For JanitorAI cards, click **Auto Import** (or paste any `janitorai.com/characters/...` URL into the top URL bar) to capture the full hidden prompt in the background.

### 2. Auto Import (JanitorAI & Saucepan.ai — Apostate Background Mode)
1. Go to the **Auto Import (Janitor / Saucepan)** tab.
2. Click **Log in to JanitorAI** or **Log in to Saucepan** (first time only). Sign in on the opened Apostate window — once detected, the window closes automatically and verifies your session in headless mode (showing **`Account Ready`**).
3. Paste any JanitorAI character URL (`proxy allowed`) or Saucepan.ai companion URL (`Allow custom providers` enabled) and click **Auto Import Now**.
4. Watch the live 8-step progress bar (`0%–100%`). When done, the temporary provider (and temporary `cloudflared` tunnel for Saucepan.ai) is automatically cleaned up and the full V2 card (description, system prompt, scenario, post-history instructions, greeting, creator notes, portrait) is imported into SillyTavern.

### 3. Manual Proxy Capture (`cloudflared`)
Use this tab if you prefer configuring the proxy manually from an external browser or device:
1. Click **Start Cloudflared & Create API** to open a temporary `trycloudflare.com` tunnel and generate a one-time API key.
2. In JanitorAI, open your character → **Using Proxy** → paste the **Proxy URL**, **Model Name** (`ezimport-capture`), and **One-Time Key** → click **Save**.
3. Send any message in the JanitorAI chat box — the character imports into SillyTavern and **`cloudflared` stops automatically**.

---

## Troubleshoot (Manual Proxy / If Import Fails)

If JanitorAI cannot reach the proxy or import fails:

1. **Reload the JanitorAI page** (`F5` / Refresh).
2. Open **Using Proxy** and click **Test Model**.
3. If **Test Model fails**, install the **Disable Content-Security-Policy** Chrome extension to disable CSP:
   - https://chromewebstore.google.com/detail/disable-content-security/eckgajjlhojckchohogcblfjhpfdmoge
4. **Enable the extension** by clicking its icon on your browser toolbar, then **reload the JanitorAI page** and click **Test Model** again.
5. Once **Test Model succeeds**, it is ready to import — simply **send anything in the JanitorAI chat box**, and the character will automatically import into SillyTavern (and `cloudflared` will shut down automatically).

### Fix: HTTP 404 When Installing Browser or `cloudflared`
If clicking **Setup Browser**, **Install cloudflared**, or **1-Click Install Missing** shows **`HTTP 404`**:

1. **Most common cause — Server Plugin not installed or not enabled yet:**
   - Installing via SillyTavern's **Extensions → Install extension** UI only installs the frontend UI, not the companion `server-plugin/`.
   - Run `install-server-plugin.bat` (Windows) or `./install-server-plugin.sh` (macOS/Linux) inside `<SillyTavern>/data/default-user/extensions/third-party/SillyTavern-ezimport/` (or copy `server-plugin/` to `<SillyTavern>/plugins/ezimport/`, run `npm install --omit=dev` inside it, and set `enableServerPlugins: true` in `config.yaml`).
   - **Restart SillyTavern** and confirm `[ezimport] Server plugin initialized at /api/plugins/ezimport` appears in the console.
2. **If the Server Plugin IS running, but the binary download still fails / returns 404 (e.g., blocked GitHub Releases or unsupported OS/CPU like Intel macOS / Windows ARM64):**
   - **Browser fallback (automatic + manual):** `ezimport` automatically falls back to **Patchright Chromium** or your installed **Google Chrome / Microsoft Edge**. You can also install manually:
     ```bash
     cd <SillyTavern>/plugins/ezimport
     npm install --no-audit --no-fund
     npx patchright install chromium
     ```
   - **`cloudflared` fallback (automatic + manual):** `ezimport` tries GitHub Releases API + pinned release fallback automatically (and auto-extracts `.tgz` on macOS). To install manually:
     - **Windows:** `winget install --id Cloudflare.cloudflared` (or download `cloudflared-windows-amd64.exe` from [GitHub Releases](https://github.com/cloudflare/cloudflared/releases/latest) and save it as `<SillyTavern>/plugins/ezimport/bin/cloudflared.exe`)
     - **macOS:** `brew install cloudflared`
     - **Linux:** Download `cloudflared-linux-amd64` (or `arm64`) to `<SillyTavern>/plugins/ezimport/bin/cloudflared` and `chmod +x` it
     - *Note:* **JanitorAI Auto Import** does not need `cloudflared` at all, and **Saucepan.ai Auto Import** automatically falls back to built-in SSH (`localhost.run`) when `cloudflared` is unavailable.

### Common SillyTavern Notices After Import
- **`Mandatory prompts exceed the context size.`** — Some RPG characters have very long definitions (20k–35k+ characters). Open **AI Response Configuration** in SillyTavern and increase **Context (tokens)** (e.g., `32768`, `65536`, or `128000` depending on your LLM API).
- **`External media has been blocked`** — The character's greeting includes an external image URL. Click **Ext. Media** on the message if you want to display it.

---

## Project Structure

```text
SillyTavern-ezimport/
├── manifest.json                 # SillyTavern UI extension manifest
├── index.js                      # UI modal, Discover hub, progress tracker, capture & setup UI
├── style.css                     # Scoped extension styles
├── settings.html                 # Extensions drawer quick actions
├── lib/
│   ├── importer.js               # SillyTavern /api/characters/import integration
│   └── png.js                    # Browser-side V2 PNG card builder (canvas + CRC32 chara chunk)
├── server-plugin/                # Companion SillyTavern Server Plugin (install to plugins/ezimport/)
│   ├── package.json
│   ├── index.mjs                 # Express router mounted at /api/plugins/ezimport
│   ├── lib/
│   │   ├── browser-import.mjs    # Apostate Chromium auto-importer & Windows SxS manifest repair
│   │   ├── cloudflared.mjs       # Cloudflared detector, 1-click installer & auto-shutdown tunnel
│   │   ├── parser.mjs            # V2 card builder, JanitorAI payload parser, PNG tEXt codec
│   │   └── sources.mjs           # Multi-source discovery (Chub, CharaVault, HF, JannyAI)
│   └── tests/
│       ├── ezimport.test.mjs
│       └── browser-import.test.mjs
├── install-server-plugin.bat     # Windows 1-click server plugin installer
├── install-server-plugin.sh      # Linux/macOS 1-click server plugin installer
├── .gitignore
├── LICENSE
└── README.md
```

---

## Security & Privacy Notes

- Your JanitorAI browser profile (`plugins/ezimport/apostate-profile/`) stays **100% local** on your machine and is never uploaded anywhere.
- `session-info.json` caches only non-sensitive login state (`loggedIn`, check timestamp) — never passwords, auth tokens, or personal handles/avatars in the UI.
- Both localhost capture and `cloudflared` capture generate random **one-time API keys** (`jcap_...`) that are destroyed immediately after capture (or expire after 15 minutes).
- `ezimport` only imports characters where the creator enabled **`proxy allowed`** on JanitorAI or **`Allow custom providers`** on Saucepan.ai.

---

## Development & Tests

Run the built-in Node unit test suite (zero extra test dependencies):

```bash
cd server-plugin
npm install
node --test tests/ezimport.test.mjs tests/browser-import.test.mjs
```

---

## Credits & License

- **ezimport** is licensed under the [MIT License](LICENSE).
- Uses [`@heretic-tech/apostate`](https://github.com/heretic-tech/apostate) (GPL-3.0) and [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs) (Apache-2.0) as runtime dependencies for automated browser importing.
- Uses [`cloudflared`](https://github.com/cloudflare/cloudflared) (Apache-2.0) for optional manual quick tunnels.
