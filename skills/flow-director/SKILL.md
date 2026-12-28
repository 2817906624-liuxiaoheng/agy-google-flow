---
name: flow-director
description: >-
  End-to-end AI Director for Google Flow Studio (`[google-flow-action:director]`
  or natural-language production requests): turns a one-sentence concept into a
  finished 2D anime short drama, music video (MV), dance/motion-transfer clip,
  or multi-shot cinematic short without manual node wiring. Guides the user
  through concept & shot list, 2K character turnaround & empty scene assets via
  Nano Banana 3, N×5s single-window MiniMax-H3 workflow assembly, on-demand
  Colab GPU rendering & auto-release, and frame-by-frame review with cached
  single-clip patching.
  当用户触发 `[google-flow-action:director]`，或要求在 Google Flow Studio
  中一站式导演制作动漫短剧、音乐 MV、舞蹈动作复刻视频或电影感多镜头短片时使用。
---

# Google Flow Studio — AI Director SOP

本 Skill 作为 `google-flow` 插件的内置导演工作流，帮助普通用户把一句创意想法转化为完整成片（动漫短剧 / 音乐 MV / 舞蹈动作复刻 / 多镜头电影短片），**全程屏蔽 18 节点画布的手动连线细节**，通过清晰的导演确认卡点推进制作，底层自动编排 `google-flow_studio` 与 `google-flow_colab` MCP 工具。

> 底层工具细则、登录/代理排障与熔断错误码请配合 [google-flow SKILL.md](../google-flow/SKILL.md) 与 [AGENTS.md](../../rules/AGENTS.md) 执行。

---

## 0. 触发解析与交互准则

### 0.1 解析入口参数
- **Studio UI 触发（`[google-flow-action:director]`）**：Studio 的 AI 导演弹窗默认直接发起全新创作项目，解析弹窗发送的双语结构化字段：
  - `片型` / `Project Type`：`anime_short`（动漫短剧）| `music_mv`（音乐 MV）| `motion_transfer`（动作复刻）| `cinematic_short`（电影感短片）
  - `核心创意` / `Core Idea`：用户的一句话核心创意或剧情梗概
  - `画风锁定` / `Visual Style`：预设或自定义画风描述；若留空或为 `"由导演根据创意自动匹配"` / `"Auto-matched to idea"`，则在 Stage 1 结合片型给出 2–3 个清晰风格选项供用户定调
  - `目标时长` / `Target Duration`：`5s`（`1×5s`）| `10s`（`2×5s`）| `15s`（`3×5s`）| `20s`（`4×5s`）（或自然语言指定的时长）
  - `对白与音频` / `Dialogue & Audio`：`ja` | `zh` | `en` | `bgm_only`（自然语言中的 `ko` / `instrumental` / 纯配乐按对应语种标签或 `bgm_only` 映射）
  - `1080p 超分` / `1080p Upscale`：`是 (video_upscale)` / `Yes (video_upscale)` 或 `否` / `No`
- **通过对话附带画布上下文（`[Google Flow Studio — Live Workflow Canvas Context]`）**：若用户希望在已有画布上继续修改或精修，可在画布工具栏点击「同步给 AI / 问 AI」将实时画布上下文附带进对话：
  - **已保存工作流（含持久化 `workflowId`）**：如需完整节点参数可调用 `flow_get_workflow({ id: workflowId })` 读取已有素材与结构避免重复生成；若目标为只读预设（`isPreset: true`），修改时务必在 `flow_patch_workflow` 中传 `autoDuplicate: true`（或在 `flow_save_workflow` 中传 `duplicateFromId`）。
  - **未保存草稿（`isDirty: true` 或无持久化 `workflowId`）**：**切勿调用 `flow_get_workflow`**（会返回 `NOT_FOUND`）；直接读取该上下文块内联附带的完整未保存草稿图 JSON，整合并改完后通过 `flow_save_workflow` 落盘保存。
