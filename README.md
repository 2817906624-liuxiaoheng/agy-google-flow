<div align="center">
  <img src="./assets/logo.svg" alt="Google Flow Studio" width="84" height="84" />
  <h1>Google Flow Studio for Antigravity</h1>
  <p>
    Drive <a href="https://flow.google.com">Google Flow</a> and an on-demand <strong>Colab Remote GPU Worker</strong> directly inside Antigravity — featuring a built-in <strong>AI Director</strong> (one-sentence idea to finished anime short drama, music MV, or motion-transfer video), a 19-node creative Workflow Canvas with bidirectional AI sync, <strong>MiniMax-H3 (Ref2VA/FL2VA)</strong> as the preferred default video &amp; motion transfer engine, <strong>Qwen3-TTS 1.7B</strong> decoupled multi-role voice acting with auto SRT, Nano Banana &amp; Omni/Veo generation, Wan 2.2 Animate / SteadyDancer fallback, Real-ESRGAN + GPU RIFE 4.9 upscaling, dual-engine <strong>ACE-Step 1.5 + DiffRhythm 2</strong> BGM, MMAudio SFX, TTS lip-sync, and SAM2 video matting.
  </p>
  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/version-1.4.0-18181b?style=flat-square" alt="Version 1.4.0" />
    <img src="https://img.shields.io/badge/node-%3E%3D18-3b82f6?style=flat-square" alt="Node.js >= 18" />
    <img src="https://img.shields.io/badge/Antigravity-MCP%20App%20Plugin-10b981?style=flat-square" alt="Antigravity Plugin" />
    <img src="https://img.shields.io/badge/Colab%20GPU-G4%20%7C%20A100%20%7C%20L4%20%7C%20T4-f59e0b?style=flat-square" alt="Colab GPU Worker" />
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-64748b?style=flat-square" alt="Cross-platform" />
  </p>
</div>

---

## Preview

<table>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/studio-workflow-dark.png" alt="Node-Based Workflow Canvas (Dark Theme)" />
      <p align="center"><sub><strong>Node-Based Workflow Canvas (Dark)</strong> — 19 typed nodes, 5 color-coded ports, Remote GPU modules &amp; auto-layout</sub></p>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/studio-workflow-light.png" alt="Workflow Canvas Run Progress & Light Theme" />
      <p align="center"><sub><strong>Live Run Progress &amp; Light Theme</strong> — Real-time node checklist, segment progress, cross-run caching &amp; one-click resume</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/studio-dark-gallery.png" alt="Dark Theme Flow-Style Gallery & Context Menu" />
      <p align="center"><sub><strong>Flow-Style Gallery (Dark)</strong> — Full-bleed tiles, lightweight video poster thumbnails, frosted quick-actions &amp; Send to Canvas</sub></p>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/studio-params-popover.png" alt="Upward-Floating Generation Parameters & 14 Aspect Ratios" />
      <p align="center"><sub><strong>Adaptive Parameter Studio</strong> — Upward-floating 14-ratio grid, resolution, thinking level &amp; credit estimator</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/studio-light-theme.png" alt="Light Theme, Live Sync Progress & Failed Task Retry" />
      <p align="center"><sub><strong>Light Theme &amp; Live Sync</strong> — Concurrent project media sync progress bar &amp; queue-isolated failed task retry</sub></p>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/studio-settings.png" alt="Settings Modal with Language Switcher & GitHub Updater" />
      <p align="center"><sub><strong>Settings &amp; Remote GPU Controls</strong> — Ordered GPU priority, CU budget guard, browser run mode, language switcher &amp; GitHub updater</sub></p>
    </td>
  </tr>
</table>

---

## What's New in v1.4.0

