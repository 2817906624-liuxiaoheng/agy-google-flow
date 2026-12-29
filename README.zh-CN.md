<div align="center">
  <img src="./assets/logo.svg" alt="Google Flow Studio" width="84" height="84" />
  <h1>Google Flow Studio（Antigravity 插件）</h1>
  <p>
    在 Antigravity 侧边栏与对话中直接驱动 <a href="https://flow.google.com">Google Flow</a> 与按需拉起的 <strong>Colab 远程 GPU Worker</strong> — 内置<strong>AI 导演</strong>（一句话创意端到端拍成动漫短剧、音乐 MV 或动作复刻成片），提供 19 种节点的创意工作流画布与 AI 双向同步、以 <strong>MiniMax-H3 全模态音画视频/动作复刻</strong>为默认首选视频引擎、支持 <strong>Qwen3-TTS 1.7B</strong> 音画解耦多角色独立配音与自动字幕，并支持 Nano Banana / Omni / Veo 生成、Wan 2.2 Animate / SteadyDancer 回退、Real-ESRGAN + GPU RIFE 4.9 超分补帧、<strong>ACE-Step 1.5 + DiffRhythm 2</strong> 双引擎 AI 配乐、MMAudio 音效、TTS 口型同步与 SAM2 人像抠像。
  </p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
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

## 界面展示

<table>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/studio-workflow-dark.png" alt="节点式工作流画布（深色主题）" />
      <p align="center"><sub><strong>节点式创意工作流画布（深色）</strong> — 19 种专业节点、5 色强类型端口、远程 GPU 模块与自动分层排版</sub></p>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/studio-workflow-light.png" alt="工作流实时运行进度与浅色主题" />
      <p align="center"><sub><strong>实时运行进度与浅色主题</strong> — 节点与分段进度条、跨运行磁盘缓存与一键断点续跑</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/studio-dark-gallery.png" alt="深色主题画廊与悬浮操作菜单" />
      <p align="center"><sub><strong>Flow 风格画廊（深色）</strong> — 纯媒体圆角卡片、轻量视频首帧缩略图、毛玻璃快捷操作与发送至画布</sub></p>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/studio-params-popover.png" alt="向上弹出参数面板与 14 种画幅" />
      <p align="center"><sub><strong>自适应参数面板</strong> — 独立向上弹出 14 种画幅菜单、画质、思考深度与积分预估</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/studio-light-theme.png" alt="浅色主题、同步进度条与失败重试" />
      <p align="center"><sub><strong>浅色主题与实时同步</strong> — 项目素材并发同步进度条与任务队列一键重试</sub></p>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/studio-settings.png" alt="设置弹窗与版本更新" />
      <p align="center"><sub><strong>设置与远程 GPU 控制</strong> — 有序 GPU 优先级列表、CU 预算熔断、浏览器运行模式、双语切换与 GitHub 一键更新</sub></p>
    </td>
  </tr>
</table>

---

## v1.4.0 核心新特性