- **自然语言触发**：自动归纳上述要素；仅对缺失的关键决策提问，不重复询问用户已明确的内容。

### 0.2 导演沟通原则
1. **单卡点、低负担**：每次只提 1 个需要拍板的问题，给出不超过 3 个编号选项方便回复数字；在关键节点（脚本/分镜、2K 资产、上云渲染）获得明确确认后再花积分或算力。
2. **绝不暴露底层噪音**：不要向用户倾倒原始工作流 JSON、端口 ID 或让用户手动画连线；用导演语言汇报（镜头表、角色定妆、场景空镜、渲染预计耗时与 CU 成本）。
3. **按需预检**：动用 Flow 生图前可先调 `flow_get_account_status({ refresh: false })` 确认账号已登录且积分充足；Studio 导演弹窗默认发起全新创作，若用户另行通过「同步给 AI / 问 AI」在对话中附带 `[Google Flow Studio — Live Workflow Canvas Context]`，再按 0.1 规则复用画布已有资产（已持久化调 `flow_get_workflow`，未保存草稿直接读内联图 JSON）。

---

## 1. 管线 A：多镜头短剧（`anime_short` / `cinematic_short`）

适用于带人物表演、镜头切换与同期声对白的 2D 动漫短剧或写实电影短片。

### Stage 1：定调、风格锚点与 N × 5s 分镜脚本
1. **锁定逐字复用的英文视觉风格锚点（Visual Style Anchor）**：
   - 拟定 1 句精炼、无歧义的英文风格声明，明确媒介、线条/光影质感与色彩倾向，并**显式排除冲突质感**（例如 2D 动漫需明确排除写实胶片颗粒、3D 塑料渲染与真人皮肤纹理；写实电影短片需明确镜头焦段、胶片/数字影调与排除卡通描边）。
   - 该句子将在**所有角色设定图、场景空镜图与每一段视频提示词中逐字原样复用**，防止跨镜画风漂移。
2. **按 5 秒单窗切分总时长**：
   - `5s` = `1 × 5s`（单段不混外挂 BGM 时直连输出/超分，省略 `video_concat`），`10s` = `2 × 5s`，`15s` = `3 × 5s`，`20s` = `4 × 5s`（单个 `video_concat` 节点最多支持 10 槽，常规短片建议 2–6 段）。
   - 每段 5s 聚焦 1 个核心戏剧动作或 1–2 个紧密衔接的小节拍，保证情绪起承转合清晰。
3. **角色与场景设计**：
   - **角色锚点**：为每位出场角色设定高辨识度的外观特征（轮廓、发色/发型、标志性服装或配饰），便于跨角度锁脸与锁装。
   - **场景光影反差**：为不同场次或情绪转折规划明显的光照/色温区分（如冷蓝雨夜外景 vs 暖琥珀室内特写），提升剪辑节奏感。
   - **台词节奏**：每段 5s 视频内的对白控制在舒适语速范围（中文约 8–18 字，英文约 8–14 词），并为说话人分配固定编号（`S1`、`S2`），贯穿全片不混用。
4. **卡点 1（脚本确认）**：向用户呈现简洁的「风格锚点 + 角色/场景清单 + 逐段 5s 镜表（景别/动作/台词/衔接）」，获准后再进入 Stage 2。

### Stage 2：解耦生成 2K 基础资产（Flow `Nano Banana 3`, `2k`, `16:9`）
使用 `flow_generate`（`mode: "image"`, `model: "Nano Banana 3"`, `resolution: "2k"`, `aspectRatio: "16:9"`, `thinkingLevel: "medium"`, `count: 1`）**将人物与场景完全解耦生成**：
1. **角色多视角定妆表（Character Turnaround Sheet）**：
   - 每位主要角色生成 1 张干净的 16:9 多视角参考图（正面、侧面、背面、3/4 侧面同屏排布，纯色中性背景，全身或七分身比例统一，**严禁任何文字标签、标注框、字样或水印**），开头或结尾附带逐字 Visual Style Anchor。
   - 如某角色含关键手持道具，一并在定妆描述中固定材质与配色。
