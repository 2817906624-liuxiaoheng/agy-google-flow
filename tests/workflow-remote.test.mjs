import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { FlowStore, FlowStoreError, estimateJobCredits } from "../server/store.mjs";
import { detectBillingOrUpgradePrompt } from "../server/flow-driver.mjs";
import { FlowJobRunner } from "../server/job-runner.mjs";
import { CLOUDFLARE_MAX_UPLOAD_BYTES, RemoteWorkerClient } from "../server/remote-worker.mjs";
import {
  concatVideos,
  detectMotionCurve,
  extractLastVideoFrame,
  parseMotionCurveFromFfmpegOutput,
  planVideoSegments,
  precompressVideo,
  resolveFfmpegBinary,
} from "../server/video-concat.mjs";
import { getPresetById } from "../server/workflow-presets.mjs";
import {
  FlowWorkflowRunner,
  alignMinimaxH3FrameCount,
  getRequiredCapabilityForNode,
  normalizeQwen3TtsSpeaker,
  resolveVoiceGenSource,
} from "../server/workflow-runner.mjs";
import {
  BgmGenConfigSchema,
  MinimaxH3VideoConfigSchema,
  MotionTransferConfigSchema,
  NODE_TYPES,
  PORT_COLORS,
  PORT_TYPES,
  QWEN3_TTS_SPEAKERS,
  REMOTE_DEFERRED_NODE_TYPES,
  VOICE_GEN_SOURCES,
  VoiceGenCharacterSchema,
  VoiceGenConfigSchema,
  VoiceGenLineSchema,
  getNodePortSpec,
  projectSanitizedWorkflowForExport,
  validateWorkflowGraph,
} from "../server/workflow-schemas.mjs";
import { FlowWorkflowStore } from "../server/workflow-store.mjs";

function makeTempDir(prefix = "gf-wf-remote-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSyntheticMp4(filePath, { width = 320, height = 240, duration = 0.8, color = "blue" } = {}) {
  const ffmpegBin = resolveFfmpegBinary();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  execFileSync(
    ffmpegBin,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=${width}x${height}:d=${duration}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${duration}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      filePath,
    ],
    { stdio: "pipe", timeout: 20000 }
  );
}

function createSyntheticWav(filePath, duration = 0.8) {
  const ffmpegBin = resolveFfmpegBinary();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=16000:duration=${duration}`, filePath],
    { stdio: "pipe", timeout: 15000 }
  );
}

function setupRunnerEnv(t, { remoteWorkerClientFactory, videoPrecompressor, videoConcatenator, executor } = {}) {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FlowStore(dir);
  store.selectProject("proj_remote_1", "Remote GPU Project");
  store.updateSettings({
    remoteWorkerUrl: "http://127.0.0.1:8788",
    remoteWorkerToken: "tok_test_remote_1234",
  });
  const workflowStore = new FlowWorkflowStore(dir);

  const jobCalls = [];
  const jobRunner = new FlowJobRunner({
    store,
    executor:
      executor ||
      (async ({ job }) => {
        jobCalls.push(job);
        const p = path.join(dir, "outputs", `${job.id}.png`);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, Buffer.from(`mock-${job.id}`));
        return { outputPaths: [p], mediaIds: [`m_${job.id}`], creditsCost: 10 };
      }),
  });
  t.after(() => jobRunner.shutdown());

  const precompressCalls = [];
  const defaultPrecompressor = async ({ inputPath, outputPath, targetResolution, maxFps }) => {
    precompressCalls.push({ inputPath, outputPath, targetResolution, maxFps });
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, Buffer.from(`precompressed:${targetResolution}:${maxFps}:${path.basename(inputPath)}`));
    return {
      outputPath,
      originalBytes: fs.statSync(inputPath).size,
      compressedBytes: fs.statSync(outputPath).size,
      targetResolution,
      maxFps,
    };
  };

  const concatCalls = [];
  const defaultConcat = async (opts) => {
    concatCalls.push(opts);
    fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
    fs.writeFileSync(opts.outputPath, Buffer.from(`concat:${opts.videoPaths.length}:${opts.bgmPath || ""}`));
    return {
      outputPath: opts.outputPath,
      engine: "mock-concat",
      clipCount: opts.videoPaths.length,
      transition: opts.transition || "none",
    };
  };

  const runner = new FlowWorkflowRunner({
    store,
    workflowStore,
    jobRunner,
    videoPrecompressor: videoPrecompressor || defaultPrecompressor,
    videoConcatenator: videoConcatenator || defaultConcat,
    remoteWorkerClientFactory,
  });
  t.after(() => runner.shutdown());

  return { dir, store, workflowStore, jobRunner, runner, jobCalls, precompressCalls, concatCalls };
}

test("Flow workflow budget guards: maxCreditsPerRun preflight, minCreditsReserve fuse, and detectBillingOrUpgradePrompt zero click", async (t) => {
  const { store, workflowStore, runner, jobCalls } = setupRunnerEnv(t);

  // Two uncached video_gen nodes (Omni 1.2 Flash, 720p, 8s, count 4: 4*8*4 = 128 credits each -> 256 total)
  const wf = workflowStore.saveWorkflow({
    name: "Budget Guard Workflow",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "shot 1" } } },
      {
        id: "v1",
        type: "video_gen",
        position: { x: 200, y: 0 },
        data: { config: { prompt: "", videoMode: "frames", model: "Omni 1.2 Flash", aspectRatio: "16:9", resolution: "720p", duration: 8, count: 4 } },
      },
      {
        id: "v2",
        type: "video_gen",
        position: { x: 200, y: 150 },
        data: { config: { prompt: "", videoMode: "frames", model: "Omni 1.2 Flash", aspectRatio: "16:9", resolution: "720p", duration: 8, count: 4 } },
      },
      { id: "out", type: "output", position: { x: 450, y: 0 }, data: { config: { label: "out" } } },
    ],
    edges: [
      { id: "e1", source: "p1", sourceHandle: "out", target: "v1", targetHandle: "prompt" },
      { id: "e2", source: "p1", sourceHandle: "out", target: "v2", targetHandle: "prompt" },
      { id: "e3", source: "v1", sourceHandle: "video", target: "out", targetHandle: "media" },
    ],
  });

  assert.equal(
    estimateJobCredits({ mode: "video", model: "Omni 1.2 Flash", resolution: "720p", duration: 8, count: 4 }),
    128
  );
  store.updateSettings({ maxCreditsPerRun: 150, minCreditsReserve: 50 });

  const { run: capRun } = runner.startRun({ workflowId: wf.id });
  const capRes = await runner.waitForRun(capRun.id, { timeoutMs: 5000 });
  assert.equal(capRes.run.status, "failed");
  assert.equal(capRes.run.errorCode, "CREDIT_CAP_EXCEEDED");
  assert.equal(jobCalls.length, 0, "Preflight CREDIT_CAP_EXCEEDED must block before any job runs");

  // Raise maxCreditsPerRun, set account credits below minCreditsReserve
  store.updateSettings({ maxCreditsPerRun: 500, minCreditsReserve: 50 });
  store.updateAccount({ credits: 40 });
  const { run: resRun } = runner.startRun({ workflowId: wf.id });
  const resOut = await runner.waitForRun(resRun.id, { timeoutMs: 5000 });
  assert.equal(resOut.run.status, "failed");
  assert.equal(resOut.run.errorCode, "CREDIT_RESERVE_REACHED");
  assert.equal(jobCalls.length, 0, "minCreditsReserve must block before job submission");

  // detectBillingOrUpgradePrompt strictly read-only (never clicks)
  const mockBillingPage = {
    locator() {
      return {
        allInnerTexts: async () => ["You are out of credits. Buy credits to continue."],
        click: async () => {
          throw new Error("Must never click billing CTA");
        },
      };
    },
  };
  const billingHit = await detectBillingOrUpgradePrompt(mockBillingPage);
  assert.equal(billingHit.detected, true);
  assert.match(billingHit.reason, /out of credits|buy credits/i);

  const cleanPage = {
    locator() {
      return {
        allInnerTexts: async () => ["Veo 3.1 - Fast · 20 credits"],
      };
    },
  };
  const cleanHit = await detectBillingOrUpgradePrompt(cleanPage);
  assert.equal(cleanHit.detected, false);
});

test("Workflow schemas & video_concat support audio port (#ec4899), all 7 new nodes, and 1-video + BGM mixing", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.ok(PORT_TYPES.includes("audio"));
  assert.equal(PORT_COLORS.audio, "#ec4899");
  for (const nt of [
    "bgm_gen",
    "video_upscale",
    "video_input",
    "motion_transfer",
    "sfx_gen",
    "tts_lipsync",
    "video_matting",
  ]) {
    assert.ok(NODE_TYPES.includes(nt), `Missing NODE_TYPES entry: ${nt}`);
  }

  const clip1 = path.join(dir, "clip1.mp4");
  const bgm = path.join(dir, "bgm.wav");
  createSyntheticMp4(clip1, { width: 320, height: 240, duration: 0.7 });
  createSyntheticWav(bgm, 0.7);

  // 1-video without BGM and without muteOriginalAudio must still be rejected
  await assert.rejects(
    () => concatVideos({ videoPaths: [clip1], outputPath: path.join(dir, "fail.mp4") }),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );

  // 1-video + BGM succeeds cleanly with bundled ffmpeg
  const outWithBgm = path.join(dir, "single_with_bgm.mp4");
  const resBgm = await concatVideos({
    videoPaths: [clip1],
    bgmPath: bgm,
    bgmVolume: 0.5,
    bgmFadeOut: 0.2,
    outputPath: outWithBgm,
  });
  assert.equal(resBgm.clipCount, 1);
  assert.ok(fs.existsSync(outWithBgm) && fs.statSync(outWithBgm).size > 0);

  // 1-video + muteOriginalAudio succeeds cleanly
  const outMuted = path.join(dir, "single_muted.mp4");
  const resMuted = await concatVideos({
    videoPaths: [clip1],
    muteOriginalAudio: true,
    outputPath: outMuted,
  });
  assert.equal(resMuted.clipCount, 1);
  assert.ok(fs.existsSync(outMuted) && fs.statSync(outMuted).size > 0);

  // precompressVideo produces valid compressed 480p mp4
  const hdClip = path.join(dir, "hd720.mp4");
  const preOut = path.join(dir, "pre480.mp4");
  createSyntheticMp4(hdClip, { width: 1280, height: 720, duration: 0.6, color: "green" });
  const preRes = await precompressVideo({
    inputPath: hdClip,
    outputPath: preOut,
    targetResolution: "480p",
    maxFps: 24,
  });
  assert.equal(preRes.outputPath, preOut);
  assert.ok(preRes.compressedBytes > 0);
});

test("FlowWorkflowRunner executes all 6 remote GPU nodes, video_input precompression + skip double precompress, video_matting mask, and releaseGpuAfterRun", async (t) => {
  const submittedJobs = [];
  let shutdownCalls = 0;

  const mockFactory = () => ({
    healthCheck: async () => ({
      ok: true,
      gpuName: "NVIDIA L4",
      vramTotalGb: 24,
      vramFreeGb: 20,
      uptimeSec: 60,
      idleTimeoutSec: 900,
      idleRemainingSec: 840,
      maxSessionSec: 3600,
      capabilities: [
        "bgm_gen",
        "video_upscale",
        "motion_transfer",
        "sfx_gen",
        "tts_lipsync",
        "video_matting",
      ],
      activeJobId: null,
    }),
    submitJob: async ({ taskType, idempotencyKey, params, files }) => {
      const jobId = `rj_${submittedJobs.length + 1}_${taskType}`;
      submittedJobs.push({ jobId, taskType, idempotencyKey, params, files });
      return { jobId, status: "queued", deduplicated: false };
    },
    pollJobUntilDone: async (jobId, { onProgress }) => {
      onProgress?.({ progress: 60, message: "Halfway", status: "running", runtimeSec: 3.5 });
      const isAudio = jobId.includes("bgm_gen") || jobId.includes("sfx_gen");
      const isMatting = jobId.includes("video_matting");
      return {
        jobId,
        status: "completed",
        progress: 100,
        message: "Done",
        runtimeSec: 12,
        outputMeta: {
          filename: isAudio ? "out.wav" : "out.mp4",
          mimeType: isAudio ? "audio/wav" : "video/mp4",
          sha256: crypto.createHash("sha256").update(`primary:${jobId}`).digest("hex"),
          ...(isMatting
            ? {
                hasMask: true,
                maskFilename: "mask.mp4",
                maskMimeType: "video/mp4",
                maskSha256: crypto.createHash("sha256").update(`mask:${jobId}`).digest("hex"),
              }
            : {}),
        },
      };
    },
    downloadArtifact: async (jobId, destPath, { kind = "primary" } = {}) => {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const payload = Buffer.from(`${kind}:${jobId}`);
      fs.writeFileSync(destPath, payload);
      return {
        path: destPath,
        bytes: payload.length,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
        mimeType: destPath.endsWith(".wav") ? "audio/wav" : "video/mp4",
      };
    },
    cancelJob: async () => ({ ok: true }),
    getJob: async () => ({ status: "completed", runtimeSec: 12 }),
    shutdown: async () => {
      shutdownCalls += 1;
      return { ok: true, shuttingDown: true };
    },
  });

  const { dir, store, workflowStore, runner, precompressCalls, concatCalls } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: mockFactory,
  });

  store.updateSettings({ remoteWorkerReleaseAfterRun: true });

  const charPng = path.join(dir, "char.png");
  const rawVideo = path.join(dir, "dance.mp4");
  const refWav = path.join(dir, "voice.wav");
  fs.writeFileSync(charPng, Buffer.from("png-char"));
  fs.writeFileSync(rawVideo, Buffer.from("mp4-dance-v1"));
  fs.writeFileSync(refWav, Buffer.from("wav-voice"));

  const wf = workflowStore.saveWorkflow({
    name: "Full Remote GPU Pipeline",
    nodes: [
      { id: "m_char", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charPng], mode: "list" } } },
      { id: "v_in", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: rawVideo, precompress: true, targetResolution: "480p", maxFps: 24 } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 60 }, data: { config: { engine: "wan22_animate", mode: "move", resolution: "480p", steps: 16, precompress: true } } },
      { id: "up", type: "video_upscale", position: { x: 460, y: 60 }, data: { config: { scale: 2, targetFps: "60", denoise: 0.3 } } },
      { id: "mat", type: "video_matting", position: { x: 680, y: 60 }, data: { config: { mode: "matting", backgroundColor: "green", refineEdges: true } } },
      { id: "p_bgm", type: "prompt", position: { x: 0, y: 260 }, data: { config: { text: "epic synth" } } },
      { id: "bgm", type: "bgm_gen", position: { x: 240, y: 260 }, data: { config: { durationSec: 15, instrumental: true } } },
      { id: "sfx", type: "sfx_gen", position: { x: 460, y: 260 }, data: { config: { prompt: "footsteps", alignment: "frame_sync" } } },
      { id: "lip", type: "tts_lipsync", position: { x: 680, y: 260 }, data: { config: { text: "Hello", refAudioPath: refWav } } },
      { id: "cat", type: "video_concat", position: { x: 900, y: 120 }, data: { config: { slots: ["clip_1", "clip_2"], bgmVolume: 0.4 } } },
      { id: "out", type: "output", position: { x: 1120, y: 120 }, data: { config: { label: "Final" } } },
      { id: "out_sfx", type: "output", position: { x: 700, y: 380 }, data: { config: { label: "SFX" } } },
    ],
    edges: [
      { id: "e1", source: "m_char", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v_in", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
      { id: "e3", source: "mt", sourceHandle: "video", target: "up", targetHandle: "video" },
      { id: "e4", source: "up", sourceHandle: "video", target: "mat", targetHandle: "video" },
      { id: "e5", source: "p_bgm", sourceHandle: "out", target: "bgm", targetHandle: "prompt" },
      { id: "e6", source: "mt", sourceHandle: "video", target: "sfx", targetHandle: "video" },
      { id: "e7", source: "mat", sourceHandle: "video", target: "lip", targetHandle: "video" },
      { id: "e8", source: "lip", sourceHandle: "video", target: "cat", targetHandle: "clip_1" },
      { id: "e9", source: "mat", sourceHandle: "mask", target: "cat", targetHandle: "clip_2" },
      { id: "e10", source: "bgm", sourceHandle: "audio", target: "cat", targetHandle: "bgm" },
      { id: "e11", source: "cat", sourceHandle: "video", target: "out", targetHandle: "media" },
      { id: "e12", source: "sfx", sourceHandle: "audio", target: "out_sfx", targetHandle: "media" },
    ],
  });

  const { run } = runner.startRun({ workflowId: wf.id });
  const waited = await runner.waitForRun(run.id, { timeoutMs: 10000 });
  assert.equal(waited.run.status, "completed", waited.run.error);

  // video_input precompressed once; motion_transfer skipped double precompression because file was in workflowPrecompressedDir
  assert.equal(precompressCalls.length, 1);
  assert.ok(
    precompressCalls[0].outputPath.startsWith(workflowStore.workflowPrecompressedDir + path.sep)
  );

  // All 6 remote tasks submitted with expected multipart field mappings
  const byType = new Map(submittedJobs.map((j) => [j.taskType, j]));
  assert.deepEqual([...byType.keys()].sort(), [
    "bgm_gen",
    "motion_transfer",
    "sfx_gen",
    "tts_lipsync",
    "video_matting",
    "video_upscale",
  ]);
  assert.ok(byType.get("motion_transfer").files.drivingVideo.startsWith(workflowStore.workflowPrecompressedDir));
  assert.equal(byType.get("tts_lipsync").files.refAudio, refWav);

  // video_matting downloaded both primary video and ?kind=mask into workflow-remote/
  const matOut = waited.run.nodeStates.mat.outputs;
  assert.ok(matOut.video.startsWith(workflowStore.workflowRemoteDir + path.sep));
  assert.ok(matOut.mask.startsWith(workflowStore.workflowRemoteDir + path.sep));
  assert.equal(fs.existsSync(matOut.video), true);
  assert.equal(fs.existsSync(matOut.mask), true);

  // isRecordedWorkflowMedia allows workflow-remote/ artifacts & precompressed/ video, rejects symlinks & non-media
  assert.equal(workflowStore.isRecordedWorkflowMedia(matOut.video), true);
  assert.equal(workflowStore.isRecordedWorkflowMedia(waited.run.nodeStates.bgm.outputs.audio), true);
  assert.equal(workflowStore.isRecordedWorkflowMedia(waited.run.nodeStates.v_in.outputs.video), true);
  const badRemoteTxt = path.join(workflowStore.workflowRemoteDir, "bad.txt");
  fs.writeFileSync(badRemoteTxt, "no");
  assert.equal(workflowStore.isRecordedWorkflowMedia(badRemoteTxt), false);
  const outsideImg = path.join(dir, "outside.png");
  fs.writeFileSync(outsideImg, "outside");
  const escapeLink = path.join(workflowStore.workflowRemoteDir, "escape.png");
  fs.symlinkSync(outsideImg, escapeLink);
  assert.equal(workflowStore.isRecordedWorkflowMedia(escapeLink), false);

  // video_concat received wired BGM path; output_sfx received audio mediaType
  assert.equal(concatCalls.length, 1);
  assert.equal(concatCalls[0].bgmPath, waited.run.nodeStates.bgm.outputs.audio);
  assert.equal(waited.run.nodeStates.out_sfx.outputs.mediaType, "audio");

  // CU ledger recorded 6 * 12s = 72s on L4 (5 CU/h -> ~0.1 CU)
  const ledger = store.getRemoteLedger();
  assert.equal(ledger.totalRuntimeSec, 72);
  assert.ok(Math.abs(ledger.estimatedCuUsed - 0.1) < 0.001, `Expected ~0.1 CU, got ${ledger.estimatedCuUsed}`);

  // releaseGpuAfterRun triggered shutdown() once in finally
  assert.equal(shutdownCalls, 1);
  assert.ok(ledger.lastShutdownAt);

  // Overwriting rawVideo at same path changes size/mtime -> invalidates video_input cache & re-precompresses
  fs.writeFileSync(rawVideo, Buffer.from("mp4-dance-v2-longer-payload"));
  const { run: run2 } = runner.startRun({ workflowId: wf.id });
  const waited2 = await runner.waitForRun(run2.id, { timeoutMs: 10000 });
  assert.equal(waited2.run.status, "completed");
  assert.equal(precompressCalls.length, 2);
  assert.equal(waited2.run.nodeStates.v_in.cached, false);
});

test("Remote payload > 95 MiB on non-loopback URL throws REMOTE_PAYLOAD_TOO_LARGE before healthCheck/submitJob", async (t) => {
  let healthCalls = 0;
  let submitCalls = 0;

  const { dir, store, workflowStore, runner } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: () => ({
      healthCheck: async () => {
        healthCalls += 1;
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["video_upscale"] };
      },
      submitJob: async () => {
        submitCalls += 1;
        return { jobId: "never" };
      },
    }),
  });

  store.updateSettings({ remoteWorkerUrl: "https://remote-demo.trycloudflare.com" });

  // Create a 96 MiB sparse file so statSync.size > CLOUDFLARE_MAX_UPLOAD_BYTES with ~0 disk usage
  const hugeVideo = path.join(dir, "huge.mp4");
  const fd = fs.openSync(hugeVideo, "w");
  fs.ftruncateSync(fd, CLOUDFLARE_MAX_UPLOAD_BYTES + 1024 * 1024);
  fs.closeSync(fd);

  const wf = workflowStore.saveWorkflow({
    name: "Oversize Payload Test",
    nodes: [
      { id: "vin", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: hugeVideo, precompress: false, targetResolution: "original" } } },
      { id: "up", type: "video_upscale", position: { x: 200, y: 0 }, data: { config: { scale: 2 } } },
    ],
    edges: [{ id: "e1", source: "vin", sourceHandle: "video", target: "up", targetHandle: "video" }],
  });

  const { run } = runner.startRun({ workflowId: wf.id });
  const waited = await runner.waitForRun(run.id, { timeoutMs: 5000 });
  assert.equal(waited.run.status, "failed");
  assert.equal(waited.run.errorCode, "REMOTE_PAYLOAD_TOO_LARGE");
  assert.equal(healthCalls, 0);
  assert.equal(submitCalls, 0);
});

test("idempotencyKey force bypass, post-submit AbortSignal cancel race, and onProgress terminal-run guard", async (t) => {
  const seenKeys = [];
  let cancelledJobs = [];
  let capturedOnProgress = null;
  let pollCalls = 0;

  let mode = "normal"; // "normal" | "post_submit_abort" | "mid_poll_abort"
  let currentRunId = "";

  const mockFactory = () => ({
    healthCheck: async () => ({
      ok: true,
      gpuName: "Tesla T4",
      capabilities: ["bgm_gen"],
    }),
    submitJob: async ({ idempotencyKey }) => {
      seenKeys.push(idempotencyKey);
      const jobId = `rj_${seenKeys.length}`;
      if (mode === "post_submit_abort") {
        // Simulate caller cancelling right as submitJob resolves
        runner.cancelRun(currentRunId);
      }
      return { jobId, status: "queued", deduplicated: false };
    },
    pollJobUntilDone: async (jobId, { signal, onProgress }) => {
      pollCalls += 1;
      capturedOnProgress = onProgress;
      onProgress?.({ progress: 40, message: "Generating", status: "running", runtimeSec: 2 });
      if (mode === "mid_poll_abort") {
        runner.cancelRun(currentRunId);
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (signal.aborted) {
          const err = new FlowStoreError("CANCELLED", "工作流已取消");
          throw err;
        }
      }
      return {
        jobId,
        status: "completed",
        progress: 100,
        runtimeSec: 4,
        outputMeta: { filename: "out.wav", mimeType: "audio/wav" },
      };
    },
    downloadArtifact: async (_jobId, destPath) => {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, Buffer.from("wav-bytes"));
      return { path: destPath, bytes: 9, sha256: "abc", mimeType: "audio/wav" };
    },
    cancelJob: async (jobId) => {
      cancelledJobs.push(jobId);
      return { ok: true, cancelled: true, runtimeSec: 2 };
    },
    getJob: async () => ({ status: "cancelled", runtimeSec: 2 }),
    shutdown: async () => ({ ok: true }),
  });

  const { workflowStore, runner } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: mockFactory,
  });

  const wf = workflowStore.saveWorkflow({
    name: "Idempotency & Cancel Race",
    nodes: [
      { id: "bgm", type: "bgm_gen", position: { x: 0, y: 0 }, data: { config: { prompt: "ambient", durationSec: 10 } } },
    ],
    edges: [],
  });

  // 1. Normal run -> plain fingerprint
  const r1 = runner.startRun({ workflowId: wf.id });
  const w1 = await runner.waitForRun(r1.run.id, { timeoutMs: 5000 });
  assert.equal(w1.run.status, "completed");
  assert.equal(seenKeys.length, 1);
  assert.ok(!seenKeys[0].includes(":force:"));

  // Verify onProgress ignores updates once run is already terminal
  capturedOnProgress({ progress: 12, message: "Late progress" });
  const afterLate = workflowStore.getRun(r1.run.id);
  assert.equal(afterLate.status, "completed");
  assert.equal(afterLate.nodeStates.bgm.progress, 100);

  // 2. Force run -> namespaced :force:<runId>
  const r2 = runner.startRun({ workflowId: wf.id, force: true });
  const w2 = await runner.waitForRun(r2.run.id, { timeoutMs: 5000 });
  assert.equal(w2.run.status, "completed");
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[1], `${w2.run.nodeStates.bgm.fingerprint}:force:${r2.run.id}`);

  // 3. Post-submit cancel race: cancelJob called immediately and pollJobUntilDone never invoked
  const pollsBefore = pollCalls;
  mode = "post_submit_abort";
  const r3 = runner.startRun({ workflowId: wf.id, force: true });
  currentRunId = r3.run.id;
  const w3 = await runner.waitForRun(r3.run.id, { timeoutMs: 5000 });
  assert.equal(w3.run.status, "cancelled");
  assert.equal(pollCalls, pollsBefore, "Post-submit aborted run must not start polling");
  assert.ok(cancelledJobs.includes("rj_3"));

  // 4. Mid-poll cancel invokes cancelJob and marks cancelled
  mode = "mid_poll_abort";
  const r4 = runner.startRun({ workflowId: wf.id, force: true });
  currentRunId = r4.run.id;
  const w4 = await runner.waitForRun(r4.run.id, { timeoutMs: 5000 });
  assert.equal(w4.run.status, "cancelled");
  assert.ok(cancelledJobs.includes("rj_4"));
});

test("preset_mmd_motion_bgm passes DAG validation & projectSanitizedWorkflowForExport strips video_input/tts_lipsync paths and worker secrets", () => {
  const preset = getPresetById("preset_mmd_motion_bgm");
  assert.ok(preset, "preset_mmd_motion_bgm must exist");
  assert.equal(preset.isPreset, true);
  const g = validateWorkflowGraph(preset);
  assert.ok(g.topoOrder.includes("drv_vid"));
  assert.ok(g.topoOrder.includes("motion_1"));
  assert.ok(g.topoOrder.includes("bgm_1"));
  assert.ok(g.topoOrder.includes("concat_1"));

  const sanitized = projectSanitizedWorkflowForExport({
    id: "wf_export_remote_1",
    name: "Remote Export",
    description: "test",
    isPreset: false,
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    remoteWorkerUrl: "https://secret.trycloudflare.com",
    remoteWorkerToken: "tok_never_export",
    nodes: [
      { id: "vin", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: "/Users/alice/dance.mp4", precompress: true, targetResolution: "480p", maxFps: 24 } } },
      { id: "lip", type: "tts_lipsync", position: { x: 200, y: 0 }, data: { config: { text: "hi", refAudioPath: "C:\\Users\\alice\\voice.wav" } } },
      { id: "cat", type: "video_concat", position: { x: 400, y: 0 }, data: { config: { slots: ["clip_1", "clip_2"], bgmPath: "/tmp/bgm.mp3" } } },
    ],
    edges: [],
  });

  const wfOut = sanitized.workflow;
  const vin = wfOut.nodes.find((n) => n.id === "vin");
  const lip = wfOut.nodes.find((n) => n.id === "lip");
  const cat = wfOut.nodes.find((n) => n.id === "cat");
  assert.equal(vin.data.config.videoPath, "");
  assert.equal(vin.data.config.placeholderFilename, "dance.mp4");
  assert.equal(lip.data.config.refAudioPath, "");
  assert.equal(lip.data.config.refAudioPlaceholderFilename, "voice.wav");
  assert.equal(cat.data.config.bgmPath, "");
  assert.equal(cat.data.config.bgmPlaceholderFilename, "bgm.mp3");
  assert.equal("remoteWorkerUrl" in wfOut, false);
  assert.equal("remoteWorkerToken" in wfOut, false);
  assert.equal(JSON.stringify(sanitized).includes("tok_never_export"), false);
  assert.equal(JSON.stringify(sanitized).includes("secret.trycloudflare.com"), false);
});

test("waiting_worker lazy-start pause, resume after worker connects, and cancel from waiting_worker", async (t) => {
  const dataDir = makeTempDir("gf-wf-lazy-worker-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new FlowStore(dataDir);
  const wfStore = new FlowWorkflowStore(dataDir);
  const jobRunner = new FlowJobRunner({ store, browserMgr: null });

  const fixtureWav = path.join(dataDir, "fixture.wav");
  createSyntheticWav(fixtureWav, 0.5);

  // 1. Unconfigured worker pauses cleanly at the first remote node (collecting remaining requiredCapabilities)
  const runnerNoFactory = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner,
  });

  const wf = wfStore.saveWorkflow({
    name: "Lazy Start Worker Test",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "cyberpunk synth" } } },
      { id: "bgm1", type: "bgm_gen", position: { x: 200, y: 0 }, data: { config: { prompt: "", durationSec: 10 } } },
      { id: "out1", type: "output", position: { x: 400, y: 0 }, data: { config: { label: "BGM" } } },
    ],
    edges: [
      { id: "e1", source: "p1", sourceHandle: "out", target: "bgm1", targetHandle: "prompt" },
      { id: "e2", source: "bgm1", sourceHandle: "audio", target: "out1", targetHandle: "media" },
    ],
  });

  const started = runnerNoFactory.startRun({ workflowId: wf.id });
  const waited = await runnerNoFactory.waitForRun(started.run.id, 5000);
  assert.equal(waited.run.status, "waiting_worker");
  assert.equal(waited.run.waitingNodeId, "bgm1");
  assert.equal(waited.run.nodeStates.p1.status, "completed");
  assert.equal(waited.run.nodeStates.bgm1.status, "waiting_worker");
  assert.deepEqual(waited.run.nodeStates.bgm1.outputs.requiredCapabilities, ["bgm_gen"]);
  assert.equal(waited.run.nodeStates.bgm1.outputs.reasonCode, "REMOTE_WORKER_NOT_CONFIGURED");
  assert.ok(String(waited.run.nodeStates.bgm1.outputs.colabNotebookUrl || "").includes("colab.research.google.com"));

  // Cancel from waiting_worker works cleanly
  const cancelled = runnerNoFactory.cancelRun(started.run.id, "取消等待 GPU");
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.run.status, "cancelled");
  assert.equal(cancelled.run.nodeStates.bgm1.status, "cancelled");

  // 2. Disconnected worker pauses as waiting_worker, then resumes to completion once worker is back online
  let workerOnline = false;
  let healthCalls = 0;
  const runnerWithFactory = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner,
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        healthCalls += 1;
        if (!workerOnline) {
          throw new FlowStoreError("REMOTE_WORKER_DISCONNECTED", "Colab 会话已断开");
        }
        return {
          ok: true,
          gpuName: "NVIDIA L4",
          vramTotalGb: 22.5,
          vramFreeGb: 20.0,
          capabilities: ["bgm_gen"],
        };
      },
      async submitJob() {
        return { jobId: "rj_lazy_1", status: "queued" };
      },
      async pollJobUntilDone() {
        return { jobId: "rj_lazy_1", status: "completed", progress: 100, runtimeSec: 3.5 };
      },
      async downloadArtifact(_jobId, destPath) {
        fs.copyFileSync(fixtureWav, destPath);
        return { path: destPath, mimeType: "audio/wav", size: fs.statSync(destPath).size, sha256: "ok" };
      },
      async cancelJob() {
        return { ok: true, cancelled: true };
      },
      async shutdown() {
        return { ok: true, shuttingDown: true };
      },
    }),
  });

  const started2 = runnerWithFactory.startRun({ workflowId: wf.id });
  const waited2 = await runnerWithFactory.waitForRun(started2.run.id, 5000);
  assert.equal(waited2.run.status, "waiting_worker");
  assert.equal(waited2.run.nodeStates.bgm1.outputs.reasonCode, "REMOTE_WORKER_DISCONNECTED");
  assert.equal(healthCalls, 1);

  workerOnline = true;
  const resumed = runnerWithFactory.resumeRun({ runId: started2.run.id });
  const waited3 = await runnerWithFactory.waitForRun(resumed.run.id, 5000);
  assert.equal(waited3.run.status, "completed");
  assert.equal(waited3.run.nodeStates.bgm1.status, "completed");
  assert.equal(waited3.run.nodeStates.out1.status, "completed");
  assert.equal(waited3.run.nodeStates.out1.outputs.mediaType, "audio");
});

test("validateWorkflowGraph defers independent Remote GPU nodes behind Flow nodes and pauses on REMOTE_WORKER_TIMEOUT", async (t) => {
  const wfDef = {
    id: "wf_defer_remote",
    name: "Defer Remote Nodes",
    nodes: [
      { id: "bgm_prompt", type: "prompt", position: { x: 0, y: 0 }, data: { label: "BGM Prompt", config: { text: "calm piano" } } },
      { id: "bgm_node", type: "bgm_gen", position: { x: 200, y: 0 }, data: { label: "BGM", config: { prompt: "", duration: 10 } } },
      { id: "img_prompt", type: "prompt", position: { x: 0, y: 120 }, data: { label: "Img Prompt", config: { text: "cat" } } },
      { id: "kf_1", type: "image_gen", position: { x: 200, y: 120 }, data: { label: "KF1", config: { prompt: "" } } },
      { id: "vid_1", type: "video_gen", position: { x: 400, y: 120 }, data: { label: "Vid1", config: { prompt: "" } } },
      { id: "concat_final", type: "video_concat", position: { x: 600, y: 120 }, data: { label: "Concat", config: { slots: ["video_1"] } } },
    ],
    edges: [
      { id: "e1", source: "bgm_prompt", sourceHandle: "out", target: "bgm_node", targetHandle: "prompt" },
      { id: "e2", source: "img_prompt", sourceHandle: "out", target: "kf_1", targetHandle: "prompt" },
      { id: "e3", source: "kf_1", sourceHandle: "images", target: "vid_1", targetHandle: "startFrame" },
      { id: "e4", source: "vid_1", sourceHandle: "video", target: "concat_final", targetHandle: "video_1" },
      { id: "e5", source: "bgm_node", sourceHandle: "audio", target: "concat_final", targetHandle: "bgm" },
    ],
  };

  const graph = validateWorkflowGraph(wfDef);
  const bgmIdx = graph.topoOrder.indexOf("bgm_node");
  const kfIdx = graph.topoOrder.indexOf("kf_1");
  const vidIdx = graph.topoOrder.indexOf("vid_1");
  const concatIdx = graph.topoOrder.indexOf("concat_final");
  assert.ok(kfIdx < bgmIdx, `Expected kf_1 (${kfIdx}) before bgm_node (${bgmIdx})`);
  assert.ok(vidIdx < bgmIdx, `Expected vid_1 (${vidIdx}) before bgm_node (${bgmIdx})`);
  assert.ok(bgmIdx < concatIdx, `Expected bgm_node (${bgmIdx}) before concat_final (${concatIdx})`);

  // Also verify REMOTE_WORKER_TIMEOUT during healthCheck transitions cleanly to waiting_worker
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FlowStore(dir);
  const wfStore = new FlowWorkflowStore(dir);
  const wf = wfStore.saveWorkflow({
    name: "Timeout Pause Test",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { label: "P1", config: { text: "ambient" } } },
      { id: "bgm1", type: "bgm_gen", position: { x: 200, y: 0 }, data: { label: "BGM", config: { prompt: "", duration: 10 } } },
    ],
    edges: [
      { id: "e1", source: "p1", sourceHandle: "out", target: "bgm1", targetHandle: "prompt" },
    ],
  });
  const runner = new FlowWorkflowRunner({
    workflowStore: wfStore,
    store,
    jobRunner: { enqueue: () => { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        throw new FlowStoreError("REMOTE_WORKER_TIMEOUT", "Remote GPU Worker 请求超时（10s）");
      },
    }),
  });
  const started = runner.startRun({ workflowId: wf.id });
  const waited = await runner.waitForRun(started.run.id, 5000);
  assert.equal(waited.run.status, "waiting_worker");
  assert.equal(waited.run.waitingNodeId, "bgm1");
  assert.equal(waited.run.nodeStates.bgm1.outputs.reasonCode, "REMOTE_WORKER_TIMEOUT");
});

test("VideoUpscaleConfigSchema defaults targetFps to keep and releaseAfterRun does not shutdown Colab on download failure", async (t) => {
  const { VideoUpscaleConfigSchema } = await import("../server/workflow-schemas.mjs");
  const parsedCfg = VideoUpscaleConfigSchema.parse({});
  assert.equal(parsedCfg.targetFps, "keep");

  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FlowStore(dir);
  store.updateSettings({ remoteWorkerReleaseAfterRun: true });
  const wfStore = new FlowWorkflowStore(dir);
  const wf = wfStore.saveWorkflow({
    name: "Preserve Colab on Download Fail",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { label: "P1", config: { text: "ambient" } } },
      { id: "bgm1", type: "bgm_gen", position: { x: 200, y: 0 }, data: { label: "BGM", config: { prompt: "", duration: 10 } } },
    ],
    edges: [
      { id: "e1", source: "p1", sourceHandle: "out", target: "bgm1", targetHandle: "prompt" },
    ],
  });

  let shutdownCalls = 0;
  const runner = new FlowWorkflowRunner({
    workflowStore: wfStore,
    store,
    jobRunner: { enqueue: () => { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["bgm_gen"] };
      },
      async submitJob() {
        return { jobId: "rj_dl_fail_1", status: "queued" };
      },
      async pollJobUntilDone() {
        return { jobId: "rj_dl_fail_1", status: "completed", progress: 100, runtimeSec: 4.0 };
      },
      async downloadArtifact() {
        throw new FlowStoreError("REMOTE_WORKER_TIMEOUT", "下载远程产物空闲超时（60s 无新数据）");
      },
      async cancelJob() {
        return { ok: true, cancelled: true };
      },
      async shutdown() {
        shutdownCalls += 1;
        return { ok: true, shuttingDown: true };
      },
    }),
  });

  const started = runner.startRun({ workflowId: wf.id });
  const waited = await runner.waitForRun(started.run.id, 5000);
  assert.equal(waited.run.status, "failed");
  assert.equal(shutdownCalls, 0, "Must NOT auto-shutdown Colab when run failed during download");
});

test("motion_transfer preserves backward-compatible wan22_animate fingerprints and forwards steadydancer params with mode normalized to move", async () => {
  const dir = makeTempDir();
  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "https://worker.trycloudflare.com",
    remoteWorkerToken: "tok_mt_engines",
    remoteWorkerAllowedGpus: ["L4"],
  });
  const wfStore = new FlowWorkflowStore(dir);
  const charImg = path.join(dir, "char.png");
  const drvVid = path.join(dir, "drv.mp4");
  fs.writeFileSync(charImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(drvVid, Buffer.from("fake-mp4-motion-transfer"));

  const submitted = [];
  const runner = new FlowWorkflowRunner({
    workflowStore: wfStore,
    store,
    jobRunner: { enqueue: () => { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    videoPrecompressor: async ({ inputPath }) => ({ outputPath: inputPath }),
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["motion_transfer"] };
      },
      async submitJob({ taskType, params }) {
        submitted.push({ taskType, params });
        return { jobId: `rj_mt_${submitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 2.0 };
      },
      async downloadArtifact(_jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("fake-mp4-out"));
        return { path: destPath, bytes: 12 };
      },
      async cancelJob() {
        return { ok: true, cancelled: true };
      },
      async shutdown() {
        return { ok: true, shuttingDown: true };
      },
    }),
  });

  // 1. Explicit wan22_animate workflow without strength fields
  const wf = wfStore.saveWorkflow({
    name: "MT Engine Compat Test",
    nodes: [
      { id: "m_char", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg], mode: "single" } } },
      { id: "v_in", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 60 }, data: { config: { engine: "wan22_animate", prompt: "anime dance", mode: "move", resolution: "480p", steps: 6, precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "m_char", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v_in", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });

  const run1 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(run1.run.status, "completed", run1.run.error);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].params.engine, "wan22_animate");
  const fpWan22 = run1.run.nodeStates.mt.fingerprint;

  // 2. Updating irrelevant steadydancer strength fields on wan22_animate MUST hit cache (identical fingerprint)
  wfStore.saveWorkflow({
    ...wf,
    nodes: wf.nodes.map((n) =>
      n.id === "mt"
        ? { ...n, data: { ...n.data, config: { ...n.data.config, engine: "wan22_animate", poseStrengthSpatial: 1.7, poseStrengthTemporal: 0.6 } } }
        : n
    ),
  });
  const run2 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(run2.run.status, "completed", run2.run.error);
  assert.equal(run2.run.nodeStates.mt.cached, true);
  assert.equal(run2.run.nodeStates.mt.fingerprint, fpWan22);
  assert.equal(submitted.length, 1);

  // 3. Switching to steadydancer MUST invalidate cache, forward strengths, and normalize mode="mix" -> "move"
  wfStore.saveWorkflow({
    ...wf,
    nodes: wf.nodes.map((n) =>
      n.id === "mt"
        ? { ...n, data: { ...n.data, config: { ...n.data.config, engine: "steadydancer", mode: "mix", poseStrengthSpatial: 1.25, poseStrengthTemporal: 0.85 } } }
        : n
    ),
  });
  const run3 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(run3.run.status, "completed", run3.run.error);
  assert.equal(run3.run.nodeStates.mt.cached, false);
  assert.notEqual(run3.run.nodeStates.mt.fingerprint, fpWan22);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[1].params.engine, "steadydancer");
  assert.equal(submitted[1].params.mode, "move");
  assert.equal(submitted[1].params.poseStrengthSpatial, 1.25);
  assert.equal(submitted[1].params.poseStrengthTemporal, 0.85);
});