### 双轨连续性 AI 导演、Qwen3-TTS 独立配音、反跳切分镜与三轨 FFmpeg 后期母带
- **19 种强类型节点 · 5 色端口 · 7 套内置预设**：全面升级 AI 导演（`flow-director` + 导演弹窗），新增 **Qwen3-TTS 1.7B** 独立配音节点（`voice_gen`）与 `video_concat` 三轨本机母带链路：
  - **音画解耦多角色独立配音（`voice_gen`，Qwen3-TTS 1.7B）**：支持 `single` 单句与 `script` 多角色剧本模式，通过 **VoiceDesign 零素材捏声 → Base 自动克隆** 锁死全剧同角色 100% 一致音色，按 MiniMax-H3 实际单窗时长 `5.17s/镜` 对齐并同时输出 `audio` 与自动 `subtitles`（SRT）；彻底告别 4 步电音并杜绝 H3 画面乱蹦中文字幕。
  - **反跳切镜头语言与差异化关键帧**：严格执行 **30° 机位原则**、景别交替矩阵（`WS` / `MS` / `OTS` / `CU` / `Insert`）与 **180° 轴线**；单人特写、过肩镜头与道具俯拍关键帧仅以空镜做冷暖色温与材质参考，强制全新机位与浅景深构图，消除硬切跳切感。
  - **同族同构双轨制片架构**：严禁单条工作流混装两套 33B DiT，按片型自动锁定同族轨道——**轨道 A（关键帧先行 `FL2VA`，`i2v`/`flf2v`）** 先由 `Nano Banana 3` 出逐镜 2K 关键帧确认构图，连续动作经 `frame_extract(last) → startFrame` 无缝接力并解锁 `turbo_8` (768p) 精渲，同时内置 **`preset_minimax_h3_keyframe_drama`** 预设；**轨道 B（多图参考 + 音色锁 `Ref2VA`，`r2v`）** 默认直连 `h3_clip_1.audio (.flac) → h3_clip_i.refAudio` 锁定跨段声线。
  - **真随机种子回传与「粗剪抽卡 → 锁种精渲」两阶段闭环**：Colab `seed: null` 改为真随机生成并回传 `outputs.seed`（`MiniMaxH3VideoNode` 与 `VoiceGenNode` 均支持一键「锁定上次种子」）；先以 `480p + turbo_4` 低成本抽表演，挑中后经 `flow_patch_workflow` 锁种升级 `768p + turbo_8` / `576p + latentUpscale` / `native_20`，上游 2K 资产与配音/BGM 100% 吃缓存跳过。
  - **纯本机 FFmpeg 三轨后期母带与字幕硬烧（`video_concat`，零 GPU 成本）**：新增 `voice`（`audio`）与 `subtitles`（`text`）输入端口及 `originalAudioVolume` / `voiceVolume` 滑块，内置 **EBU R128 响度均衡**（`loudnessNormalize`）、对白自动 **BGM 侧链压低避让**（`bgmDucking` + `alimiter` 防爆音）与 **`.srt`/`.ass` / 内联 / 上游 SRT 字幕烧录**（`subtitlePath` / `subtitleText`，自动规范 ASS 样式与 CJK 字体回退）。
  - **AI 导演弹窗升级**：新增「**配音方式**」（`独立配音` / `原生音画` / `仅配乐`）选择，配合「**关键帧先行**」与「**烧录字幕**」一键下发结构化导演指令。

---

## v1.3.0 架构特性回顾

### MiniMax-H3 首选默认视频与动作复刻 + 双引擎 AI 配乐（ACE-Step 1.5 & DiffRhythm 2）
- **18 种强类型节点 · 5 色端口 · 6 套内置预设**：确立 **MiniMax-H3** 为视频生成（`minimax_h3_video` 置顶视频区首位、`preset_minimax_h3_r2v` 置顶预设首位）与动作复刻（`motion_transfer` 默认 `engine: "minimax_h3"`）的默认首选引擎，同时升级 `bgm_gen` 为双引擎配乐节点：
  - **`MiniMax-H3 视频 (minimax_h3_video，首选视频节点)`**：24fps 音画同步视频生成，原生支持 **`多视图 Ref2VA`（`r2v`，多视角 `refImages` + `refVideo` + `refAudio`）**、**`图生 I2V`（`i2v`）** 与 **`首尾帧 FLF2V`（`flf2v`）** 三种模式；同时输出主 `video` 与独立 `audio` 音轨；提供 `480p (864×480)` / `576p (1024×576)` / `768p (1344×768)`、`5s (124f)` / `8s (192f)` / `10s (243f)` / `15s (362f)` 时长、`Turbo 4 步` / `Turbo 8 步`（I2V/FLF2V）/ `原生 20 步` 档位与可选 **3D 潜空间 1.5× 重绘增强**。
  - **`动作复刻 (motion_transfer，默认 minimax_h3)`**：默认采用 **`MiniMax-H3`**（同时保留 `wan22_animate` 与 `steadydancer` 用于 T4 或显式回退），支持多视角 `auxCharacter` 辅助参考图（`multiple: true`）、`Turbo 4 步` / `精修 20 步` 推理档位、可选 **姿态 ControlNet 硬对齐锁**（`useControlNet` + `controlNetStrength`）、**3D 潜空间 1.5× 重绘增强** 与 24fps · 5s（124 帧）单窗分段基准。
  - **双引擎 `AI 配乐 (bgm_gen)`**：内置 **ACE-Step 1.5（默认）**（支持纯音乐/人声、BPM 30–300、多语种人声选择 `auto/zh/ja/en/ko`、歌词与风格参考音频端口、5–210s 时长）与 **DiffRhythm 2（可选）**（擅长 ~10s 极速生成带 `[verse]`/`[chorus]` 歌词的人声歌曲）。
  - **`ComfyUI_H3` 双目录环境隔离**：MiniMax-H3 独立部署在 `ComfyUI_H3` 目录，与 Wan 2.2 / SteadyDancer 所在 `ComfyUI` 彻底解耦，杜绝 PyTorch 与自定义节点依赖冲突，同时共享 Drive `EnvCache` 快速恢复。
  - **L4 (24GB) 实测基准**：已在 Colab **L4 (24GB)** 上完成 `480p (864×480)` 24fps 5s（124 帧）单窗 Turbo 4 步端到端实测验证（FP8/offload 稳定运行，并支持 `576p`/`768p` 与 3D 潜空间 1.5× 重绘；A100 40GB / G4 96GB 可进一步加速高分辨率与 20 步精修）。
  - **T4 显存/内存 Fail-Fast 拦截（`GPU_VRAM_OR_RAM_INSUFFICIENT`）**：前端节点与服务端预检均自动识别 `< 20 GB` 显存显卡（如 T4 16GB），运行 MiniMax-H3 前直接阻断并提示切换 L4 / A100 / G4，绝不空烧 Colab CU。

