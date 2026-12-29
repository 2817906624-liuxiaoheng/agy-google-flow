import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile as nodeExecFile } from "node:child_process";
import { guessMimeType } from "./store.mjs";
import { resolveFfmpegBinary } from "./video-concat.mjs";
import { redactWorkerSecrets } from "./remote-worker.mjs";

const POSTER_MAX_BYTES = 256 * 1024;
const POSTER_TIMEOUT_MS = 8000;
const WORKFLOW_WAIT_DEFAULT_TIMEOUT_MS = 1_800_000;
const WORKFLOW_WAIT_MIN_TIMEOUT_MS = 1_000;
const WORKFLOW_WAIT_MAX_TIMEOUT_MS = 3_600_000;
const WORKFLOW_SETTLED_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "waiting_input",
  "waiting_worker",
]);
const SAFE_NODE_OUTPUT_STRING_KEYS = [
  "video",
  "audio",
  "mask",
  "frame",
  "image",
  "first",
  "selected",
  "mediaType",
  "transition",
  "jobId",
  "colabNotebookUrl",
  "reasonCode",
  "reason",
];
const SAFE_NODE_OUTPUT_ARRAY_KEYS = [
  "videos",
  "images",
  "items",
  "candidates",
  "selectedList",
  "requiredCapabilities",
];
const SAFE_NODE_OUTPUT_NUMBER_KEYS = [
  "seed",
  "clipCount",
  "segmentCount",
  "cachedSegmentCount",
];

function timingSafeTokenEqual(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== "string") return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { invalid: true };

  let start;
  let end;
  if (!startStr) {
    const suffixLength = Number(endStr);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return { invalid: true };
  }

  return {
    invalid: false,
    start,
    end: Math.min(end, totalSize - 1),
  };
}