2. **纯空镜场景底图（Strictly Empty Scene Plates）**：
   - 每个独立场景/光照状态生成 1 张**严格无人物、无路人、无角色入镜**的环境空镜，复用完全相同的 Visual Style Anchor，锁死建筑结构、材质与主光源方向。
3. **视觉质检与对话内直显（卡点 2）**：
   - 逐张检查成图是否存在文字杂讯、人物多余肢体、风格偏移或空镜中误入人物；有问题仅重出对应单张。
   - 按插件规范先调 `open_studio({ focusJobId })`，并将图片复制到当前对话 artifact 目录，以 `![资产名称](/绝对路径/文件名)` 内联回显并附 `file://` 链接，请用户确认定妆与场景后再进入视频阶段。

### Stage 3：N × 5s 单窗 MiniMax-H3 工作流自动组装

> **关键开源工程规范（必守）**：
> 开源权重 ComfyUI MiniMax-H3 的原生时序上下文窗口为 **5 秒（124 帧 @ 24fps）**。如果把 10s–15s 的多镜头长脚本塞进单个 `minimax_h3_video` 节点走 `MiniMaxH3ContextWindows` 滑动窗口，整段脚本会被反复注入每一个 ~5s 窗口，导致**动作循环复读、台词重复念白与镜头结构崩坏**。
> 因此，凡总时长 **> 5 秒**的多镜头叙事短片，**必须拆分为 N 个独立的 5 秒单窗 `minimax_h3_video` 节点**，再通过 `video_concat` 顺序拼接！

#### 3.1 节点拓扑与连线规范
为每段 `i = 1..N` 建立独立支路并汇入总剪辑线：
- **提示词节点（`prompt`）**：`prompt_clip_i`（`data.config: { text: "<结构化多模态提示词>" }`）→ `out` 连入 `h3_clip_i.prompt`。
  - **为何必须外挂 `prompt` 节点**：`minimax_h3_video.data.config.prompt` 有 4000 字符内联上限，经由 `prompt` 节点输入可彻底绕过长度截断并方便后续单段热修。
- **参考图节点（`media`）**：`media_clip_i`（`data.config: { mode: "list", mediaPaths: [path1, path2, ...] }`）→ `images` 连入 `h3_clip_i.refImages`。
  - **顺序强一致**：`mediaPaths` 的数组顺序**必须与提示词中 `<Picture 1>`、`<Picture 2>`、…、`<Picture K>` 逐一严格对应**；只放入本段实际出场的角色定妆图与本段场景空镜，避免无关参考图干扰画面。
- **单窗视频节点（`minimax_h3_video`）**：`h3_clip_i`
  - `mode: "r2v"`
  - `durationSec: 5`（强制 5 秒 124 帧单窗）
  - `resolution: "480p"`（L4 经济甜点；用户显式要求高分且具备 A100/G4 时可选 `"576p"` 或 `"768p"`）
  - `stepsMode: "turbo_4"`（精修可切 `"native_20"`）
  - `latentUpscale: false`（需直接片内 1.5× 重绘时可开，常规走后端 `video_upscale` 更灵活）
- **拼接节点（`video_concat`）与 `5s`（`N = 1`）单段直连例外**：
  - **`N >= 2`（10s / 15s / 20s 等多段）**：使用 `video_concat`，配置 `slots: ["clip_1", "clip_2", ..., "clip_N"]`，按序接入各 `h3_clip_i.video`；**含对白剪辑必须设 `transition: "none"`**，硬切保留每段首尾音节完整，避免 `fade`/`fadeblack` 叠化吞掉句首/句尾台词。
  - **`N = 1`（`durationSec === 5` 单段）**：若**没有**外挂 BGM（`bgm` 端口 / `bgmPath`）且未开启 `muteOriginalAudio: true`，**必须省略 `video_concat`**，直接将 `h3_clip_1.video` 连入 `video_upscale.video`（若开启超分）或 `output.media`——因为 `video_concat` 在无外挂 BGM 且不静音原声时至少要求 2 路视频输入，单路接入会触发 `INVALID_ARGUMENT`。仅当单段视频需要混入外部 BGM 或静音原声时，才将 `h3_clip_1.video` 接入 `video_concat.clip_1`。