### 内置 AI 导演（`flow-director` Skill + 面板一键入口）
- **零连线端到端出片**：点击侧边栏工作台中的「**AI 导演**」按钮（触发 `[google-flow-action:director]`），或直接在聊天栏说出一句话创意，即可一站式导演制作 **2D 动漫短剧**、**音乐 MV**、**舞蹈动作复刻**或**多镜头电影短片**，无需手动搭建 19 节点画布。
- **五阶段引导式制片流水线**：锁定跨镜共享的视觉风格锚点与 `N × 5s` 分镜脚本 → 调用 `Nano Banana 3` 解耦生成 2K 角色多视角定妆表与纯空镜场景底图 → 自动组装 `N` 个独立 5 秒单窗 `minimax_h3_video` 节点 + `video_concat`（避免开源 `MiniMaxH3ContextWindows` 滑窗导致动作与对白复读），并外挂 `prompt` 与有序 `media` 节点 → 按需拉起 Colab GPU 渲染并在完工后自动释放 → 逐帧/音画质检，局部瑕疵通过 `flow_patch_workflow` 配合节点指纹缓存实现单段热修。

---

## v1.2.0 架构特性回顾

### 远程 GPU Worker 与 6 大开源 GPU 节点
- **17 种强类型节点 · 5 色端口 · 5 套内置预设**：新增玫红色 `audio`（`#ec4899`）音频端口、本地 `视频输入 (video_input)`（内置 FFmpeg 预压缩）、`视频拼接 (video_concat)` 单视频 + BGM 混音、`preset_mmd_motion_bgm`（动作复刻 + AI 配乐）预设，以及 6 个由 Colab GPU 驱动的推理节点：
  - **`动作复刻 (motion_transfer)`**：无头 ComfyUI + Kijai **Wan 2.2 Animate-14B FP8 Scaled / LightX2V** 与可切换 **SteadyDancer-14B (I2V)** 双引擎；两阶段 ONNX CUDA 姿态门控 + One-Euro 防抖滤波；针对 2D 动漫深度优化（1px 精细手部骨架、动态 `0.35` 动漫手部阈值补丁、`face_padding=0` + 可调表情强度 `faceStrength`、三档步数快捷预设：`极速 6 步` / `精修 10 步 CFG 1.5` / `原生 16 步`）；支持 `move` / `mix`（像素级遮罩 + Relight LoRA）与 `auxCharacter` 辅助视角参考；T4 (16GB) 自动切换 ONNX OpenPose + AnimateDiff + IP-Adapter 轻量回退。
  - **长视频无缝自动分段引擎**：内置硬切镜检测 + **低运动谷点避转身智能切分**（自动避开高速转身/运镜中段下刀）、**跨段 `start_ref_image` 像素级锁帧续拍**（支持链式缓存失效、硬切镜自动隔离与 `targetOutFrames` 精确 16fps 帧同步）、16fps 无损拼接、原视频音轨无损回贴，以及单段落盘缓存断点续跑。
  - **`超分补帧 (video_upscale)`**：分块 Real-ESRGAN（通用模型 + 动漫专用 `realesr-animevideov3` / `RealESRGAN_x4plus_anime_6B`，2x/4x）+ 流式 **GPU RIFE 4.9** 切镜防重影补帧（`24 / 30 / 60 FPS`）。
  - **`AI 配乐 (bgm_gen)`**：支持 **ACE-Step 1.5（默认）** 与 **DiffRhythm 2** 双引擎，覆盖高质量纯音乐配乐与极速带歌词人声歌曲。
  - **`视频音效 (sfx_gen)`**：基于 **MMAudio** 生成与视频画面帧同步的拟音与环境音效。
  - **`配音口型 (tts_lipsync)`**：**CosyVoice / Kokoro** 语音合成 + **LatentSync** 驱动唇形同步。
  - **`人像抠像 (video_matting)`**：**YOLOv10m + SAM2 + MatAnyone** 像素级主体抠图，同时输出主体视频与 `mask` 通道（可直接连入 `motion_transfer` 的 `mix` 精细遮罩端口）。