test("motion_transfer forwards auxCharacter, maskVideo, anime stylePreset, maskExpandPx, useRelightLora and video_upscale forwards anime+RIFE 24fps", async () => {
  const dir = makeTempDir();
  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "https://worker.trycloudflare.com",
    remoteWorkerToken: "tok_mt_anime_rife",
    remoteWorkerAllowedGpus: ["L4"],
  });
  const wfStore = new FlowWorkflowStore(dir);
  const charImg = path.join(dir, "char_front.png");
  const auxImg = path.join(dir, "char_back.png");
  const drvVid = path.join(dir, "dance.mp4");
  const maskVid = path.join(dir, "sam2_mask.mp4");
  fs.writeFileSync(charImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(auxImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(drvVid, Buffer.from("mp4-drive"));
  fs.writeFileSync(maskVid, Buffer.from("mp4-mask"));

  const submitted = [];
  const runner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected flow job"); }, waitForJob: async () => ({}) },
    videoPrecompressor: async ({ inputPath }) => ({ outputPath: inputPath }),
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["motion_transfer", "video_upscale"] };
      },
      async submitJob({ taskType, params, files }) {
        submitted.push({ taskType, params, files });
        return { jobId: `job_${submitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 2.0 };
      },
      async downloadArtifact(_jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("fake-mp4-out"));
        return { path: destPath, bytes: 12 };
      },
      async cancelJob() { return { ok: true, cancelled: true }; },
      async shutdown() { return { ok: true, shuttingDown: true }; },
    }),
  });

  const wf = wfStore.saveWorkflow({
    name: "Anime Mix + Mask + Aux + RIFE Test",
    nodes: [
      { id: "m_front", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg], mode: "single" } } },
      { id: "m_back", type: "media", position: { x: 0, y: 80 }, data: { config: { mediaPaths: [auxImg], mode: "single" } } },
      { id: "v_drv", type: "video_input", position: { x: 0, y: 160 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "v_mask", type: "video_input", position: { x: 0, y: 240 }, data: { config: { videoPath: maskVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 260, y: 80 },
        data: {
          config: {
            engine: "wan22_animate",
            mode: "mix",
            resolution: "720p",
            steps: 16,
            stylePreset: "anime",
            poseSmooth: true,
            maskExpandPx: 24,
            useRelightLora: true,
            precompress: false,
          },
        },
      },
      {
        id: "up",
        type: "video_upscale",
        position: { x: 520, y: 80 },
        data: {
          config: {
            scale: 2,
            modelPreset: "anime",
            targetFps: "24",
            interpolator: "rife",
            denoise: 0.2,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "m_front", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "m_back", sourceHandle: "image", target: "mt", targetHandle: "auxCharacter" },
      { id: "e3", source: "v_drv", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
      { id: "e4", source: "v_mask", sourceHandle: "video", target: "mt", targetHandle: "mask" },
      { id: "e5", source: "mt", sourceHandle: "video", target: "up", targetHandle: "video" },
    ],
  });

  const runRes = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(runRes.run.status, "completed", runRes.run.error);
  assert.equal(submitted.length, 2);

  const mtSub = submitted[0];
  assert.equal(mtSub.taskType, "motion_transfer");
  assert.equal(mtSub.files.referenceImage, charImg);
  assert.equal(mtSub.files.auxReferenceImage, auxImg);
  assert.equal(mtSub.files.maskVideo, maskVid);
  assert.equal(mtSub.params.mode, "mix");
  assert.equal(mtSub.params.stylePreset, "anime");
  assert.equal(mtSub.params.poseSmooth, true);
  assert.equal(mtSub.params.maskExpandPx, 24);
  assert.equal(mtSub.params.useRelightLora, true);

  const upSub = submitted[1];
  assert.equal(upSub.taskType, "video_upscale");
  assert.equal(upSub.params.modelPreset, "anime");
  assert.equal(upSub.params.targetFps, "24");
  assert.equal(upSub.params.interpolator, "rife");
});

test("motion_transfer precompresses maskVideo in mix mode, strips mask/relight in move mode, and video_upscale separates rife vs minterpolate fingerprints when targetFps != keep", async () => {
  const dir = makeTempDir();
  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "https://worker.trycloudflare.com",
    remoteWorkerToken: "tok_p1_regressions",
    remoteWorkerAllowedGpus: ["L4"],
  });
  const wfStore = new FlowWorkflowStore(dir);
  const charImg = path.join(dir, "char.png");
  const drvVid = path.join(dir, "drv.mp4");
  const maskVid = path.join(dir, "mask.mp4");
  fs.writeFileSync(charImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(drvVid, Buffer.from("mp4-drive"));
  fs.writeFileSync(maskVid, Buffer.from("mp4-mask"));

  const precompressedInputs = [];
  const submitted = [];
  const runner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected flow job"); }, waitForJob: async () => ({}) },
    videoPrecompressor: async ({ inputPath, outputPath }) => {
      precompressedInputs.push(inputPath);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from("precomp-mp4"));
      return { outputPath };
    },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["motion_transfer", "video_upscale"] };
      },
      async submitJob({ taskType, params, files }) {
        submitted.push({ taskType, params, files });
        return { jobId: `job_p1_${submitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 1.5 };
      },
      async downloadArtifact(_jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("fake-mp4-out"));
        return { path: destPath, bytes: 12 };
      },
      async cancelJob() { return { ok: true, cancelled: true }; },
      async shutdown() { return { ok: true, shuttingDown: true }; },
    }),
  });

  // 1. Mix mode with precompress=true must precompress BOTH drivingVideo and maskVideo
  const wf = wfStore.saveWorkflow({
    name: "P1 Regression Test",
    nodes: [
      { id: "m_char", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg], mode: "single" } } },
      { id: "v_drv", type: "video_input", position: { x: 0, y: 80 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "v_mask", type: "video_input", position: { x: 0, y: 160 }, data: { config: { videoPath: maskVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 240, y: 80 },
        data: { config: { engine: "wan22_animate", mode: "mix", resolution: "480p", steps: 6, precompress: true, useRelightLora: true } },
      },
      {
        id: "up",
        type: "video_upscale",
        position: { x: 480, y: 80 },
        data: { config: { scale: 2, targetFps: "60", interpolator: "rife", denoise: 0.3 } },
      },
    ],
    edges: [
      { id: "e1", source: "m_char", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v_drv", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
      { id: "e3", source: "v_mask", sourceHandle: "video", target: "mt", targetHandle: "mask" },
      { id: "e4", source: "mt", sourceHandle: "video", target: "up", targetHandle: "video" },
    ],
  });

  const r1 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(r1.run.status, "completed", r1.run.error);
  assert.ok(precompressedInputs.includes(drvVid), "drivingVideo must be precompressed");
  assert.ok(precompressedInputs.includes(maskVid), "maskVideo must be precompressed in mix mode");
  assert.ok(submitted[0].files.maskVideo.includes("mt_mask_"));
  const fpUpRife60 = r1.run.nodeStates.up.fingerprint;

  // 2. Switching video_upscale targetFps=60 from rife -> minterpolate MUST change fingerprint (no cache collision)
  wfStore.saveWorkflow({
    ...wf,
    nodes: wf.nodes.map((n) =>
      n.id === "up"
        ? { ...n, data: { ...n.data, config: { ...n.data.config, interpolator: "minterpolate" } } }
        : n
    ),
  });
  const r2 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(r2.run.status, "completed", r2.run.error);
  assert.equal(r2.run.nodeStates.mt.cached, true);
  assert.equal(r2.run.nodeStates.up.cached, false);
  assert.notEqual(r2.run.nodeStates.up.fingerprint, fpUpRife60);

  // 3. Switching motion_transfer to move mode must strip maskVideo & useRelightLora, and ignoring mask edge changes
  wfStore.saveWorkflow({
    ...wf,
    nodes: wf.nodes.map((n) =>
      n.id === "mt"
        ? { ...n, data: { ...n.data, config: { ...n.data.config, mode: "move", useRelightLora: true } } }
        : n
    ),
  });
  const r3 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(r3.run.status, "completed", r3.run.error);
  const mtMoveSub = submitted.find((s) => s.taskType === "motion_transfer" && s.params.mode === "move");
  assert.ok(mtMoveSub);
  assert.equal(mtMoveSub.files.maskVideo, undefined);
  assert.equal(mtMoveSub.params.useRelightLora, false);
  const fpMoveWithMaskEdge = r3.run.nodeStates.mt.fingerprint;

  // Removing unused mask edge in move mode must keep identical fingerprint
  wfStore.saveWorkflow({
    ...wf,
    nodes: wf.nodes.map((n) =>
      n.id === "mt"
        ? { ...n, data: { ...n.data, config: { ...n.data.config, mode: "move", useRelightLora: true } } }
        : n
    ),
    edges: wf.edges.filter((e) => e.id !== "e3"),
  });
  const r4 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(r4.run.status, "completed", r4.run.error);
  assert.equal(r4.run.nodeStates.mt.fingerprint, fpMoveWithMaskEdge);
  assert.equal(r4.run.nodeStates.mt.cached, true);

  // 4. In move mode, even if upstream matte mask file disappears right before mt runs, mt MUST NOT fail (P1 #1)
  const wfDangling = wfStore.saveWorkflow({
    name: "Move Mode Ignores Stale Mask Test",
    nodes: [
      { id: "m_char", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg], mode: "single" } } },
      { id: "v_drv", type: "video_input", position: { x: 0, y: 80 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "matte", type: "video_matting", position: { x: 0, y: 160 }, data: { config: { mode: "matting" } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 80 }, data: { config: { engine: "wan22_animate", mode: "move", resolution: "480p", steps: 6, precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "m_char", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v_drv", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
      { id: "e3", source: "v_drv", sourceHandle: "video", target: "matte", targetHandle: "video" },
      { id: "e4", source: "matte", sourceHandle: "mask", target: "mt", targetHandle: "mask" },
    ],
  });
  let downloadedMaskPath = "";
  const runnerWithMatte = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected flow job"); }, waitForJob: async () => ({}) },
    videoPrecompressor: async ({ inputPath }) => ({ outputPath: inputPath }),
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["motion_transfer", "video_matting"] };
      },
      async submitJob({ taskType, params, files }) {
        submitted.push({ taskType, params, files });
        return { jobId: `job_matte_${submitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 1.0, outputMeta: { hasMask: true } };
      },
      async downloadArtifact(_jobId, destPath, opts) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("fake-mp4-out"));
        if (opts?.kind === "mask") {
          downloadedMaskPath = destPath;
          // Immediately remove mask file after matte download to test mt does not stat/validate mask in move mode
          fs.unlinkSync(destPath);
        }
        return { path: destPath, bytes: 12 };
      },
      async cancelJob() { return { ok: true, cancelled: true }; },
      async shutdown() { return { ok: true, shuttingDown: true }; },
    }),
  });
  const r5 = await runnerWithMatte.waitForRun(runnerWithMatte.startRun({ workflowId: wfDangling.id }).run.id, 5000);
  assert.ok(downloadedMaskPath && !fs.existsSync(downloadedMaskPath));
  assert.equal(r5.run.status, "completed", r5.run.error);
});

test("waiting_worker returns fallback candidates following exact remoteWorkerAllowedGpus priority order", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FlowStore(dir);
  const wfStore = new FlowWorkflowStore(dir);
  const wf = wfStore.saveWorkflow({
    name: "GPU Priority Fallback Check",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "chill beat" } } },
      { id: "bgm", type: "bgm_gen", position: { x: 200, y: 0 }, data: { config: { durationSec: 15 } } },
    ],
    edges: [{ id: "e1", source: "p1", sourceHandle: "out", target: "bgm", targetHandle: "prompt" }],
  });

  // 1. Default allowedGpus ["L4", "T4"] -> L4 then T4
  const runnerDefault = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
  });
  const resDefault = await runnerDefault.waitForRun(runnerDefault.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(resDefault.run.status, "waiting_worker");
  const outDefault = resDefault.run.nodeStates.bgm.outputs;
  assert.ok(outDefault.colabNotebookUrl.endsWith("/google_flow_worker.ipynb"));
  assert.deepEqual(
    outDefault.colabFallbackCandidates.map((c) => c.gpuType),
    ["L4", "T4"]
  );

  // 2. User-ordered ["G4", "A100", "L4", "T4"] -> G4 -> A100 -> L4 -> T4
  store.updateSettings({ remoteWorkerAllowedGpus: ["G4", "A100", "L4", "T4"] });
  const resMulti = await runnerDefault.waitForRun(runnerDefault.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(resMulti.run.status, "waiting_worker");
  const outMulti = resMulti.run.nodeStates.bgm.outputs;
  assert.ok(outMulti.colabNotebookUrl.endsWith("/google_flow_worker_g4.ipynb"));
  assert.deepEqual(
    outMulti.colabFallbackCandidates.map((c) => c.gpuType),
    ["G4", "A100", "L4", "T4"]
  );

  // 3. Reordered ["A100", "L4", "G4"] -> A100 -> L4 -> G4
  store.updateSettings({ remoteWorkerAllowedGpus: ["A100", "L4", "G4"] });
  const resReordered = await runnerDefault.waitForRun(runnerDefault.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(resReordered.run.status, "waiting_worker");
  const outReordered = resReordered.run.nodeStates.bgm.outputs;
  assert.ok(outReordered.colabNotebookUrl.endsWith("/google_flow_worker_a100.ipynb"));
  assert.deepEqual(
    outReordered.colabFallbackCandidates.map((c) => c.gpuType),
    ["A100", "L4", "G4"]
  );
});

test("motion_transfer auto-splits long video on scene cuts, resumes cached segments after mid-run disconnect, concats, and muxes original audio", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "https://worker.trycloudflare.com",
    remoteWorkerToken: "tok_seg_resume",
    remoteWorkerAllowedGpus: ["L4"],
  });
  const wfStore = new FlowWorkflowStore(dir);
  const charImg = path.join(dir, "char.png");
  const drvVid = path.join(dir, "long_dance.mp4");
  fs.writeFileSync(charImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(drvVid, Buffer.from("fake-long-dance-26s"));

  const wf = wfStore.saveWorkflow({
    name: "Long Dance Auto-Split Test",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 260, y: 60 },
        data: {
          config: {
            engine: "wan22_animate",
            resolution: "720p",
            steps: 6,
            autoSplit: true,
            maxSegmentSec: 12,
            sceneThreshold: 0.35,
            preserveAudio: true,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });

  const slicedCalls = [];
  const trimmedCalls = [];
  const submittedSegKeys = [];
  const submittedParams = [];
  const concatCalls = [];
  const muxCalls = [];
  let failSecondSegOnce = true;

  const runner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    sceneCutDetector: async () => ({
      duration: 26.0,
      hasAudio: true,
      width: 1280,
      height: 720,
      sceneCuts: [8.0],
    }),
    videoSlicer: async ({ outputPath, startSec, durationSec }) => {
      slicedCalls.push({ startSec, durationSec });
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`slice:${startSec}:${durationSec}`));
      return { outputPath, startSec, durationSec, bytes: 20 };
    },
    videoHeadTrimmer: async ({ inputPath, outputPath, trimStartSec, targetDurationSec }) => {
      trimmedCalls.push({ trimStartSec, targetDurationSec });
      fs.copyFileSync(inputPath, outputPath);
      return { outputPath, trimmedSec: trimStartSec, targetFrames: Math.round(targetDurationSec * 16) };
    },
    videoConcatenator: async ({ videoPaths, outputPath }) => {
      concatCalls.push(videoPaths.slice());
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`concat:${videoPaths.length}`));
      return { outputPath, engine: "mock", clipCount: videoPaths.length };
    },
    audioMuxer: async ({ videoPath, audioSourcePath, outputPath }) => {
      muxCalls.push({ videoPath, audioSourcePath, outputPath });
      return { outputPath, audioMuxed: true, audioCodec: "copy" };
    },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["motion_transfer"] };
      },
      async submitJob({ idempotencyKey, params }) {
        submittedSegKeys.push(idempotencyKey);
        submittedParams.push(params);
        if (submittedSegKeys.length === 2 && failSecondSegOnce) {
          failSecondSegOnce = false;
          throw new FlowStoreError("REMOTE_WORKER_TIMEOUT", "Colab 断线超时");
        }
        return { jobId: `job_seg_${submittedSegKeys.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 36.0, outputMeta: { mimeType: "video/mp4" } };
      },
      async downloadArtifact(jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from(`rendered:${jobId}`));
        return { path: destPath, bytes: 18 };
      },
      async cancelJob() { return { ok: true, cancelled: true }; },
      async shutdown() { return { ok: true, shuttingDown: true }; },
    }),
  });

  // First attempt: segment 1 succeeds and caches, segment 2 disconnects -> waiting_worker
  const run1 = runner.startRun({ workflowId: wf.id }).run;
  const paused = await runner.waitForRun(run1.id, 5000);
  assert.equal(paused.run.status, "waiting_worker", paused.run.error);
  assert.equal(paused.run.nodeStates.mt.outputs.completedSegmentCount, 1);
  assert.equal(paused.run.nodeStates.mt.outputs.totalSegmentCount, 3);
  assert.equal(submittedSegKeys.length, 2); // seg0 succeeded, seg1 timed out

  // Resume run: segment 1 MUST hit disk cache (not re-submitted!), segments 2 & 3 run, concat + audio mux
  const resumed = await runner.waitForRun(runner.resumeRun({ runId: run1.id }).run.id, 5000);
  assert.equal(resumed.run.status, "completed", resumed.run.error);
  assert.equal(submittedSegKeys.length, 4); // seg0(ok), seg1(fail), seg1(ok), seg2(ok) -> seg0 never retried!
  assert.equal(resumed.run.nodeStates.mt.outputs.segmentCount, 3);
  assert.equal(resumed.run.nodeStates.mt.outputs.cachedSegmentCount, 1);
  assert.equal(resumed.run.nodeStates.mt.outputs.audioMuxed, true);
  assert.equal(concatCalls.length, 1);
  assert.equal(concatCalls[0].length, 3);
  assert.equal(muxCalls.length, 1);
  assert.equal(muxCalls[0].audioSourcePath, drvVid);
  // Continuous-shot seg 2 (index=2, !isSceneCutStart) must slice with 0.5s leading overlap (16.5s, 9.5s)
  // and call videoHeadTrimmer to discard 0.5s cold-start lead; scene-cut seg 1 must NOT overlap
  assert.equal(slicedCalls[0].startSec, 0);
  assert.equal(slicedCalls[1].startSec, 8);
  assert.equal(slicedCalls[2].startSec, 16.5);
  assert.equal(slicedCalls[2].durationSec, 9.5);
  assert.equal(trimmedCalls.length, 1);
  assert.equal(trimmedCalls[0].trimStartSec, 0.5);
  assert.equal(trimmedCalls[0].targetDurationSec, 9);
  // P1-1 regression: default faceStrength=1.0 is omitted so Colab can adapt to occluded/back-view faceRatio
  assert.equal("faceStrength" in submittedParams[0], false);

  // Verify CU ledger recorded all 3 completed segments (3 * 36s = 108s on L4 @ 5 CU/h = 0.15 CU)
  const ledger = store.getRemoteLedger();
  assert.equal(ledger.totalRuntimeSec, 108);

  // Explicit non-default faceStrength=1.2 MUST be forwarded to remote params
  const wfCustomFace = wfStore.saveWorkflow({
    name: "Explicit faceStrength Test",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 260, y: 60 },
        data: { config: { engine: "wan22_animate", resolution: "720p", steps: 6, autoSplit: false, precompress: false, faceStrength: 1.2 } },
      },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });
  const rFace = await runner.waitForRun(runner.startRun({ workflowId: wfCustomFace.id }).run.id, 5000);
  assert.equal(rFace.run.status, "completed", rFace.run.error);
  assert.equal(submittedParams[submittedParams.length - 1].faceStrength, 1.2);

  // P1-3 regression: force:true run interrupted mid-way MUST NOT reuse Run 1's disk cache on resume,
  // and a second waiting_worker pause during healthCheck MUST preserve Run 2's completedSegments
  let failForceSeg1Once = true;
  let failHealthCheckOnce = true;
  const forceSubmitted = [];
  const forceRunner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    sceneCutDetector: async () => ({
      duration: 26.0,
      hasAudio: true,
      width: 1280,
      height: 720,
      sceneCuts: [8.0],
    }),
    videoSlicer: async ({ outputPath, startSec, durationSec }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`slice:${startSec}:${durationSec}`));
      return { outputPath, startSec, durationSec, bytes: 20 };
    },
    videoHeadTrimmer: async ({ inputPath, outputPath, trimStartSec }) => {
      fs.copyFileSync(inputPath, outputPath);
      return { outputPath, trimmedSec: trimStartSec, targetFrames: 144 };
    },
    videoConcatenator: async ({ videoPaths, outputPath }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`concat:${videoPaths.length}`));
      return { outputPath, engine: "mock", clipCount: videoPaths.length };
    },
    audioMuxer: async ({ outputPath }) => ({ outputPath, audioMuxed: true, audioCodec: "copy" }),
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        if (!failForceSeg1Once && failHealthCheckOnce) {
          failHealthCheckOnce = false;
          throw new FlowStoreError("REMOTE_WORKER_TIMEOUT", "第二次暂停健康检查超时");
        }
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["motion_transfer"] };
      },
      async submitJob({ idempotencyKey }) {
        forceSubmitted.push(idempotencyKey);
        if (forceSubmitted.length === 2 && failForceSeg1Once) {
          failForceSeg1Once = false;
          throw new FlowStoreError("REMOTE_WORKER_TIMEOUT", "force run seg1 断线");
        }
        return { jobId: `job_force_${forceSubmitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 10.0, outputMeta: { mimeType: "video/mp4" } };
      },
      async downloadArtifact(jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from(`rendered:${jobId}`));
        return { path: destPath, bytes: 20 };
      },
      async cancelJob() { return { ok: true, cancelled: true }; },
      async shutdown() { return { ok: true, shuttingDown: true }; },
    }),
  });

  const forceRun = forceRunner.startRun({ workflowId: wf.id, force: true }).run;
  const forcePause1 = await forceRunner.waitForRun(forceRun.id, 5000);
  assert.equal(forcePause1.run.status, "waiting_worker");
  assert.equal(forcePause1.run.nodeStates.mt.outputs.forcedSegmentRun, true);
  assert.equal(forceSubmitted.length, 2); // seg0 re-ran despite Run 1 disk cache, seg1 timed out

  // Resume #1 fails in healthCheck -> second waiting_worker pause MUST preserve completedSegments + forcedSegmentRun
  const forcePause2 = await forceRunner.waitForRun(forceRunner.resumeRun({ runId: forceRun.id }).run.id, 5000);
  assert.equal(forcePause2.run.status, "waiting_worker");
  assert.equal(forcePause2.run.nodeStates.mt.outputs.forcedSegmentRun, true);
  assert.ok(forcePause2.run.nodeStates.mt.outputs.completedSegments["0"], "completedSegments must survive 2nd waiting_worker");

  // Resume #2 completes: seg0 hits Run 2's completedSegments, seg1 & seg2 MUST re-run (NOT reuse Run 1 cache!)
  const forceDone = await forceRunner.waitForRun(forceRunner.resumeRun({ runId: forceRun.id }).run.id, 5000);
  assert.equal(forceDone.run.status, "completed", forceDone.run.error);
  assert.equal(forceSubmitted.length, 4); // seg0(ok), seg1(fail), seg1(ok), seg2(ok)
  assert.equal(forceDone.run.nodeStates.mt.outputs.cachedSegmentCount, 1);

  // Mid-segment CU cap enforcement test
  store.updateSettings({ remoteWorkerMonthlyCuCap: 1 });
  store.recordRemoteUsage({ gpuName: "NVIDIA L4", runtimeSec: 720 }); // +1.0 CU -> exceeds cap=1
  const overCapRun = forceRunner.startRun({ workflowId: wf.id, force: true }).run;
  const overCapRes = await forceRunner.waitForRun(overCapRun.id, 5000);
  assert.equal(overCapRes.run.status, "failed");
  assert.equal(overCapRes.run.errorCode, "CU_CAP_EXCEEDED");
});

test("planVideoSegments places continuous-shot splits on low-motion valleys while enforcing min/max bounds and preserving scene cuts", () => {
  const sampleLog = [
    "frame:0    pts:1       pts_time:0.125",
    "lavfi.signalstats.YAVG=2.500",
    "frame:1    pts:2       pts_time:0.25",
    "lavfi.signalstats.YAVG=1.250",
    "frame:2    pts:2       pts_time:0.25",
    "lavfi.signalstats.YAVG=9.999", // duplicate timestamp < 0.005s ignored
    "frame:3    pts:3       pts_time:0.375",
    "lavfi.signalstats.YAVG=4.000",
  ].join("\n");
  const parsed = parseMotionCurveFromFfmpegOutput(sampleLog);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].timeSec, 0.125);
  assert.equal(parsed[1].energy, 1.25);
  assert.equal(parsed[2].timeSec, 0.375);

  // Build a 30s timeline with a hard scene cut at 22.0s; the first 22.0s shot splits into 2 parts (ideal cut = 11.0s).
  // Put a high-motion spin peak around 10.5..11.8s (energy=28) and a calm pause valley around 9.75s (energy=0.6).
  const curve = [];
  for (let t = 0.125; t <= 30.0; t += 0.125) {
    let energy = 10.0;
    if (t >= 10.5 && t <= 11.8) energy = 28.0;
    else if (t >= 9.5 && t <= 10.0) energy = 0.6;
    curve.push({ timeSec: Math.round(t * 1000) / 1000, energy });
  }

  const segs = planVideoSegments({
    durationSec: 30.0,
    sceneCuts: [22.0],
    maxSegmentSec: 12,
    minSegmentSec: 1.5,
    motionCurve: curve,
  });

  assert.equal(segs.length, 3);
  assert.equal(segs[0].startSec, 0);
  assert.equal(segs[1].isSceneCutStart, false);
  assert.equal(segs[1].isLowMotionCut, true);
  // Valley pick must land inside the calm 9.5..10.0s window (not the 11.0s spin peak)
  assert.ok(
    segs[1].startSec >= 9.5 && segs[1].startSec <= 10.1,
    `expected low-motion cut near 9.75s, got ${segs[1].startSec}`
  );
  // Hard scene cut at 22.0s must remain untouched
  assert.equal(segs[2].startSec, 22.0);
  assert.equal(segs[2].isSceneCutStart, true);
  assert.equal(segs[2].isLowMotionCut, false);
  // Every segment must strictly obey min/max duration bounds and tile [0, 30.0] seamlessly
  let cursor = 0;
  for (const s of segs) {
    assert.ok(Math.abs(s.startSec - cursor) <= 0.002);
    assert.ok(s.durationSec >= 1.5 - 0.002 && s.durationSec <= 12.0 + 0.002);
    cursor = s.endSec;
  }
  assert.ok(Math.abs(cursor - 30.0) <= 0.002);

  // P1-4 regression: all-zero motion energy curve MUST center around ideal cuts (10s, 20s) instead of left-biasing to loSec (8s)
  const zeroCurve = [];
  for (let t = 0.125; t <= 30.0; t += 0.125) {
    zeroCurve.push({ timeSec: Math.round(t * 1000) / 1000, energy: 0 });
  }
  const zeroSegs = planVideoSegments({
    durationSec: 30.0,
    sceneCuts: [],
    maxSegmentSec: 12,
    minSegmentSec: 1.5,
    motionCurve: zeroCurve,
  });
  assert.equal(zeroSegs.length, 3);
  assert.ok(Math.abs(zeroSegs[0].durationSec - 10.0) <= 0.25, `expected ~10s, got ${zeroSegs[0].durationSec}`);
  assert.ok(Math.abs(zeroSegs[1].durationSec - 10.0) <= 0.25, `expected ~10s, got ${zeroSegs[1].durationSec}`);
  assert.ok(Math.abs(zeroSegs[2].durationSec - 10.0) <= 0.25, `expected ~10s, got ${zeroSegs[2].durationSec}`);

  // P2-2 regression: arbitrary fractional maxSegmentSec (e.g. 5.374494) must never exceed effMax on tail segment
  for (const fracMax of [5.374494, 6.123456, 7.777777, 11.491234]) {
    const fSegs = planVideoSegments({
      durationSec: 30.0,
      sceneCuts: [],
      maxSegmentSec: fracMax,
      minSegmentSec: 1.5,
      motionCurve: zeroCurve,
    });
    for (const fsItem of fSegs) {
      assert.ok(
        fsItem.durationSec <= fracMax + 0.0011,
        `fractional max=${fracMax}: seg ${fsItem.index} duration ${fsItem.durationSec} exceeded bound`
      );
      assert.ok(fsItem.durationSec >= 1.5 - 0.0011);
    }
  }
});

test("motion_transfer uses start_ref_image pixel-locked continuation on continuous shots, skips scene cuts, invalidates cache on upstream change, and handles T4 fallback", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "http://127.0.0.1:8788",
    remoteWorkerToken: "startref_tok_1234",
    remoteWorkerAllowedGpus: ["L4", "A100"],
    remoteWorkerMonthlyCuCap: 160,
    remoteWorkerReleaseAfterRun: false,
  });
  const wfStore = new FlowWorkflowStore(dir);

  const charImg = path.join(dir, "char.png");
  const drvVid = path.join(dir, "long_dance.mp4");
  fs.writeFileSync(charImg, Buffer.from("char-img"));
  fs.writeFileSync(drvVid, Buffer.from("long-dance-video"));

  const wf = wfStore.saveWorkflow({
    name: "StartRef Pixel-Lock Segmented Test",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 260, y: 60 },
        data: {
          config: {
            engine: "wan22_animate",
            resolution: "720p",
            steps: 10,
            autoSplit: true,
            maxSegmentSec: 12,
            segmentOverlapSec: 0.5,
            preserveAudio: false,
            precompress: false,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });

  const slicedCalls = [];
  const trimmedCalls = [];
  const lastFrameCalls = [];
  const submittedCalls = [];
  let segRenderEpoch = 1;
  let forceStartRefAppliedFalse = false;

  const runner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    sceneCutDetector: async ({ includeMotionCurve }) => {
      assert.equal(includeMotionCurve, true);
      // 26s total with hard cut at 8.0s -> seg0: 0..8 (start), seg1: 8..17 (scene cut), seg2: 17..26 (continuous!)
      return {
        duration: 26.0,
        hasAudio: false,
        width: 1280,
        height: 720,
        sceneCuts: [8.0],
        motionCurve: [],
      };
    },
    videoSlicer: async ({ inputPath, outputPath, startSec, durationSec }) => {
      slicedCalls.push({ inputPath, startSec, durationSec });
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`slice:${startSec}:${durationSec}`));
      return { outputPath, startSec, durationSec, bytes: 24 };
    },
    videoHeadTrimmer: async ({ inputPath, outputPath, trimStartSec, targetDurationSec }) => {
      trimmedCalls.push({ trimStartSec, targetDurationSec });
      fs.copyFileSync(inputPath, outputPath);
      return { outputPath, trimmedSec: trimStartSec, targetFrames: 144 };
    },
    lastFrameExtractor: async ({ inputPath, outputPath }) => {
      lastFrameCalls.push({ inputPath, outputPath });
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`tail-png:${path.basename(inputPath)}:${fs.readFileSync(inputPath).toString()}`));
      return { outputPath, bytes: 32 };
    },
    videoConcatenator: async ({ videoPaths, outputPath }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`concat:${videoPaths.length}`));
      return { outputPath, engine: "mock", clipCount: videoPaths.length };
    },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return {
          ok: true,
          gpuName: "NVIDIA A100-SXM4-40GB",
          capabilities: ["motion_transfer"],
          workerFeatures: ["start_ref_image"],
        };
      },
      async submitJob({ idempotencyKey, params, files }) {
        submittedCalls.push({
          idempotencyKey,
          hasStartRefParam: Boolean(params.hasStartRefImage),
          targetOutFrames: params.targetOutFrames,
          startRefFile: files.startRefImage || null,
          maskFile: files.maskVideo || null,
        });
        return { jobId: `job_sr_${submittedCalls.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return {
          jobId,
          status: "completed",
          progress: 100,
          runtimeSec: 12.0,
          outputMeta: {
            mimeType: "video/mp4",
            startRefApplied: !forceStartRefAppliedFalse,
          },
        };
      },
      async downloadArtifact(jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from(`rendered:${jobId}:epoch${segRenderEpoch}`));
        return { path: destPath, bytes: 32 };
      },
      async cancelJob() { return { ok: true, cancelled: true }; },
      async shutdown() { return { ok: true, shuttingDown: true }; },
    }),
  });

  // Run 1: seg0 (no startRef), seg1 (hard scene cut -> MUST NOT pass startRef), seg2 (continuous -> MUST pass startRef + 1-frame 0.0625s lead + skip trimVideoHead!)
  const run1 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(run1.run.status, "completed", run1.run.error);
  assert.equal(run1.run.nodeStates.mt.outputs.startRefContinuedCount, 1);
  assert.equal(submittedCalls.length, 3);
  assert.equal(submittedCalls[0].startRefFile, null);
  assert.equal(submittedCalls[0].targetOutFrames, 128);
  assert.equal(submittedCalls[1].startRefFile, null, "hard scene-cut seg1 must NOT receive startRefImage");
  assert.ok(submittedCalls[2].startRefFile, "continuous seg2 MUST receive startRefImage from seg1");
  assert.equal(submittedCalls[2].hasStartRefParam, true);
  assert.equal(submittedCalls[2].targetOutFrames, 144);
  assert.equal(lastFrameCalls.length, 1);
  assert.equal(slicedCalls[2].startSec, 16.9375); // exact 4-decimal 17.0 - 0.0625
  assert.equal(slicedCalls[2].durationSec, 9.0625); // exact 4-decimal 9.0 + 0.0625
  assert.equal(trimmedCalls.length, 0, "Colab already strips refert_num=1 frame when startRefApplied=true");

  // Run 2 (force:true, epoch=2, T4 fallback startRefApplied=false):
  // Seg2 MUST invalidate disk cache because seg1 content changed, MUST NOT count as startRefContinuedCount,
  // MUST invoke videoHeadTrimmer(0.0625s), and MUST NOT pollute the pixel_lock cache file.
  segRenderEpoch = 2;
  forceStartRefAppliedFalse = true;
  const run2 = await runner.waitForRun(runner.startRun({ workflowId: wf.id, force: true }).run.id, 5000);
  assert.equal(run2.run.status, "completed", run2.run.error);
  assert.equal(run2.run.nodeStates.mt.outputs.startRefContinuedCount, 0, "fallback seg must not increment startRefContinuedCount");
  assert.equal(submittedCalls.length, 6);
  assert.equal(lastFrameCalls.length, 2, "changed upstream seg1 must extract a fresh tail frame");
  assert.equal(trimmedCalls.length, 1, "when Worker reports startRefApplied=false, runner must trim the 1-frame lead");
  assert.equal(trimmedCalls[0].trimStartSec, 0.0625);

  // Run 3 (normal non-force run after removing Run 1 & Run 2's concatenated node outputs and switching back to capable worker):
  // Must enter segmented execution, reuse seg0/seg1 caches, and NOT reuse Run 2's fallback artifact for seg2!
  fs.unlinkSync(run1.run.nodeStates.mt.outputs.video);
  fs.unlinkSync(run2.run.nodeStates.mt.outputs.video);
  forceStartRefAppliedFalse = false;
  const run3 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(run3.run.status, "completed", run3.run.error);
  assert.equal(submittedCalls.length, 7, "only seg2 should run (seg0/seg1 cached, Run 2 fallback did not pollute seg2 pixel_lock cache)");
  assert.equal(run3.run.nodeStates.mt.outputs.cachedSegmentCount, 2);
  assert.equal(run3.run.nodeStates.mt.outputs.startRefContinuedCount, 1);

  // Mix mode + SteadyDancer isolation + lastFrameExtractor failure fallback verification
  const maskVid = path.join(dir, "mask.mp4");
  fs.writeFileSync(maskVid, Buffer.from("mask-video"));
  const wfMix = wfStore.saveWorkflow({
    name: "Mix StartRef Alignment Test",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "m1", type: "video_input", position: { x: 0, y: 240 }, data: { config: { videoPath: maskVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 260, y: 60 },
        data: {
          config: {
            engine: "wan22_animate",
            mode: "mix",
            resolution: "720p",
            steps: 6,
            autoSplit: true,
            maxSegmentSec: 12,
            segmentOverlapSec: 0.5,
            preserveAudio: false,
            precompress: false,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
      { id: "e3", source: "m1", sourceHandle: "video", target: "mt", targetHandle: "mask" },
    ],
  });
  const mixSlicesBefore = slicedCalls.length;
  const subBeforeMix = submittedCalls.length;
  const runMix = await runner.waitForRun(runner.startRun({ workflowId: wfMix.id }).run.id, 5000);
  assert.equal(runMix.run.status, "completed", runMix.run.error);
  const mixMaskSeg2 = slicedCalls
    .slice(mixSlicesBefore)
    .filter((s) => s.inputPath === maskVid && s.startSec === 16.9375 && s.durationSec === 9.0625);
  assert.equal(mixMaskSeg2.length, 1, "maskVideo for seg2 must slice with exact 1-frame 0.0625s lead");
  const mixSubs = submittedCalls.slice(subBeforeMix);
  assert.ok(mixSubs[2].startRefFile && mixSubs[2].maskFile, "mix seg2 must upload both startRefImage and maskVideo");

  // SteadyDancer must NOT use startRefImage even when Worker advertises start_ref_image
  const wfSteady = wfStore.saveWorkflow({
    name: "SteadyDancer Isolation Test",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 260, y: 60 },
        data: {
          config: {
            engine: "steadydancer",
            resolution: "720p",
            steps: 6,
            autoSplit: true,
            maxSegmentSec: 12,
            segmentOverlapSec: 0.5,
            preserveAudio: false,
            precompress: false,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });
  const subBeforeSteady = submittedCalls.length;
  const trimBeforeSteady = trimmedCalls.length;
  const runSteady = await runner.waitForRun(runner.startRun({ workflowId: wfSteady.id }).run.id, 5000);
  assert.equal(runSteady.run.status, "completed", runSteady.run.error);
  const steadySubs = submittedCalls.slice(subBeforeSteady);
  assert.ok(steadySubs.every((c) => c.startRefFile === null), "steadydancer must never upload startRefImage");
  assert.equal(steadySubs[2].targetOutFrames, 152, "0.5s overlap fallback must request (9.0+0.5)*16 = 152 frames");
  assert.equal(trimmedCalls.length - trimBeforeSteady, 1);
  assert.equal(trimmedCalls[trimmedCalls.length - 1].trimStartSec, 0.5);
});

test("real ffmpeg detectMotionCurve and extractLastVideoFrame work end-to-end on a synthetic video", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ffmpegBin = resolveFfmpegBinary();
  const clipPath = path.join(dir, "synth_3s.mp4");
  const pngPath = path.join(dir, "last_frame.png");
  execFileSync(ffmpegBin, [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=16:duration=3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    clipPath,
  ]);

  const curve = await detectMotionCurve({ inputPath: clipPath, sampleFps: 8, ffmpegBin });
  assert.ok(curve.length >= 10, `expected >=10 motion samples, got ${curve.length}`);
  assert.ok(curve.every((p) => Number.isFinite(p.timeSec) && Number.isFinite(p.energy)));

  const frameRes = await extractLastVideoFrame({ inputPath: clipPath, outputPath: pngPath, ffmpegBin });
  assert.equal(frameRes.outputPath, pngPath);
  assert.ok(frameRes.bytes > 500, "extracted last-frame PNG must be non-empty");
  const header = fs.readFileSync(pngPath).subarray(0, 8);
  assert.equal(header.toString("hex"), "89504e470d0a1a0a", "output must be a valid PNG file");
});