- **可选超分节点（`video_upscale`）**：当开启 `1080p 超分` 时，接入上游 `video_concat.video`（或 `N = 1` 时的 `h3_clip_1.video`）→ `video_upscale.video`（动漫短剧用 `modelPreset: "anime"`，电影短片用 `modelPreset: "general"`，`scale: 2`，`targetFps: "keep"` 或 `"24"`，`interpolator: "rife"`）。
- **输出节点（`output`）**：末端接入 `output.media`。

#### 3.2 每段 5s MiniMax-H3 多模态提示词结构
每个 `prompt_clip_i` 采用清晰的六段英文结构（口播对白按目标语种写在 `<d>` 标签内）：

```text
subject_definitions:
- <Subject 1> (<Picture 1>): [Character name, core silhouette, hair, outfit, signature accessory]
- <Subject 2> (<Picture 2>): [Second character if present]
- <Scene> (<Picture K>): [Empty location plate, key architectural/lighting features]

summary:
[1-2 concise sentences stating the 5-second beat objective, emotional shift, and the verbatim Visual Style Anchor.]

retention_analysis:
[1-2 sentences explaining the opening visual hook, kinetic focal point, and camera motivation that keep the 5-second shot engaging.]

detailed_description:
[Verbatim Visual Style Anchor sentence.]
0.0s-1.8s: [Shot size, camera movement, <Subject 1> blocking, hand/object contact, facial expression, and lighting interaction in <Scene>.]
1.8s-3.6s: [Action progression or cut-in reaction; dialogue line in format: S1 speaks calmly: <d>[Chinese] 台词内容。</d>]
3.6s-5.0s: [Beat payoff, micro-expression hold, camera settle for a clean cut into the next clip.]

overall_soundscape:
[Diegetic ambience and foley synced to the action — footsteps, fabric rustle, rain, door latch, wind — with realistic spatial balance.]

non_diegetic_music:
[Subtle underscore mood, instrumentation, tempo, and dynamic curve that leaves clear frequency headroom for spoken dialogue.]
```

提示词校验清单：
- 每张 `<Picture N>` 都在 `media_clip_i.mediaPaths` 对应索引位存在且顺序一致。
- 说话人 ID（`S1`/`S2`）在全片多段中保持同一人物绑定，声线/语气描述一致。
- 对白语言标签规范：`[Chinese]`、`[Japanese]`、`[English]`、`[Korean]`。
- Visual Style Anchor 在每段 `summary` 与 `detailed_description` 中逐字无改动复用。

### Stage 4：保存画布、按需拉起 Colab GPU 与自动释放
1. **落盘并展示画布**：
   - 调用 `flow_save_workflow({ name, description, nodes, edges, autoLayout: true })` 保存工作流。
   - 调用 `open_studio({ view: "workflow", workflowId })` 在侧边栏呈现自动排版的完整工作流。
2. **卡点 3（渲染预算确认）**：
   - 向用户汇报总段数、画质/是否超分、推荐卡型与预估耗时/CU 消耗（**L4 24GB 约 5 CU/h，480p Turbo-4 单段 5s 实测约 4 分钟**，是 N×5s 单窗性价比甜点；A100/G4 速度更快但单价更高），获得明确同意后再启动执行。