### 零依赖内置 Colab MCP 与有序 GPU 优先级
- **纯 Node.js 集成 `colab` MCP（`server/colab-mcp-server.mjs`）**：零 Python/`uv` 依赖、秒级启动。工作流优先跑完上游 Google Flow 节点，首次进入远程 GPU 节点而 Worker 未上线时自动停在 `waiting_worker` 卡点（绝不提前空烧 Colab CU），支持 Antigravity 通过 `open_colab_browser_connection` + 零轮询 `run_code_cell_async` 按需拉起并自动续跑。
- **4 档 GPU 专用 Notebook 与自由排序回退**：提供 `google_flow_worker_g4.ipynb`（**G4 RTX PRO 6000 96GB**）、`google_flow_worker_a100.ipynb`（**A100 40GB**）、`google_flow_worker.ipynb`（**L4 24GB**）与 `google_flow_worker_t4.ipynb`（**T4 16GB**）。在「设置 → 远程 GPU」中对允许的 GPU 列表自由增删与上下排序（`#1, #2, ...`），列表顺序即自动启动与降级回退优先级。
- **Drive 环境缓存秒启 + 双隧道支持**：Google Drive 增量 `EnvCache` 实现同架构 GPU 约 45 秒跳过重装秒恢复，同时将重型 HuggingFace 权重锁定本地 NVMe 避免 FUSE mmap 损坏；支持 **Cloudflare Quick Tunnel**（免配置）与 **ngrok v3** 双隧道切换。

### 画布 AI 双向同步与原子增量编辑
- **`flow_patch_workflow` 与分层 DAG 自动排版**：支持 AI 与用户对工作流画布进行实时双向同步、原子增量修改节点配置与连线（`replaceExisting` 原地改连、`autoDuplicate` 自动克隆只读预设），以及无碰撞分层 DAG 自动排版（`server/workflow-layout.mjs`）。
- **`list_workflow_runs` 与实时面板刷新**：随时回溯历史 `runId` 接续断点，外部 MCP 操作通过 `studio_check_revision` 实时同步到侧边栏画布。

---

## 核心功能

- **对话内直接创作与结果回显**：在 Antigravity 聊天栏描述生图、生视频或混合 Google Flow + Colab GPU 工作流，完成后图片直接内联回显并附本地链接，视频自动聚焦在侧边栏流畅播放。
- **Flow 风格画廊工作台**：纯媒体圆角卡片、轻量视频首帧缩略图、毛玻璃悬浮快捷条（复用提示词、下载、发送至画布、`⋮` 更多菜单）与支持键盘翻页（`←` / `→`）的 Lightbox 流式播放器。
- **自适应参数面板**：独立向上弹出 14 种图片画幅 / 2 种视频画幅与模型菜单，按所选模型动态显示支持参数（`1K/2K`、思考深度、首尾帧/参考素材、`360p/720p`、`3–15s` 滑块与实时积分预估）。
- **防 OOM 本地流媒体引擎**：仅监听 `127.0.0.1` 随机端口 + 256-bit 随机 Token + 已记录路径白名单的 HTTP Range 流媒体服务，彻底告别大视频 Base64 内存爆涨。
- **多项目同步、稳健队列与跨平台体验**：4 并发项目素材同步、FIFO 可配冷却队列、失败一键重试、独立窗口登录（桌面端）与 Cookie 导入（无头 Linux）、深浅色主题、中英双语、Windows 多盘符浏览与 GitHub 一键更新。