test("MiniMax-H3 Phase 1+2 schemas, port specs, preset_minimax_h3_r2v DAG, and alignMinimaxH3FrameCount", () => {
  assert.ok(NODE_TYPES.includes("minimax_h3_video"));

  // motion_transfer default (minimax_h3) vs explicit wan22_animate / steadydancer defaults
  const defaultMt = MotionTransferConfigSchema.parse({});
  assert.equal(defaultMt.engine, "minimax_h3");
  assert.equal(defaultMt.maxSegmentSec, 5);
  assert.equal(defaultMt.segmentOverlapSec, 0);
  assert.equal(defaultMt.stepsMode, "turbo");
  assert.equal(defaultMt.useControlNet, false);
  assert.equal(defaultMt.latentUpscale, false);
  assert.equal(defaultMt.resolution, "480p");

  const h3Mt = MotionTransferConfigSchema.parse({ engine: "minimax_h3" });
  assert.equal(h3Mt.engine, "minimax_h3");
  assert.equal(h3Mt.maxSegmentSec, 5);
  assert.equal(h3Mt.segmentOverlapSec, 0);

  const wanMt = MotionTransferConfigSchema.parse({ engine: "wan22_animate" });
  assert.equal(wanMt.engine, "wan22_animate");
  assert.equal(wanMt.maxSegmentSec, 12);
  assert.equal(wanMt.segmentOverlapSec, 0.5);
  assert.equal(wanMt.steps, 6);

  const sdMt = MotionTransferConfigSchema.parse({ engine: "steadydancer" });
  assert.equal(sdMt.engine, "steadydancer");
  assert.equal(sdMt.maxSegmentSec, 12);
  assert.equal(sdMt.segmentOverlapSec, 0.5);
  assert.equal(sdMt.steps, 6);

  // Explicit overrides on minimax_h3 must be preserved
  const h3Custom = MotionTransferConfigSchema.parse({
    engine: "minimax_h3",
    maxSegmentSec: 8,
    segmentOverlapSec: 0.4,
    stepsMode: "refine",
    useControlNet: true,
    controlNetStrength: 1.1,
    latentUpscale: true,
    resolution: "768p",
  });
  assert.equal(h3Custom.maxSegmentSec, 8);
  assert.equal(h3Custom.segmentOverlapSec, 0.4);
  assert.equal(h3Custom.stepsMode, "refine");
  assert.equal(h3Custom.useControlNet, true);
  assert.equal(h3Custom.latentUpscale, true);
  assert.equal(h3Custom.resolution, "768p");

  // minimax_h3_video schema defaults & port specs
  const h3VidCfg = MinimaxH3VideoConfigSchema.parse({});
  assert.deepEqual(h3VidCfg, {
    mode: "r2v",
    prompt: "",
    resolution: "480p",
    durationSec: 5,
    stepsMode: "turbo_4",
    latentUpscale: false,
    precompress: true,
    seed: null,
  });

  const h3Ports = getNodePortSpec({ type: "minimax_h3_video", data: { config: h3VidCfg } });
  assert.deepEqual(
    h3Ports.inputs.map((p) => p.id),
    ["prompt", "startFrame", "endFrame", "refImages", "refVideo", "refAudio"]
  );
  assert.deepEqual(h3Ports.inputs.find((p) => p.id === "startFrame")?.accepts, ["image", "images"]);
  assert.deepEqual(h3Ports.inputs.find((p) => p.id === "endFrame")?.accepts, ["image", "images"]);
  assert.deepEqual(
    h3Ports.outputs.map((p) => p.id),
    ["video", "audio"]
  );
  const mtPorts = getNodePortSpec({ type: "motion_transfer", data: { config: h3Mt } });
  assert.equal(mtPorts.inputs.find((p) => p.id === "auxCharacter")?.multiple, true);

  // preset_minimax_h3_r2v DAG validity + P1-3 (<Picture 1>, not <Image 1>)
  const h3Preset = getPresetById("preset_minimax_h3_r2v");
  assert.ok(h3Preset, "preset_minimax_h3_r2v must exist");
  assert.equal(h3Preset.isPreset, true);
  const h3PresetPrompt = h3Preset.nodes.find((n) => n.id === "prompt_1")?.data?.config?.text || "";
  assert.ok(h3PresetPrompt.includes("<Picture 1>"), "preset_minimax_h3_r2v must use <Picture 1>");
  assert.equal(h3PresetPrompt.includes("<Image 1>"), false, "preset_minimax_h3_r2v must NOT use <Image 1>");
  const g = validateWorkflowGraph(h3Preset);
  assert.ok(g.topoOrder.includes("h3vid_1"));
  assert.ok(g.topoOrder.indexOf("refs_1") < g.topoOrder.indexOf("h3vid_1"));
  assert.ok(g.topoOrder.indexOf("h3vid_1") < g.topoOrder.indexOf("out_1"));

  // alignMinimaxH3FrameCount (5 + 17*k, <=124 for <=5.17s)
  assert.equal(alignMinimaxH3FrameCount(5.0, 24), 124);
  assert.equal(alignMinimaxH3FrameCount(4.5, 24), 107);
  assert.equal(alignMinimaxH3FrameCount(10.0, 24), 243);
  assert.equal(alignMinimaxH3FrameCount(15.0, 24), 362);
  for (const dur of [1.0, 2.5, 4.0, 5.0, 8.0, 12.0, 15.0]) {
    const f = alignMinimaxH3FrameCount(dur, 24);
    assert.equal((f - 5) % 17, 0, `dur=${dur} -> ${f} must be 5+17k`);
    if (dur <= 5.17) assert.ok(f <= 124, `single-window dur=${dur} -> ${f} must be <=124`);
  }
});