3. **按需拉起 Colab（`waiting_worker`）**：
   - 调用 `flow_run_workflow({ workflowId, wait: true })`；若返回 `waitingForWorker: true`，严格按 `colabFallbackCandidates` 顺序通过 `google-flow_colab` 拉起对应 Notebook：
     - Cell 1 设为 `PROFILE = "Custom"`，**仅开启本次所需开关**：`ENABLE_MINIMAX_H3 = True`（若含超分再加 `ENABLE_VIDEO_UPSCALE = True`，其余关闭以省时省显存）。
     - 先运行 Cell 1 核对 `[Runtime GPU]`：若目标卡无货或被 Colab 降级为 T4（`< 20 GB`，MiniMax-H3 不支持）或 CPU，直接调用 `open_colab_browser_connection({ gpu_type: nextGpu, force_reconnect: true })` 切换下一档——默认 `release_current_runtime: true` 会在切卡前自动执行 `google.colab.runtime.unassign()` 释放旧运行时，防止并发卡上限与空烧 CU。
     - 耗时 Cell（Cell 2 装环境、Cell 4 常驻启动）务必使用 `run_code_cell_async`（Cell 4 传 `watchOutputPattern: "trycloudflare\\.com[\\s\\S]*Bearer Token"`）；返回 `status: "running"` 时用 `run_command` 后台运行 `waitCommand`（`WaitMsBeforeAsync: 500`）并结束本轮等待自动唤醒，**禁止 sleep 轮询**。
   - 获取 Worker URL 与 Bearer Token 后，调用 `flow_configure_remote_worker({ url, token, releaseAfterRun: true })`（**严禁在任何回复或日志中输出 Token**），再调 `flow_resume_workflow_run({ runId, wait: true })` 续跑。
   - 若 `timedOutWhileWaiting: true`，轮询 `flow_get_workflow_run({ runId })` 直至完成；完工后核实运行时已自动释放，若仍在线则主动调用 `flow_shutdown_remote_worker({})`。

### Stage 5：逐帧与音画验收 + 缓存单段热修
1. **成片回显与多维质检**：
   - 调 `open_studio({ view: "workflow", workflowId })`（或聚焦对应生成任务）方便侧边栏直接流式播放，并在回复中提供最终成片的 `file://` 可点击链接。
   - 按需抽取关键帧或复核成片，重点检查 4 项：
     1. 角色一致性（发色、五官、服装、配饰跨段不串戏）
     2. 手部与道具接触物理（握持、递物、交互无穿模/融化）
     3. 场景光照与剪辑衔接（色调统一、无突兀跳光）
     4. 对白清晰度与口型同步（无吞字、无复读、音画对齐）
2. **缓存级单段返修（Zero-Waste Patching）**：
   - 如果只有局部某一段存在瑕疵（例如 Clip 2 口型偏快或手部畸变），**绝对不要推翻整条工作流重跑**。
   - 调用 `flow_patch_workflow({ id: workflowId, updateNodes: [{ id: "prompt_clip_2", configPatch: { text: "<修正后的提示词>" } }] })`（或仅修改对应 `media_clip_2` / `h3_clip_2` 种子）。
   - 重新运行 `flow_run_workflow({ workflowId })`：引擎基于每节点配置与输入指纹缓存，会自动跳过已完成的 Clip 1、Clip 3…，**仅重算被修改的单段及下游 `video_concat` / `video_upscale`**，大幅节省时间与 Colab CU。

---

## 2. 管线 B：音乐视频 / 歌曲 MV（`music_mv`）

适用于原创歌曲 MV、角色形象 PV 或带独立配乐的节奏剪辑短片。

1. **Stage 1 — 先定音乐，再定画面**：
   - 若用户尚未提供音频，优先通过 `bgm_gen` 锁定曲目：
     - **默认 `engine: "acestep_15"`**：适合纯音乐配乐或高质量多语种人声歌曲，可精确指定 `bpm`（30–300）、`instrumental`、`vocalLanguage`（`auto`/`zh`/`ja`/`en`/`ko`）、`tags`、`lyrics` 与风格 `refAudio`。
     - **可选 `engine: "diffrhythm_2"`**：适合 ~10s 极速带 `[verse]`/`[chorus]` 结构的人声副歌。
   - 若用户已有本地音频，直接作为音乐母带使用（填入 `video_concat.bgmPath`）。