### Dual-Track Director Continuity, Qwen3-TTS Multi-Role Voice, Anti-Jump-Cut & 3-Track FFmpeg Mastering
- **19 Typed Nodes · 5 Color-Coded Ports · 7 Built-In Presets** — Upgrades the AI Director (`flow-director` + `AiDirectorModal`), adds decoupled **Qwen3-TTS 1.7B** voice acting (`voice_gen`), and upgrades `video_concat` to full 3-track local mastering:
  - **Decoupled Multi-Role AI Voice (`voice_gen`, Qwen3-TTS 1.7B)** — Supports both `single` line and `script` multi-character modes with zero-shot **VoiceDesign → Base** voice cloning for 100% speaker timbre consistency across clips, aligned to MiniMax-H3's `5.17s/clip` slot with automatic `audio` + `subtitles` (SRT) outputs. Eliminates 4-step vocoder artifacts and prevents H3 from hallucinating on-screen text/subtitles.
  - **Anti-Jump-Cut Shot Direction** — Enforces the **30-Degree Rule**, explicit shot-size alternation (`WS` / `MS` / `OTS` / `CU` / `Insert`), **180-Degree Axis** continuity, and differentiated keyframe camera angles (close-ups, over-the-shoulder, and inserts use the empty scene plate strictly for lighting/palette reference with shallow-DoF framing).
  - **Homogeneous Dual-Track Director Architecture** — Avoids reloading a second 33B DiT inside one workflow by locking each project onto a homogeneous track: **Track A (`FL2VA` Keyframe-First, `i2v`/`flf2v`)** generates per-shot 2K keyframes via `Nano Banana 3`, chains `frame_extract(last) → startFrame` for continuous action, unlocks `turbo_8` (768p) Refine, and ships the **`preset_minimax_h3_keyframe_drama`** preset; **Track B (`Ref2VA`, `r2v`)** locks cross-clip speaker voice via `h3_clip_1.audio (.flac) → h3_clip_i.refAudio`.
  - **True Random Seed + Two-Stage Rough-Cut → Locked-Seed Refine** — Fixes Colab `seed: null` to generate true random seeds and return `outputs.seed` (with one-click **Lock Last Seed** in `MiniMaxH3VideoNode` & `VoiceGenNode`). Rough-cut at `480p + turbo_4`, then lock winning seeds via `flow_patch_workflow` to upgrade to `768p + turbo_8` / `576p + latentUpscale` / `native_20` with 100% upstream cache reuse.
  - **Zero-GPU 3-Track Local FFmpeg Mastering & Subtitle Burn-In (`video_concat`)** — Adds wired `voice` (`audio`) and `subtitles` (`text`) handles alongside `bgm`, `originalAudioVolume` & `voiceVolume` balance sliders, per-clip **EBU R128 loudness normalization** (`loudnessNormalize`), automatic **BGM sidechain ducking** under dialogue (`bgmDucking` + `alimiter`), and **`.srt`/`.ass` / inline / wired SRT subtitle burn-in** (`subtitlePath` / `subtitleText` with CJK font fallback).
  - **Crisp AI Director Modal Options** — Adds **Voice Mode** (`Studio Voice` / `Native Audio` / `BGM Only`), **Keyframe First** (`FL2VA`), and **Burn Subtitles** (`SRT/ASS`) alongside 1080p Upscale.

---

## Highlights from v1.3.0

