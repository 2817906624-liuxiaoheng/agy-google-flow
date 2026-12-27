import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOTEBOOK_PATH = path.resolve(__dirname, "../colab/google_flow_worker.ipynb");

function loadNotebook() {
  assert.ok(fs.existsSync(NOTEBOOK_PATH), `Notebook missing at ${NOTEBOOK_PATH}`);
  const raw = fs.readFileSync(NOTEBOOK_PATH, "utf8");
  const nb = JSON.parse(raw);
  return { raw, nb };
}

function getCellSource(cell) {
  return Array.isArray(cell?.source) ? cell.source.join("") : String(cell?.source || "");
}

test("colab/google_flow_worker.ipynb is valid nbformat 4 JSON and all Python code cells pass ast.parse", () => {
  const { nb } = loadNotebook();

  assert.equal(nb.nbformat, 4);
  assert.ok(Number.isInteger(nb.nbformat_minor) && nb.nbformat_minor >= 0);
  assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 5);

  const markdownCells = nb.cells.filter((c) => c.cell_type === "markdown");
  const codeCells = nb.cells.filter((c) => c.cell_type === "code");
  assert.ok(markdownCells.length >= 1, "Expected at least 1 markdown intro cell");
  assert.ok(codeCells.length >= 4, "Expected at least 4 Python code cells");

  const pySources = codeCells.map((c) => getCellSource(c));
  const checkScript = [
    "import ast, json, sys",
    "cells = json.loads(sys.stdin.read())",
    "for idx, src in enumerate(cells):",
    "    ast.parse(src, filename=f'cell_{idx}')",
    "print(f'AST_OK:{len(cells)}')",
  ].join("\n");

  let stdout = "";
  let lastErr = null;
  for (const pyBin of ["python3", "python"]) {
    try {
      stdout = execFileSync(pyBin, ["-c", checkScript], {
        input: JSON.stringify(pySources),
        encoding: "utf8",
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  assert.match(stdout.trim(), /^AST_OK:\d+$/);
});

test("colab/google_flow_worker.ipynb implements all 7 taskTypes (v1.3.0), profiles (Phase2 includes bgm_gen, Phase4 MiniMax-H3), security & streaming protocol", () => {
  const { nb } = loadNotebook();
  const codeText = nb.cells
    .filter((c) => c.cell_type === "code")
    .map((c) => getCellSource(c))
    .join("\n\n");

  // All 7 taskTypes + version 1.3.0
  for (const taskType of [
    "bgm_gen",
    "video_upscale",
    "motion_transfer",
    "minimax_h3_video",
    "sfx_gen",
    "tts_lipsync",
    "video_matting",
  ]) {
    assert.ok(codeText.includes(taskType), `Missing taskType handler/reference: ${taskType}`);
  }
  assert.ok(codeText.includes('version="1.3.0"'), "FastAPI worker app must declare version 1.3.0");

  // Profiles & Phase2_MotionTransfer includes bgm_gen, Phase4_MiniMaxH3 includes minimax_h3
  for (const profile of [
    "Phase1_BGM_Upscale",
    "Phase2_MotionTransfer",
    "Phase3_Audio_Matting",
    "Phase4_MiniMaxH3",
    "Custom",
  ]) {
    assert.ok(codeText.includes(profile), `Missing Colab profile: ${profile}`);
  }
  const phase2LineMatch = codeText.match(/Phase2_MotionTransfer[\s\S]{0,200}/);
  assert.ok(phase2LineMatch, "Phase2_MotionTransfer mapping block missing");
  assert.ok(
    phase2LineMatch[0].includes("motion_transfer") && phase2LineMatch[0].includes("bgm_gen"),
    "Phase2_MotionTransfer must enable both motion_transfer and bgm_gen"
  );
  assert.ok(
    codeText.includes('"ftfy"'),
    "motion_transfer dependencies must include ftfy for WanPipeline text preprocessing"
  );
  assert.ok(
    codeText.includes('"torchao>=0.15.0"'),
    "motion_transfer dependencies must require torchao>=0.15.0 for diffusers compatibility"
  );
  assert.ok(
    codeText.includes('"sageattention>=2.1.1"'),
    "motion_transfer dependencies must require sageattention>=2.1.1"
  );
  assert.ok(
    codeText.includes("PYTORCH_CUDA_ALLOC_CONF") &&
      codeText.includes("expandable_segments:True") &&
      codeText.includes("HF_XET_HIGH_PERFORMANCE"),
    "Colab notebook must set PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True and HF_XET_HIGH_PERFORMANCE=1"
  );
  assert.ok(
    codeText.includes("MAX_SESSION_MINUTES = 180") && codeText.includes("busy_grace_sec"),
    "Watchdog must default MAX_SESSION_MINUTES to 180 and defer unassign while jobs are busy"
  );
  assert.ok(
    codeText.includes("ENV_DEP_MANIFEST") &&
      codeText.includes("dep_hash") &&
      codeText.includes("COMFYUI_PINNED_REPOS") &&
      codeText.includes("motion_transfer_comfy"),
    "EnvCache key must hash the full dependency manifest including pinned ComfyUI repo SHAs"
  );
  assert.ok(
    codeText.includes("probe_system_ram_gb") && codeText.includes('"systemRamGb"'),
    "Notebook must probe system RAM"
  );
  assert.ok(
    codeText.includes("PIP_TARGET_DIR") &&
      codeText.includes('"--target"') &&
      !codeText.includes('"-m", "venv"'),
    "EnvCache must use pip --target overlay instead of venv (Colab Python 3.13 lacks ensurepip)"
  );
  assert.ok(
    codeText.includes("sys.version_info >= (3, 13)") &&
      codeText.includes("no wheel for Python"),
    "Cell 2 must skip redundant sageattention installs on Python >= 3.13"
  );
  // Architecture A invariants: headless ComfyUI + Kijai WanVideoWrapper + 2-stage ONNX gate + FP8 Scaled + LightX2V
  assert.ok(
    codeText.includes("class ComfyUIBridge") &&
      codeText.includes('env["PYTHONPATH"]') &&
      codeText.includes("bridge.stop()") &&
      codeText.includes("bridge.free_vram") &&
      codeText.includes("/interrupt") &&
      codeText.includes("execution_error") &&
      codeText.includes("execution_interrupted") &&
      codeText.includes('job.get("cancel_event")') &&
      !codeText.includes("cancelRequested") &&
      codeText.includes("import socket") &&
      codeText.includes("_prune_conflicting_target_packages") &&
      codeText.includes('"torchsde"') &&
      codeText.includes('"color-matcher"'),
    "ComfyUIBridge & Cell 2 must propagate PYTHONPATH, use cancel_event with 10s stop fallback, include torchsde, and prune conflicting torch/nvidia overlay packages"
  );
  assert.equal(
    /if _pkg_name in \([^)]*"torchsde"[^)]*\):/.test(codeText),
    false,
    "Cell 2 must not filter out torchsde from ComfyUI requirements"
  );
  assert.ok(
    codeText.includes('"force_size": "Custom"') &&
      codeText.includes('"pix_fmt": "yuv420p"') &&
      codeText.includes('"colormatch": "mkl" if (aligned_frames > 77 and mode != "mix") else "disabled"') &&
      codeText.includes('det_root = LOCAL_CACHE_ROOT / "onnx_detection"'),
    "ComfyUI workflow must set VHS force_size/pix_fmt, multi-window mkl colormatch (disabled in mix mode), and keep 2.5GB ONNX weights on local NVMe"
  );
  assert.ok(
    codeText.includes("Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors") &&
      codeText.includes("lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors") &&
      codeText.includes("umt5-xxl-enc-fp8_e4m3fn.safetensors") &&
      codeText.includes("Wan2_1_VAE_bf16.safetensors") &&
      codeText.includes("clip_vision_h.safetensors") &&
      codeText.includes("symlink_to"),
    "Stage 2 must symlink pre-quantized FP8 Scaled Wan 2.2 Animate + LightX2V LoRA + UMT5/VAE/CLIP weights without double disk usage"
  );
  assert.ok(
    codeText.includes("use_lightx2v") &&
      codeText.includes("elif steps <= 8:") &&
      codeText.includes("elif steps <= 12:") &&
      codeText.includes("eff_face_strength") &&
      codeText.includes("exact_duration_sec") &&
      codeText.includes("WanVideoBlockSwap") &&
      codeText.includes("blocks_to_swap") &&
      codeText.includes("WanVideoAnimateEmbeds") &&
      codeText.includes('mode == "mix"') &&
      codeText.includes("ImageToMask"),
    "Wan 2.2 ComfyUI workflow must support 3-tier LightX2V/CFG split, adaptive face_strength, exact duration trim, WanVideoBlockSwap, and mix mode masks"
  );
  assert.ok(
    codeText.includes("_stage1_onnx_preprocess_and_gate") &&
      codeText.includes("CUDAExecutionProvider") &&
      codeText.includes("[ONNX_CUDA_FALLBACK]") &&
      codeText.includes("[PREPROCESS_QUALITY_GATE]") &&
      codeText.includes("yolov10m.onnx") &&
      codeText.includes("vitpose_h_wholebody_model.onnx") &&
      codeText.includes("minFaceHitRatio") &&
      codeText.includes("allowLowQualityFallback"),
    "Stage 1 must enforce CUDAExecutionProvider on YOLOv10m/ViTPose ONNX and fail fast via PREPROCESS_QUALITY_GATE"
  );
  const stage1CallIdx = codeText.indexOf("stage1 = _stage1_onnx_preprocess_and_gate(");
  const stage2LinkIdx = codeText.indexOf('_link_hf_model_to_comfy("Kijai/WanVideo_comfy_fp8_scaled"');
  assert.ok(
    stage1CallIdx > 0 && stage2LinkIdx > stage1CallIdx,
    "Stage 1 ONNX preprocess quality gate must execute BEFORE downloading/linking 22 GB Wan 2.2 main weights"
  );
  assert.ok(
    codeText.includes("_compute_wan_dimensions") &&
      codeText.includes("_resize_crop_to_fill") &&
      codeText.includes('params.get("prompt")') &&
      codeText.includes("总进度"),
    "motion_transfer must preserve adaptive crop-to-fill aspect ratio, custom prompt passthrough, and overall progress reporting"
  );

  // Constant-time auth & strong random token
  assert.ok(codeText.includes("hmac.compare_digest"), "Must verify Bearer token with hmac.compare_digest");
  assert.ok(codeText.includes("token_urlsafe"), "Must generate random Bearer token via secrets.token_urlsafe");

  // Streaming upload (chunked read, not full await file.read()) & artifact primary/mask + Range + SHA-256
  assert.match(codeText, /\.read\(\s*(?:1024\s*\*\s*1024|1048576|CHUNK_SIZE)/);
  assert.equal(/await\s+\w+\.read\(\s*\)/.test(codeText), false, "Must not buffer entire upload with await file.read()");
  assert.ok(codeText.includes("/v1/health"), "Missing /v1/health endpoint");
  assert.ok(codeText.includes("/v1/jobs"), "Missing /v1/jobs endpoint");
  assert.ok(codeText.includes("/artifact"), "Missing /artifact endpoint");
  assert.ok(codeText.includes("primary") && codeText.includes("mask"), "Artifact endpoint must support ?kind=primary|mask");
  assert.ok(codeText.includes("206") || codeText.includes("Content-Range"), "Artifact endpoint must support HTTP Range 206");
  assert.ok(codeText.includes("X-Artifact-SHA256"), "Artifact endpoint must emit X-Artifact-SHA256 header");
  assert.ok(codeText.includes("idempotencyKey"), "Must support idempotencyKey deduplication");

  // Watchdog idle reset on job finish & 1.5s shutdown grace delay
  assert.ok(codeText.includes("runtime.unassign"), "Watchdog/shutdown must call google.colab.runtime.unassign()");
  assert.match(codeText, /last_activity_ts\s*=\s*time\.time\(\)/);
  assert.ok(codeText.includes("/v1/shutdown"), "Missing /v1/shutdown endpoint");
  assert.match(codeText, /(?:Timer\(\s*1\.5|sleep\(\s*1\.5)/, "/v1/shutdown must delay ~1.5s before runtime.unassign()");

  // Compatibility hardening & Drive cache
  assert.ok(
    codeText.includes("functional_tensor") && codeText.includes("torchvision"),
    "Must include basicsr torchvision.transforms.functional_tensor compatibility shim"
  );
  assert.ok(
    codeText.includes("sm_75") || codeText.includes("T4"),
    "Must detect T4 / sm_75 GPU capability"
  );
  assert.ok(
    codeText.includes("float16") && codeText.includes("sdpa"),
    "Must fall back to float16 + sdpa on T4"
  );
  assert.ok(
    codeText.includes("google_flow_worker_cache") && codeText.includes("HF_HOME") && codeText.includes("TORCH_HOME"),
    "Must configure Drive HF_HOME/TORCH_HOME cache"
  );
  assert.ok(
    codeText.includes("cloudflared") && codeText.includes("trycloudflare.com"),
    "Must launch cloudflared quick tunnel"
  );
  assert.ok(
    codeText.includes("TUNNEL_PROVIDER") &&
      codeText.includes("NGROK_AUTHTOKEN") &&
      codeText.includes("ngrok-v3-stable-linux-amd64"),
    "Must support ngrok v3 as alternate tunnel provider"
  );
});

test("motion_transfer default steps=6 is consistent across schema, presets, runner, and UI", () => {
  const root = path.resolve(__dirname, "..");
  const schemaSrc = fs.readFileSync(path.join(root, "server/workflow-schemas.mjs"), "utf8");
  const presetSrc = fs.readFileSync(path.join(root, "server/workflow-presets.mjs"), "utf8");
  const runnerSrc = fs.readFileSync(path.join(root, "server/workflow-runner.mjs"), "utf8");
  const utilsSrc = fs.readFileSync(path.join(root, "ui/src/lib/workflow-utils.ts"), "utf8");
  const nodeUiSrc = fs.readFileSync(path.join(root, "ui/src/components/workflow/nodes/MotionTransferNode.tsx"), "utf8");

  assert.match(schemaSrc, /MotionTransferConfigSchema[\s\S]{0,800}steps:[\s\S]{0,120}\.default\(6\)/);
  assert.match(presetSrc, /type:\s*"motion_transfer"[\s\S]{0,300}steps:\s*6/);
  assert.match(runnerSrc, /steps:\s*cfg\.steps\s*\?\?\s*6/);
  assert.match(utilsSrc, /case "motion_transfer":[\s\S]{0,200}steps:\s*6/);
  assert.match(nodeUiSrc, /cfg\.steps\s*\?\?\s*6/);
});

test("motion_transfer supports pluggable engines (wan22_animate + steadydancer + minimax_h3) across schema, runner, UI, and Colab notebook", () => {
  const root = path.resolve(__dirname, "..");
  const schemaSrc = fs.readFileSync(path.join(root, "server/workflow-schemas.mjs"), "utf8");
  const runnerSrc = fs.readFileSync(path.join(root, "server/workflow-runner.mjs"), "utf8");
  const nodeUiSrc = fs.readFileSync(path.join(root, "ui/src/components/workflow/nodes/MotionTransferNode.tsx"), "utf8");
  const nb = JSON.parse(fs.readFileSync(NOTEBOOK_PATH, "utf8"));
  const nbSrc = nb.cells
    .filter((c) => c.cell_type === "code")
    .map((c) => (Array.isArray(c.source) ? c.source.join("") : String(c.source || "")))
    .join("\n");

  assert.match(
    schemaSrc,
    /engine:\s*z\.enum\(\["wan22_animate",\s*"steadydancer",\s*"minimax_h3"\]\)\.default\("wan22_animate"\)/
  );
  assert.match(schemaSrc, /poseStrengthSpatial:/);
  assert.match(schemaSrc, /poseStrengthTemporal:/);
  assert.match(runnerSrc, /engine === "steadydancer"/);
  assert.match(runnerSrc, /engine === "minimax_h3"/);
  assert.match(runnerSrc, /poseStrengthSpatial:/);
  assert.match(runnerSrc, /poseStrengthTemporal:/);
  assert.match(nodeUiSrc, /wfMotionEngineSteadyDancer/);
  assert.match(nodeUiSrc, /wfMotionEngineMinimaxH3/);
  assert.match(nodeUiSrc, /poseStrengthSpatial/);
  assert.ok(nbSrc.includes("Wan21_SteadyDancer_fp8_e4m3fn_scaled_KJ.safetensors"));
  assert.ok(nbSrc.includes("WanVideoImageToVideoEncode"));
  assert.ok(nbSrc.includes("WanVideoAddSteadyDancerEmbeds"));
  assert.ok(nbSrc.includes('workflow["4"]["inputs"].pop("retarget_image", None)'));
  assert.ok(nbSrc.includes('sd_embed_inputs["pose_latents_negative"] = ["19", 0]'));
  assert.ok(nbSrc.includes("WanVideoContextOptions"));
  assert.ok(nbSrc.includes('f"motion_transfer_comfy:{engine}"'));
  assert.ok(nbSrc.includes("free_vram(unload_models=True)"));
  assert.ok(nbSrc.includes('engine != "steadydancer" and face_ratio < min_face_ratio'));
  assert.match(nbSrc, /"WanVideoImageToVideoEncode"[\s\S]{0,400}"tiled_vae":\s*True/);
});

test("motion_transfer, video_matting, and video_upscale support anime preset, RIFE scene-cut interpolation, SAM2 YOLO box, pixel maskVideo, auxReferenceImage, One-Euro smoothing, and T4 pose fallback", () => {
  const root = path.resolve(__dirname, "..");
  const schemaSrc = fs.readFileSync(path.join(root, "server/workflow-schemas.mjs"), "utf8");
  const runnerSrc = fs.readFileSync(path.join(root, "server/workflow-runner.mjs"), "utf8");
  const mtUiSrc = fs.readFileSync(path.join(root, "ui/src/components/workflow/nodes/MotionTransferNode.tsx"), "utf8");
  const upUiSrc = fs.readFileSync(path.join(root, "ui/src/components/workflow/nodes/VideoUpscaleNode.tsx"), "utf8");
  const nb = JSON.parse(fs.readFileSync(NOTEBOOK_PATH, "utf8"));
  const nbSrc = nb.cells
    .filter((c) => c.cell_type === "code")
    .map((c) => (Array.isArray(c.source) ? c.source.join("") : String(c.source || "")))
    .join("\n");

  // Schema & UI invariants
  assert.match(schemaSrc, /modelPreset:\s*z\.enum\(\["general",\s*"anime"\]\)\.default\("general"\)/);
  assert.match(schemaSrc, /targetFps:\s*z\.enum\(\["keep",\s*"24",\s*"30",\s*"60"\]\)\.default\("keep"\)/);
  assert.match(schemaSrc, /interpolator:\s*z\.enum\(\["rife",\s*"minterpolate"\]\)\.default\("rife"\)/);
  assert.match(schemaSrc, /stylePreset:\s*z\.enum\(\["general",\s*"anime"\]\)\.default\("general"\)/);
  assert.match(schemaSrc, /id:\s*"auxCharacter"/);
  assert.match(schemaSrc, /id:\s*"mask"/);
  assert.match(runnerSrc, /files\.auxReferenceImage/);
  assert.match(runnerSrc, /files\.maskVideo/);
  assert.match(mtUiSrc, /auxCharacter/);
  assert.match(mtUiSrc, /useRelightLora/);
  assert.match(mtUiSrc, /poseSmooth/);
  assert.match(upUiSrc, /wfUpscaleModelAnime/);
  assert.match(upUiSrc, /wfUpscaleInterpRife/);

  // Colab worker invariants (verified mirrors, O(1) RIFE, box-only SAM2, ONNX+IP-Adapter T4 fallback)
  assert.ok(nbSrc.includes("realesr-animevideov3.pth"));
  assert.ok(nbSrc.includes("RealESRGAN_x4plus_anime_6B.pth"));
  assert.ok(nbSrc.includes("marduk191/rife") && nbSrc.includes("rife49.pth"));
  assert.ok(nbSrc.includes('rife_mod.IFNet(arch_ver="4.7")'));
  assert.ok(nbSrc.includes("def _decide_fps_action("));
  assert.ok(nbSrc.includes("def _is_scene_cut_frame("));
  assert.ok(nbSrc.includes("def _interpolate_video_rife("));
  assert.ok(nbSrc.includes("def _ensure_yolo_det_weight("));
  assert.ok(nbSrc.includes("class _OneEuroScalarFilter"));
  assert.ok(nbSrc.includes("def _smooth_and_interpolate_boxes("));
  assert.ok(nbSrc.includes("def _expand_mask_fast("));
  assert.ok(nbSrc.includes("def _prepare_custom_mask_video("));
  assert.ok(nbSrc.includes('"auxReferenceImage"') && nbSrc.includes('"maskVideo"'));
  assert.ok(nbSrc.includes('workflow["7"]["inputs"]["image_2"] = ["22", 0]'));
  assert.ok(nbSrc.includes("WanAnimate_relight_lora_fp16_resized_from_128_to_dynamic_22.safetensors"));
  assert.ok(nbSrc.includes("SAM2 使用 YOLOv10m 人物框定位 (box-only)"));
  assert.ok(nbSrc.includes("AnimateDiffControlNetPipeline"));
  assert.ok(nbSrc.includes("ip_adapter_image=t4_ref_image"));
  assert.ok(nbSrc.includes("stable-diffusion-v1-5/stable-diffusion-v1-5"));
  assert.ok(nbSrc.includes('retarget_pose = bool(params.get("retargetPose", False))'));
  assert.ok(nbSrc.includes('"retarget_padding": 64 if retarget_pose else 0'));
  assert.ok(nbSrc.includes('blocks_to_swap = 32 if resolution == "720p"'));
  assert.equal(nbSrc.includes("from controlnet_aux import DWposeDetector\n            from diffusers import AnimateDiffControlNetPipeline"), false);
  assert.equal(nbSrc.includes("while len(raw_masks) < 600:"), false);
});

test("colab worker pure Python helpers behave correctly (_decide_fps_action, _OneEuroScalarFilter, _smooth_and_interpolate_boxes)", () => {
  const { nb } = loadNotebook();
  const cell3 = nb.cells.find((c) => c.id === "cell-3-worker-app");
  assert.ok(cell3, "cell-3-worker-app missing");
  const cell3Src = getCellSource(cell3);

  const testPy = `
import ast, json, sys
src = sys.stdin.read()
tree = ast.parse(src)
wanted = {"_decide_fps_action", "_OneEuroScalarFilter", "_smooth_and_interpolate_boxes", "_compute_timestamp_aligned_mask_indices"}
ns = {}
for node in tree.body:
    if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in wanted:
        seg = ast.get_source_segment(src, node)
        exec(compile(seg, node.name, "exec"), ns)

assert wanted.issubset(ns.keys()), f"Missing helpers: {wanted - set(ns.keys())}"

# 0. _compute_timestamp_aligned_mask_indices: long mask (30s@24fps=720f) with 15s@16fps (240f) driving clip MUST align to first 15s (~360f), NOT stretch to 719
align = ns["_compute_timestamp_aligned_mask_indices"]
idxs_long = align(720, 24.0, 240, 16.0)
assert len(idxs_long) == 240
assert idxs_long[0] == 0
assert 355 <= idxs_long[-1] <= 365, f"Mask stretched instead of timestamp-aligned: last={idxs_long[-1]}"
# Short mask clamps safely to last frame
idxs_short = align(100, 24.0, 240, 16.0)
assert idxs_short[-1] == 99

# 1. _decide_fps_action must never invoke minterpolate when downsampling or equal FPS
decide = ns["_decide_fps_action"]
assert decide(24.0, "keep", "rife") == "keep"
assert decide(24.0, "24", "rife") == "keep"
assert decide(30.0, "24", "rife") == "ffmpeg_fps"
assert decide(30.0, "24", "minterpolate") == "ffmpeg_fps"
assert decide(16.0, "24", "rife") == "rife"
assert decide(16.0, "60", "minterpolate") == "minterpolate"

# 2. _smooth_and_interpolate_boxes: short gap linear interpolation + long gap filter reset
smooth = ns["_smooth_and_interpolate_boxes"]
seq = [
    (10.0, 20.0, 50.0, 80.0),
    None,
    None,
    (40.0, 50.0, 80.0, 110.0),
    None, None, None, None, None, None, None,  # 7-frame gap > max_gap=6
    (500.0, 500.0, 600.0, 620.0),
]
res = smooth(seq, fps=16.0, max_gap=6)
assert len(res) == len(seq)
# Short gap (indices 1, 2) must be filled and monotonically between start & end
assert res[1] is not None and res[2] is not None
assert 10.0 < res[1][0] < res[2][0] < 40.0
# Long gap must remain None
assert all(res[i] is None for i in range(4, 11))
# After long gap, filter MUST reset so first frame lands exactly on (500, 500, 600, 620)
assert res[11] == (500.0, 500.0, 600.0, 620.0), f"Filter did not reset after gap: {res[11]}"
print("BEHAVIOR_OK")
`;

  let stdout = "";
  let lastErr = null;
  for (const pyBin of ["python3", "python"]) {
    try {
      stdout = execFileSync(pyBin, ["-c", testPy], {
        input: cell3Src,
        encoding: "utf8",
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  assert.equal(stdout.trim(), "BEHAVIOR_OK");
});

test("GPU-variant notebooks (G4 / A100) stay byte-identical to base L4 cells and include G4/Blackwell guards", () => {
  const baseNb = JSON.parse(fs.readFileSync(NOTEBOOK_PATH, "utf8"));
  assert.equal(baseNb.metadata?.colab?.gpuType, "L4");

  const cell1Src = baseNb.cells.find((c) => c.id === "cell-1-params").source.join("");
  const cell2Src = baseNb.cells.find((c) => c.id === "cell-2-setup").source.join("");
  const cell3Src = baseNb.cells.find((c) => c.id === "cell-3-worker-app").source.join("");
  assert.ok(cell1Src.includes("[Runtime GPU]"), "Cell 1 must probe and print [Runtime GPU]");
  assert.ok(cell2Src.includes("RTX PRO 6000"), "Cell 2 must detect Colab G4 (RTX PRO 6000)");
  assert.ok(cell2Src.includes('"isG4": is_g4'), "Cell 2 GPU_INFO must expose isG4");
  assert.ok(cell2Src.includes("cc_major < 12"), "Cell 2 must guard Blackwell sm_120 from Triton SageAttention");
  assert.ok(cell3Src.includes("def _compute_aligned_frames_up("), "Cell 3 must upward-align 4n+1 frames");
  assert.ok(
    cell3Src.includes('_pad_mp4_tail_frames(Path(stage1["maskMp4"])'),
    "Cell 3 must call _pad_mp4_tail_frames in mix mode when aligned_frames != num_frames"
  );
  assert.ok(
    cell3Src.includes('target_out_frames = max(1, num_frames - 1) if start_ref_applied else num_frames') &&
      cell3Src.includes('"-frames:v", str(int(target_out_frames))'),
    "Cell 3 must frame-accurately trim padded tail frames (and subtract 1 frame when start_ref_image is applied)"
  );
  assert.ok(
    cell3Src.includes('else ["start_ref_image"]') &&
      cell3Src.includes('"startRefImage"') &&
      cell3Src.includes('params.get("targetOutFrames")') &&
      cell3Src.includes('mode != "mix"') &&
      cell3Src.includes('workflow["13"]["inputs"]["start_ref_image"] = ["23", 0]') &&
      cell3Src.includes('"startRefApplied": bool(start_ref_applied)'),
    "Cell 3 must gate start_ref_image workerFeature on >=20GB non-T4 GPUs, respect targetOutFrames, guard mix colormatch, wire node 23 into WanVideoAnimateEmbeds, and report startRefApplied"
  );
  assert.ok(cell3Src.includes('"face_padding": 0'), "Cell 3 PoseAndFaceDetection must keep face_padding=0 for crisp face crops");
  assert.ok(cell3Src.includes('"hand_stick_width": -1'), "Cell 3 DrawViTPose must keep hand_stick_width=-1 (1px at 720p)");
  assert.ok(cell2Src.includes("def patch_wan_animate_hand_threshold("), "Cell 2 must provide dynamic anime hand threshold patch");

  // Behavior test for Cell 2 patch_wan_animate_hand_threshold (idempotency + runtime override)
  const handPatchTestPy = `
import ast, os, sys, tempfile
from pathlib import Path
src = sys.stdin.read()
tree = ast.parse(src)
ns = {"Path": Path}
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name == "patch_wan_animate_hand_threshold":
        mod = ast.Module(body=[node], type_ignores=[])
        exec(compile(mod, "<nb2>", "exec"), ns)
patch_fn = ns["patch_wan_animate_hand_threshold"]
with tempfile.TemporaryDirectory() as td:
    hv = Path(td) / "custom_nodes" / "ComfyUI-WanAnimatePreprocess" / "pose_utils" / "human_visualization.py"
    hv.parent.mkdir(parents=True, exist_ok=True)
    hv.write_text(
        "def draw_handpose_new(canvas, keypoints, stickwidth_type='v2', hand_score_th=0.6, hand_stick_width=4):\\n"
        "    eps = 0.01\\n"
        "    return hand_score_th\\n",
        encoding="utf-8",
    )
    assert patch_fn(Path(td)) is True
    assert patch_fn(Path(td)) is True  # idempotent
    patched_src = hv.read_text(encoding="utf-8")
    th_file = Path(td) / "th.txt"
    th_file.write_text("0.35", encoding="utf-8")
    os.environ["GF_HAND_SCORE_TH_FILE"] = str(th_file)
    mod_ns = {}
    exec(compile(patched_src, str(hv), "exec"), mod_ns)
    assert abs(mod_ns["draw_handpose_new"](None, None, hand_score_th=0.5) - 0.35) < 1e-6
print("HAND_PATCH_OK")
`;
  let handPatchOut = "";
  for (const pyBin of ["python3", "python"]) {
    try {
      handPatchOut = execFileSync(pyBin, ["-c", handPatchTestPy], { input: cell2Src, encoding: "utf8" });
      break;
    } catch {}
  }
  assert.ok(handPatchOut.trim().endsWith("HAND_PATCH_OK"), `Unexpected output: ${handPatchOut}`);

  // Behavior test for _compute_aligned_frames_up
  const alignTestPy = `
import ast, sys
src = sys.stdin.read()
tree = ast.parse(src)
ns = {}
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name == "_compute_aligned_frames_up":
        mod = ast.Module(body=[node], type_ignores=[])
        exec(compile(mod, "<nb>", "exec"), ns)
fn = ns["_compute_aligned_frames_up"]
assert fn(1) == 5
assert fn(5) == 5
assert fn(6) == 9
assert fn(160) == 161
assert fn(161) == 161
assert fn(162) == 165
assert fn(180) == 181
assert fn(240) == 241
assert fn(241) == 241
assert fn(250) == 241
print("ALIGN_UP_OK")
`;
  let alignOut = "";
  for (const pyBin of ["python3", "python"]) {
    try {
      alignOut = execFileSync(pyBin, ["-c", alignTestPy], { input: cell3Src, encoding: "utf8" });
      break;
    } catch {}
  }
  assert.equal(alignOut.trim(), "ALIGN_UP_OK");

  const colabDir = path.dirname(NOTEBOOK_PATH);
  for (const { file, gpuType } of [
    { file: "google_flow_worker_g4.ipynb", gpuType: "G4" },
    { file: "google_flow_worker_a100.ipynb", gpuType: "A100" },
    { file: "google_flow_worker_t4.ipynb", gpuType: "T4" },
  ]) {
    const variantPath = path.join(colabDir, file);
    assert.ok(fs.existsSync(variantPath), `Missing GPU variant notebook: ${file}`);
    const variantNb = JSON.parse(fs.readFileSync(variantPath, "utf8"));
    assert.equal(variantNb.metadata?.colab?.gpuType, gpuType);
    assert.deepEqual(variantNb.cells, baseNb.cells, `${file} cells drifted from google_flow_worker.ipynb`);
  }
});

test("MiniMax-H3 dual-directory isolation, single-process VRAM mutex, NORMAL_VRAM launch flags, and AST-extracted Python pure helper behavior", () => {
  const { nb } = loadNotebook();
  const cell2 = nb.cells.find((c) => c.id === "cell-2-setup");
  const cell3 = nb.cells.find((c) => c.id === "cell-3-worker-app");
  assert.ok(cell2, "cell-2-setup missing");
  assert.ok(cell3, "cell-3-worker-app missing");
  const cell2Src = getCellSource(cell2);
  const cell3Src = getCellSource(cell3);

  // Structural invariants: dual-directory isolation, single-process VRAM mutex, NORMAL_VRAM (no --lowvram/--novram/--disable-smart-memory)
  assert.ok(
    cell2Src.includes('"908b255d84823bcd8449ce149bdd1ef3706a6490"') &&
      cell2Src.includes('COMFYUI_H3_COMMIT = "3640a9f"') &&
      cell2Src.includes('COMFYUI_H3_DIR = LOCAL_CACHE_ROOT / "ComfyUI_H3"'),
    "Cell 2 must isolate ComfyUI_H3@3640a9f from Wan ComfyUI@908b255d"
  );
  assert.ok(
    cell3Src.includes("_ACTIVE_COMFY_FLAVOR") &&
      cell3Src.includes("def get_comfy_bridge(") &&
      cell3Src.includes("other.stop()"),
    "Cell 3 must enforce single-process VRAM mutual exclusion via _ACTIVE_COMFY_FLAVOR and get_comfy_bridge"
  );
  const popenBlock = cell3Src.match(/self\.proc\s*=\s*subprocess\.Popen\([\s\S]{0,400}\)/);
  assert.ok(popenBlock, "ComfyUIBridge.start subprocess.Popen call not found");
  for (const forbiddenFlag of ["--lowvram", "--novram", "--disable-smart-memory"]) {
    assert.equal(
      popenBlock[0].includes(forbiddenFlag),
      false,
      `ComfyUIBridge.start must NOT pass ${forbiddenFlag} to ComfyUI / ComfyUI_H3`
    );
  }
  // Cross-module multipart upload alignment: /v1/jobs and _handle_motion_transfer_minimax_h3 must accept 'character'
  assert.ok(
    cell3Src.includes('if "character" not in saved_files and "referenceImage" not in saved_files:') &&
      cell3Src.includes('primary_keys=("character", "referenceImage", "auxCharacter", "auxReferenceImage")'),
    "Colab worker must accept character + auxCharacter multipart keys from workflow-runner for MiniMax-H3"
  );
  // P1-2: submit_job_endpoint synchronously validates MiniMax-H3 hardware and returns 400 GPU_VRAM_OR_RAM_INSUFFICIENT
  assert.ok(
    cell3Src.includes('if required_capability == "minimax_h3":') &&
      cell3Src.includes('status_code=400,') &&
      cell3Src.includes('content={"errorCode": err_code, "error": str(exc)}'),
    "submit_job_endpoint must synchronously check MiniMax-H3 hardware and return HTTP 400 GPU_VRAM_OR_RAM_INSUFFICIENT"
  );
  // P1-1: _handle_motion_transfer_minimax_h3 passes target_frames=num_frames_24, pad_to_frames=aligned_frames and trims tail
  assert.ok(
    cell3Src.includes("target_frames=num_frames_24,") &&
      cell3Src.includes("pad_to_frames=aligned_frames,") &&
      cell3Src.includes('"-frames:v", str(int(num_frames_24))'),
    "_handle_motion_transfer_minimax_h3 must preserve 1:1 speed with tail padding and trim back to num_frames_24"
  );
  // P2-5: Colab default controlNetStrength aligned to 0.8 (same as Schema/Runner/UI)
  assert.equal(
    cell3Src.includes("controlnet_strength: float = 0.85") ||
      cell3Src.includes('params.get("controlNetStrength") is not None else 0.85'),
    false,
    "Colab default controlNetStrength must be 0.8, not 0.85"
  );
  // P2-6: _generate_openpose_control_video must re-raise JobCancelledError before except Exception
  assert.match(
    cell3Src,
    /except JobCancelledError:\s*\n\s*raise\s*\n\s*except Exception as exc:/,
    "_generate_openpose_control_video must re-raise JobCancelledError before catching Exception"
  );

  // AST-extracted real Python subprocess behavior tests for Cell 2 (filter_h3_requirements_lines + check_minimax_h3_hardware)
  const cell2PyTest = `
import ast, sys
src = sys.stdin.read()
tree = ast.parse(src)
wanted = {"filter_h3_requirements_lines", "check_minimax_h3_hardware"}
ns = {}
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name in wanted:
        mod = ast.Module(body=[node], type_ignores=[])
        exec(compile(mod, "<cell2>", "exec"), ns)

assert wanted.issubset(ns.keys()), f"Missing helpers in cell2: {wanted - set(ns.keys())}"

filt = ns["filter_h3_requirements_lines"]
raw_lines = [
    "# comment line",
    "",
    "--extra-index-url https://download.pytorch.org/whl/cu130",
    "torch",
    "torch>=2.5.0",
    "torch==2.6.0+cu124",
    "torchvision>=0.20.0",
    "torchaudio",
    "torchsde",
    "torchao>=0.15.0",
    "comfy-aimdo>=0.1.0",
    "av>=17.1.0",
    "einops>=0.8.0",
    "torchsde",  # duplicate
]
res = filt(raw_lines)
assert res == ["torchsde", "torchao>=0.15.0", "comfy-aimdo>=0.1.0", "av>=17.1.0", "einops>=0.8.0"], f"Unexpected filtered reqs: {res}"

# check_minimax_h3_hardware in cell 2
chk = ns["check_minimax_h3_hardware"]
for bad_gpu in [
    {"gpuName": "Tesla T4", "isT4": True, "vramTotalGb": 15.0, "systemRamGb": 12.7},
    {"gpuName": "LowVRAM", "isT4": False, "vramTotalGb": 19.5, "systemRamGb": 64.0},
    {"gpuName": "LowRAM", "isT4": False, "vramTotalGb": 24.0, "systemRamGb": 23.5},
]:
    raised = False
    try:
        chk(bad_gpu)
    except RuntimeError as e:
        raised = True
        assert getattr(e, "error_code", None) == "GPU_VRAM_OR_RAM_INSUFFICIENT", f"Missing error_code: {e}"
        assert "GPU_VRAM_OR_RAM_INSUFFICIENT" in str(e)
    assert raised, f"Expected GPU_VRAM_OR_RAM_INSUFFICIENT for {bad_gpu}"

for good_gpu in [
    {"gpuName": "NVIDIA L4", "isT4": False, "isL4": True, "vramTotalGb": 24.0, "systemRamGb": 53.0},
    {"gpuName": "NVIDIA A100-SXM4-40GB", "isT4": False, "isA100": True, "vramTotalGb": 40.0, "systemRamGb": 83.0},
    {"gpuName": "NVIDIA RTX PRO 6000", "isT4": False, "isG4": True, "vramTotalGb": 96.0, "systemRamGb": 180.0},
]:
    chk(good_gpu)

print("CELL2_H3_OK")
`;

  // AST-extracted real Python subprocess behavior tests for Cell 3 (all MiniMax-H3 pure functions)
  const cell3PyTest = `
import ast, re, sys, tempfile
from pathlib import Path
from typing import Any

src = sys.stdin.read()
tree = ast.parse(src)
wanted = {
    "check_minimax_h3_hardware",
    "select_minimax_h3_weights",
    "align_minimax_h3_frames",
    "resolve_minimax_h3_resolution",
    "build_minimax_h3_motion_prompt",
    "build_minimax_h3_ref2va_workflow",
    "build_minimax_h3_fl2va_workflow",
    "_collect_numbered_file_paths",
    "_prepare_h3_video_24fps",
    "_resolve_h3_audio_mime_type",
    "_infer_h3_video_portrait",
    "_compute_h3_ref_video_frames",
}
ns = {"Any": Any, "Path": Path, "re": re, "shutil": __import__("shutil"), "subprocess": __import__("subprocess")}
for node in tree.body:
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == "_H3_AUDIO_MIME_BY_EXT":
        mod = ast.Module(body=[node], type_ignores=[])
        exec(compile(mod, "<cell3>", "exec"), ns)
    elif isinstance(node, ast.FunctionDef) and node.name in wanted:
        mod = ast.Module(body=[node], type_ignores=[])
        exec(compile(mod, "<cell3>", "exec"), ns)

assert wanted.issubset(ns.keys()), f"Missing helpers in cell3: {wanted - set(ns.keys())}"

# 1. check_minimax_h3_hardware (Cell 3)
chk = ns["check_minimax_h3_hardware"]
for bad in [
    {"gpuName": "Tesla T4", "isT4": True, "vramTotalGb": 16.0, "systemRamGb": 12.7},
    {"gpuName": "SmallGPU", "isT4": False, "vramTotalGb": 16.0, "systemRamGb": 40.0},
    {"gpuName": "SmallRAM", "isT4": False, "vramTotalGb": 24.0, "systemRamGb": 16.0},
]:
    ok = False
    try:
        chk(bad)
    except RuntimeError as e:
        ok = getattr(e, "error_code", None) == "GPU_VRAM_OR_RAM_INSUFFICIENT"
    assert ok, f"Cell3 check_minimax_h3_hardware failed for {bad}"

for good in [
    {"gpuName": "NVIDIA L4", "isT4": False, "isL4": True, "vramTotalGb": 24.0, "systemRamGb": 53.0},
    {"gpuName": "NVIDIA A100-SXM4-40GB", "isT4": False, "isA100": True, "vramTotalGb": 40.0, "systemRamGb": 83.0},
    {"gpuName": "NVIDIA RTX PRO 6000", "isT4": False, "isG4": True, "vramTotalGb": 96.0, "systemRamGb": 180.0},
]:
    chk(good)

# 2. select_minimax_h3_weights full matrix: G4 / A100 / L4 x cu130 / cu124 x ref2va / fl2va x low_vram_w6a8
sel = ns["select_minimax_h3_weights"]
g4 = {"isG4": True, "vramTotalGb": 96.0}
a100 = {"isA100": True, "vramTotalGb": 40.0}
l4 = {"isL4": True, "vramTotalGb": 24.0}

matrix_cases = [
    # (gpu, family, cuda, low_vram_w6a8, expected_quant, expected_dit, expected_cn)
    (g4,   "ref2va", "cu130", False, "int8_convrot", "minimax_h3_ref2va_pruned_int8_convrot.safetensors", "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (g4,   "ref2va", "cu124", False, "bf16",         "minimax_h3_ref2va_pruned_bf16.safetensors",         "minimax_h3_fun_controlnet_union_2.0_bf16.safetensors"),
    (g4,   "fl2va",  "cu130", False, "int8_convrot", "minimax_h3_fl2va_pruned_int8_convrot.safetensors",  "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (g4,   "fl2va",  "cu124", False, "bf16",         "minimax_h3_fl2va_pruned_bf16.safetensors",          "minimax_h3_fun_controlnet_union_2.0_bf16.safetensors"),
    (a100, "ref2va", "cu130", False, "int8_convrot", "minimax_h3_ref2va_pruned_int8_convrot.safetensors", "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (a100, "ref2va", "cu130", True,  "int8_convrot", "minimax_h3_ref2va_pruned_int8_convrot.safetensors", "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (a100, "ref2va", "cu124", False, "fp8_scaled",   "minimax_h3_ref2va_pruned_fp8_scaled.safetensors",   "minimax_h3_fun_controlnet_union_2.0_bf16.safetensors"),
    (a100, "fl2va",  "cu124", False, "fp8_scaled",   "minimax_h3_fl2va_pruned_fp8_scaled.safetensors",    "minimax_h3_fun_controlnet_union_2.0_bf16.safetensors"),
    (l4,   "ref2va", "cu130", False, "int8_convrot", "minimax_h3_ref2va_pruned_int8_convrot.safetensors", "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (l4,   "ref2va", "cu130", True,  "w6a8",         "minimax_h3_ref2va_pruned_w6a8.safetensors",         "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (l4,   "fl2va",  "cu130", True,  "w6a8",         "minimax_h3_fl2va_pruned_w6a8.safetensors",          "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"),
    (l4,   "ref2va", "cu124", False, "fp8_scaled",   "minimax_h3_ref2va_pruned_fp8_scaled.safetensors",   "minimax_h3_fun_controlnet_union_2.0_bf16.safetensors"),
    (l4,   "fl2va",  "cu124", True,  "fp8_scaled",   "minimax_h3_fl2va_pruned_fp8_scaled.safetensors",    "minimax_h3_fun_controlnet_union_2.0_bf16.safetensors"),
]
for gpu, fam, cuda, w6a8, exp_q, exp_dit, exp_cn in matrix_cases:
    w = sel(gpu, fam, cuda_version=cuda, low_vram_w6a8=w6a8)
    assert w["ditQuant"] == exp_q, f"{gpu}/{fam}/{cuda}/w6a8={w6a8}: got {w['ditQuant']} != {exp_q}"
    assert w["dit"]["filename"] == exp_dit, f"dit filename mismatch: {w['dit']['filename']} != {exp_dit}"
    assert w["dit"]["repo"] == "Comfy-Org/MiniMax-H3"
    assert w["controlNet"]["filename"] == exp_cn
    assert w["controlNet"]["repo"] == "Comfy-Org/MiniMax-H3"
    assert w["textEncoder"]["repo"] == "Comfy-Org/MiniMax-H3"
    assert w["textEncoder"]["filename"] == "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"
    assert w["loras"]["characterSwap"]["repo"] == "akatz-ai/MiniMax-H3-Character-Swap-LoRA"
    assert w["loras"]["characterSwap"]["filename"] == "h3_character_swap_v1.5.safetensors"
    assert w["loras"]["ref2vaTurbo4Step"]["filename"] == "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"
    assert w["loras"]["fl2vaTurbo4Step"]["filename"] == "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
    assert w["loras"]["fl2vaTurbo8Step"]["filename"] == "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors"

# 3. align_minimax_h3_frames (5 + 17*k)
align_f = ns["align_minimax_h3_frames"]
for inp, exp in [(1, 5), (5, 5), (120, 124), (124, 124), (192, 192), (240, 243), (360, 362), (500, 362)]:
    got = align_f(inp)
    assert got == exp, f"align_minimax_h3_frames({inp}) = {got}, expected {exp}"
    assert (got - 5) % 17 == 0

# 4. resolve_minimax_h3_resolution (all multiples of 32)
res_fn = ns["resolve_minimax_h3_resolution"]
for preset, exp in [("480p", (864, 480)), ("576p", (1024, 576)), ("768p", (1344, 768))]:
    w, h = res_fn(preset, portrait=False)
    assert (w, h) == exp, f"{preset} -> {(w, h)} != {exp}"
    assert w % 32 == 0 and h % 32 == 0
    pw, ph = res_fn(preset, portrait=True)
    assert (pw, ph) == (exp[1], exp[0])
    assert pw % 32 == 0 and ph % 32 == 0

# 5. build_minimax_h3_motion_prompt
prompt_fn = ns["build_minimax_h3_motion_prompt"]
mp = prompt_fn("cyberpunk neon lighting", ref_count=3)
assert "<Video 1>" in mp
assert "<Picture 1>" in mp and "<Picture 2>" in mp and "<Picture 3>" in mp
assert "<Picture 4>" not in mp
assert "禁止额外自由发挥" in mp
assert "cyberpunk neon lighting" in mp

# 6. _collect_numbered_file_paths handles character + auxCharacter + auxCharacter_1..7
collect_fn = ns["_collect_numbered_file_paths"]
with tempfile.TemporaryDirectory() as td:
    td_p = Path(td)
    fmap = {}
    for k in ["character", "auxCharacter", "auxCharacter_1", "auxCharacter_2"]:
        fp = td_p / f"{k}.png"
        fp.write_bytes(b"png")
        fmap[k] = fp
    collected = collect_fn(
        fmap,
        primary_keys=("character", "referenceImage", "auxCharacter", "auxReferenceImage"),
        prefix_patterns=("auxCharacter", "auxReferenceImage", "refImage"),
        limit=9,
    )
    assert [p.name for p in collected] == ["character.png", "auxCharacter.png", "auxCharacter_1.png", "auxCharacter_2.png"]

# 7. build_minimax_h3_ref2va_workflow wiring assertions
build_r2v = ns["build_minimax_h3_ref2va_workflow"]

# 7a. Standard 124f + CharacterSwap + Turbo + multi-view refs + ControlNet + latent_upscale=True
wf_full = build_r2v(
    prompt="test dance <Video 1>",
    dit_filename="minimax_h3_ref2va_pruned_int8_convrot.safetensors",
    width=864,
    height=480,
    length=124,
    steps=4,
    seed=123,
    ref_image_filenames=["c0.png", "c1.png", "c2.png"],
    ref_video_filename="drv.mp4",
    ref_audio_filename="voice.wav",
    character_swap_lora="h3_character_swap_v1.5.safetensors",
    turbo_lora="minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
    use_controlnet=True,
    controlnet_filename="minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors",
    control_video_filename="drv.mp4",
    controlnet_strength=0.85,
    latent_upscale=True,
    save_audio=True,
)
assert wf_full["2"]["class_type"] == "CLIPLoader"
assert wf_full["2"]["inputs"]["type"] == "minimax"
# LoRA order: Character Swap (5) takes UNET (1), Turbo (6) takes Character Swap (5)
assert wf_full["5"]["class_type"] == "LoraLoaderModelOnly"
assert wf_full["5"]["inputs"]["lora_name"] == "h3_character_swap_v1.5.safetensors"
assert wf_full["5"]["inputs"]["model"] == ["1", 0]
assert wf_full["6"]["class_type"] == "LoraLoaderModelOnly"
assert wf_full["6"]["inputs"]["lora_name"] == "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"
assert wf_full["6"]["inputs"]["model"] == ["5", 0]
# ControlNet: ModelPatchLoader uses 'name' key, MiniMaxH3FunControlNetApply feeds BOTH BasicGuider.model AND BasicScheduler.model
assert wf_full["7"]["class_type"] == "ModelPatchLoader"
assert wf_full["7"]["inputs"] == {"name": "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors"}
assert wf_full["10"]["class_type"] == "MiniMaxH3FunControlNetApply"
assert wf_full["10"]["inputs"]["model"] == ["6", 0]
assert wf_full["10"]["inputs"]["model_patch"] == ["7", 0]
assert wf_full["30"]["class_type"] == "BasicGuider"
assert wf_full["30"]["inputs"]["model"] == ["10", 0]
assert wf_full["31"]["class_type"] == "KSamplerSelect"
assert wf_full["31"]["inputs"]["sampler_name"] == "res_multistep"
assert wf_full["32"]["class_type"] == "BasicScheduler"
assert wf_full["32"]["inputs"]["scheduler"] == "simple"
assert wf_full["32"]["inputs"]["model"] == ["10", 0]
# length <= 124 -> NO MiniMaxH3ContextWindows
assert "24" not in wf_full
assert not any(n.get("class_type") == "MiniMaxH3ContextWindows" for n in wf_full.values())
# MiniMaxH3ReferenceToVideo ref_image_size == 'match' & ref_images.ref_image_0..2
r2v_node = wf_full["25"]
assert r2v_node["class_type"] == "MiniMaxH3ReferenceToVideo"
assert r2v_node["inputs"]["ref_image_size"] == "match"
assert r2v_node["inputs"]["ref_images.ref_image_0"] == ["11", 0]
assert r2v_node["inputs"]["ref_images.ref_image_1"] == ["12", 0]
assert r2v_node["inputs"]["ref_images.ref_image_2"] == ["13", 0]
assert r2v_node["inputs"]["ref_videos.ref_video_0"] == ["21", 0]
assert r2v_node["inputs"]["ref_audios.ref_audio_0"] == ["22", 0]
# latent_upscale=True -> LatentUpscaleModelLoader(35) + MiniMaxH3LatentUpscaleWithModel(36) + SplitSigmas(37) + Pass2 SamplerCustomAdvanced(39)
# P0-1: When use_controlnet=True + latent_upscale=True, Pass 2 MUST use a dedicated BasicGuider(45) bound to uncontrolled_model_ref (NOT MiniMaxH3FunControlNetApply!)
# VAEDecode(40) MUST wire Pass 2 ["39", 0], while VAEDecodeAudio(41) MUST wire Pass 1 ["34", 0]!
assert wf_full["35"]["class_type"] == "LatentUpscaleModelLoader"
assert wf_full["36"]["class_type"] == "MiniMaxH3LatentUpscaleWithModel"
assert wf_full["36"]["inputs"]["samples"] == ["34", 0]
assert wf_full["37"]["class_type"] == "SplitSigmas"
assert wf_full["34"]["inputs"]["guider"] == ["30", 0]
assert wf_full["39"]["class_type"] == "SamplerCustomAdvanced"
assert wf_full["39"]["inputs"]["latent_image"] == ["36", 0]
assert wf_full["39"]["inputs"]["sigmas"] == ["37", 1]
pass2_guider_id = wf_full["39"]["inputs"]["guider"][0]
assert pass2_guider_id != "30", "Pass 2 must NOT reuse ControlNet-bound Pass 1 BasicGuider"
assert wf_full[pass2_guider_id]["class_type"] == "BasicGuider"
pass2_model_id = wf_full[pass2_guider_id]["inputs"]["model"][0]
assert wf_full[pass2_model_id]["class_type"] != "MiniMaxH3FunControlNetApply", "Pass 2 Guider must NOT point to MiniMaxH3FunControlNetApply"
assert pass2_model_id == "6", f"Expected Pass 2 Guider to bind LoRA model ['6', 0], got {pass2_model_id}"
assert wf_full["40"]["class_type"] == "VAEDecode"
assert wf_full["40"]["inputs"]["samples"] == ["39", 0]
assert wf_full["41"]["class_type"] == "VAEDecodeAudio"
assert wf_full["41"]["inputs"]["samples"] == ["34", 0]
assert wf_full["44"]["class_type"] == "SaveAudio"

# 7a-2. P0-1 with length > 124 + use_controlnet=True + latent_upscale=True -> Pass 2 Guider binds MiniMaxH3ContextWindows (24), NOT ControlNet (10)
wf_long_cn_up = build_r2v(
    prompt="long dance with cn and upscale",
    dit_filename="minimax_h3_ref2va_pruned_int8_convrot.safetensors",
    length=243,
    steps=4,
    character_swap_lora="h3_character_swap_v1.5.safetensors",
    turbo_lora="minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
    use_controlnet=True,
    controlnet_filename="minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors",
    control_video_filename="drv.mp4",
    latent_upscale=True,
)
assert wf_long_cn_up["24"]["class_type"] == "MiniMaxH3ContextWindows"
assert wf_long_cn_up["24"]["inputs"]["model"] == ["6", 0]
assert wf_long_cn_up["10"]["inputs"]["model"] == ["24", 0]
assert wf_long_cn_up["30"]["inputs"]["model"] == ["10", 0]
p2_gid_long = wf_long_cn_up["39"]["inputs"]["guider"][0]
assert p2_gid_long != "30"
assert wf_long_cn_up[p2_gid_long]["class_type"] == "BasicGuider"
assert wf_long_cn_up[p2_gid_long]["inputs"]["model"] == ["24", 0]
assert wf_long_cn_up["10"]["inputs"]["strength"] == 0.8

# 7a-3. use_controlnet=False + latent_upscale=True -> Pass 2 reuses Pass 1 BasicGuider ["30", 0]
wf_nocn_up = build_r2v(
    prompt="no cn upscale",
    dit_filename="minimax_h3_ref2va_pruned_int8_convrot.safetensors",
    length=124,
    steps=4,
    use_controlnet=False,
    latent_upscale=True,
)
assert wf_nocn_up["39"]["inputs"]["guider"] == ["30", 0]
assert "45" not in wf_nocn_up

# 7b. length > 124 (e.g. 243) -> MUST mount MiniMaxH3ContextWindows; latent_upscale=False -> VAEDecode wires Pass 1 ["34", 0]
wf_long = build_r2v(
    prompt="long clip",
    dit_filename="minimax_h3_ref2va_pruned_fp8_scaled.safetensors",
    length=243,
    steps=4,
    latent_upscale=False,
)
assert wf_long["24"]["class_type"] == "MiniMaxH3ContextWindows"
assert wf_long["24"]["inputs"]["context_length"] == 124
assert wf_long["30"]["inputs"]["model"] == ["24", 0]
assert wf_long["32"]["inputs"]["model"] == ["24", 0]
assert "35" not in wf_long and "39" not in wf_long
assert wf_long["40"]["inputs"]["samples"] == ["34", 0]
assert wf_long["41"]["inputs"]["samples"] == ["34", 0]

# 8. build_minimax_h3_fl2va_workflow: MiniMaxH3ImageToVideo, first_frame / last_frame, 4-step / 8-step / native 20-step LoRA switching
build_fl2v = ns["build_minimax_h3_fl2va_workflow"]
wf_fl4 = build_fl2v(
    prompt="dawn to night",
    dit_filename="minimax_h3_fl2va_pruned_int8_convrot.safetensors",
    first_frame_filename="first.png",
    last_frame_filename="last.png",
    steps=4,
    turbo_lora="minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors",
)
assert wf_fl4["25"]["class_type"] == "MiniMaxH3ImageToVideo"
assert wf_fl4["25"]["inputs"]["first_frame"] == ["11", 0]
assert wf_fl4["25"]["inputs"]["last_frame"] == ["12", 0]
assert wf_fl4["6"]["class_type"] == "LoraLoaderModelOnly"
assert wf_fl4["6"]["inputs"]["lora_name"] == "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
assert wf_fl4["32"]["inputs"]["steps"] == 4

wf_fl8 = build_fl2v(
    prompt="smooth camera",
    dit_filename="minimax_h3_fl2va_pruned_int8_convrot.safetensors",
    first_frame_filename="first.png",
    steps=8,
    turbo_lora="minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors",
    latent_upscale=True,
)
assert wf_fl8["25"]["class_type"] == "MiniMaxH3ImageToVideo"
assert "first_frame" in wf_fl8["25"]["inputs"] and "last_frame" not in wf_fl8["25"]["inputs"]
assert wf_fl8["6"]["inputs"]["lora_name"] == "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors"
assert wf_fl8["32"]["inputs"]["steps"] == 8
assert wf_fl8["40"]["inputs"]["samples"] == ["39", 0]
assert wf_fl8["41"]["inputs"]["samples"] == ["34", 0]

wf_fl20 = build_fl2v(
    prompt="native 20 step",
    dit_filename="minimax_h3_fl2va_pruned_bf16.safetensors",
    first_frame_filename="first.png",
    steps=20,
    turbo_lora=None,
)
assert "6" not in wf_fl20
assert wf_fl20["30"]["inputs"]["model"] == ["1", 0]
assert wf_fl20["32"]["inputs"]["steps"] == 20

# 9. P2-6: _resolve_h3_audio_mime_type standard mapping
mime_fn = ns["_resolve_h3_audio_mime_type"]
assert mime_fn(Path("a.flac")) == "audio/flac"
assert mime_fn(Path("a.wav")) == "audio/wav"
assert mime_fn(Path("a.mp3")) == "audio/mpeg"
assert mime_fn(Path("a.ogg")) == "audio/ogg"
assert mime_fn(Path("a.unknown")) == "audio/wav"

# 10. P1-1 & P2-3: _prepare_h3_video_24fps tail-padding (96 real frames + 11 static tail frames -> 107),
#     _infer_h3_video_portrait, and _compute_h3_ref_video_frames (using lightweight cv2/PIL/numpy stubs)
import types
written_frames = []

class _FakeArr:
    def __init__(self, frame_id, shape=(480, 864, 3)):
        self.frame_id = frame_id
        self.shape = shape
    def __getitem__(self, sl):
        return _FakeArr(self.frame_id, self.shape)

class _FakeLinspace:
    def __init__(self, vals):
        self._vals = vals
    def round(self):
        return _FakeLinspace([round(v) for v in self._vals])
    def astype(self, _t):
        return [int(v) for v in self._vals]

fake_np = types.ModuleType("numpy")
def _fake_linspace(a, b, n):
    if n <= 1:
        return _FakeLinspace([float(a)])
    step = float(b - a) / float(n - 1)
    return _FakeLinspace([a + i * step for i in range(n)])
fake_np.linspace = _fake_linspace
fake_np.ndarray = _FakeArr

class _FakeCap:
    def __init__(self, path_str):
        self._path = str(path_str)
        self._idx = 0
        self._total = 96 if "4s" in self._path else 90
        self._fps = 24.0 if "4s" in self._path else 30.0
        self._w, self._h = (720, 1280) if "portrait" in self._path else (1280, 720)
    def get(self, prop):
        if prop == 5: return self._fps
        if prop == 7: return self._total
        if prop == 3: return self._w
        if prop == 4: return self._h
        return 0
    def read(self):
        if self._idx >= self._total:
            return False, None
        fr = _FakeArr(self._idx, (self._h, self._w, 3))
        self._idx += 1
        return True, fr
    def release(self):
        pass

class _FakeWriter:
    def __init__(self, out_p, *_args):
        self._out = Path(out_p)
    def write(self, frame):
        written_frames.append(frame.frame_id)
    def release(self):
        self._out.write_bytes(b"mp4-stub")

fake_cv2 = types.ModuleType("cv2")
fake_cv2.CAP_PROP_FPS = 5
fake_cv2.CAP_PROP_FRAME_COUNT = 7
fake_cv2.CAP_PROP_FRAME_WIDTH = 3
fake_cv2.CAP_PROP_FRAME_HEIGHT = 4
fake_cv2.INTER_AREA = 1
fake_cv2.INTER_CUBIC = 2
fake_cv2.COLOR_BGR2RGB = 4
fake_cv2.VideoCapture = _FakeCap
fake_cv2.VideoWriter = _FakeWriter
fake_cv2.VideoWriter_fourcc = lambda *a: 0
fake_cv2.resize = lambda bgr, size, interpolation=None: _FakeArr(bgr.frame_id, (size[1], size[0], 3))
fake_cv2.cvtColor = lambda bgr, code: bgr

class _FakePILImg:
    def __init__(self, frame_id=0, size=(864, 480)):
        self.frame_id = frame_id
        self.size = size
    def copy(self):
        return _FakePILImg(self.frame_id, self.size)
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False

fake_pil = types.ModuleType("PIL")
fake_pil_image = types.ModuleType("PIL.Image")
fake_pil_image.fromarray = lambda arr: _FakePILImg(arr.frame_id)
fake_pil_image.open = lambda p: _FakePILImg(0, (720, 1280) if "portrait" in str(p) else (1280, 720))
fake_pil.Image = fake_pil_image

saved_mods = {k: sys.modules.get(k) for k in ("cv2", "numpy", "PIL", "PIL.Image")}
sys.modules["cv2"] = fake_cv2
sys.modules["numpy"] = fake_np
sys.modules["PIL"] = fake_pil
sys.modules["PIL.Image"] = fake_pil_image
orig_which = ns["shutil"].which
ns["shutil"].which = lambda _cmd: None
try:
    with tempfile.TemporaryDirectory() as td:
        td_p = Path(td)
        src_4s = td_p / "dance_4s.mp4"
        src_4s.write_bytes(b"stub")
        dst_mp4 = td_p / "out24.mp4"
        _, pil_frames = ns["_prepare_h3_video_24fps"](
            src_4s, dst_mp4, width=864, height=480, target_frames=96, target_fps=24.0, pad_to_frames=107
        )
        assert len(pil_frames) == 107, f"Expected 107 padded frames, got {len(pil_frames)}"
        assert len(written_frames) == 107
        # First 96 frames must be exact 1:1 indices 0..95 (no slow-motion stretch!)
        assert written_frames[:96] == list(range(96)), f"Expected 1:1 0..95, got {written_frames[:10]}..{written_frames[90:96]}"
        # Tail 11 frames must be static copies of frame 95
        assert written_frames[96:] == [95] * 11, f"Expected 11 static tail copies of 95, got {written_frames[96:]}"

        # P2-3: _compute_h3_ref_video_frames: 3.0s @ 30fps (90f) with max_frames=362 -> 72 frames (NOT 362!)
        ref_3s = td_p / "ref_3s_landscape.mp4"
        ref_3s.write_bytes(b"stub")
        assert ns["_compute_h3_ref_video_frames"](ref_3s, max_frames=362, target_fps=24.0) == 72
        assert ns["_compute_h3_ref_video_frames"](ref_3s, max_frames=50, target_fps=24.0) == 50

        # P2-3: _infer_h3_video_portrait
        p_img = td_p / "portrait_char.png"
        l_img = td_p / "landscape_char.png"
        p_vid = td_p / "portrait_ref.mp4"
        p_img.write_bytes(b"stub")
        l_img.write_bytes(b"stub")
        p_vid.write_bytes(b"stub")
        infer = ns["_infer_h3_video_portrait"]
        assert infer("i2v", "", start_frame_path=p_img) is True
        assert infer("i2v", "", start_frame_path=l_img) is False
        assert infer("i2v", "16:9", start_frame_path=p_img) is False
        assert infer("flf2v", "", start_frame_path=None, end_frame_path=p_img) is True
        assert infer("r2v", "", ref_vid_path=p_vid, ref_img_paths=[l_img]) is True
        assert infer("r2v", "", ref_vid_path=None, ref_img_paths=[p_img]) is True
        assert infer("r2v", "", ref_vid_path=None, ref_img_paths=[l_img]) is False
finally:
    ns["shutil"].which = orig_which
    for k, v in saved_mods.items():
        if v is None:
            sys.modules.pop(k, None)
        else:
            sys.modules[k] = v

print("CELL3_H3_OK")
`;

  const runPy = (script, stdinData) => {
    let lastErr = null;
    for (const pyBin of ["python3", "python"]) {
      try {
        return execFileSync(pyBin, ["-c", script], { input: stdinData, encoding: "utf8" }).trim();
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  };

  assert.equal(runPy(cell2PyTest, cell2Src), "CELL2_H3_OK");
  assert.equal(runPy(cell3PyTest, cell3Src), "CELL3_H3_OK");
});