2. **Stage 2 — 节拍分镜与 2K 资产**：
   - 将歌曲结构（前奏 / 主歌 / 副歌 / 尾奏）按 5 秒颗粒拆分为 `N × 5s` 视觉分镜，设计镜头律动与情绪递增曲线。
   - 锁定 Visual Style Anchor，使用 Flow `Nano Banana 3`（`2k`, `16:9`）生成角色多视角定妆图与舞台/外景空镜，内联回显获准。
3. **Stage 3 — 工作流组装与混音连线**：
   - 每段 5s 视觉通过 `prompt_clip_i` + `media_clip_i` → `minimax_h3_video`（`durationSec: 5`, `mode: "r2v"`, `resolution: "480p"`, `stepsMode: "turbo_4"`）生成；若歌曲纯外挂 BGM，在每段视频提示词中将 `non_diegetic_music` 写为静音或极轻氛围，避免与主曲目打架。
   - 将所有 `h3_clip_i.video` 接入 `video_concat` 的 `clip_1..clip_N`，并将 `bgm_gen.audio` 接入 `video_concat.bgm`（或填本地 `bgmPath`）。
   - 混音参数建议：`muteOriginalAudio: true`（纯 MV 播放）或保留轻量环境声（`bgmVolume: 0.85`–`1.0`）；蒙太奇抒情转场可选 `transition: "fade"` 或 `"fadeblack"`（`transitionDuration: 0.4–0.6`），`bgmFadeOut: 1.0–1.5`。
   - 末端按需接 `video_upscale` → `output`。
4. **Stage 4–5 — 按需拉起 Colab 渲染与单段热修**：
   - Cell 1 仅开启所需能力（如 `ENABLE_BGM_GEN = True` + `ENABLE_MINIMAX_H3 = True` + 可选 `ENABLE_VIDEO_UPSCALE = True`），`releaseAfterRun: true`。
   - 审核卡点节奏与画面质感，单段微调同样走 `flow_patch_workflow` + 缓存跳过。

---

## 3. 管线 C：舞蹈 / 动作复刻（`motion_transfer`）

适用于将用户提供的舞蹈/表演参考视频动作精准迁移到指定角色上。

1. **Stage 1 — 绑定驱动视频与角色参考**：
   - 检查用户参考视频路径，通过 `video_input` 节点绑定（`precompress: true`, `targetResolution: "480p"` 或 `"720p"`, `maxFps: 24`），本机预压缩避免触碰 Cloudflare 95 MiB 上传上限。
   - 若用户已有清晰角色图则直接复用；若只有角色文字设定，先用 Flow `Nano Banana 3`（`2k`）生成正面主图与可选多视角定妆表，内联确认。
2. **Stage 2 — 引擎选型与连线**：
   - **默认首选 `engine: "minimax_h3"`**（需 Colab L4 / A100 / G4，显存 `>= 24 GB`）：
     - 连线：`video_input.video` → `motion_transfer.drivingVideo`；主角色图 `media.image` → `motion_transfer.character`；其余侧面/背面参考图 `media.images` → `motion_transfer.auxCharacter`（支持多图）。
     - 推荐配置：`resolution: "480p"`（L4 稳跑）、`stepsMode: "turbo"`（精修用 `"refine"`）、`autoSplit: true`、`maxSegmentSec: 5`、`segmentOverlapSec: 0`、`preserveAudio: true`；若舞蹈动作幅度极大或需硬锁骨架，可开启 `useControlNet: true`（`controlNetStrength: 0.8`）。
   - **按需回退（仅在无 L4+ 仅可用 T4 或用户显式指定时）**：
     - 切换 `engine: "wan22_animate"`（动漫角色设 `stylePreset: "anime"`，背景替换设 `mode: "mix"` + 可选 `video_matting.mask`；T4 16GB 自动轻量回退）或 `engine: "steadydancer"`。
   - **配乐与后处理**：如需替换新音乐，将 `motion_transfer.video` → `video_concat.clip_1` 并串联 `bgm_gen.audio` → `video_concat.bgm`（`muteOriginalAudio: true`）；若保留原声且无外挂 BGM，则直接省略 `video_concat`，将 `motion_transfer.video` 直连 `video_upscale.video`（如需高清成片）或 `output.media`。