---

## 支持模型与推理引擎

### Google Flow 云端模型
| 类型 | 模型 | 支持参数 |
| :--- | :--- | :--- |
| **图片** | `Nano Banana 3` | 14 种画幅、`1K` / `2K`、思考深度（低 / 中 / 高）、`x1–x4`、参考图 |
| **图片** | `Nano Banana 2.1` | 14 种画幅、思考深度（低 / 中 / 高）、`x1–x4`、参考图 |
| **图片** | `Nano Banana 2 Lite` | 14 种画幅、`x1–x4`、参考图 |
| **视频** | `Omni 1.2 Flash` | 首尾帧 / 参考素材、`16:9` / `9:16`、`360p` / `720p`、`3–15s` 滑块、`x1–x4`、配乐风格 |
| **视频** | `Veo 3.1 - Lite` | 首尾帧 / 参考素材、`16:9` / `9:16`、`x1–x4`、配乐风格 |

### Colab 远程 GPU Worker 推理引擎
| 节点 | 底层模型 / 引擎 | 推荐显卡 | T4 (16GB) 兼容性 |
| :--- | :--- | :--- | :--- |
| `minimax_h3_video` | **MiniMax-H3（首选视频）** — Ref2VA / FL2VA，24fps 音画同步 + 3D 潜空间 1.5× | G4 / A100 / L4（`>= 24GB`） | 不支持 — Fail-Fast 拦截（`GPU_VRAM_OR_RAM_INSUFFICIENT`） |
| `voice_gen` | **Qwen3-TTS 1.7B** — VoiceDesign 捏声 + Base 自动克隆多角色配音与自动 SRT | T4 / L4 / A100 / G4 | 流畅 |
| `motion_transfer` | **MiniMax-H3（默认）** · Wan 2.2 Animate-14B (FP8 Scaled / LightX2V) · SteadyDancer-14B | G4 / A100 / L4（`>= 24GB`） | Wan 2.2 自动切换 ONNX OpenPose 回退；MiniMax-H3 Fail-Fast |
| `video_upscale` | Real-ESRGAN（通用 / 动漫 v3 / 动漫 6B）+ GPU RIFE 4.9 | T4 / L4 / A100 / G4 | 流畅 |
| `bgm_gen` | **ACE-Step 1.5（默认）** · **DiffRhythm 2**（极速带歌词人声歌曲） | T4 / L4 / A100 / G4 | 流畅 |
| `sfx_gen` | MMAudio | T4 / L4 / A100 / G4 | 流畅 |
| `tts_lipsync` | CosyVoice / Kokoro + LatentSync | T4 / L4 / A100 / G4 | 流畅 |
| `video_matting` | YOLOv10m + SAM2 + MatAnyone | T4 / L4 / A100 / G4 | 流畅 |

---

## 环境要求