test("MiniMax-H3 capability on-demand isolation (waiting_worker & health check capability gate)", async (t) => {
  assert.equal(getRequiredCapabilityForNode({ type: "motion_transfer", data: { config: {} } }), "minimax_h3");
  assert.equal(getRequiredCapabilityForNode({ type: "motion_transfer", data: { config: { engine: "wan22_animate" } } }), "motion_transfer");
  assert.equal(getRequiredCapabilityForNode({ type: "motion_transfer", data: { config: { engine: "steadydancer" } } }), "motion_transfer");
  assert.equal(getRequiredCapabilityForNode({ type: "motion_transfer", data: { config: { engine: "minimax_h3" } } }), "minimax_h3");
  assert.equal(getRequiredCapabilityForNode({ type: "minimax_h3_video", data: { config: { mode: "r2v" } } }), "minimax_h3");

  const dir = makeTempDir("gf-h3-cap-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FlowStore(dir);
  const wfStore = new FlowWorkflowStore(dir);
  const jobRunner = new FlowJobRunner({ store, browserMgr: null });

  const charImg = path.join(dir, "char.png");
  const drvVid = path.join(dir, "drv.mp4");
  fs.writeFileSync(charImg, Buffer.from("char"));
  fs.writeFileSync(drvVid, Buffer.from("drv"));

  const wfWan = wfStore.saveWorkflow({
    name: "Wan Capability Isolation",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 60 }, data: { config: { engine: "wan22_animate", precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });

  const wfH3Mt = wfStore.saveWorkflow({
    name: "H3 Motion Capability Isolation",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 60 }, data: { config: { engine: "minimax_h3", precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });

  const wfH3Vid = wfStore.saveWorkflow({
    name: "H3 Video Capability Isolation",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "ocean waves" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 240, y: 0 }, data: { config: { mode: "r2v", precompress: false } } },
    ],
    edges: [{ id: "e1", source: "p1", sourceHandle: "out", target: "h3", targetHandle: "prompt" }],
  });

  // 1. Unconfigured worker -> waiting_worker requiredCapabilities are strictly isolated
  //    AND P2-4: MiniMax-H3 filters out T4 from colabFallbackCandidates
  store.updateSettings({ remoteWorkerAllowedGpus: ["L4", "T4"] });
  const unconfiguredRunner = new FlowWorkflowRunner({ store, workflowStore: wfStore, jobRunner });
  const rWanWait = await unconfiguredRunner.waitForRun(unconfiguredRunner.startRun({ workflowId: wfWan.id }).run.id, 5000);
  assert.equal(rWanWait.run.status, "waiting_worker");
  assert.deepEqual(rWanWait.run.nodeStates.mt.outputs.requiredCapabilities, ["motion_transfer"]);
  assert.deepEqual(
    rWanWait.run.nodeStates.mt.outputs.colabFallbackCandidates.map((c) => c.gpuType),
    ["L4", "T4"]
  );

  const rH3MtWait = await unconfiguredRunner.waitForRun(unconfiguredRunner.startRun({ workflowId: wfH3Mt.id }).run.id, 5000);
  assert.equal(rH3MtWait.run.status, "waiting_worker");
  assert.deepEqual(rH3MtWait.run.nodeStates.mt.outputs.requiredCapabilities, ["minimax_h3"]);
  assert.deepEqual(
    rH3MtWait.run.nodeStates.mt.outputs.colabFallbackCandidates.map((c) => c.gpuType),
    ["L4"],
    "waiting_worker for minimax_h3 must exclude T4 candidate"
  );

  const rH3VidWait = await unconfiguredRunner.waitForRun(unconfiguredRunner.startRun({ workflowId: wfH3Vid.id }).run.id, 5000);
  assert.equal(rH3VidWait.run.status, "waiting_worker");
  assert.deepEqual(rH3VidWait.run.nodeStates.h3.outputs.requiredCapabilities, ["minimax_h3"]);
  assert.deepEqual(
    rH3VidWait.run.nodeStates.h3.outputs.colabFallbackCandidates.map((c) => c.gpuType),
    ["L4"]
  );

  // P2-4 edge case: when allowedGpus is ["T4"] only, minimax_h3 waiting_worker returns empty candidates + explicit hint
  store.updateSettings({ remoteWorkerAllowedGpus: ["T4"] });
  const rH3T4Only = await unconfiguredRunner.waitForRun(unconfiguredRunner.startRun({ workflowId: wfH3Vid.id }).run.id, 5000);
  assert.equal(rH3T4Only.run.status, "waiting_worker");
  assert.deepEqual(rH3T4Only.run.nodeStates.h3.outputs.colabFallbackCandidates, []);
  assert.equal(rH3T4Only.run.nodeStates.h3.outputs.colabNotebookUrl, "");
  assert.match(rH3T4Only.run.nodeStates.h3.outputs.reason, /T4.*MiniMax-H3|L4 \/ A100 \/ G4/);
  store.updateSettings({ remoteWorkerAllowedGpus: ["L4", "T4"] });

  // 2. Worker with ONLY ["motion_transfer"] rejects H3 nodes with REMOTE_CAPABILITY_UNSUPPORTED
  store.updateSettings({
    remoteWorkerUrl: "http://127.0.0.1:8788",
    remoteWorkerToken: "tok_cap_check",
  });
  let advertisedCaps = ["motion_transfer"];
  const capRunner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner,
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", vramTotalGb: 24, capabilities: advertisedCaps };
      },
      async submitJob() {
        return { jobId: "job_cap_ok", status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 2, outputMeta: { mimeType: "video/mp4" } };
      },
      async downloadArtifact(_jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("mp4"));
        return { path: destPath, bytes: 3 };
      },
      async cancelJob() { return { ok: true }; },
      async shutdown() { return { ok: true }; },
    }),
  });

  const h3MtDenied = await capRunner.waitForRun(capRunner.startRun({ workflowId: wfH3Mt.id }).run.id, 5000);
  assert.equal(h3MtDenied.run.status, "failed");
  assert.equal(h3MtDenied.run.errorCode, "REMOTE_CAPABILITY_UNSUPPORTED");

  const h3VidDenied = await capRunner.waitForRun(capRunner.startRun({ workflowId: wfH3Vid.id }).run.id, 5000);
  assert.equal(h3VidDenied.run.status, "failed");
  assert.equal(h3VidDenied.run.errorCode, "REMOTE_CAPABILITY_UNSUPPORTED");

  // Worker with ONLY ["minimax_h3"] allows H3 nodes and rejects wan22_animate
  advertisedCaps = ["minimax_h3"];
  const wanDenied = await capRunner.waitForRun(capRunner.startRun({ workflowId: wfWan.id }).run.id, 5000);
  assert.equal(wanDenied.run.status, "failed");
  assert.equal(wanDenied.run.errorCode, "REMOTE_CAPABILITY_UNSUPPORTED");

  const h3VidOk = await capRunner.waitForRun(capRunner.startRun({ workflowId: wfH3Vid.id }).run.id, 5000);
  assert.equal(h3VidOk.run.status, "completed", h3VidOk.run.error);
});