### MiniMax-H3 Default Video & Motion Transfer + Dual-Engine BGM (ACE-Step 1.5 & DiffRhythm 2)
- **18 Typed Nodes · 5 Color-Coded Ports · 6 Built-In Presets** — Makes **MiniMax-H3** the preferred default engine for video generation (`minimax_h3_video` placed first in the node palette, `preset_minimax_h3_r2v` featured first in presets) and motion transfer (`motion_transfer` defaults to `engine: "minimax_h3"`), while upgrading `bgm_gen` to a dual-engine music generator:
  - **`MiniMax-H3 Video` (`minimax_h3_video`, Preferred Video Node)** — Full-modality 24fps audio-video synthesis supporting 3 modes: **`Ref2VA` (`r2v`)** (multi-view `refImages` + `refVideo` + `refAudio`), **`I2V` (`i2v`)** (`startFrame`), and **`FLF2V` (`flf2v`)** (`startFrame` + `endFrame`). Outputs synchronized `video` plus a separate `audio` track; supports `480p (864×480)` / `576p (1024×576)` / `768p (1344×768)`, `5s (124f)` / `8s (192f)` / `10s (243f)` / `15s (362f)` durations, `Turbo 4` / `Turbo 8` (I2V/FLF2V) / `Native 20` step modes, and optional **3D Latent 1.5× Upscale**.
  - **`Motion Transfer` (`motion_transfer`, Default `minimax_h3`)** — Defaults to **`MiniMax-H3`** (with `wan22_animate` and `steadydancer` available for T4 or explicit fallback), enabling 24fps Ref2VA motion transfer with multi-view `auxCharacter` references (`multiple: true`), `Turbo 4-step` / `Refine 20-step` modes, optional **Pose ControlNet hard alignment lock** (`useControlNet` + `controlNetStrength`), **3D Latent 1.5× Upscale**, and 5s (124f) single-window auto-splitting.
  - **Dual-Engine `BGM Gen` (`bgm_gen`)** — Supports **ACE-Step 1.5 (Default)** for versatile instrumental/vocal music (with BPM 30–300, multi-language vocal selection `auto/zh/ja/en/ko`, lyrics & style `refAudio` ports, 5–210s duration) and **DiffRhythm 2 (Optional)** for ultra-fast ~10s vocal song generation with `[verse]`/`[chorus]` lyrics.
  - **`ComfyUI_H3` Dual-Directory Isolation** — Installs and runs MiniMax-H3 in a dedicated `ComfyUI_H3` directory isolated from the Wan 2.2 / SteadyDancer `ComfyUI` runtime, avoiding PyTorch/custom-node dependency conflicts while sharing Drive `EnvCache`.
  - **L4 (24GB) Verified Benchmark** — Validated end-to-end on Colab **L4 (24GB)** at `480p (864×480)` 24fps 5s (124f) single-window Turbo 4-step with FP8 offload (and supports `576p` / `768p` + 3D Latent 1.5× Upscale; A100 40GB / G4 96GB recommended for faster 768p & 20-step Refine runs).
  - **T4 Hardware Fail-Fast (`GPU_VRAM_OR_RAM_INSUFFICIENT`)** — Automatically detects `< 20 GB` VRAM workers (such as T4 16GB) in both the Studio UI and backend preflight, blocking MiniMax-H3 jobs immediately before consuming Colab Compute Units.

### Built-In AI Director (`flow-director` Skill + Studio Button)
- **Zero-Wiring End-to-End Production** — Click the **AI Director** button in Studio (triggering `[google-flow-action:director]`) or describe a one-sentence idea in chat to direct a **2D anime short drama**, **music video (MV)**, **dance/motion-transfer clip**, or **multi-shot cinematic short** without manually wiring nodes.
- **5-Stage Guided Pipeline** — Locks a shared Visual Style Anchor & `N × 5s` shot list → generates decoupled 2K character turnaround sheets & empty scene plates via `Nano Banana 3` → assembles `N` independent 5s single-window `minimax_h3_video` nodes + `video_concat` (preventing `MiniMaxH3ContextWindows` sliding-window dialogue/action repetition) with dedicated `prompt` & ordered `media` nodes → launches Colab on demand with `releaseAfterRun: true` → reviews frames/audio and patches individual clips via `flow_patch_workflow` while skipping unchanged clips via per-node fingerprint caching.

---

## Highlights from v1.2.0