function execFileAsync(cmd, args, timeout = POSTER_TIMEOUT_MS, execFileFn = nodeExecFile) {
  return new Promise((resolve, reject) => {
    execFileFn(
      cmd,
      args,
      { timeout, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

/**
 * Extract or return a cached lightweight JPEG poster thumbnail (~15-45 KB) for a video file.
 * Returns null silently on any failure so preview rendering never blocks or crashes.
 */
export async function getOrCreateVideoPosterDataUrl({
  realTarget,
  stat,
  thumbnailsDir,
  ffmpegBin,
  execFileFn = nodeExecFile,
} = {}) {
  if (!realTarget || !stat || !thumbnailsDir) return null;
  try {
    fs.mkdirSync(thumbnailsDir, { recursive: true });
    const cacheKey = crypto
      .createHash("sha256")
      .update(`${realTarget}|${stat.size}|${Math.floor(stat.mtimeMs || 0)}`)
      .digest("hex")
      .slice(0, 24);
    const thumbPath = path.join(thumbnailsDir, `${cacheKey}.jpg`);

    if (!fs.existsSync(thumbPath)) {
      const bin = ffmpegBin || resolveFfmpegBinary();
      if (!bin) return null;
      const tmpPath = `${thumbPath}.${process.pid}.${Date.now()}.tmp.jpg`;
      try {
        await execFileAsync(
          bin,
          [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            "0",
            "-i",
            realTarget,
            "-frames:v",
            "1",
            "-vf",
            "scale='min(480,iw)':-2",
            "-q:v",
            "6",
            "-f",
            "image2",
            tmpPath,
          ],
          POSTER_TIMEOUT_MS,
          execFileFn
        );
        if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
          try {
            fs.renameSync(tmpPath, thumbPath);
          } catch {
            // Concurrent worker may have already written thumbPath
            if (!fs.existsSync(thumbPath)) {
              fs.copyFileSync(tmpPath, thumbPath);
            }
          }
        }
      } finally {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }

    if (!fs.existsSync(thumbPath)) return null;
    const thumbStat = fs.statSync(thumbPath);
    if (!thumbStat.isFile() || thumbStat.size <= 0 || thumbStat.size > POSTER_MAX_BYTES) {
      return null;
    }
    const buf = fs.readFileSync(thumbPath);
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function sanitizeNodeOutputsForWait(rawOutputs, redactFn) {
  if (!rawOutputs || typeof rawOutputs !== "object") return null;
  const safe = {};
  let hasAny = false;
  for (const key of SAFE_NODE_OUTPUT_STRING_KEYS) {
    const val = rawOutputs[key];
    if (typeof val === "string" && val.trim()) {
      safe[key] = key === "reason" ? redactFn(val) : val;
      hasAny = true;
    }
  }
  for (const key of SAFE_NODE_OUTPUT_ARRAY_KEYS) {
    const val = rawOutputs[key];
    if (Array.isArray(val) && val.length > 0) {
      const cleaned = val
        .filter((item) => typeof item === "string" && item.trim())
        .map((item) => String(item));
      if (cleaned.length > 0) {
        safe[key] = cleaned;
        hasAny = true;
      }
    }
  }
  for (const key of SAFE_NODE_OUTPUT_NUMBER_KEYS) {
    const val = rawOutputs[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      safe[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? safe : null;
}

export function buildWorkflowWaitSummary(
  run,
  { workflowStore = null, store = null, timedOut = false, elapsedMs = null } = {}
) {
  const secretToken =
    typeof store?.getRemoteWorkerCredentials === "function"
      ? String(store.getRemoteWorkerCredentials()?.token || "")
      : "";
  const redact = (text) => (text ? redactWorkerSecrets(String(text), secretToken) : text);

  const nodeStates = run?.nodeStates && typeof run.nodeStates === "object" ? run.nodeStates : {};
  const entries = Object.entries(nodeStates);

  let completed = 0;
  let failed = 0;
  let running = 0;
  let failedNodeId = null;
  let latestFailedAt = -1;
  const safeOutputs = {};

  for (const [nodeId, ns] of entries) {
    if (!ns || typeof ns !== "object") continue;
    if (ns.status === "completed" || ns.status === "skipped") {
      completed += 1;
    } else if (ns.status === "failed") {
      failed += 1;
      const finMs = Date.parse(ns.finishedAt || "") || 0;
      if (!failedNodeId || finMs >= latestFailedAt) {
        failedNodeId = nodeId;
        latestFailedAt = finMs;
      }
    } else if (ns.status === "running") {
      running += 1;
    }

    const projected = sanitizeNodeOutputsForWait(ns.outputs, redact);
    if (projected) {
      safeOutputs[nodeId] = projected;
    }
  }

  let wfNodeCount = 0;
  if (run?.granularity === "full" && workflowStore && typeof workflowStore.getWorkflow === "function") {
    try {
      const wf = workflowStore.getWorkflow(run.workflowId);
      if (Array.isArray(wf?.nodes)) {
        wfNodeCount = wf.nodes.length;
      }
    } catch {
      // ignore workflow lookup failure
    }
  }
  const total = Math.max(wfNodeCount, entries.length);

  let resolvedElapsedMs = 0;
  if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs)) {
    resolvedElapsedMs = Math.max(0, Math.round(elapsedMs));
  } else {
    const createdMs = Date.parse(run?.createdAt || "");
    const updatedMs = Date.parse(run?.updatedAt || "");
    const settled = WORKFLOW_SETTLED_STATUSES.has(run?.status);
    if (Number.isFinite(createdMs)) {
      const endMs = settled && Number.isFinite(updatedMs) ? updatedMs : Date.now();
      resolvedElapsedMs = Math.max(0, Math.round(endMs - createdMs));
    }
  }

  return {
    ok: !timedOut,
    ...(timedOut ? { timedOut: true } : {}),
    runId: run.id,
    workflowId: run.workflowId,
    status: run.status,
    error: run.error ? redact(run.error) : null,
    errorCode: run.errorCode || null,
    failedNodeId,
    waitingNodeId: run.waitingNodeId || null,
    nodeProgressSummary: {
      completed,
      failed,
      running,
      total,
    },
    outputs: safeOutputs,
    elapsedMs: resolvedElapsedMs,
  };
}

/**
 * Localhost-only read-only HTTP Range media streaming server + workflow transition wait endpoint.
 * Bound to 127.0.0.1 with an ephemeral port and per-session random 256-bit tokens.
 */
export class LocalMediaServer {
  constructor({ store, allowPathCheck, workflowRunner = null, workflowStore = null } = {}) {
    this.store = store;
    this.allowPathCheck = typeof allowPathCheck === "function" ? allowPathCheck : undefined;
    this.workflowRunner = workflowRunner || null;
    this.workflowStore = workflowStore || workflowRunner?.workflowStore || null;
    this.token = crypto.randomBytes(32).toString("hex");
    this.waitToken = crypto.randomBytes(32).toString("hex");
    this._activeWaitControllers = new Set();
    this.server = null;
    this.port = 0;
    this.origin = "";
  }

  async start() {
    if (this.server) return this.origin;
    const server = http.createServer((req, res) => {
      this._handleRequest(req, res);
    });
    // Allow long-lived loopback /__workflow_wait requests (up to 60 min) without
    // hitting Node's 5-minute default requestTimeout.
    server.requestTimeout = 0;

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      await new Promise((resolve) => server.close(resolve));
      throw new Error("Failed to bind local media server address");
    }

    this.server = server;
    this.port = addr.port;
    this.origin = `http://127.0.0.1:${addr.port}`;
    return this.origin;
  }

  buildMediaUrl(filePath) {
    if (!this.origin || !filePath) return null;
    const params = new URLSearchParams({
      token: this.token,
      path: String(filePath),
    });
    return `${this.origin}/media?${params.toString()}`;
  }

  buildWorkflowWaitUrl(runId, { timeoutMs } = {}) {
    if (!this.origin || !runId) return null;
    const cleanId = String(runId).trim();
    if (!cleanId) return null;
    const params = new URLSearchParams({ token: this.waitToken });
    if (timeoutMs !== undefined && timeoutMs !== null && Number.isFinite(Number(timeoutMs))) {
      const clamped = Math.max(
        WORKFLOW_WAIT_MIN_TIMEOUT_MS,
        Math.min(WORKFLOW_WAIT_MAX_TIMEOUT_MS, Math.floor(Number(timeoutMs)))
      );
      params.set("timeoutMs", String(clamped));
    }
    return `${this.origin}/__workflow_wait/${encodeURIComponent(cleanId)}?${params.toString()}`;
  }

  async close() {
    for (const ctrl of [...this._activeWaitControllers]) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    this._activeWaitControllers.clear();
    const server = this.server;
    this.server = null;
    this.port = 0;
    this.origin = "";
    if (!server) return;
    await new Promise((resolve) => {
      let done = false;
      let forceTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (forceTimer) {
          clearTimeout(forceTimer);
          forceTimer = null;
        }
        resolve();
      };
      try {
        server.once("close", finish);
        server.close(finish);
        if (typeof server.closeIdleConnections === "function") {
          server.closeIdleConnections();
        }
        if (typeof server.closeAllConnections === "function") {
          forceTimer = setTimeout(() => {
            try {
              server.closeAllConnections();
            } catch {
              // ignore
            }
          }, 100);
          if (typeof forceTimer.unref === "function") {
            forceTimer.unref();
          }
        }
      } catch {
        finish();
      }
    });
  }

  _sendJson(res, statusCode, payload, extraHeaders = {}) {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  async _handleWorkflowWaitRequest(req, res, urlObj, method) {
    if (method !== "GET") {
      this._sendJson(res, 405, { ok: false, error: "Method Not Allowed" }, { Allow: "GET" });
      return;
    }

    let providedToken = urlObj.searchParams.get("token") || "";
    if (!providedToken) {
      const auth = String(req.headers.authorization || "").trim();
      const parts = auth.split(/\s+/);
      if (parts.length === 2 && parts[0].toLowerCase() === "bearer") {
        providedToken = parts[1];
      }
    }
    if (!timingSafeTokenEqual(this.waitToken, providedToken)) {
      this._sendJson(res, 401, { ok: false, error: "Unauthorized wait token" });
      return;
    }

    let runId = "";
    try {
      runId = decodeURIComponent(urlObj.pathname.slice("/__workflow_wait/".length)).trim();
    } catch {
      this._sendJson(res, 400, { ok: false, error: "Invalid runId encoding" });
      return;
    }

    if (!runId || !this.workflowStore) {
      this._sendJson(res, 404, { ok: false, error: "Unknown workflow run" });
      return;
    }

    const initialRun = this.workflowStore.getRun(runId);
    if (!initialRun) {
      this._sendJson(res, 404, { ok: false, error: "Unknown workflow run" });
      return;
    }

    const rawTimeoutParam = urlObj.searchParams.get("timeoutMs");
    const parsedTimeout =
      rawTimeoutParam !== null && rawTimeoutParam.trim() !== "" ? Number(rawTimeoutParam) : NaN;
    const timeoutMs = Number.isFinite(parsedTimeout)
      ? Math.max(
          WORKFLOW_WAIT_MIN_TIMEOUT_MS,
          Math.min(WORKFLOW_WAIT_MAX_TIMEOUT_MS, Math.floor(parsedTimeout))
        )
      : WORKFLOW_WAIT_DEFAULT_TIMEOUT_MS;

    req.setTimeout(0);
    res.setTimeout(0);

    const isSettled = (r) =>
      Boolean(
        r &&
          WORKFLOW_SETTLED_STATUSES.has(r.status) &&
          !(this.workflowRunner && typeof this.workflowRunner.hasActive === "function" && this.workflowRunner.hasActive(runId))
      );

    if (isSettled(initialRun)) {
      this._sendJson(
        res,
        200,
        buildWorkflowWaitSummary(initialRun, {
          workflowStore: this.workflowStore,
          store: this.store,
          timedOut: false,
        })
      );
      return;
    }

    if (!this.workflowRunner || typeof this.workflowRunner.waitForRunTransition !== "function") {
      this._sendJson(
        res,
        200,
        buildWorkflowWaitSummary(initialRun, {
          workflowStore: this.workflowStore,
          store: this.store,
          timedOut: true,
        })
      );
      return;
    }

    const abortController = new AbortController();
    this._activeWaitControllers.add(abortController);

    const onDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.once("aborted", onDisconnect);
    res.once("close", onDisconnect);

    try {
      const waitRes = await this.workflowRunner.waitForRunTransition(runId, {
        timeoutMs,
        signal: abortController.signal,
      });
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        if (!res.writableEnded && !res.destroyed) {
          this._sendJson(
            res,
            503,
            { ok: false, error: "Server shutting down" },
            { Connection: "close" }
          );
        }
        return;
      }
      if (!waitRes.found || !waitRes.run) {
        this._sendJson(res, 404, { ok: false, error: "Unknown workflow run" });
        return;
      }
      this._sendJson(
        res,
        200,
        buildWorkflowWaitSummary(waitRes.run, {
          workflowStore: this.workflowStore,
          store: this.store,
          timedOut: Boolean(waitRes.timedOut),
        })
      );
    } finally {
      this._activeWaitControllers.delete(abortController);
      req.off("aborted", onDisconnect);
      res.off("close", onDisconnect);
    }
  }

  _handleRequest(req, res) {
    const method = (req.method || "GET").toUpperCase();

    let urlObj;
    try {
      urlObj = new URL(req.url || "/", this.origin || "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    if (urlObj.pathname.startsWith("/__workflow_wait/")) {
      this._handleWorkflowWaitRequest(req, res, urlObj, method).catch(() => {
        this._sendJson(res, 500, { ok: false, error: "Internal wait error" });
      });
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
      res.end("Method Not Allowed");
      return;
    }

    if (urlObj.pathname !== "/media") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const token = urlObj.searchParams.get("token") || "";
    if (!timingSafeTokenEqual(this.token, token)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const rawPath = urlObj.searchParams.get("path") || "";
    if (!rawPath) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Missing path");
      return;
    }

    let verified;
    try {
      verified = this.store.assertRecordedMediaPath(rawPath, {
        allowPathCheck: this.allowPathCheck,
      });
    } catch (err) {
      const code = err?.code;
      const status = code === "NOT_FOUND" ? 404 : code === "INVALID_ARGUMENT" ? 400 : 403;
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(status === 404 ? "Not Found" : "Forbidden");
      return;
    }

    const { realTarget, stat } = verified;
    const mimeType = guessMimeType(realTarget);
    const totalSize = stat.size;
    const baseHeaders = {
      "Content-Type": mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "cross-origin",
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, totalSize);
      if (!range || range.invalid) {
        res.writeHead(416, {
          ...baseHeaders,
          "Content-Range": `bytes */${totalSize}`,
        });
        res.end();
        return;
      }

      const chunkLength = range.end - range.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        "Content-Range": `bytes ${range.start}-${range.end}/${totalSize}`,
        "Content-Length": String(chunkLength),
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(realTarget, {
        start: range.start,
        end: range.end,
      });
      stream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": String(totalSize),
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(realTarget);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.destroy();
    });
    stream.pipe(res);
  }
}