test("Fingerprint backward-compatibility for wan22_animate/steadydancer and mode/engine isolation for minimax_h3 & minimax_h3_video", (t) => {
  const { dir, runner } = setupRunnerEnv(t);
  const charImg = path.join(dir, "char.png");
  const endImg = path.join(dir, "end.png");
  const refImg = path.join(dir, "ref.png");
  const drvVid = path.join(dir, "drv.mp4");
  const refAud = path.join(dir, "aud.wav");
  fs.writeFileSync(charImg, Buffer.from("char"));
  fs.writeFileSync(endImg, Buffer.from("end"));
  fs.writeFileSync(refImg, Buffer.from("ref"));
  fs.writeFileSync(drvVid, Buffer.from("drv"));
  fs.writeFileSync(refAud, Buffer.from("aud"));

  const fpOf = (node, edges = [], upstreamOutputs = {}) => {
    const wf = {
      id: "wf_fp",
      name: "fp",
      nodes: [node],
      edges,
    };
    const resolvedOutputs = new Map(Object.entries(upstreamOutputs));
    const resolvedFps = new Map();
    for (const k of Object.keys(upstreamOutputs)) resolvedFps.set(k, `fp_${k}`);
    return runner._computeNodeFingerprint(node, wf, resolvedOutputs, resolvedFps);
  };

  // 1. wan22_animate fingerprint must NOT drift when MiniMax-H3 fields are present or changed
  const wanLegacy = {
    id: "mt",
    type: "motion_transfer",
    data: { config: { engine: "wan22_animate", mode: "move", resolution: "480p", steps: 6, precompress: true, seed: null } },
  };
  const wanWithH3Fields = {
    id: "mt",
    type: "motion_transfer",
    data: {
      config: {
        engine: "wan22_animate",
        mode: "move",
        resolution: "480p",
        steps: 6,
        stepsMode: "refine",
        useControlNet: true,
        controlNetStrength: 1.4,
        latentUpscale: true,
        precompress: true,
        seed: null,
      },
    },
  };
  assert.equal(fpOf(wanLegacy), fpOf(wanWithH3Fields), "wan22_animate fingerprint must remain 100% backward-compatible");
  // P2-1: wan22_animate normalizes 576p -> 480p and 768p -> 720p in fingerprint without breaking old 480p/720p hashes
  assert.equal(
    fpOf({ ...wanLegacy, data: { config: { ...wanLegacy.data.config, resolution: "576p" } } }),
    fpOf(wanLegacy),
    "wan22_animate 576p must normalize to 480p fingerprint"
  );
  assert.equal(
    fpOf({ ...wanLegacy, data: { config: { ...wanLegacy.data.config, resolution: "768p" } } }),
    fpOf({ ...wanLegacy, data: { config: { ...wanLegacy.data.config, resolution: "720p" } } }),
    "wan22_animate 768p must normalize to 720p fingerprint"
  );

  // 2. steadydancer fingerprint must NOT drift when MiniMax-H3 fields are added/changed
  const sdLegacy = {
    id: "mt",
    type: "motion_transfer",
    data: {
      config: {
        engine: "steadydancer",
        mode: "move",
        resolution: "720p",
        steps: 6,
        poseStrengthSpatial: 1.1,
        poseStrengthTemporal: 0.9,
        precompress: true,
        seed: 7,
      },
    },
  };
  const sdWithH3Fields = {
    id: "mt",
    type: "motion_transfer",
    data: {
      config: {
        ...sdLegacy.data.config,
        stepsMode: "refine",
        useControlNet: true,
        controlNetStrength: 1.2,
        latentUpscale: true,
      },
    },
  };
  assert.equal(fpOf(sdLegacy), fpOf(sdWithH3Fields), "steadydancer fingerprint must remain 100% backward-compatible");

  // 3. minimax_h3: H3 fields change fingerprint, Wan-only fields do NOT
  const h3Base = {
    id: "mt",
    type: "motion_transfer",
    data: {
      config: {
        engine: "minimax_h3",
        resolution: "480p",
        stepsMode: "turbo",
        useControlNet: false,
        latentUpscale: false,
        maxSegmentSec: 5,
        segmentOverlapSec: 0,
      },
    },
  };
  const fpH3Base = fpOf(h3Base);
  const h3WanNoise = {
    id: "mt",
    type: "motion_transfer",
    data: {
      config: {
        ...h3Base.data.config,
        steps: 24,
        mode: "mix",
        faceStrength: 0.4,
        stylePreset: "anime",
        poseSmooth: false,
        retargetPose: true,
        maskExpandPx: 48,
        useRelightLora: true,
        poseStrengthSpatial: 1.8,
        poseStrengthTemporal: 0.3,
      },
    },
  };
  assert.equal(fpOf(h3WanNoise), fpH3Base, "Wan-only fields must NOT change minimax_h3 fingerprint");

  assert.notEqual(
    fpOf({ ...h3Base, data: { config: { ...h3Base.data.config, stepsMode: "refine" } } }),
    fpH3Base,
    "changing stepsMode must change minimax_h3 fingerprint"
  );
  assert.notEqual(
    fpOf({ ...h3Base, data: { config: { ...h3Base.data.config, useControlNet: true } } }),
    fpH3Base,
    "changing useControlNet must change minimax_h3 fingerprint"
  );
  assert.notEqual(
    fpOf({ ...h3Base, data: { config: { ...h3Base.data.config, latentUpscale: true } } }),
    fpH3Base,
    "changing latentUpscale must change minimax_h3 fingerprint"
  );

  // 4. minimax_h3_video ignores irrelevant port edges depending on mode
  const allEdges = [
    { id: "ep", source: "p", sourceHandle: "out", target: "h3", targetHandle: "prompt" },
    { id: "es", source: "s", sourceHandle: "image", target: "h3", targetHandle: "startFrame" },
    { id: "ee", source: "e", sourceHandle: "image", target: "h3", targetHandle: "endFrame" },
    { id: "er", source: "r", sourceHandle: "images", target: "h3", targetHandle: "refImages" },
    { id: "ev", source: "v", sourceHandle: "video", target: "h3", targetHandle: "refVideo" },
    { id: "ea", source: "a", sourceHandle: "audio", target: "h3", targetHandle: "refAudio" },
  ];
  const up1 = {
    p: { out: "hello" },
    s: { image: charImg },
    e: { image: endImg },
    r: { images: [refImg] },
    v: { video: drvVid },
    a: { audio: refAud },
  };
  const upMutatedRefs = { ...up1, r: { images: [charImg, refImg] }, v: { video: endImg }, a: { audio: charImg } };
  const upMutatedFrames = { ...up1, s: { image: refImg }, e: { image: charImg } };

  const nodeI2v = { id: "h3", type: "minimax_h3_video", data: { config: { mode: "i2v" } } };
  assert.equal(
    fpOf(nodeI2v, allEdges, up1),
    fpOf(nodeI2v, allEdges, { ...upMutatedRefs, e: { image: charImg } }),
    "i2v must ignore endFrame, refImages, refVideo, refAudio"
  );

  const nodeFlf2v = { id: "h3", type: "minimax_h3_video", data: { config: { mode: "flf2v" } } };
  assert.equal(
    fpOf(nodeFlf2v, allEdges, up1),
    fpOf(nodeFlf2v, allEdges, upMutatedRefs),
    "flf2v must ignore refImages, refVideo, refAudio"
  );
  assert.notEqual(
    fpOf(nodeFlf2v, allEdges, up1),
    fpOf(nodeFlf2v, allEdges, upMutatedFrames),
    "flf2v must reflect startFrame/endFrame changes"
  );

  const nodeR2v = { id: "h3", type: "minimax_h3_video", data: { config: { mode: "r2v" } } };
  assert.equal(
    fpOf(nodeR2v, allEdges, up1),
    fpOf(nodeR2v, allEdges, upMutatedFrames),
    "r2v must ignore startFrame and endFrame"
  );
  assert.notEqual(
    fpOf(nodeR2v, allEdges, up1),
    fpOf(nodeR2v, allEdges, upMutatedRefs),
    "r2v must reflect refImages/refVideo/refAudio changes"
  );
});