### Remote GPU Worker & 6 Open-Source GPU Workflow Nodes
- **17 Typed Nodes · 5 Color-Coded Ports · 5 Built-In Presets** — Added pink `audio` (`#ec4899`) port, local `Video Input` node (with FFmpeg precompression), `Video Concat` single-video + BGM mixing, `preset_mmd_motion_bgm` preset, and 6 Colab-powered GPU nodes:
  - **`Motion Transfer` (`motion_transfer`)** — Headless ComfyUI + Kijai **Wan 2.2 Animate-14B FP8 Scaled / LightX2V** and pluggable **SteadyDancer-14B (I2V)** engines; 2-stage ONNX CUDA pose gate + One-Euro smoothing; anime-optimized 1px hand skeleton, dynamic `0.35` hand confidence patch, `face_padding=0` + tunable `faceStrength`, and 3-tier step presets (`6-step Fast` / `10-step Refine CFG 1.5` / `16-step Native`); supports `move` / `mix` (pixel mask + Relight LoRA) and `auxCharacter` auxiliary angle reference; automatic T4 (16GB) ONNX OpenPose + AnimateDiff + IP-Adapter fallback.
  - **Long-Video Seam-Free Auto-Splitting** — Built-in scene-cut detection + **low-motion valley cut placement** (avoids cutting mid-spin or mid-pan), **cross-segment `start_ref_image` pixel-locked continuation** (with chained cache invalidation and exact `targetOutFrames` 16fps frame sync), lossless 16fps concatenation, lossless original audio re-muxing, and per-segment disk cache resume across sessions.
  - **`Video Upscale` (`video_upscale`)** — Tiled Real-ESRGAN (`general` + anime-dedicated `realesr-animevideov3` / `RealESRGAN_x4plus_anime_6B`, 2x/4x) + streaming **GPU RIFE 4.9** scene-cut-aware frame interpolation (`24 / 30 / 60 FPS`).
  - **`BGM Gen` (`bgm_gen`)** — Dual-engine music & BGM generation via **ACE-Step 1.5 (Default)** (instrumental/vocal, BPM, multi-language lyrics, style ref audio) and **DiffRhythm 2** (ultra-fast ~10s vocal songs with lyrics).
  - **`SFX Gen` (`sfx_gen`)** — Video-synchronized sound effects via **MMAudio**.
  - **`TTS & Lip-Sync` (`tts_lipsync`)** — **CosyVoice / Kokoro** speech synthesis + **LatentSync** lip synchronization.
  - **`Video Matting` (`video_matting`)** — **YOLOv10m + SAM2 + MatAnyone** pixel-level portrait matting outputting both foreground video and reusable `mask` stream (wires directly into `motion_transfer` `mix` mode).

### Zero-Dependency Built-In Colab MCP & Ordered GPU Priority
- **Bundled Pure Node.js `colab` MCP (`server/colab-mcp-server.mjs`)** — Zero Python/`uv` dependencies. When a workflow hits its first Remote GPU node without an active Worker, execution pauses cleanly at `waiting_worker` (never burning Colab CU during upstream Google Flow steps) and lets Antigravity launch Colab on demand via `open_colab_browser_connection` + zero-polling `run_code_cell_async`.
- **4 GPU-Targeted Worker Notebooks & Ordered Fallback** — Ships `google_flow_worker_g4.ipynb` (**G4 RTX PRO 6000 96GB**), `google_flow_worker_a100.ipynb` (**A100 40GB**), `google_flow_worker.ipynb` (**L4 24GB**), and `google_flow_worker_t4.ipynb` (**T4 16GB**). Reorder your allowed GPUs directly in **Settings → Remote GPU** (`#1, #2, ...`) to control automatic fallback priority.
- **Fast Resume & Dual Tunneling** — Google Drive incremental `EnvCache` restores same-architecture GPU environments in ~45s while keeping heavy HuggingFace weights on local NVMe (preventing FUSE mmap corruption); supports both **Cloudflare Quick Tunnel** (zero-config) and **ngrok v3**.

### Bidirectional Canvas AI Sync & Atomic Workflow Patching
- **`flow_patch_workflow` & Layered DAG Auto-Layout** — Incrementally update node configs, add/remove nodes or edges (with `replaceExisting` and `autoDuplicate` for presets), and automatically arrange nodes with collision-free layered DAG layout (`server/workflow-layout.mjs`).
- **`list_workflow_runs` & Real-Time UI Sync** — Recover historical `runId` checkpoints at any time; external MCP edits sync live to the open Studio canvas via `studio_check_revision`.

---

## Core Features

- **Chat-Driven Generation with Inline Echo** — Generate images, videos, or hybrid Google Flow + Colab GPU workflows in natural language. Completed images echo inline in chat with clickable local links; completed videos focus in the Studio side pane for instant streaming playback.
- **Google Flow-Inspired Gallery Workbench** — Full-bleed rounded media gallery with lightweight video poster thumbnails, hover captions, frosted floating action pill (`Reuse prompt`, `Download`, `Send to Canvas`, `⋮ More`), and Lightbox streaming player with keyboard navigation (`←` / `→`).
- **Adaptive Model Parameter Panel** — Upward-floating pickers for 14 image ratios / 2 video ratios and models, dynamically showing only supported controls (`1K/2K`, `Thinking level`, `Frames` vs `Ingredients`, `360p/720p`, `3–15s` slider, and live credit estimates).
- **Zero-OOM Local Streaming Media Engine** — Localhost-only `127.0.0.1` ephemeral-port HTTP Range media server with a per-session 256-bit token, recorded-path authorization, JPEG video posters, and strict frontend LRU cache.
- **Multi-Project Sync, Queue & Resilient Auth** — Concurrent `4x` project media sync, FIFO job queue with configurable cooldown, one-click retry, **Standalone Login Window** (Desktop) and **Cookie Import** (Headless Linux), Dark/Light themes, `English` / `简体中文` UI, Windows multi-drive browser, and built-in GitHub one-click updater.