3. **Stage 3–4 — 按需渲染、验收与微调**：
   - Cell 1 仅开启实际用到的模块（`ENABLE_MINIMAX_H3` 或 `ENABLE_MOTION_TRANSFER`，加按需 `ENABLE_BGM_GEN` / `ENABLE_VIDEO_UPSCALE`），`releaseAfterRun: true`。
   - 重点验收四肢轨迹跟随度、转身背面一致性与面部表情保真；如需调整姿态锁强度或切换精修步数，用 `flow_patch_workflow` 局部修改并重跑。

---

## 4. 关键节点配置速查表

| 场景用途 | 节点类型 | 关键配置与连线要点 |
| :--- | :--- | :--- |
| 长提示词载体 | `prompt` | `{ text }` → `out` 连 `minimax_h3_video.prompt`（绕过 4000 字符上限） |
| 有序参考图集 | `media` | `{ mode: "list", mediaPaths: [...] }` → `images` 连 `refImages`（严格匹配 `<Picture 1..K>`） |
| 本地参考视频 | `video_input` | `{ videoPath, precompress: true, targetResolution: "480p" \| "720p", maxFps: 24 }` → `video` |
| 单窗音画视频 | `minimax_h3_video` | `{ mode: "r2v", durationSec: 5, resolution: "480p", stepsMode: "turbo_4", latentUpscale: false }` |
| 动作复刻 | `motion_transfer` | `{ engine: "minimax_h3", resolution: "480p", stepsMode: "turbo", autoSplit: true, maxSegmentSec: 5, segmentOverlapSec: 0, preserveAudio: true }` |
| 双引擎配乐 | `bgm_gen` | `{ engine: "acestep_15" \| "diffrhythm_2", durationSec, instrumental, bpm, vocalLanguage, prompt, lyrics }` → `audio` |
| 多段拼接混音 | `video_concat` | `{ slots: ["clip_1", ..., "clip_N"], transition: "none" (对白) \| "fade" (MV), bgmVolume, muteOriginalAudio, bgmFadeOut }`（注：`N = 1` 且无外挂 BGM / 未静音原声时省略本节点，单段视频直连 `video_upscale` 或 `output`，避免 `INVALID_ARGUMENT`） |
| 成片超分补帧 | `video_upscale` | `{ scale: 2, modelPreset: "anime" \| "general", targetFps: "keep" \| "24", interpolator: "rife" }` |

---

## 5. 安全、预算与防超量消费红线

1. **先确认、再花钱**：未获用户明确同意脚本/资产与预算前，绝不调用 `flow_generate` 大批量出图，也绝不提前拉起 Colab GPU。
2. **严格不绕过验证与限额**：遇 `AUTH_REQUIRED`、`NEEDS_ATTENTION`、`CAPTCHA_OR_CHALLENGE` 立即暂停并保留上游缓存；遇 `CREDIT_CAP_EXCEEDED`、`CREDIT_RESERVE_REACHED`、`INSUFFICIENT_CREDITS`、`GPU_MODEL_BLOCKED`、`GPU_VRAM_OR_RAM_INSUFFICIENT`、`CU_CAP_EXCEEDED` 如实汇报水位与原因，**绝不调高限额或点击任何购买/升级按钮**。
3. **零自动重试与及时释放**：远程 GPU 任务失败或 OOM 时**绝不自动重试**；运行配置默认开启 `releaseAfterRun: true`，完工后确认 Colab 运行时已释放，防止空烧 CU。
4. **凭据零泄漏**：严禁在对话回复、工作流描述、提示词或日志中打印任何 Cookie 或 Remote GPU Worker Bearer Token。