test("motion_transfer(engine=minimax_h3) runner: up to 9 multi-view uploads, 95 MiB multi-file preflight, 24fps 5s segmentation, <Video 1> guardrail, checkpoint cache & lossless audio mux", async (t) => {
  const dir = makeTempDir("gf-h3-mt-run-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "http://127.0.0.1:8788",
    remoteWorkerToken: "h3_mt_tok_1234",
    remoteWorkerAllowedGpus: ["L4", "A100", "G4"],
    remoteWorkerMonthlyCuCap: 160,
    remoteWorkerReleaseAfterRun: false,
  });
  const wfStore = new FlowWorkflowStore(dir);

  // Create 11 distinct image files (1 primary + 10 aux -> capped at 9 total: character, auxCharacter, auxCharacter_1..7)
  const imgs = [];
  for (let i = 0; i < 11; i += 1) {
    const p = path.join(dir, `view_${i}.png`);
    fs.writeFileSync(p, Buffer.from(`png-view-${i}`));
    imgs.push(p);
  }
  const drvVid = path.join(dir, "dance_14s.mp4");
  fs.writeFileSync(drvVid, Buffer.from("dance-14s-mp4"));

  const wf = wfStore.saveWorkflow({
    name: "MiniMax-H3 Multi-View Segmented Motion Transfer",
    nodes: [
      { id: "m_primary", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [imgs[0]] } } },
      { id: "m_aux1", type: "media", position: { x: 0, y: 120 }, data: { config: { mediaPaths: imgs.slice(1, 6), mode: "list" } } },
      { id: "m_aux2", type: "media", position: { x: 0, y: 240 }, data: { config: { mediaPaths: imgs.slice(6, 11), mode: "list" } } },
      { id: "v_drv", type: "video_input", position: { x: 0, y: 360 }, data: { config: { videoPath: drvVid, precompress: false } } },
      {
        id: "mt",
        type: "motion_transfer",
        position: { x: 300, y: 120 },
        data: {
          config: {
            engine: "minimax_h3",
            prompt: "anime stage spotlight",
            resolution: "576p",
            stepsMode: "turbo",
            useControlNet: true,
            controlNetStrength: 0.9,
            latentUpscale: true,
            autoSplit: true,
            preserveAudio: true,
            precompress: false,
          },
        },
      },
    ],
    edges: [
      { id: "e_c", source: "m_primary", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e_a1", source: "m_aux1", sourceHandle: "images", target: "mt", targetHandle: "auxCharacter" },
      { id: "e_a2", source: "m_aux2", sourceHandle: "images", target: "mt", targetHandle: "auxCharacter" },
      { id: "e_v", source: "v_drv", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });

  const submitted = [];
  const muxCalls = [];
  const concatCalls = [];
  let failSeg2Once = true;

  const runner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    sceneCutDetector: async () => ({
      duration: 14.0, // with maxSegmentSec=5 -> 3 segments (~4.67s each, all <=5s)
      hasAudio: true,
      width: 1024,
      height: 576,
      sceneCuts: [],
      motionCurve: [],
    }),
    videoSlicer: async ({ outputPath, startSec, durationSec }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`slice:${startSec}:${durationSec}`));
      return { outputPath, startSec, durationSec, bytes: 20 };
    },
    lastFrameExtractor: async () => {
      throw new Error("MiniMax-H3 must NEVER invoke Wan start_ref_image lastFrameExtractor!");
    },
    videoConcatenator: async ({ videoPaths, outputPath }) => {
      concatCalls.push(videoPaths.slice());
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`concat:${videoPaths.length}`));
      return { outputPath, engine: "mock", clipCount: videoPaths.length };
    },
    audioMuxer: async ({ videoPath, audioSourcePath, outputPath }) => {
      muxCalls.push({ videoPath, audioSourcePath, outputPath });
      return { outputPath, audioMuxed: true, audioCodec: "copy" };
    },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return {
          ok: true,
          gpuName: "NVIDIA L4",
          vramTotalGb: 24,
          capabilities: ["minimax_h3"],
          workerFeatures: ["start_ref_image"], // even if advertised, H3 must ignore it
        };
      },
      async submitJob({ taskType, idempotencyKey, params, files }) {
        submitted.push({ taskType, idempotencyKey, params, files: { ...files } });
        if (submitted.length === 2 && failSeg2Once) {
          failSeg2Once = false;
          throw new FlowStoreError("REMOTE_WORKER_DISCONNECTED", "模拟第 2 段断线");
        }
        return { jobId: `job_h3_${submitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 15, outputMeta: { mimeType: "video/mp4" } };
      },
      async downloadArtifact(jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from(`h3-seg:${jobId}`));
        return { path: destPath, bytes: 16 };
      },
      async cancelJob() { return { ok: true }; },
      async shutdown() { return { ok: true }; },
    }),
  });

  // Attempt 1: seg0 completes & caches, seg1 disconnects -> waiting_worker
  const run1 = runner.startRun({ workflowId: wf.id }).run;
  const paused = await runner.waitForRun(run1.id, 5000);
  assert.equal(paused.run.status, "waiting_worker", paused.run.error);
  assert.equal(paused.run.nodeStates.mt.outputs.completedSegmentCount, 1);
  assert.equal(paused.run.nodeStates.mt.outputs.totalSegmentCount, 3);
  assert.deepEqual(paused.run.nodeStates.mt.outputs.requiredCapabilities, ["minimax_h3"]);

  // Resume: seg0 hits checkpoint cache, seg1 & seg2 complete, concat + lossless audio mux
  const done = await runner.waitForRun(runner.resumeRun({ runId: run1.id }).run.id, 5000);
  assert.equal(done.run.status, "completed", done.run.error);
  assert.equal(submitted.length, 4); // seg0(ok), seg1(fail), seg1(ok), seg2(ok)
  assert.equal(done.run.nodeStates.mt.outputs.segmentCount, 3);
  assert.equal(done.run.nodeStates.mt.outputs.cachedSegmentCount, 1);
  assert.equal(done.run.nodeStates.mt.outputs.audioMuxed, true);
  assert.equal(concatCalls.length, 1);
  assert.equal(concatCalls[0].length, 3);
  assert.equal(muxCalls.length, 1);
  assert.equal(muxCalls[0].audioSourcePath, drvVid);

  for (const call of submitted) {
    assert.equal(call.taskType, "motion_transfer");
    assert.equal(call.params.engine, "minimax_h3");
    assert.equal(call.params.fps, 24);
    assert.equal(call.params.refImageCount, 9);
    assert.ok(call.params.prompt.includes("<Video 1>"), "guardrail must reference <Video 1>");
    assert.ok(call.params.prompt.includes("anime stage spotlight"));
    assert.equal(call.params.hasStartRefImage, undefined);
    assert.equal(call.files.startRefImage, undefined);
    // P1-1: Runner sends exact unaligned 24fps frame count (NOT pre-aligned 5+17*k) so Worker pads tail statically & trims back without A/V drift
    assert.ok(
      call.params.targetOutFrames >= 100 && call.params.targetOutFrames <= 120,
      `expected exact ~4.67s*24=112 unaligned frames, got ${call.params.targetOutFrames}`
    );
    // Exact 9 multipart image keys: character, auxCharacter, auxCharacter_1..7
    const expectedKeys = [
      "character",
      "auxCharacter",
      "auxCharacter_1",
      "auxCharacter_2",
      "auxCharacter_3",
      "auxCharacter_4",
      "auxCharacter_5",
      "auxCharacter_6",
      "auxCharacter_7",
    ];
    for (let k = 0; k < expectedKeys.length; k += 1) {
      assert.equal(call.files[expectedKeys[k]], imgs[k], `Expected ${expectedKeys[k]} to map to imgs[${k}]`);
    }
    assert.equal(call.files.auxCharacter_8, undefined, "Must cap total reference images at 9");
  }

  // Multi-file aggregate size > 95 MiB preflight check on non-loopback Tunnel URL
  store.updateSettings({ remoteWorkerUrl: "https://h3-demo.trycloudflare.com" });
  const bigA = path.join(dir, "big_a.png");
  const bigB = path.join(dir, "big_b.png");
  const bigVid = path.join(dir, "big_drv.mp4");
  // 3 files x 35 MiB = 105 MiB > 95 MiB (each individually < 95 MiB!)
  for (const fp of [bigA, bigB, bigVid]) {
    const fd = fs.openSync(fp, "w");
    fs.ftruncateSync(fd, 35 * 1024 * 1024);
    fs.closeSync(fd);
  }
  let oversizeHealthCalls = 0;
  const oversizeRunner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        oversizeHealthCalls += 1;
        return { ok: true, gpuName: "NVIDIA L4", capabilities: ["minimax_h3"] };
      },
    }),
  });
  const wfOversize = wfStore.saveWorkflow({
    name: "H3 Oversize Multi-File Preflight",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [bigA] } } },
      { id: "c2", type: "media", position: { x: 0, y: 100 }, data: { config: { mediaPaths: [bigB] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 200 }, data: { config: { videoPath: bigVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 100 }, data: { config: { engine: "minimax_h3", autoSplit: false, precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "c2", sourceHandle: "image", target: "mt", targetHandle: "auxCharacter" },
      { id: "e3", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });
  const ovRes = await oversizeRunner.waitForRun(oversizeRunner.startRun({ workflowId: wfOversize.id }).run.id, 5000);
  assert.equal(ovRes.run.status, "failed");
  assert.equal(ovRes.run.errorCode, "REMOTE_PAYLOAD_TOO_LARGE");
  assert.equal(oversizeHealthCalls, 0, "Aggregate 95 MiB preflight must fail before healthCheck/submitJob");
});

test("minimax_h3_video runner: r2v (multi refImages + refVideo + refAudio + 95 MiB preflight + separate audio download & cache check), flf2v (valid + missing endFrame error), and i2v", async (t) => {
  const submitted = [];
  const downloadKinds = [];

  const { dir, store, workflowStore, runner } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA A100-SXM4-40GB", vramTotalGb: 40, capabilities: ["minimax_h3"] };
      },
      async submitJob({ taskType, idempotencyKey, params, files }) {
        const jobId = `rj_h3v_${submitted.length + 1}`;
        submitted.push({ jobId, taskType, idempotencyKey, params, files: { ...files } });
        return { jobId, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return {
          jobId,
          status: "completed",
          progress: 100,
          runtimeSec: 18,
          hasAudio: true,
          outputMeta: {
            filename: "out_h3.mp4",
            mimeType: "video/mp4",
            sha256: crypto.createHash("sha256").update(`primary:${jobId}`).digest("hex"),
            hasAudio: true,
            audioFilename: "out_h3_audio.flac",
            audioMimeType: "audio/flac",
            audioSha256: crypto.createHash("sha256").update(`audio:${jobId}`).digest("hex"),
          },
        };
      },
      async downloadArtifact(jobId, destPath, { kind = "primary" } = {}) {
        downloadKinds.push({ jobId, kind, destPath });
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const buf = Buffer.from(`${kind}:${jobId}`);
        fs.writeFileSync(destPath, buf);
        return {
          path: destPath,
          bytes: buf.length,
          sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        };
      },
      async cancelJob() { return { ok: true }; },
      async shutdown() { return { ok: true }; },
    }),
  });
  store.updateSettings({ remoteWorkerAllowedGpus: ["L4", "A100", "G4"] });

  const img1 = path.join(dir, "ref1.png");
  const img2 = path.join(dir, "ref2.png");
  const refVid = path.join(dir, "ref_motion.mp4");
  const refAud = path.join(dir, "ref_voice.wav");
  fs.writeFileSync(img1, Buffer.from("img1"));
  fs.writeFileSync(img2, Buffer.from("img2"));
  fs.writeFileSync(refVid, Buffer.from("ref-vid"));
  fs.writeFileSync(refAud, Buffer.from("ref-aud"));

  // 1. r2v mode: refImages + refVideo + refAudio + primary video + separated audio track + getOutputFilePaths cache check
  const wfR2v = workflowStore.saveWorkflow({
    name: "H3 R2V Full Test",
    nodes: [
      { id: "p", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "<Image 1> talking in rain" } } },
      { id: "m", type: "media", position: { x: 0, y: 100 }, data: { config: { mediaPaths: [img1, img2], mode: "list" } } },
      { id: "v", type: "video_input", position: { x: 0, y: 200 }, data: { config: { videoPath: refVid, precompress: false } } },
      { id: "s", type: "prompt", position: { x: 0, y: 300 }, data: { config: { text: "unused" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 260, y: 120 }, data: { config: { mode: "r2v", resolution: "576p", durationSec: 8, stepsMode: "turbo_4", latentUpscale: true, precompress: false } } },
      { id: "out_v", type: "output", position: { x: 520, y: 80 }, data: { config: { label: "Video" } } },
      { id: "out_a", type: "output", position: { x: 520, y: 220 }, data: { config: { label: "Audio" } } },
    ],
    edges: [
      { id: "e1", source: "p", sourceHandle: "out", target: "h3", targetHandle: "prompt" },
      { id: "e2", source: "m", sourceHandle: "images", target: "h3", targetHandle: "refImages" },
      { id: "e3", source: "v", sourceHandle: "video", target: "h3", targetHandle: "refVideo" },
      { id: "e4", source: "h3", sourceHandle: "video", target: "out_v", targetHandle: "media" },
      { id: "e5", source: "h3", sourceHandle: "audio", target: "out_a", targetHandle: "media" },
    ],
  });

  // Also test refAudio wired via bgm_gen output (or tts/sfx audio output) -> let's inject a completed bgm_gen node or test with a direct mock audio node via sfx/bgm
  const rR2v = await runner.waitForRun(runner.startRun({ workflowId: wfR2v.id }).run.id, 5000);
  assert.equal(rR2v.run.status, "completed", rR2v.run.error);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].taskType, "minimax_h3_video");
  assert.equal(submitted[0].params.mode, "r2v");
  assert.equal(submitted[0].params.durationSec, 8);
  assert.equal(submitted[0].params.refImageCount, 2);
  assert.equal(submitted[0].files.refImage_0, img1);
  assert.equal(submitted[0].files.refImage_1, img2);
  assert.equal(submitted[0].files.refVideo, refVid);

  const h3Out = rR2v.run.nodeStates.h3.outputs;
  assert.ok(h3Out.video && fs.existsSync(h3Out.video));
  assert.ok(h3Out.audio && fs.existsSync(h3Out.audio));
  assert.ok(h3Out.audio.endsWith(".flac"), `Expected .flac audio output, got ${h3Out.audio}`);
  assert.deepEqual(
    downloadKinds.map((d) => d.kind),
    ["primary", "audio"]
  );
  assert.equal(rR2v.run.nodeStates.out_a.outputs.mediaType, "audio");
  assert.equal(workflowStore.isRecordedWorkflowMedia(h3Out.audio), true);

  // Cache hit when both video & audio exist
  const rR2vCached = await runner.waitForRun(runner.startRun({ workflowId: wfR2v.id }).run.id, 5000);
  assert.equal(rR2vCached.run.status, "completed");
  assert.equal(rR2vCached.run.nodeStates.h3.cached, true);
  assert.equal(submitted.length, 1);

  // Deleting separated audio file MUST invalidate cache (proves getOutputFilePaths tracks outputs.audio!)
  fs.unlinkSync(h3Out.audio);
  const rR2vMiss = await runner.waitForRun(runner.startRun({ workflowId: wfR2v.id }).run.id, 5000);
  assert.equal(rR2vMiss.run.status, "completed");
  assert.equal(rR2vMiss.run.nodeStates.h3.cached, false);
  assert.equal(submitted.length, 2);

  // 1b. r2v with refAudio wired from a bgm_gen node + 95 MiB preflight on non-loopback URL
  const wfR2vAudio = workflowStore.saveWorkflow({
    name: "H3 R2V With refAudio",
    nodes: [
      { id: "m", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [img1], mode: "list" } } },
      { id: "bgm", type: "bgm_gen", position: { x: 0, y: 120 }, data: { config: { prompt: "voice ref" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 260, y: 60 }, data: { config: { mode: "r2v", prompt: "speak clearly", precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "m", sourceHandle: "images", target: "h3", targetHandle: "refImages" },
      { id: "e2", source: "bgm", sourceHandle: "audio", target: "h3", targetHandle: "refAudio" },
    ],
  });
  // Use a dedicated runner whose healthCheck supports both bgm_gen and minimax_h3
  const r2vAudioSubmitted = [];
  const r2vAudioRunner = new FlowWorkflowRunner({
    store,
    workflowStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA A100", vramTotalGb: 40, capabilities: ["bgm_gen", "minimax_h3"] };
      },
      async submitJob({ taskType, params, files }) {
        const jobId = `rj_ra_${r2vAudioSubmitted.length + 1}_${taskType}`;
        r2vAudioSubmitted.push({ jobId, taskType, params, files: { ...files } });
        return { jobId, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        const isBgm = jobId.includes("bgm_gen");
        return {
          jobId,
          status: "completed",
          progress: 100,
          runtimeSec: 5,
          outputMeta: isBgm
            ? { filename: "ref.wav", mimeType: "audio/wav" }
            : { filename: "vid.mp4", mimeType: "video/mp4", hasAudio: true, audioFilename: "aud.wav", audioMimeType: "audio/wav" },
        };
      },
      async downloadArtifact(jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from(`data:${jobId}`));
        return { path: destPath, bytes: 12 };
      },
      async cancelJob() { return { ok: true }; },
      async shutdown() { return { ok: true }; },
    }),
  });
  const rRa = await r2vAudioRunner.waitForRun(r2vAudioRunner.startRun({ workflowId: wfR2vAudio.id }).run.id, 5000);
  assert.equal(rRa.run.status, "completed", rRa.run.error);
  const h3SubWithAudio = r2vAudioSubmitted.find((j) => j.taskType === "minimax_h3_video");
  assert.ok(h3SubWithAudio.files.refAudio, "r2v must upload wired refAudio file");
  assert.equal(h3SubWithAudio.files.refImage_0, img1);

  // 1c. r2v 95 MiB preflight rejection on non-loopback URL
  const hugeRef1 = path.join(dir, "huge_ref1.png");
  const hugeRef2 = path.join(dir, "huge_ref2.mp4");
  for (const fp of [hugeRef1, hugeRef2]) {
    const fd = fs.openSync(fp, "w");
    fs.ftruncateSync(fd, 50 * 1024 * 1024); // 2 * 50 = 100 MiB > 95 MiB
    fs.closeSync(fd);
  }
  store.updateSettings({ remoteWorkerUrl: "https://h3-r2v.trycloudflare.com" });
  const wfR2vBig = workflowStore.saveWorkflow({
    name: "H3 R2V Oversize",
    nodes: [
      { id: "m", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [hugeRef1], mode: "list" } } },
      { id: "v", type: "video_input", position: { x: 0, y: 100 }, data: { config: { videoPath: hugeRef2, precompress: false } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 240, y: 50 }, data: { config: { mode: "r2v", precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "m", sourceHandle: "images", target: "h3", targetHandle: "refImages" },
      { id: "e2", source: "v", sourceHandle: "video", target: "h3", targetHandle: "refVideo" },
    ],
  });
  const rBig = await runner.waitForRun(runner.startRun({ workflowId: wfR2vBig.id }).run.id, 5000);
  assert.equal(rBig.run.status, "failed");
  assert.equal(rBig.run.errorCode, "REMOTE_PAYLOAD_TOO_LARGE");
  store.updateSettings({ remoteWorkerUrl: "http://127.0.0.1:8788" });

  // 2. flf2v mode: startFrame + endFrame succeeds; missing endFrame fails cleanly with INVALID_ARGUMENT
  const wfFlf2vOk = workflowStore.saveWorkflow({
    name: "H3 FLF2V Valid",
    nodes: [
      { id: "m1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [img1], mode: "single" } } },
      { id: "m2", type: "media", position: { x: 0, y: 100 }, data: { config: { mediaPaths: [img2], mode: "single" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 240, y: 50 }, data: { config: { mode: "flf2v", prompt: "smooth morph", stepsMode: "turbo_8" } } },
    ],
    edges: [
      { id: "e1", source: "m1", sourceHandle: "image", target: "h3", targetHandle: "startFrame" },
      { id: "e2", source: "m2", sourceHandle: "image", target: "h3", targetHandle: "endFrame" },
    ],
  });
  const rFlfOk = await runner.waitForRun(runner.startRun({ workflowId: wfFlf2vOk.id }).run.id, 5000);
  assert.equal(rFlfOk.run.status, "completed", rFlfOk.run.error);
  const flfSub = submitted[submitted.length - 1];
  assert.equal(flfSub.params.mode, "flf2v");
  assert.equal(flfSub.params.stepsMode, "turbo_8");
  assert.equal(flfSub.files.startFrame, img1);
  assert.equal(flfSub.files.endFrame, img2);

  const wfFlf2vMissingEnd = workflowStore.saveWorkflow({
    name: "H3 FLF2V Missing EndFrame",
    nodes: [
      { id: "m1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [img1], mode: "single" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 240, y: 0 }, data: { config: { mode: "flf2v", prompt: "morph" } } },
    ],
    edges: [{ id: "e1", source: "m1", sourceHandle: "image", target: "h3", targetHandle: "startFrame" }],
  });
  const subCountBefore = submitted.length;
  const rFlfErr = await runner.waitForRun(runner.startRun({ workflowId: wfFlf2vMissingEnd.id }).run.id, 5000);
  assert.equal(rFlfErr.run.status, "failed");
  assert.equal(rFlfErr.run.errorCode, "INVALID_ARGUMENT");
  assert.match(rFlfErr.run.error, /endFrame|尾帧/);
  assert.equal(submitted.length, subCountBefore, "Missing endFrame must fail before calling remote worker");

  // 3. i2v mode
  const wfI2v = workflowStore.saveWorkflow({
    name: "H3 I2V Valid",
    nodes: [
      { id: "m1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [img1], mode: "single" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 240, y: 0 }, data: { config: { mode: "i2v", prompt: "gentle breeze", stepsMode: "native_20" } } },
    ],
    edges: [{ id: "e1", source: "m1", sourceHandle: "image", target: "h3", targetHandle: "startFrame" }],
  });
  const rI2v = await runner.waitForRun(runner.startRun({ workflowId: wfI2v.id }).run.id, 5000);
  assert.equal(rI2v.run.status, "completed", rI2v.run.error);
  const i2vSub = submitted[submitted.length - 1];
  assert.equal(i2vSub.params.mode, "i2v");
  assert.equal(i2vSub.params.stepsMode, "native_20");
  assert.equal(i2vSub.files.startFrame, img1);
  assert.equal(i2vSub.files.endFrame, undefined);
});

test("GPU_VRAM_OR_RAM_INSUFFICIENT fail-fast propagation: health preflight (submitCount=0) and synchronous POST /v1/jobs 400", async (t) => {
  let submitCount = 0;
  let healthPayload = {
    ok: true,
    gpuName: "Tesla T4",
    vramTotalGb: 15.0,
    vramFreeGb: 14.5,
    systemRamGb: 12.7,
    capabilities: ["minimax_h3"],
    minimaxH3HardwareOk: false,
  };
  let rejectSyncOnSubmit = false;
  const mockServer = http.createServer((req, res) => {
    if (req.url === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(healthPayload));
      return;
    }
    if (req.url === "/v1/jobs" && req.method === "POST") {
      submitCount += 1;
      req.resume();
      req.on("end", () => {
        if (rejectSyncOnSubmit) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              errorCode: "GPU_VRAM_OR_RAM_INSUFFICIENT",
              error: "[GPU_VRAM_OR_RAM_INSUFFICIENT] 同步硬件预检拒绝：RAM 不足 24 GB",
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jobId: "job_t4_fail", status: "queued" }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockServer.close(resolve)));
  const addr = mockServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Verify RemoteWorkerClient.healthCheck() preserves minimaxH3HardwareOk & systemRamGb
  const probeClient = new RemoteWorkerClient({ url: baseUrl, token: "tok_t4_failfast" });
  const h = await probeClient.healthCheck();
  assert.equal(h.minimaxH3HardwareOk, false);
  assert.equal(h.systemRamGb, 12.7);

  const { store, workflowStore, runner } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: (opts) => new RemoteWorkerClient({ ...opts, pollIntervalMs: 10 }),
  });
  store.updateSettings({
    remoteWorkerUrl: baseUrl,
    remoteWorkerToken: "tok_t4_failfast",
    remoteWorkerAllowedGpus: ["T4", "L4"],
  });

  const wf = workflowStore.saveWorkflow({
    name: "H3 Hardware Fail-Fast",
    nodes: [
      { id: "h3", type: "minimax_h3_video", position: { x: 0, y: 0 }, data: { config: { mode: "r2v", prompt: "test fail fast" } } },
    ],
    edges: [],
  });

  // 2. T4 / minimaxH3HardwareOk=false -> Runner fails fast BEFORE submitJob (submitCount === 0)
  const waitedT4 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(waitedT4.run.status, "failed", "Must fail immediately, never waiting_worker");
  assert.equal(waitedT4.run.errorCode, "GPU_VRAM_OR_RAM_INSUFFICIENT");
  assert.equal(waitedT4.run.nodeStates.h3.status, "failed");
  assert.equal(waitedT4.run.nodeStates.h3.errorCode, "GPU_VRAM_OR_RAM_INSUFFICIENT");
  assert.equal(submitCount, 0, "Runner must fail fast after /v1/health without calling submitJob");

  // 3. L4 with low system RAM (vramTotalGb=24, minimaxH3HardwareOk=false) -> still fails fast before submitJob
  healthPayload = {
    ok: true,
    gpuName: "NVIDIA L4",
    vramTotalGb: 24.0,
    vramFreeGb: 22.0,
    systemRamGb: 16.0,
    capabilities: ["minimax_h3"],
    minimaxH3HardwareOk: false,
  };
  const waitedLowRam = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(waitedLowRam.run.status, "failed");
  assert.equal(waitedLowRam.run.errorCode, "GPU_VRAM_OR_RAM_INSUFFICIENT");
  assert.equal(submitCount, 0);

  // 4. Synchronous HTTP 400 GPU_VRAM_OR_RAM_INSUFFICIENT from POST /v1/jobs (e.g. legacy health omitting minimaxH3HardwareOk)
  healthPayload = {
    ok: true,
    gpuName: "NVIDIA L4",
    vramTotalGb: 24.0,
    vramFreeGb: 22.0,
    capabilities: ["minimax_h3"],
  };
  rejectSyncOnSubmit = true;
  const waitedSync400 = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(waitedSync400.run.status, "failed");
  assert.equal(waitedSync400.run.errorCode, "GPU_VRAM_OR_RAM_INSUFFICIENT");
  assert.equal(submitCount, 1, "POST /v1/jobs sync 400 must fail fast without retrying");
});

test("P1-1 & P2-1: MiniMax-H3 4.0s segment forwards exact targetOutFrames=96 and wan22_animate normalizes 576p/768p to 480p/720p", async (t) => {
  const dir = makeTempDir("gf-p1p2-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FlowStore(dir);
  store.updateSettings({
    remoteWorkerUrl: "http://127.0.0.1:8788",
    remoteWorkerToken: "tok_p1p2",
    remoteWorkerAllowedGpus: ["L4"],
  });
  const wfStore = new FlowWorkflowStore(dir);
  const charImg = path.join(dir, "char.png");
  const drvVid = path.join(dir, "dance_8s.mp4");
  fs.writeFileSync(charImg, Buffer.from("png"));
  fs.writeFileSync(drvVid, Buffer.from("mp4"));

  const submitted = [];
  const runner = new FlowWorkflowRunner({
    store,
    workflowStore: wfStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    sceneCutDetector: async () => ({ duration: 8.0, hasAudio: false, width: 864, height: 480, sceneCuts: [4.0], motionCurve: [] }),
    videoSlicer: async ({ outputPath, startSec, durationSec }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`slice:${startSec}:${durationSec}`));
      return { outputPath, startSec, durationSec, bytes: 16 };
    },
    videoConcatenator: async ({ outputPath, videoPaths }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(`concat:${videoPaths.length}`));
      return { outputPath, engine: "mock", clipCount: videoPaths.length };
    },
    videoPrecompressor: async ({ inputPath }) => ({ outputPath: inputPath }),
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        return { ok: true, gpuName: "NVIDIA L4", vramTotalGb: 24, systemRamGb: 53, minimaxH3HardwareOk: true, capabilities: ["minimax_h3", "motion_transfer"] };
      },
      async submitJob({ params }) {
        submitted.push(params);
        return { jobId: `j_${submitted.length}`, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return { jobId, status: "completed", progress: 100, runtimeSec: 2, outputMeta: { mimeType: "video/mp4" } };
      },
      async downloadArtifact(_jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("mp4-out"));
        return { path: destPath, bytes: 7 };
      },
      async cancelJob() { return { ok: true }; },
      async shutdown() { return { ok: true }; },
    }),
  });

  // 1. MiniMax-H3 two 4.0s segments -> exact targetOutFrames=96 (NOT 107 or 90)
  const wfH3 = wfStore.saveWorkflow({
    name: "H3 4s Exact Frame Count",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 100 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 50 }, data: { config: { engine: "minimax_h3", maxSegmentSec: 5, autoSplit: true, preserveAudio: false, precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });
  const rH3 = await runner.waitForRun(runner.startRun({ workflowId: wfH3.id }).run.id, 5000);
  assert.equal(rH3.run.status, "completed", rH3.run.error);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].targetOutFrames, 96);
  assert.equal(submitted[1].targetOutFrames, 96);

  // 2. wan22_animate with resolution="768p" -> normalized to "720p"; resolution="576p" -> normalized to "480p"
  const wfWan768 = wfStore.saveWorkflow({
    name: "Wan 768p Normalize",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 100 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 50 }, data: { config: { engine: "wan22_animate", resolution: "768p", autoSplit: false, preserveAudio: false, precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });
  const rWan768 = await runner.waitForRun(runner.startRun({ workflowId: wfWan768.id }).run.id, 5000);
  assert.equal(rWan768.run.status, "completed", rWan768.run.error);
  assert.equal(submitted[submitted.length - 1].resolution, "720p");

  const wfWan576 = wfStore.saveWorkflow({
    name: "Wan 576p Normalize",
    nodes: [
      { id: "c1", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charImg] } } },
      { id: "v1", type: "video_input", position: { x: 0, y: 100 }, data: { config: { videoPath: drvVid, precompress: false } } },
      { id: "mt", type: "motion_transfer", position: { x: 240, y: 50 }, data: { config: { engine: "wan22_animate", resolution: "576p", autoSplit: false, preserveAudio: false, precompress: false } } },
    ],
    edges: [
      { id: "e1", source: "c1", sourceHandle: "image", target: "mt", targetHandle: "character" },
      { id: "e2", source: "v1", sourceHandle: "video", target: "mt", targetHandle: "drivingVideo" },
    ],
  });
  const rWan576 = await runner.waitForRun(runner.startRun({ workflowId: wfWan576.id }).run.id, 5000);
  assert.equal(rWan576.run.status, "completed", rWan576.run.error);
  assert.equal(submitted[submitted.length - 1].resolution, "480p");
});

test("bgm_gen dual-engine (ACE-Step 1.5 default + DiffRhythm 2) schema, ports, fingerprint isolation, runner execution & oversize refAudio preflight", async (t) => {
  // 1. Schema defaults & extended values + STATIC_PORT_SPECS.bgm_gen ports
  const bgmDefault = BgmGenConfigSchema.parse({});
  assert.deepEqual(bgmDefault, {
    engine: "acestep_15",
    prompt: "",
    durationSec: 15,
    instrumental: true,
    tags: "",
    lyrics: "",
    bpm: null,
    vocalLanguage: "auto",
    seed: null,
  });

  const bgmDr2 = BgmGenConfigSchema.parse({
    engine: "diffrhythm_2",
    durationSec: 210,
    instrumental: false,
    lyrics: "[verse]\nHello world",
    bpm: 128,
    vocalLanguage: "ja",
  });
  assert.equal(bgmDr2.engine, "diffrhythm_2");
  assert.equal(bgmDr2.durationSec, 210);
  assert.equal(bgmDr2.instrumental, false);
  assert.equal(bgmDr2.bpm, 128);
  assert.equal(bgmDr2.vocalLanguage, "ja");

  const bgmPorts = getNodePortSpec({ type: "bgm_gen", data: { config: bgmDefault } });
  assert.deepEqual(
    bgmPorts.inputs.map((p) => ({ id: p.id, type: p.type })),
    [
      { id: "prompt", type: "text" },
      { id: "lyrics", type: "text" },
      { id: "refAudio", type: "audio" },
    ]
  );
  assert.deepEqual(
    bgmPorts.outputs.map((p) => ({ id: p.id, type: p.type })),
    [{ id: "audio", type: "audio" }]
  );

  // 2. Fingerprint backward-compatibility & isolation
  const { dir, store, workflowStore, runner: fpRunner } = setupRunnerEnv(t);
  const fpOf = (node, edges = [], upstreamOutputs = {}) => {
    const wf = { id: "wf_bgm_fp", name: "bgm_fp", nodes: [node], edges };
    const resolvedOutputs = new Map(Object.entries(upstreamOutputs));
    const resolvedFps = new Map();
    for (const k of Object.keys(upstreamOutputs)) resolvedFps.set(k, `fp_${k}`);
    return fpRunner._computeNodeFingerprint(node, wf, resolvedOutputs, resolvedFps);
  };

  const legacyBgmNode = {
    id: "bgm",
    type: "bgm_gen",
    data: {
      config: {
        prompt: "anime synth pop",
        durationSec: 15,
        instrumental: true,
        tags: "j-pop",
        seed: null,
      },
    },
  };
  const newDefaultBgmNode = {
    id: "bgm",
    type: "bgm_gen",
    data: {
      config: {
        engine: "acestep_15",
        prompt: "anime synth pop",
        durationSec: 15,
        instrumental: true,
        tags: "j-pop",
        lyrics: "",
        bpm: null,
        vocalLanguage: "auto",
        seed: null,
      },
    },
  };
  const fpLegacy = fpOf(legacyBgmNode);
  assert.equal(
    fpOf(newDefaultBgmNode),
    fpLegacy,
    "Default acestep_15 config must stay 100% fingerprint-compatible with legacy bgm_gen config"
  );

  // Switching to diffrhythm_2 changes fingerprint
  const dr2BgmNode = {
    id: "bgm",
    type: "bgm_gen",
    data: {
      config: {
        ...newDefaultBgmNode.data.config,
        engine: "diffrhythm_2",
      },
    },
  };
  assert.notEqual(fpOf(dr2BgmNode), fpLegacy, "Switching to diffrhythm_2 must change fingerprint");

  // Both acestep_15 and diffrhythm_2 with instrumental=true ignore inactive wired lyrics edge
  const lyricsEdge = [
    { id: "e_lrc", source: "p_lrc", sourceHandle: "out", target: "bgm", targetHandle: "lyrics" },
  ];
  assert.equal(
    fpOf(newDefaultBgmNode, lyricsEdge, { p_lrc: { out: "[verse]\nIgnored lyrics" } }),
    fpLegacy,
    "acestep_15 instrumental=true must ignore inactive lyrics edge in fingerprint"
  );
  const fpDr2Inst = fpOf(dr2BgmNode);
  assert.equal(
    fpOf(dr2BgmNode, lyricsEdge, { p_lrc: { out: "[verse]\nIgnored DR2 lyrics" } }),
    fpDr2Inst,
    "diffrhythm_2 instrumental=true must also ignore inactive lyrics edge in fingerprint"
  );

  // 3. Real Runner execution: acestep_15 with wired lyrics override + bpm + vocalLanguage + refAudio
  let healthCalls = 0;
  const submitted = [];
  let oversizedRefDownload = false;
  const refSfxVid = path.join(dir, "ref_sfx_src.mp4");
  fs.writeFileSync(refSfxVid, Buffer.from("mp4-sfx-src"));

  const bgmRunner = new FlowWorkflowRunner({
    store,
    workflowStore,
    jobRunner: { enqueue() { throw new Error("unexpected"); }, waitForJob: async () => ({}) },
    remoteWorkerClientFactory: () => ({
      async healthCheck() {
        healthCalls += 1;
        return { ok: true, gpuName: "NVIDIA L4", vramTotalGb: 24, capabilities: ["bgm_gen", "sfx_gen"] };
      },
      async submitJob({ taskType, idempotencyKey, params, files }) {
        const jobId = `rj_bgm_${submitted.length + 1}_${taskType}`;
        submitted.push({ jobId, taskType, idempotencyKey, params, files: { ...files } });
        return { jobId, status: "queued" };
      },
      async pollJobUntilDone(jobId) {
        return {
          jobId,
          status: "completed",
          progress: 100,
          runtimeSec: 4,
          outputMeta: { filename: "out.wav", mimeType: "audio/wav" },
        };
      },
      async downloadArtifact(jobId, destPath) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        if (oversizedRefDownload && jobId.includes("sfx_gen")) {
          const fd = fs.openSync(destPath, "w");
          fs.ftruncateSync(fd, CLOUDFLARE_MAX_UPLOAD_BYTES + 1024 * 1024);
          fs.closeSync(fd);
          return { path: destPath, bytes: CLOUDFLARE_MAX_UPLOAD_BYTES + 1024 * 1024, sha256: "big", mimeType: "audio/wav" };
        }
        fs.writeFileSync(destPath, Buffer.from(`wav:${jobId}`));
        return { path: destPath, bytes: 12, sha256: "ok", mimeType: "audio/wav" };
      },
      async cancelJob() { return { ok: true }; },
      async shutdown() { return { ok: true }; },
    }),
  });
  t.after(() => bgmRunner.shutdown());

  const wfAceVocal = workflowStore.saveWorkflow({
    name: "ACE-Step 1.5 Vocal + RefAudio",
    nodes: [
      { id: "p_style", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "upbeat city pop" } } },
      { id: "p_lyrics", type: "prompt", position: { x: 0, y: 100 }, data: { config: { text: "[verse]\n夜の街を駆け抜けて" } } },
      { id: "v_src", type: "video_input", position: { x: 0, y: 200 }, data: { config: { videoPath: refSfxVid, precompress: false } } },
      { id: "sfx_ref", type: "sfx_gen", position: { x: 200, y: 200 }, data: { config: { prompt: "synth chord ref" } } },
      {
        id: "bgm",
        type: "bgm_gen",
        position: { x: 420, y: 80 },
        data: {
          config: {
            engine: "acestep_15",
            prompt: "fallback prompt",
            lyrics: "fallback config lyrics",
            instrumental: false,
            durationSec: 60,
            bpm: 128,
            vocalLanguage: "ja",
            tags: "city-pop, funk",
            seed: 77,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "p_style", sourceHandle: "out", target: "bgm", targetHandle: "prompt" },
      { id: "e2", source: "p_lyrics", sourceHandle: "out", target: "bgm", targetHandle: "lyrics" },
      { id: "e3", source: "v_src", sourceHandle: "video", target: "sfx_ref", targetHandle: "video" },
      { id: "e4", source: "sfx_ref", sourceHandle: "audio", target: "bgm", targetHandle: "refAudio" },
    ],
  });

  const rAce = await bgmRunner.waitForRun(bgmRunner.startRun({ workflowId: wfAceVocal.id }).run.id, 5000);
  assert.equal(rAce.run.status, "completed", rAce.run.error);
  const aceSub = submitted.find((s) => s.taskType === "bgm_gen");
  assert.ok(aceSub, "Expected bgm_gen submission for acestep_15");
  assert.equal(aceSub.params.engine, "acestep_15");
  assert.equal(aceSub.params.prompt, "upbeat city pop");
  assert.equal(aceSub.params.lyrics, "[verse]\n夜の街を駆け抜けて", "Wired lyrics port must override config.lyrics");
  assert.equal(aceSub.params.instrumental, false);
  assert.equal(aceSub.params.bpm, 128);
  assert.equal(aceSub.params.vocalLanguage, "ja");
  assert.equal(aceSub.params.durationSec, 60);
  assert.equal(aceSub.params.seed, 77);
  assert.equal(aceSub.files.refAudio, rAce.run.nodeStates.sfx_ref.outputs.audio);

  // 4. DiffRhythm 2 normal execution (with lyrics + style prompt + refAudio)
  const wfDr2Ok = workflowStore.saveWorkflow({
    name: "DiffRhythm 2 Valid Run",
    nodes: [
      { id: "v_src", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: refSfxVid, precompress: false } } },
      { id: "sfx_ref", type: "sfx_gen", position: { x: 200, y: 0 }, data: { config: { prompt: "acoustic guitar ref" } } },
      {
        id: "bgm_dr2",
        type: "bgm_gen",
        position: { x: 420, y: 0 },
        data: {
          config: {
            engine: "diffrhythm_2",
            prompt: "warm indie folk ballad",
            tags: "acoustic, vocal",
            instrumental: false,
            lyrics: "[verse]\nWalking through the autumn rain",
            durationSec: 45,
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "v_src", sourceHandle: "video", target: "sfx_ref", targetHandle: "video" },
      { id: "e2", source: "sfx_ref", sourceHandle: "audio", target: "bgm_dr2", targetHandle: "refAudio" },
    ],
  });
  const rDr2Ok = await bgmRunner.waitForRun(bgmRunner.startRun({ workflowId: wfDr2Ok.id }).run.id, 5000);
  assert.equal(rDr2Ok.run.status, "completed", rDr2Ok.run.error);
  const dr2Sub = submitted[submitted.length - 1];
  assert.equal(dr2Sub.taskType, "bgm_gen");
  assert.equal(dr2Sub.params.engine, "diffrhythm_2");
  assert.equal(dr2Sub.params.prompt, "warm indie folk ballad");
  assert.equal(dr2Sub.params.lyrics, "[verse]\nWalking through the autumn rain");
  assert.equal(dr2Sub.files.refAudio, rDr2Ok.run.nodeStates.sfx_ref.outputs.audio);

  // 4b. DiffRhythm 2 with only tags (no prompt, no lyrics) succeeds (P1-3 alignment with error message)
  const wfDr2TagsOnly = workflowStore.saveWorkflow({
    name: "DiffRhythm 2 Tags Only",
    nodes: [
      {
        id: "bgm_dr2_tags",
        type: "bgm_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            engine: "diffrhythm_2",
            prompt: "",
            tags: "j-pop, anime",
            instrumental: false,
            lyrics: "",
            durationSec: 20,
          },
        },
      },
    ],
    edges: [],
  });
  const rDr2TagsOnly = await bgmRunner.waitForRun(bgmRunner.startRun({ workflowId: wfDr2TagsOnly.id }).run.id, 5000);
  assert.equal(rDr2TagsOnly.run.status, "completed", rDr2TagsOnly.run.error);

  // 4c. DiffRhythm 2 instrumental=true strips leftover lyrics & requires style hint
  const wfDr2InstWithLeftoverLyrics = workflowStore.saveWorkflow({
    name: "DiffRhythm 2 Instrumental Leftover Lyrics",
    nodes: [
      {
        id: "bgm_dr2_inst_bad",
        type: "bgm_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            engine: "diffrhythm_2",
            prompt: "",
            tags: "",
            instrumental: true,
            lyrics: "[verse]\nShould be ignored when instrumental=true",
          },
        },
      },
    ],
    edges: [],
  });
  const rDr2InstBad = await bgmRunner.waitForRun(
    bgmRunner.startRun({ workflowId: wfDr2InstWithLeftoverLyrics.id }).run.id,
    5000
  );
  assert.equal(rDr2InstBad.run.status, "failed");
  assert.equal(rDr2InstBad.run.errorCode, "INVALID_ARGUMENT");

  // 5. DiffRhythm 2 missing both lyrics and prompt throws clear Chinese INVALID_ARGUMENT before worker calls
  const wfDr2Invalid = workflowStore.saveWorkflow({
    name: "DiffRhythm 2 Missing Lyrics & Prompt",
    nodes: [
      {
        id: "bgm_bad",
        type: "bgm_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            engine: "diffrhythm_2",
            prompt: "",
            tags: "",
            lyrics: "",
            instrumental: false,
          },
        },
      },
    ],
    edges: [],
  });
  const healthBeforeBad = healthCalls;
  const subBeforeBad = submitted.length;
  const rDr2Bad = await bgmRunner.waitForRun(bgmRunner.startRun({ workflowId: wfDr2Invalid.id }).run.id, 5000);
  assert.equal(rDr2Bad.run.status, "failed");
  assert.equal(rDr2Bad.run.errorCode, "INVALID_ARGUMENT");
  assert.match(rDr2Bad.run.error, /DiffRhythm 2.*歌词/);
  assert.equal(healthCalls, healthBeforeBad, "Validation error must occur before healthCheck");
  assert.equal(submitted.length, subBeforeBad, "Validation error must occur before submitJob");

  // 6. bgm_gen oversize refAudio (>95 MiB) on non-loopback URL triggers REMOTE_PAYLOAD_TOO_LARGE before bgm healthCheck/submitJob
  oversizedRefDownload = true;
  store.updateSettings({ remoteWorkerUrl: "https://bgm-demo.trycloudflare.com" });
  const wfBgmOversize = workflowStore.saveWorkflow({
    name: "BGM Oversize RefAudio Preflight",
    nodes: [
      { id: "v_src", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: refSfxVid, precompress: false } } },
      { id: "sfx_big", type: "sfx_gen", position: { x: 200, y: 0 }, data: { config: { prompt: "generate huge wav ref" } } },
      {
        id: "bgm_big",
        type: "bgm_gen",
        position: { x: 420, y: 0 },
        data: { config: { engine: "acestep_15", prompt: "orchestral score", instrumental: true } },
      },
    ],
    edges: [
      { id: "e1", source: "v_src", sourceHandle: "video", target: "sfx_big", targetHandle: "video" },
      { id: "e2", source: "sfx_big", sourceHandle: "audio", target: "bgm_big", targetHandle: "refAudio" },
    ],
  });
  const healthBeforeBig1 = healthCalls;
  const subBeforeBig1 = submitted.length;
  const rBig1 = await bgmRunner.waitForRun(bgmRunner.startRun({ workflowId: wfBgmOversize.id }).run.id, 5000);
  assert.equal(rBig1.run.status, "failed");
  assert.equal(rBig1.run.errorCode, "REMOTE_PAYLOAD_TOO_LARGE");
  // Only sfx_big ran (1 healthCheck + 1 submitJob); bgm_big blocked BEFORE its own healthCheck/submitJob
  assert.equal(healthCalls - healthBeforeBig1, 1);
  assert.equal(submitted.length - subBeforeBig1, 1);
  assert.equal(submitted[submitted.length - 1].taskType, "sfx_gen");

  // Second run reuses cached sfx_big -> bgm_big fails immediately with 0 additional healthCheck/submitJob calls
  const healthBeforeBig2 = healthCalls;
  const subBeforeBig2 = submitted.length;
  const rBig2 = await bgmRunner.waitForRun(bgmRunner.startRun({ workflowId: wfBgmOversize.id }).run.id, 5000);
  assert.equal(rBig2.run.status, "failed");
  assert.equal(rBig2.run.errorCode, "REMOTE_PAYLOAD_TOO_LARGE");
  assert.equal(healthCalls, healthBeforeBig2);
  assert.equal(submitted.length, subBeforeBig2);
});

test("v1.4 Phase 2: effectiveSeed propagation (RemoteWorkerClient + FlowWorkflowRunner), seed bounds, real HTTP .flac multipart upload, and h3_c1.audio (.flac) -> h3_c2.refAudio voice lock", async (t) => {
  // 0. MinimaxH3VideoConfigSchema enforces 0..2147483647 seed range
  assert.equal(MinimaxH3VideoConfigSchema.parse({ seed: 0 }).seed, 0);
  assert.equal(MinimaxH3VideoConfigSchema.parse({ seed: 2147483647 }).seed, 2147483647);
  assert.throws(() => MinimaxH3VideoConfigSchema.parse({ seed: -1 }));
  assert.throws(() => MinimaxH3VideoConfigSchema.parse({ seed: 2147483648 }));

  // 1. RemoteWorkerClient.pollJobUntilDone extracts effectiveSeed (0..2147483647) & submitJob uploads .flac with audio/flac MIME
  const mockResponses = new Map([
    [
      "job_top_seed",
      {
        jobId: "job_top_seed",
        status: "completed",
        progress: 100,
        message: "Completed",
        runtimeSec: 4.2,
        effectiveSeed: 2147483647,
        outputMeta: { filename: "clip.mp4", mimeType: "video/mp4", effectiveSeed: 2147483647 },
      },
    ],
    [
      "job_meta_seed",
      {
        jobId: "job_meta_seed",
        status: "completed",
        progress: 100,
        message: "Completed",
        runtimeSec: 3.1,
        outputMeta: { filename: "clip2.mp4", mimeType: "video/mp4", effectiveSeed: 777888 },
      },
    ],
    [
      "job_oob_seed",
      {
        jobId: "job_oob_seed",
        status: "completed",
        progress: 100,
        message: "Completed",
        runtimeSec: 2.0,
        effectiveSeed: 2147483648,
        outputMeta: { filename: "clip3.mp4", mimeType: "video/mp4", effectiveSeed: 2147483648 },
      },
    ],
  ]);

  let capturedSubmitHeaders = null;
  let capturedSubmitBody = Buffer.alloc(0);

  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/jobs") {
      capturedSubmitHeaders = req.headers;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        capturedSubmitBody = Buffer.concat(chunks);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: "job_flac_upload", status: "queued", deduplicated: false }));
      });
      return;
    }
    const m = /^\/v1\/jobs\/([^/?]+)$/.exec(req.url || "");
    if (m && mockResponses.has(m[1])) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mockResponses.get(m[1])));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = srv.address().port;

  const realClient = new RemoteWorkerClient({
    url: `http://127.0.0.1:${port}`,
    token: "tok_seed_test",
  });
  const pollTop = await realClient.pollJobUntilDone("job_top_seed", { pollIntervalMs: 50 });
  assert.equal(pollTop.effectiveSeed, 2147483647);
  const pollMeta = await realClient.pollJobUntilDone("job_meta_seed", { pollIntervalMs: 50 });
  assert.equal(pollMeta.effectiveSeed, 777888);
  const pollOob = await realClient.pollJobUntilDone("job_oob_seed", { pollIntervalMs: 50 });
  assert.equal(pollOob.effectiveSeed, undefined, "Out-of-range effectiveSeed (> 2147483647) must be ignored");

  // Real HTTP multipart submitJob with .flac refAudio verifies audio/flac Content-Type and raw bytes
  const flacDir = makeTempDir("gf-flac-upload-");
  t.after(() => fs.rmSync(flacDir, { recursive: true, force: true }));
  const flacPath = path.join(flacDir, "voice_lock.flac");
  const flacPayload = Buffer.from("fLaC-mock-voice-lock-audio-bytes");
  fs.writeFileSync(flacPath, flacPayload);

  const subFlac = await realClient.submitJob({
    taskType: "minimax_h3_video",
    idempotencyKey: "idem_flac_1",
    params: { mode: "r2v", prompt: "voice continuity" },
    files: { refAudio: flacPath },
  });
  assert.equal(subFlac.jobId, "job_flac_upload");
  assert.match(String(capturedSubmitHeaders?.["content-type"] || ""), /^multipart\/form-data; boundary=/);
  const bodyStr = capturedSubmitBody.toString("latin1");
  assert.ok(
    bodyStr.includes('Content-Disposition: form-data; name="refAudio"; filename="voice_lock.flac"'),
    "Multipart upload must include refAudio .flac filename"
  );
  assert.ok(
    bodyStr.includes("Content-Type: audio/flac\r\n\r\n"),
    "Multipart upload for .flac refAudio must use Content-Type: audio/flac"
  );
  assert.ok(
    capturedSubmitBody.includes(flacPayload),
    "Multipart upload must contain exact .flac bytes"
  );

  // 2. FlowWorkflowRunner: h3_c1 (seed: null, outputs .mp4 + .flac + effectiveSeed) -> h3_c2 (refAudio wired from h3_c1.audio, explicit seed fallback)
  const submittedJobs = [];
  const mockFactory = () => ({
    healthCheck: async () => ({
      ok: true,
      gpuName: "NVIDIA L4",
      vramTotalGb: 24,
      vramFreeGb: 20,
      capabilities: ["minimax_h3"],
      minimaxH3HardwareOk: true,
    }),
    submitJob: async ({ taskType, params, files }) => {
      const idx = submittedJobs.length + 1;
      const jobId = `rj_h3_${idx}`;
      submittedJobs.push({ jobId, taskType, params, files: { ...files } });
      return { jobId, status: "queued", deduplicated: false };
    },
    pollJobUntilDone: async (jobId) => {
      if (jobId === "rj_h3_1") {
        return {
          jobId,
          status: "completed",
          progress: 100,
          runtimeSec: 8,
          effectiveSeed: 987654321,
          outputMeta: {
            filename: "h3_c1.mp4",
            mimeType: "video/mp4",
            hasAudio: true,
            audioFilename: "h3_c1_voice.flac",
            audioMimeType: "audio/flac",
            effectiveSeed: 987654321,
          },
        };
      }
      // Second clip intentionally omits effectiveSeed to test explicit cfg.seed fallback
      return {
        jobId,
        status: "completed",
        progress: 100,
        runtimeSec: 7,
        outputMeta: {
          filename: "h3_c2.mp4",
          mimeType: "video/mp4",
          hasAudio: true,
          audioFilename: "h3_c2_voice.flac",
          audioMimeType: "audio/flac",
        },
      };
    },
    downloadArtifact: async (jobId, destPath, { kind = "primary" } = {}) => {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const payload = Buffer.from(`${kind}:${jobId}:bytes`);
      fs.writeFileSync(destPath, payload);
      return {
        path: destPath,
        bytes: payload.length,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
        mimeType: kind === "audio" ? "audio/flac" : "video/mp4",
      };
    },
    cancelJob: async () => ({ ok: true }),
    shutdown: async () => ({ ok: true }),
  });

  const { dir, workflowStore, runner } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: mockFactory,
  });

  const charPng = path.join(dir, "hero_ref.png");
  fs.writeFileSync(charPng, Buffer.from("png-hero"));

  const wf = workflowStore.saveWorkflow({
    name: "H3 Seed Propagation & Cross-Clip Voice Lock",
    nodes: [
      { id: "m_ref", type: "media", position: { x: 0, y: 0 }, data: { config: { mediaPaths: [charPng], mode: "list" } } },
      { id: "p1", type: "prompt", position: { x: 0, y: 180 }, data: { config: { text: "<Picture 1> speaks in rain" } } },
      { id: "p2", type: "prompt", position: { x: 0, y: 360 }, data: { config: { text: "<Picture 1> replies calmly" } } },
      {
        id: "h3_c1",
        type: "minimax_h3_video",
        position: { x: 300, y: 60 },
        data: { config: { mode: "r2v", durationSec: 5, resolution: "480p", stepsMode: "turbo_4", seed: null } },
      },
      {
        id: "h3_c2",
        type: "minimax_h3_video",
        position: { x: 640, y: 180 },
        data: { config: { mode: "r2v", durationSec: 5, resolution: "480p", stepsMode: "turbo_4", seed: 24680 } },
      },
    ],
    edges: [
      { id: "e1", source: "m_ref", sourceHandle: "images", target: "h3_c1", targetHandle: "refImages" },
      { id: "e2", source: "p1", sourceHandle: "out", target: "h3_c1", targetHandle: "prompt" },
      { id: "e3", source: "m_ref", sourceHandle: "images", target: "h3_c2", targetHandle: "refImages" },
      { id: "e4", source: "p2", sourceHandle: "out", target: "h3_c2", targetHandle: "prompt" },
      { id: "e5", source: "h3_c1", sourceHandle: "audio", target: "h3_c2", targetHandle: "refAudio" },
    ],
  });

  const { run } = runner.startRun({ workflowId: wf.id });
  const waited = await runner.waitForRun(run.id, { timeoutMs: 10000 });
  assert.equal(waited.run.status, "completed", waited.run.error);

  // h3_c1 propagated effectiveSeed=987654321 and downloaded .flac audio
  const c1Out = waited.run.nodeStates.h3_c1.outputs;
  assert.equal(c1Out.seed, 987654321);
  assert.ok(c1Out.audio && c1Out.audio.endsWith(".flac"), `Expected .flac audio output, got ${c1Out.audio}`);
  assert.equal(fs.existsSync(c1Out.audio), true);

  // h3_c2 received h3_c1's exact .flac file as files.refAudio (cross-clip voice lock) and fell back to explicit seed 24680
  assert.equal(submittedJobs.length, 2);
  assert.equal(submittedJobs[0].files.refAudio, undefined);
  assert.equal(submittedJobs[1].files.refAudio, c1Out.audio);
  assert.equal(waited.run.nodeStates.h3_c2.outputs.seed, 24680);
});