---

## Supported Models & Engines

### Google Flow Cloud Models
| Type | Model | Supported Controls |
| :--- | :--- | :--- |
| **Image** | `Nano Banana 3` | 14 aspect ratios, `1K` / `2K`, Thinking level (`Low` / `Medium` / `High`), `x1–x4`, reference images |
| **Image** | `Nano Banana 2.1` | 14 aspect ratios, Thinking level (`Low` / `Medium` / `High`), `x1–x4`, reference images |
| **Image** | `Nano Banana 2 Lite` | 14 aspect ratios, `x1–x4`, reference images |
| **Video** | `Omni 1.2 Flash` | `Frames` (Start/End) or `Ingredients`, `16:9` / `9:16`, `360p` / `720p`, `3–15s` slider, `x1–x4`, `musicPrompt` |
| **Video** | `Veo 3.1 - Lite` | `Frames` (Start/End) or `Ingredients`, `16:9` / `9:16`, `x1–x4`, `musicPrompt` |

### Colab Remote GPU Worker Engines
| Node | Engine / Model | Recommended GPU | T4 (16GB) Support |
| :--- | :--- | :--- | :--- |
| `minimax_h3_video` | **MiniMax-H3 (Preferred Video)** — Ref2VA / FL2VA, 24fps Audio-Video + 3D Latent 1.5× | G4 / A100 / L4 (`>= 24GB`) | Unsupported — Fail-Fast (`GPU_VRAM_OR_RAM_INSUFFICIENT`) |
| `voice_gen` | **Qwen3-TTS 1.7B** — VoiceDesign + Base multi-role voice cloning & auto SRT | T4 / L4 / A100 / G4 | Smooth |
| `motion_transfer` | **MiniMax-H3 (Default)** · Wan 2.2 Animate-14B (FP8 Scaled / LightX2V) · SteadyDancer-14B | G4 / A100 / L4 (`>= 24GB`) | Wan 2.2 auto ONNX OpenPose fallback; MiniMax-H3 Fail-Fast |
| `video_upscale` | Real-ESRGAN (General / Anime v3 / Anime 6B) + GPU RIFE 4.9 | T4 / L4 / A100 / G4 | Smooth |
| `bgm_gen` | **ACE-Step 1.5 (Default)** · **DiffRhythm 2** (Fast vocal songs with lyrics) | T4 / L4 / A100 / G4 | Smooth |
| `sfx_gen` | MMAudio | T4 / L4 / A100 / G4 | Smooth |
| `tts_lipsync` | CosyVoice / Kokoro + LatentSync | T4 / L4 / A100 / G4 | Smooth |
| `video_matting` | YOLOv10m + SAM2 + MatAnyone | T4 / L4 / A100 / G4 | Smooth |

---

## Prerequisites

