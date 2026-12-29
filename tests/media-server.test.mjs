import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { FlowStore } from "../server/store.mjs";
import { FlowWorkflowStore } from "../server/workflow-store.mjs";
import { FlowWorkflowRunner } from "../server/workflow-runner.mjs";
import { LocalMediaServer, getOrCreateVideoPosterDataUrl } from "../server/media-server.mjs";
import { resolveFfmpegBinary } from "../server/video-concat.mjs";
import { build as esbuild } from "esbuild";

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("LocalMediaServer streams recorded media with 200/206/416/HEAD and enforces token + path security", async () => {
  const dataDir = mkTmpDir("gf-media-srv-");
  const store = new FlowStore(dataDir);
  const { job } = store.createJob({ mode: "video", prompt: "stream test" });

  const mediaFile = path.join(store.defaultOutputDir, "sample.mp4");
  const payload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  fs.writeFileSync(mediaFile, payload);
  store.updateJob({ jobId: job.id, status: "completed", outputPaths: [mediaFile] });

  const unrecordedFile = path.join(dataDir, "secret.txt");
  fs.writeFileSync(unrecordedFile, "top-secret");

  const mediaServer = new LocalMediaServer({ store });
  const origin = await mediaServer.start();
  try {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const validUrl = mediaServer.buildMediaUrl(mediaFile);
    assert.ok(validUrl.startsWith(`${origin}/media?`));

    // Full GET 200
    const res200 = await fetch(validUrl);
    assert.equal(res200.status, 200);
    assert.equal(res200.headers.get("accept-ranges"), "bytes");
    assert.equal(res200.headers.get("content-type"), "video/mp4");
    assert.equal(res200.headers.get("content-length"), String(payload.length));
    assert.equal(await res200.text(), payload.toString("utf8"));

    // HEAD 200
    const resHead = await fetch(validUrl, { method: "HEAD" });
    assert.equal(resHead.status, 200);
    assert.equal(resHead.headers.get("content-length"), String(payload.length));
    assert.equal(await resHead.text(), "");

    // Byte Range 206
    const res206 = await fetch(validUrl, { headers: { Range: "bytes=10-15" } });
    assert.equal(res206.status, 206);
    assert.equal(res206.headers.get("content-range"), `bytes 10-15/${payload.length}`);
    assert.equal(res206.headers.get("content-length"), "6");
    assert.equal(await res206.text(), "ABCDEF");

    // Suffix Range 206
    const resSuffix = await fetch(validUrl, { headers: { Range: "bytes=-4" } });
    assert.equal(resSuffix.status, 206);
    assert.equal(await resSuffix.text(), "WXYZ");

    // Invalid Range 416
    const res416 = await fetch(validUrl, { headers: { Range: "bytes=999-1000" } });
    assert.equal(res416.status, 416);

    // Invalid/missing token -> 403
    const badTokenRes = await fetch(validUrl.replace(/token=[^&]+/, "token=wrong"));
    assert.equal(badTokenRes.status, 403);

    const noTokenRes = await fetch(`${origin}/media?path=${encodeURIComponent(mediaFile)}`);
    assert.equal(noTokenRes.status, 403);

    // Unrecorded file -> 403
    const unrecordedUrl = mediaServer.buildMediaUrl(unrecordedFile);
    const unrecordedRes = await fetch(unrecordedUrl);
    assert.equal(unrecordedRes.status, 403);

    // Disallowed method -> 405
    const postRes = await fetch(validUrl, { method: "POST" });
    assert.equal(postRes.status, 405);
  } finally {
    await mediaServer.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("getOrCreateVideoPosterDataUrl extracts lightweight cached JPEG poster via ffmpeg", async () => {
  const ffmpegBin = resolveFfmpegBinary();
  assert.ok(ffmpegBin, "bundled ffmpeg-static or system ffmpeg must be available");

  const tmpDir = mkTmpDir("gf-poster-");
  const videoPath = path.join(tmpDir, "clip.mp4");
  const thumbsDir = path.join(tmpDir, "thumbnails");
  try {
    execFileSync(
      ffmpegBin,
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=640x360:d=1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        videoPath,
      ],
      { stdio: "pipe", timeout: 15000 }
    );
    const stat = fs.statSync(videoPath);

    const poster1 = await getOrCreateVideoPosterDataUrl({
      realTarget: videoPath,
      stat,
      thumbnailsDir: thumbsDir,
      ffmpegBin,
    });
    assert.ok(poster1 && poster1.startsWith("data:image/jpeg;base64,"), "Must return JPEG data URL");
    assert.ok(poster1.length < 100 * 1024, "Poster thumbnail must stay lightweight (<100 KB)");

    // Second call must hit disk cache without invoking ffmpeg
    const poster2 = await getOrCreateVideoPosterDataUrl({
      realTarget: videoPath,
      stat,
      thumbnailsDir: thumbsDir,
      ffmpegBin: "/nonexistent/ffmpeg",
    });
    assert.equal(poster2, poster1, "Cached poster must be reused from disk");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("preview-cache LRU enforces image & video Base64 caps and releases video Base64 on close", async () => {
  const bundled = await esbuild({
    entryPoints: [path.resolve("ui/src/lib/preview-cache.ts")],
    bundle: true,
    format: "esm",
    write: false,
    platform: "neutral",
  });
  const code = bundled.outputFiles[0].text;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  const { setPreviewCacheEntry, releaseVideoDataUrls } = mod;

  // 1. Image LRU cap (max 3 for test) evicts oldest while preserving pinned path
  let cache = {};
  cache = setPreviewCacheEntry(cache, "/a.png", { previewable: true, dataUrl: "data:image/png;base64,AA==" }, { maxImageEntries: 3 });
  cache = setPreviewCacheEntry(cache, "/b.png", { previewable: true, dataUrl: "data:image/png;base64,BB==" }, { maxImageEntries: 3 });
  cache = setPreviewCacheEntry(cache, "/c.png", { previewable: true, dataUrl: "data:image/png;base64,CC==" }, { maxImageEntries: 3 });
  cache = setPreviewCacheEntry(
    cache,
    "/d.png",
    { previewable: true, dataUrl: "data:image/png;base64,DD==" },
    { maxImageEntries: 3, pinnedPaths: ["/a.png"] }
  );
  assert.ok(cache["/a.png"], "Pinned image must not be evicted");
  assert.equal(cache["/b.png"], undefined, "Oldest unpinned image must be evicted");
  assert.ok(cache["/c.png"] && cache["/d.png"]);

  // 2. Video Base64 cap (max 1) strips older video Base64 while preserving lightweight posterDataUrl & streamUrl
  let vCache = {};
  vCache = setPreviewCacheEntry(vCache, "/v1.mp4", {
    previewable: true,
    dataUrl: "data:video/mp4;base64,AAAA",
    posterDataUrl: "data:image/jpeg;base64,PP==",
    streamUrl: "http://127.0.0.1:9999/media?token=abc&path=%2Fv1.mp4",
  });
  vCache = setPreviewCacheEntry(vCache, "/v2.mp4", {
    previewable: true,
    dataUrl: "data:video/mp4;base64,BBBB",
    posterDataUrl: "data:image/jpeg;base64,QQ==",
  });
  assert.equal(vCache["/v1.mp4"].dataUrl, null, "Older video Base64 must be stripped");
  assert.equal(vCache["/v1.mp4"].posterDataUrl, "data:image/jpeg;base64,PP==", "Lightweight poster must remain");
  assert.equal(vCache["/v1.mp4"].previewable, true, "Entry with streamUrl stays previewable");
  assert.equal(vCache["/v2.mp4"].dataUrl, "data:video/mp4;base64,BBBB");

  // 3. releaseVideoDataUrls clears all remaining video Base64 on Lightbox close
  const released = releaseVideoDataUrls(vCache);
  assert.equal(released["/v2.mp4"].dataUrl, null, "Lightbox close must release video Base64 immediately");
  assert.equal(released["/v2.mp4"].posterDataUrl, "data:image/jpeg;base64,QQ==", "Poster thumbnail preserved after release");

  // 4. Image entry with localhost streamUrl strips heavy Base64 on LRU cap while keeping streamUrl previewable
  let sCache = {};
  sCache = setPreviewCacheEntry(
    sCache,
    "/s1.png",
    {
      previewable: true,
      dataUrl: "data:image/png;base64,AA==",
      streamUrl: "http://127.0.0.1:9999/media?token=abc&path=%2Fs1.png",
    },
    { maxImageEntries: 2 }
  );
  sCache = setPreviewCacheEntry(
    sCache,
    "/s2.png",
    {
      previewable: true,
      dataUrl: "data:image/png;base64,BB==",
      streamUrl: "http://127.0.0.1:9999/media?token=abc&path=%2Fs2.png",
    },
    { maxImageEntries: 2 }
  );
  sCache = setPreviewCacheEntry(
    sCache,
    "/s3.png",
    {
      previewable: true,
      dataUrl: "data:image/png;base64,CC==",
      streamUrl: "http://127.0.0.1:9999/media?token=abc&path=%2Fs3.png",
    },
    { maxImageEntries: 2 }
  );
  assert.ok(sCache["/s1.png"], "Entry with streamUrl must not be deleted on LRU eviction");
  assert.equal(sCache["/s1.png"].dataUrl, null, "Heavy Base64 dataUrl must be stripped on LRU eviction");
  assert.equal(
    sCache["/s1.png"].streamUrl,
    "http://127.0.0.1:9999/media?token=abc&path=%2Fs1.png",
    "Lightweight streamUrl must be preserved"
  );
  assert.equal(sCache["/s1.png"].previewable, true, "Stripped streamUrl entry must stay previewable");
});

test("LocalMediaServer /__workflow_wait enforces waitToken, handles 404/settled/long-poll/redaction/timeout, and cleans up on client abort", async () => {
  const dataDir = mkTmpDir("gf-wf-wait-");
  const store = new FlowStore(dataDir);
  const secretToken = "tok_wait_super_secret_4455";
  store.updateSettings({
    remoteWorkerUrl: "http://127.0.0.1:9999",
    remoteWorkerToken: secretToken,
  });

  const workflowStore = new FlowWorkflowStore(dataDir);
  const stubJobRunner = { cancel() {} };
  const workflowRunner = new FlowWorkflowRunner({
    store,
    workflowStore,
    jobRunner: stubJobRunner,
  });

  const wf = workflowStore.saveWorkflow({
    name: "Wait Test Workflow",
    nodes: [
      { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { config: { text: "hello" } } },
      { id: "out1", type: "output", position: { x: 240, y: 0 }, data: { config: { label: "out" } } },
    ],
    edges: [],
  });

  // Pre-settled failed run (with secret token embedded in raw error to verify redaction)
  const failedRun = workflowStore.createRun({
    workflowId: wf.id,
    workflowName: wf.name,
    granularity: "full",
    status: "failed",
    error: `Worker auth failed with Bearer ${secretToken}`,
    errorCode: "REMOTE_WORKER_ERROR",
    nodeStates: {
      p1: {
        status: "completed",
        outputs: { out: "hello", seed: 12345, secretLeak: secretToken },
        finishedAt: new Date().toISOString(),
      },
      out1: {
        status: "failed",
        error: `Node failed (${secretToken})`,
        errorCode: "REMOTE_WORKER_ERROR",
        finishedAt: new Date().toISOString(),
      },
    },
  });

  const mediaServer = new LocalMediaServer({
    store,
    workflowRunner,
    workflowStore,
  });
  const origin = await mediaServer.start();

  try {
    assert.notEqual(
      mediaServer.waitToken,
      mediaServer.token,
      "waitToken must be distinct from media streaming token"
    );

    // 1. Reject missing token, wrong token, and media token -> 401
    const noTok = await fetch(`${origin}/__workflow_wait/${failedRun.id}`);
    assert.equal(noTok.status, 401);

    const wrongTok = await fetch(`${origin}/__workflow_wait/${failedRun.id}?token=bad_token`);
    assert.equal(wrongTok.status, 401);

    const mediaTok = await fetch(
      `${origin}/__workflow_wait/${failedRun.id}?token=${encodeURIComponent(mediaServer.token)}`
    );
    assert.equal(mediaTok.status, 401, "Media token must NOT authorize /__workflow_wait");

    // 2. Unknown runId with valid token -> 404
    const unknownRes = await fetch(mediaServer.buildWorkflowWaitUrl("wfrun_does_not_exist"));
    assert.equal(unknownRes.status, 404);
    const unknownJson = await unknownRes.json();
    assert.equal(unknownJson.ok, false);
    assert.equal(unknownJson.error, "Unknown workflow run");

    // 3. Disallowed HTTP method -> 405
    const postRes = await fetch(mediaServer.buildWorkflowWaitUrl(failedRun.id), { method: "POST" });
    assert.equal(postRes.status, 405);

    // 4. Already-failed run resolves immediately with 200, exact failedNodeId, redacted error, safe outputs only
    const settledRes = await fetch(mediaServer.buildWorkflowWaitUrl(failedRun.id));
    assert.equal(settledRes.status, 200);
    const settledJson = await settledRes.json();
    assert.equal(settledJson.ok, true);
    assert.equal(settledJson.runId, failedRun.id);
    assert.equal(settledJson.workflowId, wf.id);
    assert.equal(settledJson.status, "failed");
    assert.equal(settledJson.failedNodeId, "out1");
    assert.equal(settledJson.errorCode, "REMOTE_WORKER_ERROR");
    assert.deepEqual(settledJson.nodeProgressSummary, {
      completed: 1,
      failed: 1,
      running: 0,
      total: 2,
    });
    assert.equal(settledJson.outputs.p1.seed, 12345);
    assert.equal(settledJson.outputs.p1.secretLeak, undefined, "Non-allowlisted output fields must be stripped");
    assert.equal(
      JSON.stringify(settledJson).includes(secretToken),
      false,
      "Remote worker secret token must never leak in wait response"
    );

    // 5. Long-poll test: start waiting while running, trigger failure 150ms later, resolve < 500ms
    const runningRun = workflowStore.createRun({
      workflowId: wf.id,
      workflowName: wf.name,
      granularity: "full",
      status: "running",
      nodeStates: {
        p1: { status: "completed", outputs: { out: "ok" } },
        out1: { status: "running", outputs: {} },
      },
    });

    const t0 = Date.now();
    const waitPromise = fetch(mediaServer.buildWorkflowWaitUrl(runningRun.id));

    setTimeout(() => {
      workflowStore.updateRun(runningRun.id, {
        status: "failed",
        error: "Simulated CUDA OOM on out1",
        errorCode: "REMOTE_JOB_FAILED",
        nodeStates: {
          p1: { status: "completed", outputs: { out: "ok" } },
          out1: {
            status: "failed",
            error: "Simulated CUDA OOM on out1",
            errorCode: "REMOTE_JOB_FAILED",
            finishedAt: new Date().toISOString(),
          },
        },
      });
      workflowRunner.notifyRunChanged(runningRun.id);
    }, 150);

    const longPollRes = await waitPromise;
    const elapsed = Date.now() - t0;
    assert.equal(longPollRes.status, 200);
    assert.ok(elapsed < 500, `Expected wakeup in < 500ms, got ${elapsed}ms`);
    const longPollJson = await longPollRes.json();
    assert.equal(longPollJson.ok, true);
    assert.equal(longPollJson.status, "failed");
    assert.equal(longPollJson.failedNodeId, "out1");
    assert.equal(longPollJson.error, "Simulated CUDA OOM on out1");
    assert.equal(workflowRunner.waiters.size, 0, "Waiter set must be empty after resolution");

    // 6. Client disconnect cleanup test: aborting pending wait request cleans up listeners & controllers with zero leaks
    const stuckRun = workflowStore.createRun({
      workflowId: wf.id,
      workflowName: wf.name,
      granularity: "full",
      status: "running",
      nodeStates: {
        p1: { status: "running", outputs: {} },
      },
    });

    const waitUrlForAbort = mediaServer.buildWorkflowWaitUrl(stuckRun.id);
    await new Promise((resolve) => {
      const req = http.get(waitUrlForAbort);
      req.on("error", () => {});
      setTimeout(() => {
        assert.equal(workflowRunner.waiters.get(stuckRun.id)?.size, 1, "Waiter should be registered while connected");
        assert.equal(mediaServer._activeWaitControllers.size, 1, "Active wait controller should be tracked");
        req.destroy();
        resolve();
      }, 80);
    });

    // Wait briefly for server-side disconnect event to flush
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(
      workflowRunner.waiters.size,
      0,
      "All workflowRunner waiters must be cleaned up after client disconnect"
    );
    assert.equal(
      mediaServer._activeWaitControllers.size,
      0,
      "All active wait AbortControllers must be cleaned up after client disconnect"
    );

    // 7. Timeout response test (minimum clamped 1000ms)
    const timeoutRes = await fetch(
      mediaServer.buildWorkflowWaitUrl(stuckRun.id, { timeoutMs: 1000 })
    );
    assert.equal(timeoutRes.status, 200);
    const timeoutJson = await timeoutRes.json();
    assert.equal(timeoutJson.ok, false);
    assert.equal(timeoutJson.timedOut, true);
    assert.equal(timeoutJson.runId, stuckRun.id);
    assert.equal(timeoutJson.status, "running");
    assert.equal(workflowRunner.waiters.size, 0);

    // 8. Empty ?timeoutMs= falls back to default (does not clamp "" -> 0 -> 1000ms)
    const emptyTimeoutUrl = `${mediaServer.buildWorkflowWaitUrl(stuckRun.id)}&timeoutMs=`;
    const emptyTimeoutCtrl = new AbortController();
    let emptyTimeoutSettledEarly = false;
    const emptyTimeoutPromise = fetch(emptyTimeoutUrl, { signal: emptyTimeoutCtrl.signal })
      .then(() => {
        emptyTimeoutSettledEarly = true;
      })
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 1150));
    assert.equal(
      emptyTimeoutSettledEarly,
      false,
      "Empty timeoutMs query param must fall back to default 30m timeout instead of 1000ms"
    );
    emptyTimeoutCtrl.abort();
    await emptyTimeoutPromise;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(workflowRunner.waiters.size, 0);

    // 9. Shutdown regression: mediaServer.close() must resolve < 1000ms while a /__workflow_wait client is connected and return HTTP 503
    const activeWaitUrl = mediaServer.buildWorkflowWaitUrl(stuckRun.id);
    const clientPromise = fetch(activeWaitUrl).catch((err) => ({ fetchError: err }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(mediaServer._activeWaitControllers.size, 1);

    const closeStart = Date.now();
    await mediaServer.close();
    const closeElapsed = Date.now() - closeStart;
    assert.ok(closeElapsed < 1000, `mediaServer.close() deadlocked/took ${closeElapsed}ms`);
    assert.equal(mediaServer._activeWaitControllers.size, 0);
    assert.equal(workflowRunner.waiters.size, 0);

    const clientOutcome = await clientPromise;
    if (!clientOutcome.fetchError) {
      assert.equal(clientOutcome.status, 503);
      const body = await clientOutcome.json();
      assert.equal(body.ok, false);
    }
  } finally {
    await mediaServer.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("server/index.mjs --wait-url CLI waits for loopback JSON callback and rejects non-loopback or non-wait URLs", async () => {
  const indexPath = fileURLToPath(new URL("../server/index.mjs", import.meta.url));

  const runCli = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [indexPath, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out = [];
      const err = [];
      child.stdout.on("data", (d) => out.push(d));
      child.stderr.on("data", (d) => err.push(d));
      child.on("close", (code) => {
        resolve({
          code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      });
    });

  // 1. Reject non-loopback URLs, non-http schemes, and non-/__workflow_wait/ localhost paths (exit code 2)
  for (const badUrl of [
    "https://example.com/__workflow_wait/run1?token=abc",
    "http://192.168.1.5:8080/__workflow_wait/run1?token=abc",
    "http://evil.local/__workflow_wait/run1?token=abc",
    "http://127.0.0.1:8080/media?token=abc&path=/etc/passwd",
    "http://localhost:8080/v1/health",
    "file:///etc/passwd",
    "not-a-url",
  ]) {
    const res = await runCli(["--wait-url", badUrl]);
    assert.equal(res.code, 2, `Expected exit code 2 for ${badUrl}, got ${res.code}`);
    const parsedErr = JSON.parse(res.stderr.trim());
    assert.equal(parsedErr.ok, false);
  }

  // 2. Local loopback mock server: delayed failure callback + 401 rejection
  const mockSrv = http.createServer((req, res) => {
    if (req.url === "/__workflow_wait/run_fail?token=good") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            runId: "run_fail",
            workflowId: "wf_1",
            status: "failed",
            failedNodeId: "h3_clip_1",
            error: "Mock GPU failure",
            errorCode: "REMOTE_JOB_FAILED",
          })
        );
      }, 120);
      return;
    }
    if (req.url === "/__workflow_wait/run_fail?token=bad") {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized wait token" }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Unknown workflow run" }));
  });

  await new Promise((resolve) => mockSrv.listen(0, "127.0.0.1", resolve));
  const { port } = mockSrv.address();
  try {
    const t0 = Date.now();
    const okRes = await runCli([
      "--wait-url",
      `http://127.0.0.1:${port}/__workflow_wait/run_fail?token=good`,
    ]);
    const elapsed = Date.now() - t0;
    assert.equal(okRes.code, 0, `Expected exit code 0 on HTTP 200 JSON, stderr=${okRes.stderr}`);
    assert.ok(elapsed < 2000, `CLI wakeup took too long: ${elapsed}ms`);
    const payload = JSON.parse(okRes.stdout.trim());
    assert.equal(payload.ok, true);
    assert.equal(payload.status, "failed");
    assert.equal(payload.failedNodeId, "h3_clip_1");
    assert.equal(payload.error, "Mock GPU failure");

    const unauthRes = await runCli([
      `--wait-url=http://127.0.0.1:${port}/__workflow_wait/run_fail?token=bad`,
    ]);
    assert.equal(unauthRes.code, 1, "Expected exit code 1 on HTTP 401");
    const unauthPayload = JSON.parse(unauthRes.stderr.trim());
    assert.equal(unauthPayload.ok, false);
  } finally {
    await new Promise((resolve) => mockSrv.close(resolve));
  }
});