test("voice_gen schema, ports, export sanitization, deferral, waiting_worker, and end-to-end wiring into video_concat", async (t) => {
  // 1. Schema defaults & validation for single and script modes
  assert.ok(NODE_TYPES.includes("voice_gen"));
  assert.ok(REMOTE_DEFERRED_NODE_TYPES.has("voice_gen"));

  const singleDefaults = VoiceGenConfigSchema.parse({});
  assert.equal(singleDefaults.mode, "single");
  assert.equal(singleDefaults.language, "zh");
  assert.equal(singleDefaults.clipDurationSec, 5.17);
  assert.equal(singleDefaults.speed, 1.0);
  assert.equal(singleDefaults.generateSubtitles, true);
  assert.equal(singleDefaults.speakerPrefixInSubtitles, true);
  assert.equal(singleDefaults.fitToClipSlot, true);
  assert.equal(singleDefaults.seed, null);

  const scriptCfg = VoiceGenConfigSchema.parse({
    mode: "script",
    language: "zh",
    clipDurationSec: 5.17,
    characters: [
      {
        id: "hero",
        name: "林深",
        instruct: "沉稳低沉的青年男声",
        refAudioPath: "C:\\Users\\alice\\voices\\hero_ref.wav",
        refText: "你好世界",
      },
      {
        id: "heroine",
        name: "苏晚",
        language: "zh",
        instruct: "清澈温柔的少女声线",
      },
    ],
    lines: [
      { clipIndex: 1, offsetSec: 0.3, character: "hero", text: "雨快停了。" },
      { clipIndex: 2, offsetSec: 0.2, startSec: null, character: "苏晚", text: "我们走吧。", instruct: "轻声微笑" },
    ],
    seed: 12345,
  });
  assert.equal(scriptCfg.characters.length, 2);
  assert.equal(scriptCfg.lines.length, 2);
  assert.ok(VoiceGenCharacterSchema.safeParse({ id: "c1", name: "甲" }).success);
  assert.ok(VoiceGenLineSchema.safeParse({ clipIndex: 1, character: "c1", text: "台词" }).success);
  assert.equal(VoiceGenLineSchema.safeParse({ clipIndex: 0, character: "c1", text: "台词" }).success, false);

  // 2. Ports for voice_gen & upgraded video_concat
  const voicePorts = getNodePortSpec({ type: "voice_gen" });
  assert.deepEqual(
    voicePorts.inputs.map((p) => [p.id, p.type]),
    [
      ["script", "text"],
      ["refAudio", "audio"],
    ]
  );
  assert.deepEqual(
    voicePorts.outputs.map((p) => [p.id, p.type]),
    [
      ["audio", "audio"],
      ["subtitles", "text"],
    ]
  );

  const concatPorts = getNodePortSpec({ type: "video_concat", data: { config: { slots: ["clip_1", "clip_2"] } } });
  assert.deepEqual(
    concatPorts.inputs.map((p) => [p.id, p.type]),
    [
      ["clip_1", "video"],
      ["clip_2", "video"],
      ["bgm", "audio"],
      ["voice", "audio"],
      ["subtitles", "text"],
    ]
  );

  // 3. Export sanitization strips both top-level refAudioPath and characters[].refAudioPath
  const sanitized = projectSanitizedWorkflowForExport({
    id: "wf_voice_export",
    name: "Voice Export",
    description: "",
    isPreset: false,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    nodes: [
      {
        id: "v_single",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "single",
            text: "测试",
            refAudioPath: "/Users/alice/audio/single_ref.wav",
            characters: [
              { id: "c1", name: "角色一", refAudioPath: "C:\\Users\\alice\\audio\\c1_ref.mp3" },
              { id: "c2", name: "角色二", refAudioPath: "" },
            ],
          },
        },
      },
    ],
    edges: [],
  });
  const expVoice = sanitized.workflow.nodes[0].data.config;
  assert.equal(expVoice.refAudioPath, "");
  assert.equal(expVoice.refAudioPlaceholderFilename, "single_ref.wav");
  assert.equal(expVoice.characters[0].refAudioPath, "");
  assert.equal(expVoice.characters[0].refAudioPlaceholderFilename, "c1_ref.mp3");
  assert.equal(expVoice.characters[1].refAudioPath, "");
  assert.equal(expVoice.characters[1].refAudioPlaceholderFilename, "");

  // 4. validateWorkflowGraph defers voice_gen behind Flow nodes
  const deferredGraph = validateWorkflowGraph({
    nodes: [
      { id: "v_gen", type: "voice_gen", position: { x: 0, y: 0 }, data: { config: { mode: "single", text: "你好" } } },
      { id: "p_img", type: "prompt", position: { x: 0, y: 100 }, data: { config: { text: "anime girl" } } },
      { id: "img_1", type: "image_gen", position: { x: 200, y: 100 }, data: { config: {} } },
    ],
    edges: [{ id: "e1", source: "p_img", sourceHandle: "out", target: "img_1", targetHandle: "prompt" }],
  });
  assert.ok(
    deferredGraph.topoOrder.indexOf("img_1") < deferredGraph.topoOrder.indexOf("v_gen"),
    "voice_gen should be deferred after Flow image_gen node"
  );

  // 5. waiting_worker reports requiredCapabilities: ["voice_gen"]
  const waitDir = makeTempDir("gf-wf-voice-wait-");
  t.after(() => fs.rmSync(waitDir, { recursive: true, force: true }));
  const waitStore = new FlowStore(waitDir);
  const waitWfStore = new FlowWorkflowStore(waitDir);
  const waitJobRunner = new FlowJobRunner({ store: waitStore, browserMgr: null });
  const waitRunner = new FlowWorkflowRunner({
    store: waitStore,
    workflowStore: waitWfStore,
    jobRunner: waitJobRunner,
  });
  const waitWf = waitWfStore.saveWorkflow({
    name: "Voice Wait Worker",
    nodes: [
      { id: "vg1", type: "voice_gen", position: { x: 0, y: 0 }, data: { config: { mode: "single", text: "你好" } } },
    ],
    edges: [],
  });
  const waitStarted = waitRunner.startRun({ workflowId: waitWf.id });
  const waitRes = await waitRunner.waitForRun(waitStarted.run.id, 5000);
  assert.equal(waitRes.run.status, "waiting_worker");
  assert.equal(waitRes.run.waitingNodeId, "vg1");
  assert.deepEqual(waitRes.run.nodeStates.vg1.outputs.requiredCapabilities, ["voice_gen"]);

  // 6. End-to-end mocked remote runner: voice_gen (script mode with char refAudio) -> video_concat (voice + subtitles)
  const submittedJobs = [];
  const generatedSrt = [
    "1",
    "00:00:00,250 --> 00:00:02,100",
    "林深：雨快停了。",
    "",
    "2",
    "00:00:05,420 --> 00:00:07,000",
    "苏晚：我们走吧。",
    "",
  ].join("\n");

  const mockFactory = () => ({
    healthCheck: async () => ({
      ok: true,
      gpuName: "NVIDIA L4",
      vramTotalGb: 24,
      vramFreeGb: 20,
      capabilities: ["voice_gen"],
    }),
    submitJob: async ({ taskType, idempotencyKey, params, files }) => {
      const jobId = `rj_voice_${submittedJobs.length + 1}`;
      submittedJobs.push({ jobId, taskType, idempotencyKey, params, files });
      return { jobId, status: "queued" };
    },
    pollJobUntilDone: async (jobId) => ({
      jobId,
      status: "completed",
      progress: 100,
      runtimeSec: 4.5,
      effectiveSeed: 778899,
      outputMeta: {
        filename: "dialogue_mix.wav",
        mimeType: "audio/wav",
        subtitles: generatedSrt,
      },
    }),
    downloadArtifact: async (jobId, destPath) => {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const payload = Buffer.from(`wav-voice-${jobId}`);
      fs.writeFileSync(destPath, payload);
      return {
        path: destPath,
        bytes: payload.length,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
        mimeType: "audio/wav",
      };
    },
    cancelJob: async () => ({ ok: true }),
    shutdown: async () => ({ ok: true }),
  });

  const { dir, workflowStore, runner, concatCalls } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: mockFactory,
  });

  const clip1Path = path.join(dir, "shot1.mp4");
  const clip2Path = path.join(dir, "shot2.mp4");
  const heroRefWav = path.join(dir, "hero_ref.wav");
  const bgmWav = path.join(dir, "bgm.wav");
  fs.writeFileSync(clip1Path, Buffer.from("mp4-shot-1"));
  fs.writeFileSync(clip2Path, Buffer.from("mp4-shot-2"));
  fs.writeFileSync(heroRefWav, Buffer.from("wav-hero-ref-v1"));
  fs.writeFileSync(bgmWav, Buffer.from("wav-bgm"));

  const e2eWf = workflowStore.saveWorkflow({
    name: "VoiceGen Script -> VideoConcat 3-Track",
    nodes: [
      { id: "v1", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: clip1Path, precompress: false, targetResolution: "original" } } },
      { id: "v2", type: "video_input", position: { x: 0, y: 120 }, data: { config: { videoPath: clip2Path, precompress: false, targetResolution: "original" } } },
      {
        id: "vg",
        type: "voice_gen",
        position: { x: 0, y: 260 },
        data: {
          config: {
            mode: "script",
            language: "zh",
            clipDurationSec: 5.17,
            characters: [
              { id: "hero", name: "林深", instruct: "沉稳男声", refAudioPath: heroRefWav, refText: "参考台词" },
              { id: "heroine", name: "苏晚", instruct: "温柔女声" },
            ],
            lines: [
              { clipIndex: 1, offsetSec: 0.25, character: "hero", text: "雨快停了。" },
              { clipIndex: 2, offsetSec: 0.25, character: "苏晚", text: "我们走吧。" },
            ],
            seed: null,
          },
        },
      },
      {
        id: "cat",
        type: "video_concat",
        position: { x: 360, y: 120 },
        data: {
          config: {
            slots: ["clip_1", "clip_2"],
            bgmPath: bgmWav,
            bgmVolume: 0.3,
            muteOriginalAudio: false,
            originalAudioVolume: 0.25,
            voiceVolume: 1.15,
            loudnessNormalize: true,
            bgmDucking: true,
            subtitleText: "fallback-subtitle-must-be-overridden",
          },
        },
      },
      { id: "out", type: "output", position: { x: 680, y: 120 }, data: { config: { label: "成片" } } },
    ],
    edges: [
      { id: "e1", source: "v1", sourceHandle: "video", target: "cat", targetHandle: "clip_1" },
      { id: "e2", source: "v2", sourceHandle: "video", target: "cat", targetHandle: "clip_2" },
      { id: "e3", source: "vg", sourceHandle: "audio", target: "cat", targetHandle: "voice" },
      { id: "e4", source: "vg", sourceHandle: "subtitles", target: "cat", targetHandle: "subtitles" },
      { id: "e5", source: "cat", sourceHandle: "video", target: "out", targetHandle: "media" },
    ],
  });

  const { run: e2eRun } = runner.startRun({ workflowId: e2eWf.id });
  const e2eWaited = await runner.waitForRun(e2eRun.id, { timeoutMs: 10000 });
  assert.equal(e2eWaited.run.status, "completed", e2eWaited.run.error);

  // voice_gen submitted per-character ref audio as charRefAudio_0 and NEVER exposed host path in params
  assert.equal(submittedJobs.length, 1);
  assert.equal(submittedJobs[0].taskType, "voice_gen");
  assert.equal(submittedJobs[0].files.charRefAudio_0, heroRefWav);
  assert.equal(submittedJobs[0].params.characters[0].refAudioField, "charRefAudio_0");
  assert.equal("refAudioPath" in submittedJobs[0].params.characters[0], false);
  assert.equal(JSON.stringify(submittedJobs[0].params).includes(heroRefWav), false);

  // voice_gen outputs include audio (.wav), subtitles (SRT string), and propagated seed
  const vgOut = e2eWaited.run.nodeStates.vg.outputs;
  assert.ok(vgOut.audio.endsWith(".wav"));
  assert.equal(fs.existsSync(vgOut.audio), true);
  assert.equal(vgOut.subtitles, generatedSrt);
  assert.equal(vgOut.seed, 778899);

  // video_concat received wired voice, wired subtitles (overriding cfg.subtitleText), voiceVolume, originalAudioVolume
  assert.equal(concatCalls.length, 1);
  assert.equal(concatCalls[0].voicePath, vgOut.audio);
  assert.equal(concatCalls[0].voiceVolume, 1.15);
  assert.equal(concatCalls[0].originalAudioVolume, 0.25);
  assert.equal(concatCalls[0].subtitleText, generatedSrt.trim());
  assert.equal(concatCalls[0].subtitlePath, "");
  assert.equal(concatCalls[0].loudnessNormalize, true);
  assert.equal(concatCalls[0].bgmDucking, true);

  // Second run hits cache (no extra remote submission), then modifying hero_ref.wav invalidates cache
  const { run: cachedRun } = runner.startRun({ workflowId: e2eWf.id });
  const cachedWaited = await runner.waitForRun(cachedRun.id, { timeoutMs: 10000 });
  assert.equal(cachedWaited.run.status, "completed");
  assert.equal(cachedWaited.run.nodeStates.vg.cached, true);
  assert.equal(submittedJobs.length, 1);

  fs.writeFileSync(heroRefWav, Buffer.from("wav-hero-ref-v2-modified-content"));
  const { run: dirtyRun } = runner.startRun({ workflowId: e2eWf.id });
  const dirtyWaited = await runner.waitForRun(dirtyRun.id, { timeoutMs: 10000 });
  assert.equal(dirtyWaited.run.status, "completed");
  assert.equal(dirtyWaited.run.nodeStates.vg.cached, false);
  assert.equal(submittedJobs.length, 2);

  // Validation: script mode rejects undefined character reference
  const badCharWf = workflowStore.saveWorkflow({
    name: "Bad Voice Character",
    nodes: [
      {
        id: "vg_bad",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "script",
            characters: [{ id: "hero", name: "林深" }],
            lines: [{ clipIndex: 1, character: "ghost_char", text: "不存在的角色" }],
          },
        },
      },
    ],
    edges: [],
  });
  const { run: badRun } = runner.startRun({ workflowId: badCharWf.id });
  const badWaited = await runner.waitForRun(badRun.id, { timeoutMs: 5000 });
  assert.equal(badWaited.run.status, "failed");
  assert.equal(badWaited.run.errorCode, "INVALID_ARGUMENT");

  // Regression P1-1: saving a draft voice_gen script node with empty character name / empty line text succeeds at schema save time,
  // and fails cleanly with INVALID_ARGUMENT at execution time
  const draftWf = workflowStore.saveWorkflow({
    name: "Draft VoiceGen Script Node",
    nodes: [
      {
        id: "vg_draft",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "script",
            characters: [{ id: "hero", name: "林深" }, { id: "draft_c", name: "" }],
            lines: [{ clipIndex: 1, character: "hero", text: "" }],
          },
        },
      },
    ],
    edges: [],
  });
  const savedDraftCfg = draftWf.nodes[0].data.config;
  assert.equal(savedDraftCfg.characters[1].name, "");
  assert.equal(savedDraftCfg.lines[0].text, "");
  assert.ok(VoiceGenCharacterSchema.safeParse({ id: "c_empty", name: "" }).success);
  assert.ok(VoiceGenLineSchema.safeParse({ clipIndex: 1, character: "", text: "" }).success);
  const { run: draftRun } = runner.startRun({ workflowId: draftWf.id });
  const draftWaited = await runner.waitForRun(draftRun.id, { timeoutMs: 5000 });
  assert.equal(draftWaited.run.status, "failed");
  assert.equal(draftWaited.run.errorCode, "INVALID_ARGUMENT");

  // Regression P1-2: video_concat with wired subtitles edge outputting "" is authoritative and ignores stale cfg.subtitleText / cfg.subtitlePath
  const staleSubFile = path.join(dir, "stale_must_be_ignored.srt");
  fs.writeFileSync(staleSubFile, "1\n00:00:00,000 --> 00:00:01,000\nSTALE FILE\n", "utf8");
  const { workflowStore: emptySubWfStore, runner: emptySubRunner, concatCalls: emptySubConcatCalls } =
    setupRunnerEnv(t, {
      remoteWorkerClientFactory: () => ({
        healthCheck: async () => ({
          ok: true,
          gpuName: "NVIDIA L4",
          vramTotalGb: 24,
          vramFreeGb: 20,
          capabilities: ["voice_gen"],
        }),
        submitJob: async () => ({ jobId: "rj_nosub_1", status: "queued" }),
        pollJobUntilDone: async (jobId) => ({
          jobId,
          status: "completed",
          progress: 100,
          runtimeSec: 2,
          outputMeta: { filename: "nosub.wav", mimeType: "audio/wav", subtitles: "" },
        }),
        downloadArtifact: async (_jobId, destPath) => {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.writeFileSync(destPath, Buffer.from("wav-nosub"));
          return { path: destPath, bytes: 9, sha256: "ok", mimeType: "audio/wav" };
        },
        cancelJob: async () => ({ ok: true }),
        shutdown: async () => ({ ok: true }),
      }),
    });
  const emptySubWf = emptySubWfStore.saveWorkflow({
    name: "Wired Empty Subtitles Authoritative",
    nodes: [
      { id: "v1", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: clip1Path, precompress: false, targetResolution: "original" } } },
      { id: "vg_nosub", type: "voice_gen", position: { x: 0, y: 160 }, data: { config: { mode: "single", text: "无字幕测试", generateSubtitles: false } } },
      {
        id: "cat_nosub",
        type: "video_concat",
        position: { x: 340, y: 80 },
        data: {
          config: {
            slots: ["clip_1", "clip_2"],
            subtitlePath: staleSubFile,
            subtitleText: "1\n00:00:00,000 --> 00:00:01,000\nSTALE INLINE\n",
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "v1", sourceHandle: "video", target: "cat_nosub", targetHandle: "clip_1" },
      { id: "e2", source: "vg_nosub", sourceHandle: "audio", target: "cat_nosub", targetHandle: "voice" },
      { id: "e3", source: "vg_nosub", sourceHandle: "subtitles", target: "cat_nosub", targetHandle: "subtitles" },
    ],
  });
  const { run: emptySubRun } = emptySubRunner.startRun({ workflowId: emptySubWf.id });
  const emptySubWaited = await emptySubRunner.waitForRun(emptySubRun.id, { timeoutMs: 10000 });
  assert.equal(emptySubWaited.run.status, "completed", emptySubWaited.run.error);
  assert.equal(emptySubConcatCalls.length, 1);
  assert.equal(emptySubConcatCalls[0].subtitleText, "");
  assert.equal(emptySubConcatCalls[0].subtitlePath, "");
});