- **Antigravity** (with plugin & MCP App support)
- **Node.js `>= 18`** (with `npm`)
- **Google Chrome** or **Chromium** installed locally (or Playwright Chromium in `~/.cache/ms-playwright`)
- A **Google account** with access to [Google Flow](https://flow.google.com)
- *(Optional, for Remote GPU nodes)* A **Google Colab** account (Google AI Pro / Colab Pro recommended for L4/A100/G4; free T4 also supported)
- *(FFmpeg is bundled automatically via `ffmpeg-static` — no manual FFmpeg installation required)*

---

## Installation & Updating

### macOS / Linux

```bash
git clone https://github.com/LanceHE6/agy-google-flow.git ~/.gemini/config/plugins/google-flow
cd ~/.gemini/config/plugins/google-flow && npm install --omit=dev
```

### Windows (PowerShell)

```powershell
git clone https://github.com/LanceHE6/agy-google-flow.git "$HOME\.gemini\config\plugins\google-flow"
Set-Location "$HOME\.gemini\config\plugins\google-flow"
npm install --omit=dev
```

Reload MCP servers or restart Antigravity, then open **Google Flow Studio** from the sidebar or ask Antigravity to `"Open Google Flow Studio"`.

- **In-App Updating & Auto-Update Alerts**: Studio automatically checks GitHub every 6 hours on launch (toggleable in **Settings → About (Version & Updates)**) and shows an in-app update banner when a newer version is available, with one-click **Update** (`Pull Update`) and **Ignore this version**. Reload MCP servers after updating.
- **Manual Updating**: `cd ~/.gemini/config/plugins/google-flow && git pull --ff-only && npm install --omit=dev`
- User data (`chrome-profile/`, `state.json`, `workflows.json`, `outputs/`, `workflow-remote/`) is stored outside the repository in `~/.gemini/antigravity/plugin_data/google-flow/` and is never overwritten by updates.

---

## Quick Start

### 1. Sign In to Google Flow
- **Standalone Login Window (Recommended for Desktop)**: Click the account pill → **Open Login Window**, sign in to Google Flow, close the window, then click **Verify Session**.
- **Cookie Import (Headless Linux)**: Switch to **Import Cookies**, paste `flow.google.com` cookies (Cookie-Editor JSON, `Cookie:` header, or `cookies.txt`) + optional `accounts.google.com` refresh cookies, click **Import & Verify**, and close the incognito window without signing out.

### 2. Direct a Short Drama, MV, or Motion-Transfer Video with AI Director
- Click **AI Director** in the Studio toolbar (or ask Antigravity in natural language, e.g., *"Direct a 15-second anime short drama about..."*). Antigravity guides you step by step through script/shot-list sign-off, 2K character & scene assets, automatic workflow assembly, on-demand Colab rendering, and single-clip cached revisions.

### 3. Run Remote GPU Workflows (Colab)
- **Automatic (Recommended)**: Build or pick a workflow containing Remote GPU nodes (e.g. `preset_mmd_motion_bgm`) and click **Run** (or ask Antigravity to run it). When it pauses at `waiting_worker`, Antigravity launches the highest-priority GPU notebook from your **Settings → Remote GPU** list via the built-in `colab` MCP, starts only the required capabilities, injects the Worker URL & Bearer Token, resumes automatically, and shuts down Colab upon completion.
- **Manual**: Open one of the notebooks under `colab/` (`google_flow_worker.ipynb` for L4, `_a100`, `_g4`, or `_t4`) in Google Colab, pick a `PROFILE` in Cell 1, run Cells 1–4, and paste the printed **Worker URL** & **Bearer Token** into **Settings → Remote GPU Worker**.

---

## Proxy Configuration

Google Flow loads `www.google.com/recaptcha/enterprise.js` on project pages. Proxy precedence (highest to lowest):

1. Studio **Settings → Proxy Server** (`settings.proxyServer`)
2. `GOOGLE_FLOW_PROXY`
3. `HTTPS_PROXY` / `https_proxy`
4. `HTTP_PROXY` / `http_proxy`
5. `ALL_PROXY` / `all_proxy`

---

## Safety & Anti-Overspend Boundaries

- **Strict Anti-Bypass Policy (`AUTH_REQUIRED` / `CAPTCHA_OR_CHALLENGE`)**: Never bypasses login walls, 2FA, interactive CAPTCHAs, or `PUBLIC_ERROR_UNUSUAL_ACTIVITY`. Execution pauses immediately while preserving upstream caches.
- **Credit & Compute Unit (CU) Circuit Breakers**:
  - **Flow Credits**: Enforces `maxCreditsPerRun` (`CREDIT_CAP_EXCEEDED`) and `minCreditsReserve` (`CREDIT_RESERVE_REACHED`), and never clicks billing/upgrade buttons (`INSUFFICIENT_CREDITS`).
  - **Colab CU, Hardware & GPU Allowlist**: Enforces your ordered `allowedGpus` whitelist (`GPU_MODEL_BLOCKED`), monthly CU ledger cap (`CU_CAP_EXCEEDED`), and T4/<20GB VRAM Fail-Fast for MiniMax-H3 (`GPU_VRAM_OR_RAM_INSUFFICIENT`), dual watchdog timers (`IDLE_TIMEOUT_MINUTES=15`, `MAX_SESSION_MINUTES=180` with active-job grace), automatic post-run `unassign()` (`releaseAfterRun`), 95 MiB non-loopback payload preflight, and **zero automatic retries** on remote GPU OOM/failures.
- **Secret Hygiene**: Bearer tokens and cookies are never echoed in UI state, exported workflows, or logs. No telemetry or hidden uploads exist.
- **Disclaimer**: Unofficial community plugin for Antigravity; not affiliated with or endorsed by Google.

---

## Project Structure & Development

```text
agy-google-flow/
├── plugin.json                     # Antigravity plugin manifest (v1.4.0)
├── mcp_config.json                 # Dual stdio MCP servers (studio + pure-Node colab)
├── assets/                         # Icon & Studio showcase screenshots
├── colab/
│   ├── google_flow_worker.ipynb    # Base L4 (24GB) Remote GPU Worker Notebook
│   ├── google_flow_worker_g4.ipynb # G4 (RTX PRO 6000 96GB) GPU-targeted variant
│   ├── google_flow_worker_a100.ipynb # A100 (40GB) GPU-targeted variant
│   └── google_flow_worker_t4.ipynb # T4 (16GB) GPU-targeted variant
├── rules/AGENTS.md                 # Workspace rules & safety boundaries
├── skills/
│   ├── google-flow/SKILL.md        # Core Flow & Remote GPU operational guide
│   └── flow-director/SKILL.md      # Built-in end-to-end AI Director SOP
├── scripts/
│   ├── sync-colab-variants.mjs     # Keeps all 4 GPU notebooks byte-identical on cells
│   └── live-e2e-remote-worker.mjs  # Live end-to-end Remote GPU Worker harness
├── server/
│   ├── index.mjs                   # Studio MCP server (44 tools + ui://google-flow/studio.html)
│   ├── colab-mcp-server.mjs        # Built-in zero-dependency Colab MCP server
│   ├── remote-worker.mjs           # Streaming upload/Range download, SSRF & secret redaction
│   ├── store.mjs                   # State persistence, CU ledger, GPU lock & media store
│   ├── media-server.mjs            # Localhost 127.0.0.1 HTTP Range streaming & video posters
│   ├── browser.mjs                 # Playwright Chromium manager, auth, sync & remote delete
│   ├── flow-driver.mjs             # Composer automation (image/video/frames/ingredients/music)
│   ├── job-runner.mjs              # Serial FIFO job runner with configurable cooldown
│   ├── workflow-schemas.mjs        # Zod schemas for 19 nodes, 5 port types & DAG validation
│   ├── workflow-presets.mjs        # 7 built-in creative workflow presets
│   ├── workflow-layout.mjs         # Collision-free layered DAG auto-layout engine
│   ├── workflow-store.mjs          # Workflow & run persistence, atomic patching & export/import
│   ├── workflow-runner.mjs         # DAG engine, cross-run cache, segmented MT & waiting_worker
│   ├── frame-extractor.mjs         # Single-frame & batch keyframe extraction (ffmpeg-static)
│   ├── video-concat.mjs            # Scene cuts, low-motion valleys, slicing, trimming & BGM mux
│   └── updater.mjs                 # GitHub release/branch update checker & fast-forward puller
├── ui/
│   ├── src/                        # React 19 + TypeScript + Tailwind v4 + React Flow UI
│   ├── build.mjs                   # Single-file MCP App bundler
│   └── dist/studio.html            # Pre-built single-file Studio UI bundle
└── tests/                          # 17 test suites (153 test cases: 133 backend/unit + 20 Playwright UI)
```

```bash
# Typecheck & rebuild single-file UI bundle (ui/dist/studio.html)
npx tsc --noEmit && npm run build:ui

# Sync Colab GPU notebook variants after editing colab/google_flow_worker.ipynb
node scripts/sync-colab-variants.mjs

# Validate plugin manifest
agy plugin validate --strict .

# Run test suite (17 suites, 153 test cases)
npm test
```