- **Antigravity**（支持插件与 MCP App）
- **Node.js `>= 18`**（含 `npm`）
- 本机已安装 **Google Chrome** 或 **Chromium**（或 `~/.cache/ms-playwright` 中的 Chromium）
- 可访问 [Google Flow](https://flow.google.com) 的 Google 账号
- *（可选，用于远程 GPU 节点）* **Google Colab** 账号（推荐 Google AI Pro / Colab Pro 使用 L4 / A100 / G4，免费 T4 亦可运行）
- *（FFmpeg 已通过 `ffmpeg-static` 内置，无需手动安装）*

---

## 安装与更新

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

安装完成后**重载 MCP 服务或重启 Antigravity**，从侧边栏打开插件或直接对 Antigravity 说「打开 Google Flow」。

- **自动检查更新与插件内一键更新**：打开 Studio 面板时每 6 小时自动静默检查 GitHub 新版本（可在「设置 → 关于与更新」随时开关），发现更新时顶部自动弹出提示条支持一键「立即更新」或「忽略此版本」；也可随时在设置中手动「检查更新」→「立即拉取更新」，完成后重载 MCP 服务生效。
- **手动更新**：`cd ~/.gemini/config/plugins/google-flow && git pull --ff-only && npm install --omit=dev`。
- 个人数据（`chrome-profile/`、`state.json`、`workflows.json`、`outputs/`、`workflow-remote/`）均保存在独立的 `~/.gemini/antigravity/plugin_data/google-flow/`，更新绝不覆盖。

---

## 快速上手

### 1. 登录 Google Flow
- **独立窗口登录（桌面端推荐）**：点击右上角账号胶囊 →「启动登录窗口」，登录 Google Flow 后关闭窗口，回到插件点击「检测会话」。
- **Cookie 导入（无桌面远程 Linux）**：切换至「Cookie 导入」，粘贴 `flow.google.com` Cookie（支持 Cookie-Editor JSON、`Cookie:` 头或 `cookies.txt`）与可选的 `accounts.google.com` 续期 Cookie，点击「导入并验证」后直接关闭无痕窗口（切勿点退出）。

### 2. 用 AI 导演一站式制作短剧 / MV / 动作复刻
- 点击侧边栏工具栏中的「**AI 导演**」按钮，或直接在对话里描述想法（例如「启动 AI 导演，把我的想法拍成一段 15 秒动漫短剧」）。Antigravity 将分步引导确认分镜脚本与 2K 角色/场景资产，自动搭建并运行工作流，支持按需拉起 Colab 渲染与单段缓存返修。

### 3. 运行远程 GPU 工作流（Colab）
- **全自动按需拉起（推荐）**：在画布选择或新建含远程 GPU 节点的工作流（如 `preset_mmd_motion_bgm`）并点击运行。遇到 `waiting_worker` 卡点时，Antigravity 会按「设置 → 远程 GPU」中的显卡优先级列表，自动通过内置 `colab` MCP 打开对应 Notebook、仅开启本次所需能力、运行并注入 Worker URL 与 Token 后无缝续跑，完工后自动释放 GPU。
- **手动启动**：在 Google Colab 打开 `colab/` 下对应显卡的 Notebook（L4 用 `google_flow_worker.ipynb`，或 `_a100` / `_g4` / `_t4`），在 Cell 1 选择 `PROFILE` 并运行 Cell 1–4，将输出的 **Worker URL** 与 **Bearer Token** 填入「设置 → 远程 GPU Worker」测试连接即可。

---

## 代理配置

Google Flow 项目页会加载 `www.google.com/recaptcha/enterprise.js`。代理优先级（从高到低）：

1. 侧边栏设置 `settings.proxyServer`
2. `GOOGLE_FLOW_PROXY`
3. `HTTPS_PROXY` / `https_proxy`
4. `HTTP_PROXY` / `http_proxy`
5. `ALL_PROXY` / `all_proxy`

---

## 安全与防超量消费边界

- **严格不绕过验证与风控（`AUTH_REQUIRED` / `CAPTCHA_OR_CHALLENGE`）**：遇到登录墙、二次验证、交互式 CAPTCHA 或 `PUBLIC_ERROR_UNUSUAL_ACTIVITY` 时立即暂停并保留上游缓存，绝不尝试绕过。
- **积分与 Colab CU 熔断保护**：
  - **Flow 积分**：执行前自动预检 `maxCreditsPerRun`（`CREDIT_CAP_EXCEEDED`）与 `minCreditsReserve`（`CREDIT_RESERVE_REACHED`），绝不点击任何付费/升级弹窗（`INSUFFICIENT_CREDITS`）。
  - **Colab 算力与硬件预检**：强制校验有序 `allowedGpus` 机型白名单（`GPU_MODEL_BLOCKED`）、月度 CU 估算上限（`CU_CAP_EXCEEDED`）与 MiniMax-H3 的 T4/<20GB 显存 Fail-Fast（`GPU_VRAM_OR_RAM_INSUFFICIENT`）；内置双定时器看门狗（闲置 15 分钟 / 单会话 180 分钟带运行中任务宽限自动 `unassign()`）、`releaseAfterRun` 完工秒释放、95 MiB 非本机上传预检，且远程 GPU 失败或 OOM 时**绝不自动重试**。
- **隐私与凭据安全**：Bearer Token 与 Cookie 永不回显在界面状态、工作流导出或错误日志中；无遥测、无隐藏外呼。
- **免责声明**：本项目为非官方社区插件，与 Google 无官方关联，使用时请遵守 Google Flow 与 Google Colab 服务条款。

---

## 项目结构与开发

```text
agy-google-flow/
├── plugin.json                     # Antigravity 插件清单 (v1.4.0)
├── mcp_config.json                 # 双 stdio MCP 服务（studio + 纯 Node.js colab）
├── assets/                         # 图标与工作台截图
├── colab/
│   ├── google_flow_worker.ipynb    # 默认 L4 (24GB) Remote GPU Worker Notebook
│   ├── google_flow_worker_g4.ipynb # G4 (RTX PRO 6000 96GB) 显卡变体
│   ├── google_flow_worker_a100.ipynb # A100 (40GB) 显卡变体
│   └── google_flow_worker_t4.ipynb # T4 (16GB) 显卡变体
├── rules/AGENTS.md                 # 工作区行为规则与安全边界
├── skills/
│   ├── google-flow/SKILL.md        # Flow 与远程 GPU 核心操作指南
│   └── flow-director/SKILL.md      # 内置端到端 AI 导演制片规范
├── scripts/
│   ├── sync-colab-variants.mjs     # 保持 4 份 GPU Notebook cells 字节级同步
│   └── live-e2e-remote-worker.mjs  # 远程 GPU Worker 实机端到端验证脚本
├── server/
│   ├── index.mjs                   # Studio MCP 服务（44 个工具 + ui://google-flow/studio.html）
│   ├── colab-mcp-server.mjs        # 内置零依赖 Colab MCP 服务
│   ├── remote-worker.mjs           # 流式上传 / Range 下载、SSRF 拦截与凭据脱敏
│   ├── store.mjs                   # 状态持久化、CU 账本、机型锁与本地素材存储
│   ├── media-server.mjs            # 127.0.0.1 HTTP Range 流媒体与视频缩略图服务
│   ├── browser.mjs                 # Playwright Chromium 管理、登录认证、同步与远端删除
│   ├── flow-driver.mjs             # Composer 自动化（生图/生视频/首尾帧/参考素材/配乐）
│   ├── job-runner.mjs              # FIFO 串行任务队列与可配冷却间隔
│   ├── workflow-schemas.mjs        # 19 节点、5 端口类型的 Zod 校验与 DAG 验证
│   ├── workflow-presets.mjs        # 7 套内置创意工作流预设
│   ├── workflow-layout.mjs         # 无碰撞分层 DAG 自动排版引擎
│   ├── workflow-store.mjs          # 工作流/运行历史持久化、原子补丁与脱敏导入导出
│   ├── workflow-runner.mjs         # DAG 执行引擎、跨运行缓存、分段动作复刻与 waiting_worker
│   ├── frame-extractor.mjs         # 单帧与批量关键帧提取（ffmpeg-static）
│   ├── video-concat.mjs            # 切镜检测、低运动谷点切分、切片/裁切与 BGM 混音
│   └── updater.mjs                 # GitHub Release/分支更新检测与一键拉取
├── ui/
│   ├── src/                        # React 19 + TypeScript + Tailwind v4 + React Flow 前端
│   ├── build.mjs                   # 单文件 MCP App 打包器
│   └── dist/studio.html            # 预构建的单文件工作台产物
└── tests/                          # 17 组测试套件（153 项用例：133 项后端与单测 + 20 项 UI 端到端测试）
```

```bash
# 类型检查并重新打包单文件 UI (ui/dist/studio.html)
npx tsc --noEmit && npm run build:ui

# 修改 colab/google_flow_worker.ipynb 后一键同步 4 份 GPU 变体
node scripts/sync-colab-variants.mjs

# 严格校验插件清单
agy plugin validate --strict .

# 运行完整测试套件（17 组，153 项用例）
npm test
```