test("minimax_h3_video i2v blocks silent T2V fallback when wired startFrame outputs empty path", async (t) => {
  const submitted = [];
  const { dir, store, workflowStore, remoteClientFactory } = (() => {
    const tmpDir = makeTempDir("gf-h3-empty-start-");
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const s = new FlowStore(tmpDir);
    const wfs = new FlowWorkflowStore(tmpDir);
    const factory = () => ({
      healthCheck: async () => ({
        ok: true,
        gpuName: "NVIDIA L4",
        vramTotalGb: 24,
        vramFreeGb: 20,
        systemRamGb: 53,
        capabilities: ["minimax_h3"],
        minimaxH3HardwareOk: true,
      }),
      submitJob: async (args) => {
        submitted.push(args);
        return { jobId: `rj_${submitted.length}`, status: "queued" };
      },
      pollJobUntilDone: async (jobId) => ({
        jobId,
        status: "completed",
        progress: 100,
        outputMeta: { filename: "out.mp4", mimeType: "video/mp4" },
      }),
      downloadArtifact: async (_jobId, destPath) => {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("mp4"));
        return { path: destPath, bytes: 3, sha256: "ok", mimeType: "video/mp4" };
      },
      cancelJob: async () => ({ ok: true }),
      shutdown: async () => ({ ok: true }),
    });
    return { dir: tmpDir, store: s, workflowStore: wfs, remoteClientFactory: factory };
  })();

  const jobRunner = new FlowJobRunner({
    store,
    executor: async () => ({ outputPaths: [], mediaIds: [], creditsCost: 0 }),
  });
  t.after(() => jobRunner.shutdown());
  const runner = new FlowWorkflowRunner({
    store,
    workflowStore,
    jobRunner,
    remoteWorkerClientFactory: remoteClientFactory,
  });

  const wf = workflowStore.saveWorkflow({
    name: "H3 I2V Wired Empty StartFrame",
    nodes: [
      { id: "img", type: "image_gen", position: { x: 0, y: 0 }, data: { config: { prompt: "empty" } } },
      { id: "h3", type: "minimax_h3_video", position: { x: 240, y: 0 }, data: { config: { mode: "i2v", prompt: "walk forward" } } },
    ],
    edges: [{ id: "e1", source: "img", sourceHandle: "first", target: "h3", targetHandle: "startFrame" }],
  });
  const res = await runner.waitForRun(runner.startRun({ workflowId: wf.id }).run.id, 5000);
  assert.equal(res.run.status, "failed");
  assert.equal(res.run.errorCode, "INVALID_ARGUMENT");
  assert.match(res.run.error, /startFrame|首帧/);
  assert.equal(submitted.length, 0);

  // Also verify startFrame edge explicitly resolving to empty string "" (not just null / empty array)
  await assert.rejects(
    () =>
      runner._resolveNodeInputsAndExecute(
        {
          id: "h3_empty_str",
          type: "minimax_h3_video",
          data: { config: { mode: "i2v", prompt: "walk forward" } },
        },
        {
          edges: [
            { id: "e1", source: "up", sourceHandle: "first", target: "h3_empty_str", targetHandle: "startFrame" },
          ],
        },
        { nodeMap: new Map(), portSpecMap: new Map() },
        new Map([["up", { first: "" }]]),
        { id: "run_empty_str", projectId: "p1", nodeStates: {} },
        new AbortController().signal,
        {}
      ),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT" && /startFrame|首帧/.test(err.message)
  );
  assert.equal(submitted.length, 0);
  assert.ok(dir);
});

test("voice_gen CustomVoice speaker/voiceSource schema, helpers, cache fingerprint, validation, and param passthrough", async (t) => {
  // 1. Constants & Schema defaults / backward compatibility
  assert.deepEqual([...QWEN3_TTS_SPEAKERS], [
    "Serena", "Vivian", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee",
  ]);
  assert.deepEqual([...VOICE_GEN_SOURCES], ["auto", "preset", "design", "clone"]);

  const singleDef = VoiceGenConfigSchema.parse({});
  assert.equal(singleDef.speaker, "");
  assert.equal(singleDef.voiceSource, "auto");
  const chDef = VoiceGenCharacterSchema.parse({ id: "c1" });
  assert.equal(chDef.speaker, "");
  assert.equal(chDef.voiceSource, "auto");

  // Export preserves speaker and voiceSource
  const exported = projectSanitizedWorkflowForExport({
    id: "wf_cv_exp",
    name: "CV Export",
    description: "",
    isPreset: false,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    nodes: [
      {
        id: "vg",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "script",
            speaker: "Serena",
            voiceSource: "preset",
            characters: [
              { id: "c1", name: "小雪", speaker: "Vivian", voiceSource: "preset", refAudioPath: "C:\\tmp\\old.wav" },
            ],
            lines: [{ clipIndex: 1, character: "c1", text: "你好", instruct: "开心地笑" }],
          },
        },
      },
    ],
    edges: [],
  });
  const expCfg = exported.workflow.nodes[0].data.config;
  assert.equal(expCfg.speaker, "Serena");
  assert.equal(expCfg.voiceSource, "preset");
  assert.equal(expCfg.characters[0].speaker, "Vivian");
  assert.equal(expCfg.characters[0].voiceSource, "preset");
  assert.equal(expCfg.characters[0].refAudioPath, "");

  // 2. Helpers: normalizeQwen3TtsSpeaker & resolveVoiceGenSource
  assert.equal(normalizeQwen3TtsSpeaker(""), "");
  assert.equal(normalizeQwen3TtsSpeaker("  serena  "), "Serena");
  assert.equal(normalizeQwen3TtsSpeaker("uncle_fu"), "Uncle_Fu");
  assert.throws(
    () => normalizeQwen3TtsSpeaker("UnknownVoice"),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );
  assert.equal(resolveVoiceGenSource("auto", { hasRefAudio: true, speaker: "Serena" }), "clone");
  assert.equal(resolveVoiceGenSource("auto", { hasRefAudio: false, speaker: "Serena" }), "preset");
  assert.equal(resolveVoiceGenSource("auto", { hasRefAudio: false, speaker: "" }), "design");
  assert.equal(resolveVoiceGenSource("preset", { hasRefAudio: false, speaker: "Vivian" }), "preset");
  assert.equal(resolveVoiceGenSource("design", { hasRefAudio: true, speaker: "Vivian" }), "design");
  assert.equal(resolveVoiceGenSource("clone", { hasRefAudio: true, speaker: "Vivian" }), "clone");
  assert.throws(
    () => resolveVoiceGenSource("preset", { hasRefAudio: false, speaker: "" }),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => resolveVoiceGenSource("clone", { hasRefAudio: false, speaker: "Serena" }),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );

  // 3. Cache fingerprint compatibility & invalidation + param passthrough
  const submitted = [];
  const { dir, workflowStore, runner } = setupRunnerEnv(t, {
    remoteWorkerClientFactory: () => ({
      healthCheck: async () => ({
        ok: true,
        gpuName: "NVIDIA L4",
        vramTotalGb: 24,
        vramFreeGb: 20,
        capabilities: ["voice_gen"],
      }),
      submitJob: async ({ taskType, params, files }) => {
        const jobId = `rj_cv_${submitted.length + 1}`;
        submitted.push({ jobId, taskType, params, files });
        return { jobId, status: "queued" };
      },
      pollJobUntilDone: async (jobId) => ({
        jobId,
        status: "completed",
        progress: 100,
        outputMeta: { filename: "cv.wav", mimeType: "audio/wav", subtitles: "" },
      }),
      downloadArtifact: async (_jobId, destPath) => {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from("wav-cv"));
        return { path: destPath, bytes: 6, sha256: "ok", mimeType: "audio/wav" };
      },
      cancelJob: async () => ({ ok: true }),
      shutdown: async () => ({ ok: true }),
    }),
  });

  // Legacy fingerprint parity: omitting speaker/voiceSource == speaker:"" + voiceSource:"auto"
  const fpNodeLegacy = { id: "vg", type: "voice_gen", data: { config: { mode: "single", text: "你好", language: "zh", speed: 1, generateSubtitles: true, seed: 1, voiceInstruct: "", refText: "" } } };
  const fpNodeDefaults = { id: "vg", type: "voice_gen", data: { config: { ...fpNodeLegacy.data.config, speaker: "", voiceSource: "auto" } } };
  const fpNodeSpeaker = { id: "vg", type: "voice_gen", data: { config: { ...fpNodeLegacy.data.config, speaker: "Serena", voiceSource: "preset" } } };
  const fpLegacy = runner._computeNodeFingerprint(fpNodeLegacy, { edges: [] }, new Map(), new Map());
  const fpDefaults = runner._computeNodeFingerprint(fpNodeDefaults, { edges: [] }, new Map(), new Map());
  const fpSpeaker = runner._computeNodeFingerprint(fpNodeSpeaker, { edges: [] }, new Map(), new Map());
  assert.equal(fpLegacy, fpDefaults, "Empty speaker + auto must stay 100% backward-compatible with legacy fingerprint");
  assert.notEqual(fpLegacy, fpSpeaker, "Changing speaker/voiceSource must invalidate cache fingerprint");

  const fpScriptA = {
    id: "vg",
    type: "voice_gen",
    data: {
      config: {
        mode: "script",
        characters: [{ id: "c1", name: "甲", speaker: "Serena", voiceSource: "preset" }],
        lines: [{ clipIndex: 1, character: "c1", text: "出发！", instruct: "激动" }],
      },
    },
  };
  const fpScriptB = {
    id: "vg",
    type: "voice_gen",
    data: {
      config: {
        mode: "script",
        characters: [{ id: "c1", name: "甲", speaker: "Vivian", voiceSource: "preset" }],
        lines: [{ clipIndex: 1, character: "c1", text: "出发！", instruct: "激动" }],
      },
    },
  };
  const fpScriptC = {
    id: "vg",
    type: "voice_gen",
    data: {
      config: {
        mode: "script",
        characters: [{ id: "c1", name: "甲", speaker: "Serena", voiceSource: "preset" }],
        lines: [{ clipIndex: 1, character: "c1", text: "出发！", instruct: "低沉耳语" }],
      },
    },
  };
  const hA = runner._computeNodeFingerprint(fpScriptA, { edges: [] }, new Map(), new Map());
  const hB = runner._computeNodeFingerprint(fpScriptB, { edges: [] }, new Map(), new Map());
  const hC = runner._computeNodeFingerprint(fpScriptC, { edges: [] }, new Map(), new Map());
  assert.notEqual(hA, hB, "Changing character speaker must invalidate fingerprint");
  assert.notEqual(hA, hC, "Changing line.instruct must invalidate fingerprint");

  // Single preset ignores stale nonexistent refAudioPath and keeps empty voiceInstruct (no default女声文案)
  const staleAudio = path.join(dir, "stale_should_not_be_uploaded.wav");
  const wfSinglePreset = workflowStore.saveWorkflow({
    name: "Single Preset CustomVoice",
    nodes: [
      {
        id: "vg1",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "single",
            text: "欢迎回来。",
            voiceSource: "preset",
            speaker: "serena",
            voiceInstruct: "",
            refAudioPath: staleAudio,
          },
        },
      },
    ],
    edges: [],
  });
  const rSingle = await runner.waitForRun(runner.startRun({ workflowId: wfSinglePreset.id }).run.id, 5000);
  assert.equal(rSingle.run.status, "completed", rSingle.run.error);
  const subSingle = submitted[submitted.length - 1];
  assert.equal(subSingle.params.voiceSource, "preset");
  assert.equal(subSingle.params.speaker, "Serena");
  assert.equal(subSingle.params.voiceInstruct, "");
  assert.equal(subSingle.files.refAudio, undefined);

  // Explicit design mode ignores stale refAudioPath and fills default instruct fallback
  const wfSingleDesign = workflowStore.saveWorkflow({
    name: "Single Design Fallback",
    nodes: [
      {
        id: "vg_design",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "single",
            text: "设计音色测试。",
            voiceSource: "design",
            speaker: "Serena",
            voiceInstruct: "",
            refAudioPath: staleAudio,
          },
        },
      },
    ],
    edges: [],
  });
  const rDesign = await runner.waitForRun(runner.startRun({ workflowId: wfSingleDesign.id }).run.id, 5000);
  assert.equal(rDesign.run.status, "completed", rDesign.run.error);
  const subDesign = submitted[submitted.length - 1];
  assert.equal(subDesign.params.voiceSource, "design");
  assert.equal(subDesign.params.speaker, "");
  assert.equal(subDesign.params.voiceInstruct, "自然清晰的中文语音");
  assert.equal(subDesign.files.refAudio, undefined);

  // Script preset skips stale refAudioPath and passes per-line instruct verbatim
  const wfScriptPreset = workflowStore.saveWorkflow({
    name: "Script Preset CustomVoice",
    nodes: [
      {
        id: "vg2",
        type: "voice_gen",
        position: { x: 0, y: 0 },
        data: {
          config: {
            mode: "script",
            characters: [
              { id: "c1", name: "林岚", voiceSource: "preset", speaker: "vivian", refAudioPath: staleAudio },
              { id: "c2", name: "苏晚", voiceSource: "auto", speaker: "Serena" },
            ],
            lines: [
              { clipIndex: 1, character: "c1", text: "快点跟上！", instruct: "焦急大喊" },
              { clipIndex: 2, character: "c2", text: "我知道了。", instruct: "温柔低语" },
            ],
          },
        },
      },
    ],
    edges: [],
  });
  const rScript = await runner.waitForRun(runner.startRun({ workflowId: wfScriptPreset.id }).run.id, 5000);
  assert.equal(rScript.run.status, "completed", rScript.run.error);
  const subScript = submitted[submitted.length - 1];
  assert.equal(subScript.params.characters[0].voiceSource, "preset");
  assert.equal(subScript.params.characters[0].speaker, "Vivian");
  assert.equal(subScript.params.characters[0].refAudioField, undefined);
  assert.equal(subScript.params.characters[1].voiceSource, "preset");
  assert.equal(subScript.params.characters[1].speaker, "Serena");
  assert.equal(subScript.params.lines[0].instruct, "焦急大喊");
  assert.equal(subScript.params.lines[1].instruct, "温柔低语");
  assert.deepEqual(Object.keys(subScript.files), []);

  // Real existing stale refAudioPath modified on disk must NOT change cache fingerprint or be uploaded under explicit preset
  const realStaleAudio = path.join(dir, "real_stale_preset.wav");
  fs.writeFileSync(realStaleAudio, Buffer.from("wav-stale-v1"));
  const fpPresetSingleNode = {
    id: "vg_p_single",
    type: "voice_gen",
    data: {
      config: {
        mode: "single",
        text: "固定预设测试",
        voiceSource: "preset",
        speaker: "Serena",
        refAudioPath: realStaleAudio,
      },
    },
  };
  const fpPresetScriptNode = {
    id: "vg_p_script",
    type: "voice_gen",
    data: {
      config: {
        mode: "script",
        characters: [{ id: "c1", name: "甲", voiceSource: "preset", speaker: "Vivian", refAudioPath: realStaleAudio }],
        lines: [{ clipIndex: 1, character: "c1", text: "你好" }],
      },
    },
  };
  const fpPresetSingleBefore = runner._computeNodeFingerprint(fpPresetSingleNode, { edges: [] }, new Map(), new Map());
  const fpPresetScriptBefore = runner._computeNodeFingerprint(fpPresetScriptNode, { edges: [] }, new Map(), new Map());
  fs.writeFileSync(realStaleAudio, Buffer.from("wav-stale-v2-completely-different-content"));
  const fpPresetSingleAfter = runner._computeNodeFingerprint(fpPresetSingleNode, { edges: [] }, new Map(), new Map());
  const fpPresetScriptAfter = runner._computeNodeFingerprint(fpPresetScriptNode, { edges: [] }, new Map(), new Map());
  assert.equal(fpPresetSingleBefore, fpPresetSingleAfter, "Modifying unused refAudioPath in single preset mode must not invalidate fingerprint");
  assert.equal(fpPresetScriptBefore, fpPresetScriptAfter, "Modifying unused refAudioPath in script preset mode must not invalidate fingerprint");

  const wfRealStalePreset = workflowStore.saveWorkflow({
    name: "Preset Ignores Real Stale RefAudio",
    nodes: [
      { ...fpPresetSingleNode, position: { x: 0, y: 0 } },
    ],
    edges: [],
  });
  const rRealStale = await runner.waitForRun(runner.startRun({ workflowId: wfRealStalePreset.id }).run.id, 5000);
  assert.equal(rRealStale.run.status, "completed", rRealStale.run.error);
  assert.equal(submitted[submitted.length - 1].files.refAudio, undefined);

  // Validation failures before submission (single + script modes)
  const countBefore = submitted.length;
  for (const badCfg of [
    { mode: "single", text: "test", voiceSource: "preset", speaker: "" },
    { mode: "single", text: "test", voiceSource: "clone", speaker: "" },
    { mode: "single", text: "test", voiceSource: "auto", speaker: "NotASpeaker" },
    {
      mode: "script",
      characters: [{ id: "c1", name: "甲", voiceSource: "auto", speaker: "NotASpeaker" }],
      lines: [{ clipIndex: 1, character: "c1", text: "test" }],
    },
    {
      mode: "script",
      characters: [{ id: "c1", name: "甲", voiceSource: "preset", speaker: "" }],
      lines: [{ clipIndex: 1, character: "c1", text: "test" }],
    },
    {
      mode: "script",
      characters: [{ id: "c1", name: "甲", voiceSource: "clone", speaker: "", refAudioPath: "" }],
      lines: [{ clipIndex: 1, character: "c1", text: "test" }],
    },
  ]) {
    const wfBad = workflowStore.saveWorkflow({
      name: "Bad VoiceGen CV",
      nodes: [{ id: "vg_bad", type: "voice_gen", position: { x: 0, y: 0 }, data: { config: badCfg } }],
      edges: [],
    });
    const rBad = await runner.waitForRun(runner.startRun({ workflowId: wfBad.id }).run.id, 5000);
    assert.equal(rBad.run.status, "failed");
    assert.equal(rBad.run.errorCode, "INVALID_ARGUMENT");
  }
  assert.equal(submitted.length, countBefore, "Invalid voice_gen configs must fail before remote submission");
});
