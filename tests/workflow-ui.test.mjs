import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { PRESETS } from "../server/workflow-presets.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const STUDIO_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "dist", "studio.html");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;
const TINY_VIDEO_DATA_URL =
  "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=";

function findChromiumExecutable() {
  const envPath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    process.env.CHROMIUM_EXECUTABLE_PATH ||
    process.env.CHROME_PATH ||
    process.env.GOOGLE_FLOW_CHROME_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const cacheRoots = [
    path.join(os.homedir(), ".cache", "ms-playwright"),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "ms-playwright")] : []),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
  ];
  for (const cacheRoot of cacheRoots) {
    if (!fs.existsSync(cacheRoot)) continue;
    const dirs = fs
      .readdirSync(cacheRoot)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates = [
        path.join(cacheRoot, dir, "chrome-linux64", "chrome"),
        path.join(cacheRoot, dir, "chrome-linux", "chrome"),
        path.join(cacheRoot, dir, "chrome-win", "chrome.exe"),
        path.join(cacheRoot, dir, "chrome-win64", "chrome.exe"),
        path.join(cacheRoot, dir, "chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join(cacheRoot, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }

  if (process.platform === "win32") {
    const winCandidates = [
      path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    ].filter(Boolean);
    for (const candidate of winCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error("Chromium executable not found in ms-playwright cache, system Chrome/Edge, or env");
}

function buildHostHarnessHtml(studioHtml) {
  const encodedHtml = JSON.stringify(studioHtml).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Mock MCP Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    iframe { border: 0; width: 100%; height: 100%; display: block; }
  </style>
</head>
<body>
  <iframe id="studio-frame" sandbox="allow-scripts allow-same-origin"></iframe>
  <script>
    window.__mcpCalls = [];
    window.__hostConfig = {
      capabilities: {
        message: {},
        updateModelContext: {},
        openLinks: {},
        serverTools: {},
      },
      context: {
        theme: "light",
        styles: { variables: {} },
      },
    };

    window.__setMockConfig = function(cfg) {
      if (cfg.capabilities !== undefined) window.__hostConfig.capabilities = cfg.capabilities;
      if (cfg.context !== undefined) window.__hostConfig.context = cfg.context;
      if (cfg.rejectStructuredModelContext !== undefined) {
        window.__hostConfig.rejectStructuredModelContext = Boolean(cfg.rejectStructuredModelContext);
      }
      if (cfg.failSendMessage !== undefined) {
        window.__hostConfig.failSendMessage = Boolean(cfg.failSendMessage);
      }
    };

    window.__pushToolResult = function(structuredContent) {
      const frame = document.getElementById("studio-frame");
      frame.contentWindow.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          content: [{ type: "text", text: "ok" }],
          structuredContent,
        },
      }, "*");
    };

    window.__pushHostContext = function(ctx) {
      const frame = document.getElementById("studio-frame");
      frame.contentWindow.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: ctx,
      }, "*");
    };

    window.__mountStudio = function() {
      const frame = document.getElementById("studio-frame");
      frame.srcdoc = ${encodedHtml};
    };

    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      const frame = document.getElementById("studio-frame");
      if (!frame || event.source !== frame.contentWindow) return;

      if (msg.id === undefined) {
        window.__mcpCalls.push({ method: msg.method, params: msg.params });
        return;
      }

      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "mock-antigravity-host", version: "1.0.0" },
            hostCapabilities: window.__hostConfig.capabilities,
            hostContext: window.__hostConfig.context,
          },
        }, "*");
        return;
      }

      window.__mcpCalls.push({ method: msg.method, params: msg.params });

      try {
        let result = {};
        if (msg.method === "tools/call") {
          const toolName = msg.params?.name;
          const args = msg.params?.arguments || {};
          if (typeof window.__handleToolCall === "function") {
            result = await window.__handleToolCall(toolName, args);
          } else {
            result = { content: [{ type: "text", text: "ok" }], structuredContent: {} };
          }
        } else if (msg.method === "ui/message") {
          result = window.__hostConfig.failSendMessage ? { isError: true } : { isError: false };
        } else if (msg.method === "ui/update-model-context") {
          if (window.__hostConfig.rejectStructuredModelContext && msg.params?.structuredContent) {
            throw new Error("Host rejects structuredContent on ui/update-model-context");
          }
          result = {};
        } else if (msg.method === "ui/open-link") {
          result = { isError: false };
        } else if (msg.method === "com.google.antigravity/toggle-aux-pane") {
          result = { isError: false };
        }
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result,
        }, "*");
      } catch (err) {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: String(err?.message || err) },
        }, "*");
      }
    });
  </script>
</body>
</html>`;
}

async function startHarnessServer(studioHtml) {
  const harnessHtml = buildHostHarnessHtml(studioHtml);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(harnessHtml);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function defaultModelsResponse() {
  return {
    content: [{ type: "text", text: "ok" }],
    structuredContent: {
      image: ["Nano Banana 3", "Nano Banana 2.1", "Nano Banana 2 Lite"],
      video: ["Omni 1.2 Flash", "Veo 3.1 - Lite"],
    },
  };
}

function defaultStatePayload(overrides = {}) {
  return {
    auth: { status: "logged_in", accountHint: "studio.tester@example.com" },
    account: {
      email: "studio.tester@example.com",
      credits: 1200,
      recaptchaReady: true,
      activeProjectId: "proj_wf_1",
      activeProjectTitle: "Workflow Studio Project",
      projects: [{ id: "proj_wf_1", title: "Workflow Studio Project" }],
    },
    settings: {
      flowUrl: "https://flow.google.com",
      proxyServer: "",
      defaultMode: "image",
      defaultImageModel: "Nano Banana 3",
      defaultVideoModel: "Omni 1.2 Flash",
      defaultAspectRatio: "16:9",
      defaultCount: 1,
      outputDir: "/tmp/flow-outputs",
      language: "zh-CN",
    },
    jobs: [
      {
        id: "job_gal_img_1",
        mode: "image",
        prompt: "画廊参考图一",
        model: "Nano Banana 3",
        aspectRatio: "16:9",
        count: 1,
        projectId: "proj_wf_1",
        status: "completed",
        outputs: [
          {
            path: "/tmp/flow-outputs/gal_1.png",
            filename: "gal_1.png",
            mimeType: "image/png",
            exists: true,
          },
        ],
        createdAt: "2026-12-15T06:00:00.000Z",
      },
      {
        id: "job_gal_vid_1",
        mode: "video",
        prompt: "画廊视频一",
        model: "Omni 1.2 Flash",
        aspectRatio: "16:9",
        duration: 8,
        resolution: "720p",
        count: 1,
        projectId: "proj_wf_1",
        status: "completed",
        outputs: [
          {
            path: "/tmp/flow-outputs/gal_v1.mp4",
            filename: "gal_v1.mp4",
            mimeType: "video/mp4",
            exists: true,
          },
        ],
        createdAt: "2026-12-15T06:05:00.000Z",
      },
    ],
    outputDir: "/tmp/flow-outputs",
    ...overrides,
  };
}

async function inspectFrameInvariants(frame) {
  return frame.evaluate(() => {
    const docEl = document.documentElement;
    const overflowX = docEl.scrollWidth > docEl.clientWidth;
    const bodyText = document.body?.innerText || "";
    const fullHtml = document.documentElement?.outerHTML || "";

    const badStepMatches = [
      { label: "第一步", re: /第一步/ },
      { label: "第二步", re: /第二步/ },
      { label: "第三步", re: /第三步/ },
      { label: "Step 1/2/3", re: /(?<![A-Za-z0-9-])Step [123](?!(?:\.\d|\d))/ },
    ]
      .filter(({ re }) => re.test(bodyText) || re.test(fullHtml))
      .map(({ label }) => label);

    const fileBindings = [];
    document.querySelectorAll("[src], [href]").forEach((el) => {
      const src = el.getAttribute("src");
      const href = el.getAttribute("href");
      if (src && src.startsWith("file://")) fileBindings.push(`src=${src}`);
      if (href && href.startsWith("file://")) fileBindings.push(`href=${href}`);
    });

    const isVisible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const rectsOverlap = (a, b) => {
      const eps = 1.5;
      return !(
        a.right <= b.left + eps ||
        b.right <= a.left + eps ||
        a.bottom <= b.top + eps ||
        b.bottom <= a.top + eps
      );
    };

    const overlaps = [];
    const topbarBtns = [...document.querySelectorAll(".studio-topbar button")].filter(isVisible);
    for (let i = 0; i < topbarBtns.length; i++) {
      const ra = topbarBtns[i].getBoundingClientRect();
      for (let j = i + 1; j < topbarBtns.length; j++) {
        const rb = topbarBtns[j].getBoundingClientRect();
        if (rectsOverlap(ra, rb)) {
          overlaps.push(
            `.studio-topbar button: "${topbarBtns[i].innerText.trim()}" overlaps "${topbarBtns[j].innerText.trim()}"`
          );
        }
      }
    }

    return {
      overflowX,
      scrollWidth: docEl.scrollWidth,
      clientWidth: docEl.clientWidth,
      badStepMatches,
      fileBindings,
      overlaps,
    };
  });
}

function makeAllEightNodesWorkflow() {
  const now = "2026-12-15T06:30:00.000Z";
  return {
    id: "wf_all_eight",
    name: "全节点验收画布",
    description: "All 8 node types for acceptance testing",
    isPreset: false,
    nodes: [
      {
        id: "n_prompt",
        type: "prompt",
        position: { x: 20, y: 20 },
        data: { label: "Prompt Node", config: { text: "golden hour mist" } },
      },
      {
        id: "n_template",
        type: "template",
        position: { x: 20, y: 260 },
        data: {
          label: "Template Node",
          config: { template: "{{subject}}, {{style}}", variables: ["subject", "style"] },
        },
      },
      {
        id: "n_media",
        type: "media",
        position: { x: 20, y: 540 },
        data: { label: "Media Node", config: { mediaPaths: [], mode: "list" } },
      },
      {
        id: "n_image_gen",
        type: "image_gen",
        position: { x: 360, y: 20 },
        data: {
          label: "Image Gen Node",
          config: {
            prompt: "",
            model: "Nano Banana 3",
            aspectRatio: "16:9",
            resolution: "2k",
            thinkingLevel: "medium",
            count: 1,
            autoTranslatePrompt: true,
          },
        },
      },
      {
        id: "n_video_gen",
        type: "video_gen",
        position: { x: 360, y: 460 },
        data: {
          label: "Video Gen Node",
          config: {
            prompt: "",
            videoMode: "frames",
            model: "Omni 1.2 Flash",
            aspectRatio: "16:9",
            resolution: "720p",
            duration: 8,
            count: 1,
            autoTranslatePrompt: true,
          },
        },
      },
      {
        id: "n_picker",
        type: "picker",
        position: { x: 720, y: 20 },
        data: {
          label: "Picker Node",
          config: { pauseForSelection: true, selectedIndices: [0] },
        },
      },
      {
        id: "n_frame_extract",
        type: "frame_extract",
        position: { x: 720, y: 320 },
        data: {
          label: "Frame Extract Node",
          config: { mode: "last", percent: 50 },
        },
      },
      {
        id: "n_output",
        type: "output",
        position: { x: 1060, y: 180 },
        data: {
          label: "Output Node",
          config: { label: "Final Output" },
        },
      },
    ],
    edges: [],
    createdAt: now,
    updatedAt: now,
  };
}

function makeConnectionTestWorkflow() {
  const now = "2026-12-15T06:40:00.000Z";
  return {
    id: "wf_conn_test",
    name: "连线与校验画布",
    description: "Port compatibility and DAG cycle tests",
    isPreset: false,
    nodes: [
      {
        id: "c_prompt",
        type: "prompt",
        position: { x: 0, y: 0 },
        data: { label: "P", config: { text: "sky" } },
      },
      {
        id: "c_img",
        type: "image_gen",
        position: { x: 360, y: 0 },
        data: {
          label: "I",
          config: {
            prompt: "",
            model: "Nano Banana 3",
            aspectRatio: "16:9",
            resolution: "2k",
            thinkingLevel: "medium",
            count: 1,
            autoTranslatePrompt: true,
          },
        },
      },
      {
        id: "c_pick",
        type: "picker",
        position: { x: 720, y: 0 },
        data: {
          label: "K",
          config: { pauseForSelection: true, selectedIndices: [0] },
        },
      },
      {
        id: "c_vid",
        type: "video_gen",
        position: { x: 360, y: 480 },
        data: {
          label: "V",
          config: {
            prompt: "",
            videoMode: "frames",
            model: "Omni 1.2 Flash",
            aspectRatio: "16:9",
            resolution: "720p",
            duration: 8,
            count: 1,
            autoTranslatePrompt: true,
          },
        },
      },
      {
        id: "c_ext",
        type: "frame_extract",
        position: { x: 0, y: 480 },
        data: { label: "E", config: { mode: "last", percent: 50 } },
      },
      {
        id: "c_out",
        type: "output",
        position: { x: 720, y: 480 },
        data: { label: "O", config: { label: "" } },
      },
    ],
    edges: [],
    createdAt: now,
    updatedAt: now,
  };
}

async function attachErrorListeners(page) {
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  return errors;
}

async function dragConnectHandles(page, contentFrame, srcSelector, dstSelector) {
  const frameBox = await page.locator("#studio-frame").boundingBox();
  assert.ok(frameBox, "#studio-frame boundingBox must exist");

  const coords = await contentFrame.evaluate(
    ({ sSel, dSel }) => {
      const s = document.querySelector(sSel);
      const d = document.querySelector(dSel);
      if (!s || !d) return null;
      const sr = s.getBoundingClientRect();
      const dr = d.getBoundingClientRect();
      return {
        sx: sr.left + sr.width / 2,
        sy: sr.top + sr.height / 2,
        dx: dr.left + dr.width / 2,
        dy: dr.top + dr.height / 2,
      };
    },
    { sSel: srcSelector, dSel: dstSelector }
  );
  assert.ok(coords, `Handles not found: ${srcSelector} -> ${dstSelector}`);

  const startX = frameBox.x + coords.sx;
  const startY = frameBox.y + coords.sy;
  const endX = frameBox.x + coords.dx;
  const endY = frameBox.y + coords.dy;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 14 });
  await page.waitForTimeout(80);
  await page.mouse.up();
  await page.waitForTimeout(120);
}

test("Google Flow Studio Workflow Canvas UI acceptance suite", async (t) => {
  assert.ok(fs.existsSync(STUDIO_HTML_PATH), "ui/dist/studio.html must exist");
  const studioHtml = fs.readFileSync(STUDIO_HTML_PATH, "utf8");

  // 1. Static single-file CSP & React Flow CSS bundle invariants
  await t.test("Static bundle, single-file CSP & React Flow CSS invariants on ui/dist/studio.html", () => {
    assert.match(studioHtml, /^<!doctype html>/i, "must start with <!doctype html>");
    assert.ok(studioHtml.includes("<style>") && studioHtml.includes("</style>"), "must contain inline <style>");
    assert.ok(studioHtml.includes("<script>") && studioHtml.includes("</script>"), "must contain inline <script>");

    assert.ok(!/<script[^>]+src=/i.test(studioHtml), "must not contain external <script src=...>");
    assert.ok(!/<link[^>]+rel=["']?stylesheet/i.test(studioHtml), "must not contain external stylesheet <link>");
    assert.ok(!/<link[^>]+href=["']?https?:/i.test(studioHtml), "must not contain external <link href=...>");
    assert.ok(!/(?:src|href)\s*=\s*["']?file:\/\//i.test(studioHtml), "must not contain file:// src/href attributes");
    assert.ok(!studioHtml.includes("192.168."), "studio.html must not contain hardcoded LAN IP");
    assert.ok(studioHtml.includes(".react-flow__node"), "studio.html must inline React Flow styles");
    assert.ok(studioHtml.includes("--xy-"), "studio.html must preserve --xy-* CSS variables");

    const stepGuardRe = /(?<![A-Za-z0-9-])Step [123](?!(?:\.\d|\d))/;
    assert.equal(stepGuardRe.test("Step 1. Do X"), true, "Narrowed Step regex must still catch 'Step 1. Do X'");
    assert.equal(stepGuardRe.test("ACE-Step 1.5"), false, "Narrowed Step regex must allow 'ACE-Step 1.5'");

    for (const { label, re } of [
      { label: "第一步", re: /第一步/ },
      { label: "第二步", re: /第二步/ },
      { label: "第三步", re: /第三步/ },
      { label: "Step 1/2/3", re: stepGuardRe },
    ]) {
      assert.ok(!re.test(studioHtml), `studio.html must not contain '${label}'`);
    }
  });

  const executablePath = findChromiumExecutable();
  const server = await startHarnessServer(studioHtml);
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  t.after(async () => {
    await browser.close().catch(() => {});
    await server.close().catch(() => {});
  });

  // 2. View Switching, ComposerDock hide, ToastAlert visibility, Sidebar collapse, polling safety, open_studio & viewports
  await t.test("View switching, ComposerDock hide, ToastAlert visibility, Sidebar collapse, polling guard & wide/narrow viewports", async () => {
    for (const vp of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
      { width: 360, height: 780 },
    ]) {
      const context = await browser.newContext({ viewport: vp });
      const page = await context.newPage();
      const errors = await attachErrorListeners(page);

      const userWorkflows = [makeAllEightNodesWorkflow()];
      await page.goto(server.url);
      await page.exposeFunction("__handleToolCall", async (name, args) => {
        if (name === "get_state") {
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: defaultStatePayload(),
          };
        }
        if (name === "flow_list_models") return defaultModelsResponse();
        if (name === "flow_list_workflows") {
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, presets: PRESETS, workflows: userWorkflows },
          };
        }
        if (name === "list_workflow_runs") {
          return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
        }
        if (name === "flow_save_workflow") {
          const saved = {
            ...userWorkflows[0],
            name: args.name || userWorkflows[0].name,
            nodes: args.nodes || userWorkflows[0].nodes,
            edges: args.edges || userWorkflows[0].edges,
            updatedAt: new Date().toISOString(),
          };
          userWorkflows[0] = saved;
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, workflow: saved },
          };
        }
        if (name === "get_media_preview") {
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              path: args.path,
              mimeType: args.path.endsWith(".mp4") ? "video/mp4" : "image/png",
              previewable: true,
              dataUrl: args.path.endsWith(".mp4") ? TINY_VIDEO_DATA_URL : TINY_PNG_DATA_URL,
            },
          };
        }
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
      });

      await page.evaluate(() => window.__mountStudio());
      const frame = page.frameLocator("#studio-frame");
      const frameHandle = await page.$("#studio-frame");
      const contentFrame = await frameHandle.contentFrame();

      await frame.locator("#composer-slot").waitFor({ state: "visible" });
      await frame.locator("#btn-view-workflow").click();
      await frame.locator("#workflow-workspace").waitFor({ state: "visible" });

      // ComposerDock is completely hidden while workflow view is active
      assert.equal(await frame.locator("#composer-slot").count(), 0, `${vp.width}x${vp.height}: #composer-slot must be hidden in workflow view`);

      // ToastAlert renders cleanly inside .studio-main-col.is-workflow-view outside ComposerDock
      await frame.locator("#btn-wf-save").click();
      await frame.locator(".studio-main-col.is-workflow-view #alert-slot .alert-banner").waitFor({ state: "visible" });
      const toastOutsideComposer = await contentFrame.evaluate(() => {
        const alertSlot = document.getElementById("alert-slot");
        const composerSlot = document.getElementById("composer-slot");
        return Boolean(alertSlot && !composerSlot && alertSlot.closest(".studio-main-col.is-workflow-view"));
      });
      assert.equal(toastOutsideComposer, true, "ToastAlert must remain visible outside hidden ComposerDock");

      // Sidebar collapse/expand
      if (vp.width >= 768) {
        assert.equal(
          await frame.locator("#studio-sidebar").evaluate((el) => el.classList.contains("collapsed-wide")),
          false
        );
        await frame.locator("#btn-toggle-sidebar").click();
        assert.equal(
          await frame.locator("#studio-sidebar").evaluate((el) => el.classList.contains("collapsed-wide")),
          true,
          "Wide sidebar must collapse on #btn-toggle-sidebar click"
        );
        await frame.locator("#btn-toggle-sidebar").click();
        assert.equal(
          await frame.locator("#studio-sidebar").evaluate((el) => el.classList.contains("collapsed-wide")),
          false,
          "Wide sidebar must re-expand on #btn-toggle-sidebar click"
        );
      } else {
        assert.equal(
          await frame.locator("#studio-sidebar").evaluate((el) => el.classList.contains("open-narrow")),
          false,
          `${vp.width}x${vp.height}: narrow sidebar must start collapsed`
        );
        await frame.locator("#btn-toggle-sidebar").click();
        assert.equal(
          await frame.locator("#studio-sidebar").evaluate((el) => el.classList.contains("open-narrow")),
          true,
          `${vp.width}x${vp.height}: narrow sidebar must open on toggle`
        );
        await frame.locator("#btn-close-sidebar").click();
        assert.equal(
          await frame.locator("#studio-sidebar").evaluate((el) => el.classList.contains("open-narrow")),
          false,
          `${vp.width}x${vp.height}: narrow sidebar must close on #btn-close-sidebar`
        );
      }

      // Check zero topbar overlaps & zero horizontal overflow
      const inv = await inspectFrameInvariants(contentFrame);
      assert.equal(inv.overflowX, false, `${vp.width}x${vp.height} workflow view overflowX: ${inv.scrollWidth} > ${inv.clientWidth}`);
      assert.deepEqual(inv.overlaps, [], `${vp.width}x${vp.height} topbar button overlaps`);
      assert.deepEqual(inv.badStepMatches, []);
      assert.deepEqual(inv.fileBindings, []);

      // Wide viewport specific checks: background get_state guard & open_studio push
      if (vp.width === 1280) {
        await page.evaluate(() => {
          window.__pushToolResult({
            auth: { status: "logged_in", accountHint: "studio.tester@example.com" },
            account: { email: "studio.tester@example.com", credits: 999 },
            jobs: [],
          });
        });
        await frame.locator("#credits-pill").getByText("999 积分").waitFor({ state: "visible" });
        assert.equal(
          await frame.locator("#workflow-workspace").isVisible(),
          true,
          "Background get_state push without view/workflowId must NOT kick user back to Gallery"
        );

        // Switch back to Gallery, then simulate open_studio tool result pushing view=workflow & workflowId
        await frame.locator("#btn-view-gallery").click();
        await frame.locator("#composer-slot").waitFor({ state: "visible" });
        await page.evaluate(() => {
          window.__pushToolResult({
            ok: true,
            view: "workflow",
            workflowId: "preset_first_last_frames",
          });
        });
        await frame.locator("#workflow-workspace").waitFor({ state: "visible" });
        assert.equal(
          await frame.locator("#wf-selector").getAttribute("data-value"),
          "preset_first_last_frames",
          "open_studio tool result must switch to workflow view and load requested workflowId"
        );
        assert.equal(await frame.locator("#workflow-workspace select").count(), 0, "Workflow view must use themed custom dropdowns instead of native <select>");
        assert.equal(await frame.locator("#btn-wf-new").count(), 0, "Duplicate toolbar New Workflow button must be removed");
        assert.equal(await frame.locator(".wf-quick-palette").count(), 0, "Duplicate quick node chips must be removed");
      }

      assert.deepEqual(errors, []);
      await context.close();
    }
  });

  // 3. 8 Custom Node Cards, 4 Typed Ports, Interactive Controls & DAG Compatibility Validation
  await t.test("8 custom node cards, 4 port colors, interactive nodrag controls, template dynamic ports, model params & DAG compatibility", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const wfEight = makeAllEightNodesWorkflow();
    const wfConn = makeConnectionTestWorkflow();

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name) => {
      if (name === "get_state") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: defaultStatePayload({ jobs: [] }),
        };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [wfEight, wfConn] },
        };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    await frame.locator("#workflow-workspace").waitFor({ state: "visible" });

    // 3a. Verify all 8 custom node types render with .react-flow__node
    const nodeTypes = [
      "prompt",
      "template",
      "media",
      "image_gen",
      "video_gen",
      "picker",
      "frame_extract",
      "output",
    ];
    await frame.locator(".react-flow__node").first().waitFor({ state: "visible" });
    assert.equal(await frame.locator(".react-flow__node").count(), 8, "Must render 8 .react-flow__node elements");
    for (const nt of nodeTypes) {
      assert.equal(
        await frame.locator(`.react-flow__node [data-wf-node-type="${nt}"]`).count(),
        1,
        `Must render custom node card for '${nt}'`
      );
    }

    // 3b. Verify all 4 port color tokens and handles
    const portColors = await contentFrame.evaluate(() => {
      const rootStyle = getComputedStyle(document.documentElement);
      const handleColor = (pt) => {
        const el = document.querySelector(`.react-flow__handle[data-port-type="${pt}"]`);
        return el ? getComputedStyle(el).backgroundColor : null;
      };
      return {
        tokens: {
          text: rootStyle.getPropertyValue("--port-text").trim(),
          image: rootStyle.getPropertyValue("--port-image").trim(),
          images: rootStyle.getPropertyValue("--port-images").trim(),
          video: rootStyle.getPropertyValue("--port-video").trim(),
        },
        handles: {
          text: handleColor("text"),
          image: handleColor("image"),
          images: handleColor("images"),
          video: handleColor("video"),
          media: handleColor("media"),
        },
      };
    });
    assert.equal(portColors.tokens.text, "#3b82f6");
    assert.equal(portColors.tokens.image, "#10b981");
    assert.equal(portColors.tokens.images, "#8b5cf6");
    assert.equal(portColors.tokens.video, "#f59e0b");
    assert.equal(portColors.handles.text, "rgb(59, 130, 246)");
    assert.equal(portColors.handles.image, "rgb(16, 185, 129)");
    assert.equal(portColors.handles.images, "rgb(139, 92, 246)");
    assert.equal(portColors.handles.video, "rgb(245, 158, 11)");
    assert.ok(portColors.handles.media, "output.media handle must be rendered");

    // 3c. Verify video_gen frames vs ingredients port highlighting
    const vidNode = frame.locator('[data-wf-node-id="n_video_gen"]');
    const checkVideoModeHighlight = async () =>
      vidNode.evaluate((el) => {
        const rowClass = (handleId) => {
          const handle = el.querySelector(`.react-flow__handle[data-handleid="${handleId}"]`);
          const row = handle?.closest(".wf-port-row");
          return row ? { highlighted: row.classList.contains("is-highlighted"), dimmed: row.classList.contains("is-dimmed") } : null;
        };
        return {
          startFrame: rowClass("startFrame"),
          endFrame: rowClass("endFrame"),
          refs: rowClass("refs"),
        };
      });

    const framesState = await checkVideoModeHighlight();
    assert.deepEqual(framesState.startFrame, { highlighted: true, dimmed: false });
    assert.deepEqual(framesState.endFrame, { highlighted: true, dimmed: false });
    assert.deepEqual(framesState.refs, { highlighted: false, dimmed: true });

    await vidNode.getByRole("tab", { name: "参考素材" }).click();
    const ingState = await checkVideoModeHighlight();
    assert.deepEqual(ingState.startFrame, { highlighted: false, dimmed: true });
    assert.deepEqual(ingState.endFrame, { highlighted: false, dimmed: true });
    assert.deepEqual(ingState.refs, { highlighted: true, dimmed: false });

    // 3d. Verify interactive controls inside nodes have nodrag/nopan & don't move node
    const promptNode = frame.locator('[data-wf-node-id="n_prompt"]');
    const beforeBox = await promptNode.boundingBox();
    assert.equal(
      await promptNode.locator(".wf-node-body").evaluate((el) => el.classList.contains("nodrag") && el.classList.contains("nopan")),
      true,
      "Node body must carry nodrag nopan classes"
    );
    await promptNode.locator("textarea").fill("A luminous glass pavilion");
    assert.equal(await promptNode.locator("textarea").inputValue(), "A luminous glass pavilion");
    const afterBox = await promptNode.boundingBox();
    assert.ok(Math.abs(beforeBox.x - afterBox.x) < 1 && Math.abs(beforeBox.y - afterBox.y) < 1, "Typing inside node must not drag node");

    // 3e. Verify template dynamic var:<name> handles
    const tplNode = frame.locator('[data-wf-node-id="n_template"]');
    await tplNode.locator("textarea").fill("{{hero}} exploring {{biome}} under {{mood}}");
    await tplNode.locator('.react-flow__handle[data-handleid="var:hero"]').waitFor({ state: "visible" });
    await tplNode.locator('.react-flow__handle[data-handleid="var:biome"]').waitFor({ state: "visible" });
    await tplNode.locator('.react-flow__handle[data-handleid="var:mood"]').waitFor({ state: "visible" });
    assert.equal(await tplNode.locator('.react-flow__handle[data-handleid="var:subject"]').count(), 0);
    assert.equal(await tplNode.locator(".wf-var-pill").count(), 3);

    // 3f. Verify image_gen & video_gen parameter controls (custom themed dropdowns)
    const imgNode = frame.locator('[data-wf-node-id="n_image_gen"]');
    const imgRatioTrigger = imgNode.locator(".themed-select-trigger").nth(1);
    await imgRatioTrigger.click();
    assert.equal(
      await imgNode.locator(".themed-select-menu [role='option']").count(),
      14,
      "image_gen must support all 14 aspect ratios"
    );
    await imgRatioTrigger.click();
    await imgNode.getByRole("button", { name: "1K" }).click();
    await imgNode.getByRole("button", { name: "高" }).click();
    await imgNode.getByRole("button", { name: "x3" }).click();
    assert.equal(await imgNode.getByRole("button", { name: "x3" }).evaluate((el) => el.classList.contains("active")), true);
    // Switch to Nano Banana 2 Lite -> hides 1K/2K and thinking level
    await imgNode.locator(".themed-select-trigger").nth(0).click();
    await imgNode.locator('[data-select-option="Nano Banana 2 Lite"]').click();
    assert.equal(await imgNode.getByRole("button", { name: "1K" }).count(), 0);
    assert.equal(await imgNode.getByRole("button", { name: "高" }).count(), 0);

    // video_gen: Omni 1.2 Flash has 360p/720p & 3-15s slider; Veo 3.1 - Lite hides them
    await vidNode.getByRole("button", { name: "360p" }).click();
    const durSlider = vidNode.locator("input[type='range']");
    assert.equal(await durSlider.getAttribute("min"), "3");
    assert.equal(await durSlider.getAttribute("max"), "15");
    await durSlider.fill("12");
    await vidNode.getByText("12 秒").waitFor({ state: "visible" });
    await vidNode.locator(".themed-select-trigger").first().click();
    await vidNode.locator('[data-select-option="Veo 3.1 - Lite"]').click();
    assert.equal(await vidNode.getByRole("button", { name: "360p" }).count(), 0);
    assert.equal(await vidNode.locator("input[type='range']").count(), 0);

    // 3g. Port compatibility & DAG cycle validation via real React Flow UI drag-connect
    await frame.locator("#wf-selector").click();
    await frame.locator('#wf-selector-menu [data-select-option="wf_conn_test"]').click();
    await frame.locator('[data-wf-node-id="c_prompt"]').waitFor({ state: "visible" });
    await frame.locator("#btn-wf-fit-view").click();
    await page.waitForTimeout(300);

    assert.equal(await frame.locator(".react-flow__edge").count(), 0);

    // Compatible 1: text -> text (c_prompt.out -> c_img.prompt)
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_prompt"] .react-flow__handle[data-handleid="out"]',
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="prompt"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 1, "Compatible text -> text edge must be accepted");

    // Compatible 2: images -> images (c_img.images -> c_pick.in)
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="images"]',
      '[data-wf-node-id="c_pick"] .react-flow__handle[data-handleid="in"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 2, "Compatible images -> images edge must be accepted");

    // Compatible 3: images -> image auto-downgrade (c_img.images -> c_vid.startFrame)
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="images"]',
      '[data-wf-node-id="c_vid"] .react-flow__handle[data-handleid="startFrame"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 3, "Compatible images -> image auto-downgrade edge must be accepted");

    // Compatible 4: image -> media (c_img.first -> c_out.media)
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="first"]',
      '[data-wf-node-id="c_out"] .react-flow__handle[data-handleid="media"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 4, "Compatible image -> media edge must be accepted");

    // Incompatible 1: text -> video (c_prompt.out -> c_ext.video) must be rejected
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_prompt"] .react-flow__handle[data-handleid="out"]',
      '[data-wf-node-id="c_ext"] .react-flow__handle[data-handleid="video"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 4, "Incompatible text -> video edge must be rejected");

    // Incompatible 2: self-loop (c_img.images -> c_img.refs) must be rejected
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="images"]',
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="refs"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 4, "Self-loop edge must be rejected");

    // Incompatible 3: DAG cycle (c_img -> c_pick exists; c_pick.selectedList -> c_img.refs creates cycle) must be rejected
    await dragConnectHandles(
      page,
      contentFrame,
      '[data-wf-node-id="c_pick"] .react-flow__handle[data-handleid="selectedList"]',
      '[data-wf-node-id="c_img"] .react-flow__handle[data-handleid="refs"]'
    );
    assert.equal(await frame.locator(".react-flow__edge").count(), 4, "Cyclic edge must be rejected");

    assert.deepEqual(errors, []);
    await context.close();
  });

  // 4. Interactive Flows: 6 Presets & Clone, Send to Canvas, Picker waiting_input Resume, Output Lightbox & Save-As, Export/Import JSON
  await t.test("Interactive flows: 6 presets clone, Gallery Send to Canvas, picker waiting_input resume, output lightbox/save-as, export/import JSON", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    let userWorkflows = [];
    let currentRun = null;
    const candidate0 = "/tmp/flow-outputs/cand_0.png";
    const candidate1 = "/tmp/flow-outputs/cand_1.png";
    const finalVideo = "/tmp/flow-outputs/final_out.mp4";

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: defaultStatePayload(),
        };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: userWorkflows },
        };
      }
      if (name === "list_workflow_runs") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, runs: currentRun ? [currentRun] : [] },
        };
      }
      if (name === "flow_save_workflow") {
        const cloned = {
          id: args.id || `wf_cloned_${userWorkflows.length + 1}`,
          name: args.name,
          description: args.description || "",
          isPreset: false,
          nodes: args.nodes,
          edges: args.edges,
          createdAt: "2026-12-15T06:50:00.000Z",
          updatedAt: "2026-12-15T06:50:00.000Z",
        };
        const idx = userWorkflows.findIndex((w) => w.id === cloned.id);
        if (idx >= 0) userWorkflows[idx] = cloned;
        else userWorkflows = [cloned, ...userWorkflows];
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, workflow: cloned } };
      }
      if (name === "flow_run_workflow") {
        currentRun = {
          id: "wfrun_picker_1",
          workflowId: args.workflowId,
          workflowName: "文生图 → 选图 → 图生视频 (副本)",
          projectId: "proj_wf_1",
          granularity: args.granularity || "full",
          startNodeId: null,
          force: Boolean(args.force),
          status: "waiting_input",
          waitingNodeId: "pick1",
          error: "",
          errorCode: null,
          nodeStates: {
            p1: { status: "completed", outputs: { out: "cyberpunk rooftop" } },
            img1: {
              status: "completed",
              jobId: "job_wf_img_1",
              outputs: { images: [candidate0, candidate1], first: candidate0, jobId: "job_wf_img_1" },
            },
            pick1: {
              status: "waiting_input",
              outputs: { candidates: [candidate0, candidate1], selected: null, selectedList: [] },
            },
          },
          createdAt: "2026-12-15T06:51:00.000Z",
          updatedAt: "2026-12-15T06:51:05.000Z",
        };
        return {
          content: [{ type: "text", text: "waiting_input" }],
          structuredContent: { ok: true, waitingForInput: true, run: currentRun },
        };
      }
      if (name === "flow_resume_workflow_run") {
        currentRun = {
          ...currentRun,
          status: "completed",
          waitingNodeId: null,
          nodeStates: {
            ...currentRun.nodeStates,
            pick1: {
              status: "completed",
              confirmedSelection: {
                selectedIndices: args.selectedIndices || [1],
                selectedPaths: args.selectedPaths || [candidate1],
                candidatesFingerprint: "fp_1",
              },
              outputs: {
                candidates: [candidate0, candidate1],
                selected: candidate1,
                selectedList: [candidate1],
              },
            },
            vid1: {
              status: "completed",
              jobId: "job_wf_vid_1",
              outputs: { video: finalVideo, videos: [finalVideo], jobId: "job_wf_vid_1" },
            },
            out1: {
              status: "completed",
              outputs: { mediaType: "image", items: [candidate1] },
            },
          },
        };
        return { content: [{ type: "text", text: "completed" }], structuredContent: { ok: true, run: currentRun } };
      }
      if (name === "export_workflow") {
        const target = userWorkflows.find((w) => w.id === args.id) || PRESETS[0];
        const exported = {
          format: "google-flow-workflow",
          version: 1,
          exportedAt: "2026-12-15T06:55:00.000Z",
          workflow: {
            name: target.name,
            description: target.description,
            nodes: target.nodes,
            edges: target.edges,
          },
        };
        return {
          content: [{ type: "text", text: `已导出工作流 ${exported.workflow.name}` }],
          structuredContent: {
            ok: true,
            ...exported,
            exported,
            jsonText: JSON.stringify(exported, null, 2),
          },
        };
      }
      if (name === "import_workflow") {
        const parsed = JSON.parse(args.jsonText);
        const imported = {
          id: "wf_imported_99",
          name: parsed.workflow.name,
          description: parsed.workflow.description || "",
          isPreset: false,
          nodes: parsed.workflow.nodes,
          edges: parsed.workflow.edges,
          createdAt: "2026-12-15T06:56:00.000Z",
          updatedAt: "2026-12-15T06:56:00.000Z",
        };
        userWorkflows = [imported, ...userWorkflows];
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, workflow: imported } };
      }
      if (name === "get_media_preview") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            path: args.path,
            mimeType: args.path.endsWith(".mp4") ? "video/mp4" : "image/png",
            previewable: true,
            dataUrl: args.path.endsWith(".mp4") ? TINY_VIDEO_DATA_URL : TINY_PNG_DATA_URL,
          },
        };
      }
      if (name === "browse_directories") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            currentPath: "/tmp/flow-exports",
            parentPath: "/tmp",
            shortcuts: [{ label: "导出目录", path: "/tmp/flow-exports" }],
            directories: [],
          },
        };
      }
      if (name === "save_media_copy") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, savedPath: args.targetPath || "/tmp/flow-exports/cand_1.png" },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");

    // 4a. Gallery ⋮ menu "发送到画布" (visible on image card, NOT on video card)
    await frame.locator("img[alt='gal_1.png']").waitFor({ state: "visible" });
    await frame.locator("[data-media-path='/tmp/flow-outputs/gal_v1.mp4']").hover();
    await frame.locator("[data-more-menu='/tmp/flow-outputs/gal_v1.mp4']").click();
    assert.equal(
      await frame.locator(".gallery-more-menu [data-send-to-canvas='/tmp/flow-outputs/gal_v1.mp4']").count(),
      0,
      "Video gallery card must NOT show Send to Canvas"
    );
    await page.keyboard.press("Escape");

    await frame.locator("[data-media-path='/tmp/flow-outputs/gal_1.png']").hover();
    await frame.locator("[data-more-menu='/tmp/flow-outputs/gal_1.png']").click();
    await frame.locator(".gallery-more-menu [data-send-to-canvas='/tmp/flow-outputs/gal_1.png']").waitFor({ state: "visible" });
    await frame.locator(".gallery-more-menu [data-send-to-canvas='/tmp/flow-outputs/gal_1.png']").click();

    await frame.locator("#workflow-workspace").waitFor({ state: "visible" });
    assert.equal(await frame.locator("#composer-slot").count(), 0);
    await frame.locator('[data-wf-node-type="media"] img[alt="gal_1.png"]').waitFor({ state: "visible" });

    // 4b. Built-in 7 presets modal -> preview -> clone preset to editable workflow
    await frame.locator("#btn-wf-presets").click();
    await frame.locator("#wf-presets-modal").waitFor({ state: "visible" });
    assert.equal(await frame.locator("#wf-presets-modal [data-preset-card]").count(), 7, "Must render all 7 built-in presets");
    for (const p of PRESETS) {
      assert.equal(await frame.locator(`[data-preset-card="${p.id}"]`).count(), 1);
    }
    await frame.locator('[data-preview-preset="preset_t2i_pick_i2v"]').click();
    await frame.locator("#wf-presets-modal").waitFor({ state: "detached" });
    await frame.locator("#wf-readonly-banner").waitFor({ state: "visible" });
    await frame.locator("#btn-wf-clone-preset").click();
    await frame.locator("#btn-wf-rename").waitFor({ state: "visible" });
    assert.equal(await frame.locator("#wf-readonly-banner").count(), 0);
    // Verify pencil rename button switches title into inline edit input and back
    await frame.locator("#btn-wf-rename").click();
    await frame.locator("#wf-name-input").waitFor({ state: "visible" });
    await frame.locator("#btn-wf-rename-confirm").click();
    await frame.locator("#wf-title-display").waitFor({ state: "visible" });

    // 4c. Run workflow -> picker waiting_input -> select candidate 1 -> Continue triggers flow_resume_workflow_run
    await frame.locator("#btn-wf-run-full").click();
    const pickerNode = frame.locator('[data-wf-node-id="pick1"]');
    await pickerNode.locator(".wf-picker-waiting-banner").waitFor({ state: "visible" });
    await pickerNode.locator('[data-picker-candidate="1"] img').waitFor({ state: "visible" });
    await pickerNode.locator('[data-picker-candidate="1"]').click();
    await pickerNode.locator('[data-picker-continue="pick1"]').click();

    // 4d. Output node Lightbox preview & Save-As
    const outNode = frame.locator('[data-wf-node-id="out1"]');
    await outNode.locator('[data-output-preview="out1"]').waitFor({ state: "visible" });
    await outNode.locator('[data-output-preview="out1"]').click();
    await frame.locator("#lightbox-modal").waitFor({ state: "visible" });
    assert.equal(await frame.locator("#lightbox-modal").getAttribute("data-lightbox-modal-path"), candidate1);
    await frame.locator("#btn-close-lightbox").click();
    await frame.locator("#lightbox-modal").waitFor({ state: "detached" });

    await outNode.locator('[data-output-save="out1"]').click();
    await frame.locator("#dir-browser-modal").waitFor({ state: "visible" });
    await frame.locator("#btn-dir-confirm").click();
    await frame.locator("#dir-browser-modal").waitFor({ state: "detached" });

    // 4e. Export .json & Import .json
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();
    await contentFrame.evaluate(() => {
      window.__exportedDownloads = [];
      window.__blobUrls = new Map();
      const origCreate = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (blob) {
        const url = origCreate(blob);
        window.__blobUrls.set(url, blob);
        return url;
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.hasAttribute("download")) {
          const blob = window.__blobUrls.get(this.href);
          window.__exportedDownloads.push({
            download: this.getAttribute("download"),
            href: this.href,
            textPromise: blob ? blob.text() : Promise.resolve(""),
          });
          return;
        }
        return origClick.apply(this, arguments);
      };
    });
    await frame.locator("#btn-wf-export").click();
    await frame.locator(".alert-banner").getByText("已导出脱敏工作流 JSON。").waitFor({ state: "visible" });
    const exported = await contentFrame.evaluate(async () => {
      const items = window.__exportedDownloads || [];
      return Promise.all(
        items.map(async (it) => ({
          download: it.download,
          href: it.href,
          text: await it.textPromise,
        }))
      );
    });
    assert.equal(exported.length, 1);
    assert.match(exported[0].download, /\.flow\.json$/);
    assert.match(exported[0].href, /^blob:/);
    const parsedExport = JSON.parse(exported[0].text);
    assert.deepEqual(
      Object.keys(parsedExport).sort(),
      ["exportedAt", "format", "version", "workflow"],
      "Exported JSON must match { format, version, exportedAt, workflow } without wrapper keys"
    );
    assert.equal(parsedExport.format, "google-flow-workflow");
    assert.equal(parsedExport.version, 1);
    assert.equal(parsedExport.exportedAt, "2026-12-15T06:55:00.000Z");
    assert.ok(parsedExport.workflow && parsedExport.workflow.name);
    assert.equal("ok" in parsedExport, false);
    assert.equal("exported" in parsedExport, false);
    assert.equal("jsonText" in parsedExport, false);

    const importedPayload = {
      format: "google-flow-workflow",
      version: 1,
      exportedAt: "2026-12-15T06:55:00.000Z",
      workflow: {
        name: "Imported Test Flow",
        description: "Imported via UI bridge",
        nodes: [
          {
            id: "imp_p1",
            type: "prompt",
            position: { x: 80, y: 120 },
            data: { label: "Imported Prompt", config: { text: "aurora over mountains" } },
          },
        ],
        edges: [],
      },
    };
    await frame.locator("#wf-import-json-input").setInputFiles({
      name: "imported.flow.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(importedPayload), "utf8"),
    });
    await frame.locator('[data-wf-node-id="imp_p1"]').waitFor({ state: "visible" });
    assert.equal((await frame.locator("#wf-title-display").textContent()).trim(), "Imported Test Flow");

    const calls = await page.evaluate(() => window.__mcpCalls);
    const toolCalls = calls.filter((c) => c.method === "tools/call").map((c) => c.params);
    assert.ok(
      toolCalls.some((p) => p.name === "flow_save_workflow" && p.arguments?.duplicateFromId === "preset_t2i_pick_i2v"),
      "Cloning preset must call flow_save_workflow with duplicateFromId"
    );
    assert.ok(
      toolCalls.some(
        (p) =>
          p.name === "flow_resume_workflow_run" &&
          p.arguments?.runId === "wfrun_picker_1" &&
          Array.isArray(p.arguments?.selectedIndices) &&
          p.arguments.selectedIndices[0] === 1 &&
          p.arguments?.selectedPaths?.[0] === candidate1
      ),
      "Picker Continue must call flow_resume_workflow_run with selectedIndices and selectedPaths"
    );
    assert.ok(
      toolCalls.some((p) => p.name === "save_media_copy" && p.arguments?.sourcePath === candidate1),
      "Output Save-As must trigger save_media_copy"
    );
    assert.ok(
      toolCalls.some((p) => p.name === "export_workflow"),
      "Export button must call export_workflow"
    );
    assert.ok(
      toolCalls.some((p) => p.name === "import_workflow"),
      "Import file input must call import_workflow"
    );

    assert.deepEqual(errors, []);
    await context.close();
  });

  // 5. Light/Dark Theme Contrast & zh-CN/en Bilingual i18n in Workflow View
  await t.test("Light/Dark theme WCAG contrast and zh-CN/en bilingual i18n switching in workflow view", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const wfEight = makeAllEightNodesWorkflow();
    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: defaultStatePayload({ jobs: [] }),
        };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [wfEight] },
        };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      if (name === "update_settings") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, settings: args },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    await frame.locator(".wf-node-card").first().waitFor({ state: "visible" });

    // Measure WCAG contrast across workflow UI elements in Light & Dark themes
    const measureWorkflowTheme = async () =>
      contentFrame.evaluate(() => {
        const parseRgba = (str) => {
          const m = String(str || "").match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
          if (!m) return { r: 0, g: 0, b: 0, a: 0 };
          return {
            r: Number(m[1]),
            g: Number(m[2]),
            b: Number(m[3]),
            a: m[4] === undefined ? 1 : Number(m[4]),
          };
        };
        const compositeOver = (fg, bg) => {
          const a = fg.a;
          return {
            r: fg.r * a + bg.r * (1 - a),
            g: fg.g * a + bg.g * (1 - a),
            b: fg.b * a + bg.b * (1 - a),
            a: 1,
          };
        };
        const relLum = ({ r, g, b }) => {
          const ch = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
        };
        const effectiveBg = (el) => {
          const layers = [];
          let cur = el;
          while (cur && cur.nodeType === 1) {
            const c = parseRgba(getComputedStyle(cur).backgroundColor);
            if (c.a > 0) layers.push(c);
            cur = cur.parentElement;
          }
          const isDark = document.documentElement.getAttribute("data-theme") === "dark";
          let acc = isDark ? { r: 11, g: 12, b: 14, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
          for (let i = layers.length - 1; i >= 0; i--) {
            acc = compositeOver(layers[i], acc);
          }
          return acc;
        };
        const contrastOf = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const bg = effectiveBg(el);
          const rawFg = parseRgba(getComputedStyle(el).color);
          const fg = rawFg.a < 1 ? compositeOver(rawFg, bg) : rawFg;
          const l1 = relLum(fg);
          const l2 = relLum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };

        const cardStyle = getComputedStyle(document.querySelector(".wf-node-card"));
        return {
          theme: document.documentElement.getAttribute("data-theme"),
          rfHasDark: document.querySelector(".react-flow")?.classList.contains("dark") || false,
          cardBorder: cardStyle.borderColor,
          cardBg: cardStyle.backgroundColor,
          ratios: {
            nodeTitle: contrastOf(".wf-node-title"),
            portLabel: contrastOf(".wf-port-label"),
            segActive: contrastOf(".wf-seg-btn.active"),
            toolbarBtn: contrastOf("#btn-wf-presets"),
            viewBtnActive: contrastOf(".topbar-view-btn.active"),
          },
        };
      });

    const lightCheck = await measureWorkflowTheme();
    assert.equal(lightCheck.theme, "light");
    assert.equal(lightCheck.rfHasDark, false);
    assert.notEqual(lightCheck.cardBorder, lightCheck.cardBg);
    for (const [key, val] of Object.entries(lightCheck.ratios)) {
      assert.ok(val >= 4.5, `Light theme ${key} WCAG contrast must be >= 4.5 (got ${val?.toFixed(2)})`);
    }

    // Toggle to dark theme via Topbar button and wait for 140-200ms theme transitions to settle
    await frame.locator("#btn-toggle-theme").click();
    await page.waitForTimeout(260);

    const darkCheck = await measureWorkflowTheme();
    assert.equal(darkCheck.theme, "dark");
    assert.equal(darkCheck.rfHasDark, true);
    assert.notEqual(darkCheck.cardBorder, darkCheck.cardBg);
    assert.notEqual(darkCheck.cardBg, lightCheck.cardBg);
    for (const [key, val] of Object.entries(darkCheck.ratios)) {
      assert.ok(val >= 4.5, `Dark theme ${key} WCAG contrast must be >= 4.5 (got ${val?.toFixed(2)})`);
    }

    // Verify zh-CN labels first, then switch to en via Settings, then back to zh-CN
    assert.equal((await frame.locator("#btn-view-gallery").innerText()).trim(), "画廊");
    assert.equal((await frame.locator("#btn-view-workflow").innerText()).trim(), "画布");
    assert.equal((await frame.locator("#btn-wf-run-full").innerText()).trim(), "运行整图");
    assert.equal((await frame.locator("#btn-wf-export").innerText()).trim(), "导出 JSON");
    assert.equal(
      (await frame.locator('[data-wf-node-id="n_image_gen"] .wf-node-subtitle').innerText()).trim(),
      "图片生成"
    );

    await frame.locator("#btn-sidebar-settings").click();
    await frame.locator("#cfg-language").click();
    await frame.locator("#cfg-language-menu [data-select-option='en']").click();
    await frame.locator("#btn-save-settings").click();
    await frame.locator("#settings-drawer").waitFor({ state: "detached" });

    assert.equal((await frame.locator("#btn-view-gallery").innerText()).trim(), "Gallery");
    assert.equal((await frame.locator("#btn-view-workflow").innerText()).trim(), "Canvas");
    assert.equal((await frame.locator("#btn-wf-run-full").innerText()).trim(), "Run All");
    assert.equal((await frame.locator("#btn-wf-export").innerText()).trim(), "Export JSON");
    assert.equal(
      (await frame.locator('[data-wf-node-id="n_image_gen"] .wf-node-subtitle').innerText()).trim(),
      "Image Gen"
    );

    const invEn = await inspectFrameInvariants(contentFrame);
    assert.equal(invEn.overflowX, false);
    assert.deepEqual(invEn.overlaps, []);
    assert.deepEqual(invEn.badStepMatches, []);

    await frame.locator("#btn-sidebar-settings").click();
    await frame.locator("#cfg-language").click();
    await frame.locator("#cfg-language-menu [data-select-option='zh-CN']").click();
    await frame.locator("#btn-save-settings").click();
    await frame.locator("#settings-drawer").waitFor({ state: "detached" });
    assert.equal((await frame.locator("#btn-view-workflow").innerText()).trim(), "画布");

    assert.deepEqual(errors, []);
    await context.close();
  });

  // 6. v1.2.0 Remote GPU nodes, #ec4899 audio port, wired BGM VideoConcat controls, progress bar, Output audio player & Toolbar GPU shutdown
  await t.test("v1.2.0 Remote GPU nodes, audio port (#ec4899), wired BGM concat controls, node progress bar, audio Output & Toolbar GPU shutdown", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const audioOutPath = "/tmp/flow-outputs/bgm_out.wav";
    const remoteWf = {
      id: "wf_remote_all_7",
      name: "Remote GPU All 7 Nodes",
      description: "Verifies all v1.2.0 nodes, audio port, progress, audio output",
      isPreset: false,
      nodes: [
        { id: "vin_1", type: "video_input", position: { x: 0, y: 0 }, data: { config: { videoPath: "/tmp/dance.mp4", precompress: true, targetResolution: "480p", maxFps: 24 } } },
        { id: "bgm_1", type: "bgm_gen", position: { x: 0, y: 260 }, data: { config: { prompt: "synthwave", durationSec: 15, instrumental: true, tags: "", seed: null } } },
        { id: "mt_1", type: "motion_transfer", position: { x: 320, y: 0 }, data: { config: { mode: "move", resolution: "480p", steps: 20, precompress: true, seed: null } } },
        { id: "up_1", type: "video_upscale", position: { x: 640, y: 0 }, data: { config: { scale: 2, targetFps: "60", denoise: 0.3 } } },
        { id: "sfx_1", type: "sfx_gen", position: { x: 640, y: 260 }, data: { config: { prompt: "steps", alignment: "frame_sync", durationSec: null, seed: null } } },
        { id: "lip_1", type: "tts_lipsync", position: { x: 960, y: 0 }, data: { config: { text: "Hi", voicePreset: "default", refAudioPath: "", speed: 1, seed: null } } },
        { id: "mat_1", type: "video_matting", position: { x: 960, y: 260 }, data: { config: { mode: "matting", backgroundColor: "green", refineEdges: true } } },
        { id: "cat_1", type: "video_concat", position: { x: 1280, y: 0 }, data: { config: { slots: ["clip_1", "clip_2"], transition: "none", transitionDuration: 0.5, bgmPath: "", bgmVolume: 0.45, muteOriginalAudio: false, bgmFadeOut: 1.0 } } },
        { id: "out_audio", type: "output", position: { x: 1280, y: 340 }, data: { config: { label: "BGM Out" } } },
      ],
      edges: [
        { id: "e_vin_mt", source: "vin_1", sourceHandle: "video", target: "mt_1", targetHandle: "drivingVideo" },
        { id: "e_bgm_cat", source: "bgm_1", sourceHandle: "audio", target: "cat_1", targetHandle: "bgm" },
        { id: "e_bgm_out", source: "bgm_1", sourceHandle: "audio", target: "out_audio", targetHandle: "media" },
      ],
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };

    const activeRun = {
      id: "wfrun_remote_ui_1",
      workflowId: "wf_remote_all_7",
      workflowName: "Remote GPU All 7 Nodes",
      projectId: "proj_wf_1",
      granularity: "full",
      startNodeId: null,
      force: false,
      status: "running",
      waitingNodeId: null,
      error: "",
      errorCode: null,
      nodeStates: {
        bgm_1: {
          status: "running",
          progress: 65,
          progressMessage: "Synthesizing stems",
          outputs: {},
        },
        out_audio: {
          status: "completed",
          outputs: { mediaType: "audio", items: [audioOutPath] },
        },
      },
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:05.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        const base = defaultStatePayload({ jobs: [] });
        base.settings.remoteWorkerUrl = "https://gpu.trycloudflare.com";
        base.settings.remoteWorkerTokenSet = true;
        base.settings.remoteWorkerTokenMask = "••••1234";
        base.remoteLedger = {
          monthKey: "2026-12",
          estimatedCuUsed: 4.5,
          totalRuntimeSec: 3240,
          lastGpuName: "NVIDIA L4",
          lastHealth: {
            ok: true,
            gpuName: "NVIDIA L4",
            vramTotalGb: 24,
            vramFreeGb: 20,
            idleRemainingSec: 600,
            activeJobId: null,
          },
        };
        return { content: [{ type: "text", text: "ok" }], structuredContent: base };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [remoteWf] },
        };
      }
      if (name === "list_workflow_runs") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, runs: [activeRun] },
        };
      }
      if (name === "get_media_preview") {
        if (args.path === audioOutPath) {
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              path: audioOutPath,
              mimeType: "audio/wav",
              previewable: true,
              dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=",
            },
          };
        }
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { path: args.path, mimeType: "image/png", previewable: true, dataUrl: TINY_PNG_DATA_URL },
        };
      }
      if (name === "update_settings") {
        const nextState = defaultStatePayload({ jobs: [] });
        nextState.settings = { ...nextState.settings, ...args };
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, state: nextState } };
      }
      if (name === "flow_shutdown_remote_worker") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            shuttingDown: true,
            remoteLedger: { monthKey: "2026-12", estimatedCuUsed: 4.5, totalRuntimeSec: 3240, lastGpuName: "NVIDIA L4", lastHealth: null },
          },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    await frame.locator('[data-wf-node-id="bgm_1"]').waitFor({ state: "visible" });

    // 1. All 7 new node cards render
    for (const nt of [
      "video_input",
      "bgm_gen",
      "video_upscale",
      "motion_transfer",
      "sfx_gen",
      "tts_lipsync",
      "video_matting",
    ]) {
      assert.equal(
        await frame.locator(`.react-flow__node [data-wf-node-type="${nt}"]`).count(),
        1,
        `Missing canvas node card for '${nt}'`
      );
    }

    // 2. #ec4899 audio port token + handle computed color
    const audioPortCheck = await contentFrame.evaluate(() => {
      const token = getComputedStyle(document.documentElement).getPropertyValue("--port-audio").trim();
      const handle = document.querySelector('.react-flow__handle[data-port-type="audio"]');
      return {
        token,
        bg: handle ? getComputedStyle(handle).backgroundColor : null,
      };
    });
    assert.equal(audioPortCheck.token, "#ec4899");
    assert.equal(audioPortCheck.bg, "rgb(236, 72, 153)");

    // 3. Node palette contains all 7 new node types
    await frame.locator("#btn-wf-add-node").click();
    await frame.locator("#wf-node-palette-menu").waitFor({ state: "visible" });
    for (const nt of [
      "video_input",
      "bgm_gen",
      "video_upscale",
      "motion_transfer",
      "sfx_gen",
      "tts_lipsync",
      "video_matting",
    ]) {
      assert.equal(await frame.locator(`#wf-node-palette-menu [data-add-node="${nt}"]`).count(), 1);
    }
    await frame.locator("#btn-wf-add-node").click();

    // 4. VideoConcatNode reveals wired BGM controls (volume/fadeOut/mute), mastering & subtitle controls
    const concatNode = frame.locator('[data-wf-node-id="cat_1"]');
    await concatNode.locator('[data-wf-concat-field="muteOriginalAudio"]').waitFor({ state: "visible" });
    await concatNode.locator('[data-wf-concat-field="loudnessNormalize"]').waitFor({ state: "visible" });
    await concatNode.locator('[data-wf-concat-field="bgmDucking"]').waitFor({ state: "visible" });
    assert.ok(
      (await concatNode.locator('input[type="range"]').count()) >= 2,
      "Wired bgm edge must reveal bgmVolume and bgmFadeOut sliders"
    );

    // 4b. VideoUpscaleNode segmented buttons must stay strictly inside the node card (no horizontal overflow)
    const upscaleOverflow = await contentFrame.evaluate(() => {
      const card = document.querySelector('[data-wf-node-id="up_1"]');
      if (!card) return { found: false, overflowPx: 0 };
      const cardRect = card.getBoundingClientRect();
      let maxOverflow = 0;
      for (const btn of card.querySelectorAll(".wf-seg-btn")) {
        const r = btn.getBoundingClientRect();
        maxOverflow = Math.max(maxOverflow, r.right - cardRect.right, cardRect.left - r.left);
      }
      return { found: true, overflowPx: Math.round(maxOverflow * 10) / 10 };
    });
    assert.equal(upscaleOverflow.found, true, "VideoUpscaleNode card must exist");
    assert.ok(
      upscaleOverflow.overflowPx <= 0.5,
      `VideoUpscaleNode buttons overflowed card by ${upscaleOverflow.overflowPx}px`
    );

    // 5. Running remote node shows percentage pill + .wf-node-progress-wrap bar + progressMessage
    const bgmNode = frame.locator('[data-wf-node-id="bgm_1"]');
    await bgmNode.locator('[data-node-status="running"]').getByText("65%").waitFor({ state: "visible" });
    await bgmNode.locator(`[data-wf-node-progress="bgm_1"]`).getByText("Synthesizing stems").waitFor({ state: "visible" });

    // 6. OutputNode audio player (<audio controls class="wf-audio-player">)
    const audioOutNode = frame.locator('[data-wf-node-id="out_audio"]');
    await audioOutNode.locator("audio.wf-audio-player[controls]").waitFor({ state: "visible" });

    // 7. Toolbar GPU status pill & Release GPU button
    await frame.locator("#wf-remote-gpu-status").getByText("NVIDIA L4").waitFor({ state: "visible" });
    await frame.locator("#btn-wf-shutdown-gpu").click();
    await page.waitForFunction(
      () =>
        Array.isArray(window.__mcpCalls) &&
        window.__mcpCalls.some(
          (c) => c.method === "tools/call" && c.params?.name === "flow_shutdown_remote_worker"
        ),
      null,
      { timeout: 5000 }
    );

    const calls = await page.evaluate(() => window.__mcpCalls);
    const toolCalls = calls.filter((c) => c.method === "tools/call").map((c) => c.params);
    assert.ok(toolCalls.some((p) => p.name === "flow_shutdown_remote_worker"));

    // 7.5 Settings -> Remote GPU priority list UI: add G4, move G4 up to #1, save & verify update_settings payload
    await frame.locator("#btn-sidebar-settings").click();
    await frame.locator("#settings-tab-remote").click();
    await frame.locator("#settings-gpu-priority-list").waitFor({ state: "visible" });
    await frame.locator('[data-add-gpu="G4"]').click();
    const g4Item = frame.locator('[data-gpu-item="G4"]');
    await g4Item.waitFor({ state: "visible" });
    // Move G4 up twice from #3 -> #2 -> #1
    await g4Item.locator("button").first().click();
    await g4Item.locator("button").first().click();
    const allowedVal = await frame.locator("#cfg-remote-allowed-gpus").inputValue();
    assert.equal(allowedVal, "G4, L4, T4");
    await frame.locator("#btn-save-settings").click();
    await page.waitForFunction(
      () =>
        Array.isArray(window.__mcpCalls) &&
        window.__mcpCalls.some(
          (c) => c.method === "tools/call" && c.params?.name === "update_settings"
        ),
      null,
      { timeout: 5000 }
    );
    const saveCalls = await page.evaluate(() =>
      window.__mcpCalls
        .filter((c) => c.method === "tools/call" && c.params?.name === "update_settings")
        .map((c) => c.params.arguments)
    );
    assert.deepEqual(saveCalls[saveCalls.length - 1].remoteWorkerAllowedGpus, ["G4", "L4", "T4"]);
    await frame.locator("#settings-drawer").waitFor({ state: "hidden" });

    // 8. Check light & dark theme + zero horizontal overflow / overlaps
    const invLight = await inspectFrameInvariants(contentFrame);
    assert.equal(invLight.overflowX, false);
    assert.deepEqual(invLight.overlaps, []);

    await frame.locator("#btn-toggle-theme").click();
    await page.waitForTimeout(220);
    const invDark = await inspectFrameInvariants(contentFrame);
    assert.equal(invDark.overflowX, false);
    assert.deepEqual(invDark.overlaps, []);

    assert.deepEqual(errors, []);
    await context.close();
  });

  // 9. Scoped run progress (node / from_node), workflow switch isolation & external workflowsChanged sync
  await t.test("Scoped progress for node/from_node runs, workflow switch isolation & flow_get_workflow({ id }) sync", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const wf = makeConnectionTestWorkflow();
    wf.edges = [
      { id: "e_1", source: "c_prompt", sourceHandle: "out", target: "c_img", targetHandle: "prompt" },
      { id: "e_2", source: "c_img", sourceHandle: "images", target: "c_pick", targetHandle: "images" },
    ];
    let currentRun = {
      id: "wfrun_node_only_1",
      workflowId: wf.id,
      workflowName: wf.name,
      projectId: "proj_wf_1",
      granularity: "node",
      startNodeId: "c_img",
      force: false,
      status: "completed",
      waitingNodeId: null,
      error: "",
      errorCode: null,
      nodeStates: {
        c_img: { status: "completed", cached: false, outputs: { images: ["/tmp/flow-outputs/gal_1.png"] } },
      },
      createdAt: "2026-12-21T09:30:00.000Z",
      updatedAt: "2026-12-21T09:30:10.000Z",
    };
    let revCounter = { state: 1, workflows: 1, runs: 1 };
    const getWorkflowCalls = [];

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [wf] },
        };
      }
      if (name === "flow_get_workflow") {
        getWorkflowCalls.push(args);
        if (args?.id === wf.id) {
          return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, workflow: wf } };
        }
        return { content: [{ type: "text", text: "err" }], structuredContent: { ok: false, error: "invalid id" }, isError: true };
      }
      if (name === "list_workflow_runs") {
        const runs = args?.workflowId === wf.id && currentRun ? [currentRun] : [];
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs } };
      }
      if (name === "studio_check_revision") {
        const prevWf = args?.workflowsRevision;
        const prevRuns = args?.runsRevision;
        const wfChanged = prevWf !== undefined && prevWf !== revCounter.workflows;
        const runsChanged = prevRuns !== undefined && prevRuns !== revCounter.runs;
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            stateRevision: revCounter.state,
            workflowsRevision: revCounter.workflows,
            runsRevision: revCounter.runs,
            stateChanged: false,
            workflowsChanged: wfChanged,
            runsChanged,
            changed: wfChanged || runsChanged,
          },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");

    await frame.locator("#btn-view-workflow").click();
    await frame.locator("#workflow-workspace").waitFor({ state: "visible" });

    // 1. Single-node completed run on 6-node workflow must report 1/1 · 100%, not 1/6 · 100%
    const progressText = frame.locator("#wf-run-progress-bar .wf-run-progress-text");
    await progressText.waitFor({ state: "visible" });
    const singleNodeText = (await progressText.textContent())?.trim() || "";
    assert.match(singleNodeText, /1\/1/, `Expected 1/1 for node granularity, got: ${singleNodeText}`);
    assert.match(singleNodeText, /100%/, `Expected 100% for completed node run, got: ${singleNodeText}`);

    // 2. from_node run covering c_img -> c_pick (2 nodes) with 1 done must report 1/2 · 50%
    currentRun = {
      ...currentRun,
      id: "wfrun_from_node_1",
      granularity: "from_node",
      startNodeId: "c_img",
      status: "failed",
      nodeStates: {
        c_img: { status: "completed" },
        c_pick: { status: "failed", error: "mock error" },
      },
    };
    revCounter.workflows += 1;
    revCounter.runs += 1;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await frame.locator("#wf-run-progress-bar .wf-run-progress-text").getByText(/1\/2/).waitFor({ state: "visible", timeout: 5000 });
    const fromNodeText = (await progressText.textContent())?.trim() || "";
    assert.match(fromNodeText, /1\/2/, `Expected 1/2 for from_node granularity, got: ${fromNodeText}`);
    assert.match(fromNodeText, /50%/, `Expected 50% for 1/2 from_node run, got: ${fromNodeText}`);

    // Verify external workflowsChanged sync called flow_get_workflow with { id }, not { workflowId }
    assert.ok(
      getWorkflowCalls.some((c) => c && c.id === wf.id && !("workflowId" in c)),
      `Expected flow_get_workflow({ id: "${wf.id}" }), got: ${JSON.stringify(getWorkflowCalls)}`
    );

    // 3. Switching to a 7-node preset with no runs must hide progress bar (never show 0/7 · 100%)
    await frame.locator("#wf-selector").click();
    await frame.locator('#wf-selector-menu [data-select-option="preset_first_last_frames"]').click();
    await frame.locator("#wf-run-progress-bar").waitFor({ state: "detached", timeout: 5000 });
    assert.equal(await frame.locator("#wf-run-progress-bar").count(), 0);

    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test("Canvas <-> AI bidirectional sync (updateModelContext, sendMessage), auto-layout, dirty external-update banner, and global-view capability gating", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    let serverWf = {
      id: "wf_ai_sync_1",
      name: "AI Sync Canvas",
      description: "",
      isPreset: false,
      nodes: [
        { id: "p1", type: "prompt", position: { x: 0, y: 0 }, data: { label: "主提示词", config: { text: "initial prompt" } } },
        { id: "img1", type: "image_gen", position: { x: 0, y: 0 }, data: { label: "生图", config: { prompt: "", model: "Nano Banana 3", aspectRatio: "16:9", count: 1 } } },
        { id: "out1", type: "output", position: { x: 0, y: 0 }, data: { label: "输出", config: { label: "Out" } } },
      ],
      edges: [
        { id: "e1", source: "p1", sourceHandle: "out", target: "img1", targetHandle: "prompt" },
        { id: "e2", source: "img1", sourceHandle: "images", target: "out1", targetHandle: "media" },
      ],
      createdAt: "2026-12-25T01:00:00.000Z",
      updatedAt: "2026-12-25T01:00:00.000Z",
    };
    let wfRev = 1;
    let runsRev = 1;

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: serverWf ? [serverWf] : [] },
        };
      }
      if (name === "flow_get_workflow") {
        if (!serverWf) {
          return {
            content: [{ type: "text", text: "not found" }],
            structuredContent: { ok: false, code: "NOT_FOUND", error: "workflow deleted" },
            isError: true,
          };
        }
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, workflow: serverWf } };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      if (name === "studio_check_revision") {
        const wfChanged = args?.workflowsRevision !== undefined && args.workflowsRevision !== wfRev;
        const runsChanged = args?.runsRevision !== undefined && args.runsRevision !== runsRev;
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            stateRevision: 1,
            workflowsRevision: wfRev,
            runsRevision: runsRev,
            stateChanged: false,
            workflowsChanged: wfChanged,
            runsChanged,
            changed: wfChanged || runsChanged,
          },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");

    await frame.locator("#btn-view-workflow").click();
    await frame.locator("#workflow-workspace").waitFor({ state: "visible" });

    // 1. Passive mount must NOT emit ui/update-model-context automatically
    const initialCtxCalls = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/update-model-context")
    );
    assert.equal(initialCtxCalls.length, 0, "Must not attach model context before user action");

    // 2. Auto-layout separates stacked (0,0) nodes cleanly and supports Undo
    await frame.locator("#btn-wf-auto-layout").click();
    await page.waitForTimeout(120);
    const afterLayoutXs = await frame.locator(".react-flow__node").evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute("data-id"),
        transform: el.style.transform,
      }))
    );
    const parseX = (tr) => {
      const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(tr || "");
      return m ? Number(m[1]) : NaN;
    };
    const posMap = Object.fromEntries(afterLayoutXs.map((item) => [item.id, parseX(item.transform)]));
    assert.ok(posMap.p1 < posMap.img1 && posMap.img1 < posMap.out1, `Expected layered x order, got ${JSON.stringify(posMap)}`);

    // Verify Auto-Layout truly supports Undo -> restores (0,0), and Redo -> restores layered layout
    await frame.locator("#btn-wf-undo").click();
    await page.waitForTimeout(100);
    const afterUndoXs = await frame.locator(".react-flow__node").evaluateAll((els) =>
      els.map((el) => ({ id: el.getAttribute("data-id"), transform: el.style.transform }))
    );
    const undoPosMap = Object.fromEntries(afterUndoXs.map((item) => [item.id, parseX(item.transform)]));
    assert.equal(undoPosMap.p1, 0);
    assert.equal(undoPosMap.img1, 0);
    assert.equal(undoPosMap.out1, 0);
    await frame.locator("#btn-wf-redo").click();
    await page.waitForTimeout(100);
    const afterRedoXs = await frame.locator(".react-flow__node").evaluateAll((els) =>
      els.map((el) => ({ id: el.getAttribute("data-id"), transform: el.style.transform }))
    );
    const redoPosMap = Object.fromEntries(afterRedoXs.map((item) => [item.id, parseX(item.transform)]));
    assert.ok(redoPosMap.p1 < redoPosMap.img1 && redoPosMap.img1 < redoPosMap.out1);

    // 2a. Deleting an edge via Backspace and clicking Undo must restore the deleted edge
    const edgeCountBefore = await frame.locator(".react-flow__edge").count();
    assert.equal(edgeCountBefore, 2);
    await frame.locator(".react-flow__edge").first().click({ force: true });
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(120);
    assert.equal(await frame.locator(".react-flow__edge").count(), 1, "Deleting selected edge should leave 1 edge");
    await frame.locator("#btn-wf-undo").click();
    await page.waitForTimeout(120);
    assert.equal(await frame.locator(".react-flow__edge").count(), 2, "Undo after edge deletion must restore all 2 edges");

    // 2b. Ask AI when sync is OFF & nothing selected must NOT emit ghost updateModelContext, and MUST inline canvas context in ui/message
    await frame.locator("#btn-wf-ask-ai").click();
    await frame.locator("#wf-ask-ai-input").fill("检查当前画布结构");
    await frame.locator("#btn-wf-ask-ai-send").click();
    await page.waitForTimeout(150);
    const ctxAfterUnsyncedAsk = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/update-model-context")
    );
    assert.equal(ctxAfterUnsyncedAsk.length, 0, "Ask AI without active sync must not leave a ghost pending context pill");
    const unsyncedMsgs = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message")
    );
    assert.equal(unsyncedMsgs.length, 1);
    assert.ok(unsyncedMsgs[0].params.content[0].text.includes("检查当前画布结构"));
    assert.ok(unsyncedMsgs[0].params.content[0].text.includes("wf_ai_sync_1"));
    assert.ok(unsyncedMsgs[0].params.content[0].text.includes("initial prompt"));

    // 2c. Ask AI failure keeps popover open and preserves user draft without leaving ghost context
    await page.evaluate(() => window.__setMockConfig({ failSendMessage: true }));
    await frame.locator("#btn-wf-ask-ai").click();
    await frame.locator("#wf-ask-ai-input").fill("失败重试草稿");
    await frame.locator("#btn-wf-ask-ai-send").click();
    await page.waitForTimeout(150);
    assert.equal(await frame.locator("#wf-ask-ai-popover").isVisible(), true);
    assert.equal(await frame.locator("#wf-ask-ai-input").inputValue(), "失败重试草稿");
    // Escape while IME composing must NOT close popover; plain Escape closes and restores focus to #btn-wf-ask-ai
    await frame.locator("#wf-ask-ai-input").evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(80);
    assert.equal(await frame.locator("#wf-ask-ai-popover").isVisible(), true, "IME Escape must not close Ask AI popover");
    await frame.locator("#wf-ask-ai-input").press("Escape");
    await frame.locator("#wf-ask-ai-popover").waitFor({ state: "detached", timeout: 3000 });
    const activeIdAfterEsc = await frame.locator(":focus").getAttribute("id");
    assert.equal(activeIdAfterEsc, "btn-wf-ask-ai", "Escape must restore focus to Ask AI button");
    await page.evaluate(() => window.__setMockConfig({ failSendMessage: false }));

    // 3. Selecting node p1 triggers ui/update-model-context with pill _meta + selected node + unsaved draft
    await frame.locator('.react-flow__node[data-id="p1"] .wf-node-header').click();
    await page.waitForTimeout(150);
    const ctxAfterSelect = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/update-model-context")
    );
    assert.ok(ctxAfterSelect.length >= 1, "Selecting node should trigger ui/update-model-context");
    const lastCtx = ctxAfterSelect[ctxAfterSelect.length - 1].params;
    assert.equal(lastCtx.structuredContent.workflowId, "wf_ai_sync_1");
    assert.deepEqual(lastCtx.structuredContent.selectedNodeIds, ["p1"]);
    assert.equal(lastCtx.structuredContent.isDirty, true);
    assert.ok(lastCtx.content[0].text.includes("initial prompt"));
    assert.ok(lastCtx.content[0]._meta?.["com.google.antigravity/ui"]?.label.includes("已选 1 节点"));

    // 4. Ask AI popover triggers ui/message with user instruction
    await frame.locator("#btn-wf-ask-ai").click();
    await frame.locator("#wf-ask-ai-input").fill("把选中提示词改成赛博朋克风格");
    await frame.locator("#btn-wf-ask-ai-send").click();
    await page.waitForTimeout(150);
    const msgCalls = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message")
    );
    assert.equal(msgCalls.length, 3);
    assert.ok(msgCalls[msgCalls.length - 1].params.content[0].text.includes("把选中提示词改成赛博朋克风格"));
    assert.ok(msgCalls[msgCalls.length - 1].params.content[0].text.includes("p1"));

    // 5. Clicking btn-wf-sync-context toggles off with empty content []
    await frame.locator("#btn-wf-sync-context").click();
    await page.waitForTimeout(120);
    const ctxAfterClear = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/update-model-context")
    );
    assert.deepEqual(ctxAfterClear[ctxAfterClear.length - 1].params.content, []);

    // 5a. Host rejecting structuredContent on ui/update-model-context automatically falls back to text-only retry
    await page.evaluate(() => window.__setMockConfig({ rejectStructuredModelContext: true }));
    await frame.locator("#btn-wf-sync-context").click();
    await page.waitForTimeout(150);
    const ctxAfterFallback = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/update-model-context")
    );
    const lastFallbackParams = ctxAfterFallback[ctxAfterFallback.length - 1].params;
    assert.equal(lastFallbackParams.structuredContent, undefined, "Retry call must omit structuredContent");
    assert.ok(Array.isArray(lastFallbackParams.content) && lastFallbackParams.content.length === 1);
    await page.evaluate(() => window.__setMockConfig({ rejectStructuredModelContext: false }));
    await frame.locator("#btn-wf-sync-context").click();
    await page.waitForTimeout(120);

    // 5b. Ghost-selection regression: select node -> switch to Gallery -> switch back to Canvas -> selection must be cleared
    await frame.locator('.react-flow__node[data-id="p1"] .wf-node-header').click();
    await page.waitForTimeout(120);
    await frame.locator("#btn-view-gallery").click();
    await page.waitForTimeout(120);
    await frame.locator("#btn-view-workflow").click();
    await frame.locator("#workflow-workspace").waitFor({ state: "visible" });
    const syncBtnTextAfterReturn = (await frame.locator("#btn-wf-sync-context").textContent())?.trim() || "";
    assert.equal(syncBtnTextAfterReturn.includes("1"), false, `Expected cleared selection after gallery switch, got: ${syncBtnTextAfterReturn}`);

    // 5c. Keep Draft suppresses repeated banner on unrelated rev bump, but re-opens on newer updatedAt
    await frame.locator('.react-flow__node[data-id="p1"] textarea').fill("local unsaved edit");
    serverWf = {
      ...serverWf,
      nodes: serverWf.nodes.map((n) =>
        n.id === "p1" ? { ...n, data: { ...n.data, config: { text: "ai update v1" } } } : n
      ),
      updatedAt: "2026-12-25T01:03:00.000Z",
    };
    wfRev += 1;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await frame.locator("#wf-external-update-banner").waitFor({ state: "visible", timeout: 5000 });
    await frame.locator("#btn-wf-keep-draft").click();
    await frame.locator("#wf-external-update-banner").waitFor({ state: "detached", timeout: 5000 });
    // Unrelated rev bump (same updatedAt) must NOT re-open dismissed banner
    wfRev += 1;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(250);
    assert.equal(await frame.locator("#wf-external-update-banner").count(), 0);

    // 6. Newer external workflow update while dirty re-opens conflict banner; clicking Load Latest applies it
    serverWf = {
      ...serverWf,
      nodes: serverWf.nodes.map((n) =>
        n.id === "p1" ? { ...n, data: { ...n.data, config: { text: "ai updated cyberpunk prompt" } } } : n
      ),
      updatedAt: "2026-12-25T01:05:00.000Z",
    };
    wfRev += 1;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await frame.locator("#wf-external-update-banner").waitFor({ state: "visible", timeout: 5000 });
    await frame.locator("#btn-wf-load-external").click();
    await frame.locator("#wf-external-update-banner").waitFor({ state: "detached", timeout: 5000 });
    const promptVal = await frame.locator('.react-flow__node[data-id="p1"] textarea').inputValue();
    assert.equal(promptVal, "ai updated cyberpunk prompt");

    // 6b. Narrow side pane (400px): Ask AI popover & Send button must remain fully inside viewport (no clipping)
    await page.setViewportSize({ width: 400, height: 800 });
    await frame.locator("#btn-wf-ask-ai").click();
    await frame.locator("#wf-ask-ai-popover").waitFor({ state: "visible", timeout: 3000 });
    const popBox = await frame.locator("#wf-ask-ai-popover").boundingBox();
    const sendBox = await frame.locator("#btn-wf-ask-ai-send").boundingBox();
    assert.ok(popBox && sendBox, "Ask AI popover and send button should have bounding boxes");
    assert.ok(popBox.x >= 0 && popBox.x + popBox.width <= 400.5, `Popover clipped at narrow viewport: ${JSON.stringify(popBox)}`);
    assert.ok(sendBox.x + sendBox.width <= 400.5, `Send button clipped at narrow viewport: ${JSON.stringify(sendBox)}`);

    // 6c. IME composition Enter must NOT send message
    await frame.locator("#wf-ask-ai-input").fill("nihao");
    const msgCountBeforeIme = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message").length
    );
    await frame.locator("#wf-ask-ai-input").evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(100);
    const msgCountAfterIme = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message").length
    );
    assert.equal(msgCountAfterIme, msgCountBeforeIme, "IME keyCode=229 Enter must not submit Ask AI");

    // 6d. External deletion (flow_get_workflow -> NOT_FOUND) downgrades active workflow to unsaved draft and skips stale run fetch
    await page.setViewportSize({ width: 1280, height: 820 });
    await frame.locator("#wf-ask-ai-input").press("Escape");
    await frame.locator("#wf-ask-ai-popover").waitFor({ state: "detached", timeout: 3000 });
    const runCallsBeforeDelete = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "tools/call" && c.params?.name === "list_workflow_runs").length
    );
    serverWf = null;
    wfRev += 1;
    runsRev += 1;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await frame.locator('#wf-selector[data-value="__draft__"]').waitFor({ state: "visible", timeout: 5000 });
    const runCallsAfterDelete = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "tools/call" && c.params?.name === "list_workflow_runs").length
    );
    assert.equal(runCallsAfterDelete, runCallsBeforeDelete, "NOT_FOUND delete must skip stale list_workflow_runs fetch");
    const saveBtnTextAfterDelete = (await frame.locator("#btn-wf-save").textContent()) || "";
    assert.ok(saveBtnTextAfterDelete.includes("*"), `Expected dirty save indicator '*' after NOT_FOUND downgrade, got: ${saveBtnTextAfterDelete}`);

    assert.deepEqual(errors, []);
    await context.close();

    // 7. Global view (no updateModelContext/message host capabilities) must hide AI context/chat buttons
    const globalCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const globalPage = await globalCtx.newPage();
    const globalErrors = [];
    globalPage.on("pageerror", (err) => globalErrors.push(err.message));
    await globalPage.goto(server.url);
    await globalPage.evaluate(() => {
      window.__setMockConfig({ capabilities: { serverTools: {}, openLinks: {} } });
    });
    await globalPage.exposeFunction("__handleToolCall", async (name) => {
      if (name === "get_state") return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, presets: PRESETS, workflows: [] } };
      if (name === "list_workflow_runs") return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });
    await globalPage.evaluate(() => window.__mountStudio());
    const globalFrame = globalPage.frameLocator("#studio-frame");
    await globalFrame.locator("#btn-view-workflow").click();
    await globalFrame.locator("#workflow-workspace").waitFor({ state: "visible" });
    assert.equal(await globalFrame.locator("#btn-wf-sync-context").count(), 0);
    assert.equal(await globalFrame.locator("#btn-wf-ask-ai").count(), 0);
    assert.deepEqual(globalErrors, []);
    await globalCtx.close();
  });

  // 10. v1.3.0 MiniMax-H3 UI: palette add minimax_h3_video, r2v/i2v/flf2v mode & port switching, MotionTransferNode minimax_h3 engine controls
  await t.test("v1.3.0 MiniMax-H3 palette add, MiniMaxH3VideoNode r2v/i2v/flf2v modes & ports, and MotionTransferNode minimax_h3 engine controls", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const editableWf = {
      id: "wf_h3_ui_test",
      name: "MiniMax-H3 UI Verification",
      description: "Editable canvas for MiniMax-H3 UI controls",
      isPreset: false,
      nodes: [
        {
          id: "mt_h3_test",
          type: "motion_transfer",
          position: { x: 80, y: 60 },
          data: {
            label: "动作复刻",
            config: {
              engine: "wan22_animate",
              mode: "move",
              resolution: "480p",
              steps: 6,
              autoSplit: true,
              maxSegmentSec: 12,
              segmentOverlapSec: 0.5,
              precompress: true,
              seed: null,
            },
          },
        },
      ],
      edges: [],
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [editableWf] },
        };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    await frame.locator('[data-wf-node-id="mt_h3_test"]').waitFor({ state: "visible" });

    // 1. Preset list item #1 is preset_minimax_h3_r2v (both in presets modal and selector)
    await frame.locator("#btn-wf-presets").click();
    await frame.locator("#wf-presets-modal").waitFor({ state: "visible" });
    const firstPresetId = await frame
      .locator("#wf-presets-modal [data-preset-card]")
      .first()
      .getAttribute("data-preset-card");
    assert.equal(firstPresetId, "preset_minimax_h3_r2v", "preset_minimax_h3_r2v must be the 1st preset");
    await page.keyboard.press("Escape");
    await frame.locator("#wf-presets-modal").waitFor({ state: "detached" });

    // 1b. Node palette includes [data-add-node="minimax_h3_video"] BEFORE [data-add-node="video_gen"]
    await frame.locator("#btn-wf-add-node").click();
    await frame.locator("#wf-node-palette-menu").waitFor({ state: "visible" });
    const paletteTypes = await frame
      .locator("#wf-node-palette-menu [data-add-node]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-add-node")));
    const h3PaletteIdx = paletteTypes.indexOf("minimax_h3_video");
    const vidGenPaletteIdx = paletteTypes.indexOf("video_gen");
    assert.ok(h3PaletteIdx >= 0 && vidGenPaletteIdx >= 0, "Palette must include both minimax_h3_video and video_gen");
    assert.ok(
      h3PaletteIdx < vidGenPaletteIdx,
      `minimax_h3_video (idx=${h3PaletteIdx}) must appear before video_gen (idx=${vidGenPaletteIdx})`
    );
    const h3PaletteItem = frame.locator('#wf-node-palette-menu [data-add-node="minimax_h3_video"]');
    await h3PaletteItem.click();

    // Auto-layout & fit-view so newly added node does not overlap mt_h3_test
    await frame.locator("#btn-wf-auto-layout").click();
    await frame.locator("#btn-wf-fit-view").click();
    await page.waitForTimeout(160);

    const h3Node = frame.locator('.react-flow__node [data-wf-node-type="minimax_h3_video"]').first();
    await h3Node.waitFor({ state: "visible" });

    // Verify all 6 input ports + 2 output ports exist
    for (const inPort of ["prompt", "startFrame", "endFrame", "refImages", "refVideo", "refAudio"]) {
      assert.equal(
        await h3Node.locator(`.react-flow__handle[data-handleid="${inPort}"]`).count(),
        1,
        `MiniMaxH3VideoNode missing input handle '${inPort}'`
      );
    }
    for (const outPort of ["video", "audio"]) {
      assert.equal(
        await h3Node.locator(`.react-flow__handle[data-handleid="${outPort}"]`).count(),
        1,
        `MiniMaxH3VideoNode missing output handle '${outPort}'`
      );
    }

    // Default mode is r2v: refImages/refVideo/refAudio active (not dimmed), startFrame/endFrame dimmed, Turbo 8步 disabled
    const getPortDimState = async (handleId) =>
      h3Node.locator(`.wf-port-row-in:has(.react-flow__handle[data-handleid="${handleId}"])`).evaluate((el) => ({
        dimmed: el.classList.contains("is-dimmed"),
        highlighted: el.classList.contains("is-highlighted"),
      }));

    assert.equal((await getPortDimState("refImages")).highlighted, true);
    assert.equal((await getPortDimState("refImages")).dimmed, false);
    assert.equal((await getPortDimState("startFrame")).dimmed, true);
    assert.equal((await getPortDimState("endFrame")).dimmed, true);
    assert.equal(await h3Node.getByRole("button", { name: "Turbo 8步" }).isDisabled(), true);

    // Switch to i2v -> startFrame highlighted, endFrame & refImages dimmed, Turbo 8步 enabled
    await h3Node.getByRole("tab", { name: "图生 I2V" }).click();
    assert.equal((await getPortDimState("startFrame")).highlighted, true);
    assert.equal((await getPortDimState("startFrame")).dimmed, false);
    assert.equal((await getPortDimState("endFrame")).dimmed, true);
    assert.equal((await getPortDimState("refImages")).dimmed, true);
    assert.equal(await h3Node.getByRole("button", { name: "Turbo 8步" }).isDisabled(), false);

    // Switch to flf2v -> startFrame & endFrame highlighted, refImages dimmed
    await h3Node.getByRole("tab", { name: "首尾帧 FLF2V" }).click();
    assert.equal((await getPortDimState("startFrame")).highlighted, true);
    assert.equal((await getPortDimState("endFrame")).highlighted, true);
    assert.equal((await getPortDimState("endFrame")).dimmed, false);
    assert.equal((await getPortDimState("refImages")).dimmed, true);

    // Clicking 10s duration reveals multi-window warning banner
    await h3Node.getByRole("button", { name: "10s", exact: true }).click();
    await h3Node.locator(".wf-node-warn-banner").waitFor({ state: "visible" });

    // 2. MotionTransferNode: initially Wan 2.2 controls visible, MiniMax-H3 controls hidden
    const mtNode = frame.locator('[data-wf-node-id="mt_h3_test"]');
    assert.equal(await mtNode.getByText("复刻模式").count(), 1);
    assert.equal(await mtNode.getByText("表情驱动强度").count(), 1);
    assert.equal(await mtNode.getByText("骨骼/追踪框时序平滑防抖").count(), 1);
    assert.equal(await mtNode.getByText("Turbo 4步").count(), 0);
    assert.equal(await mtNode.getByText("姿态对齐 (ControlNet)").count(), 0);

    // Switch engine to MiniMax-H3 -> H3 controls appear & Wan-only controls disappear
    await mtNode.getByRole("button", { name: "MiniMax-H3" }).click();
    await mtNode.getByText("Turbo 4步").waitFor({ state: "visible" });
    await mtNode.getByText("精修 20步").waitFor({ state: "visible" });
    await mtNode.getByText("姿态对齐 (ControlNet)").waitFor({ state: "visible" });
    await mtNode.getByText("1.5× 清晰度增强").waitFor({ state: "visible" });
    await mtNode.getByText(/24fps \/ 5s 单窗/).waitFor({ state: "visible" });
    assert.equal(await mtNode.getByRole("button", { name: "576p" }).count(), 1);
    assert.equal(await mtNode.getByRole("button", { name: "768p" }).count(), 1);

    // Wan-specific controls must be hidden in MiniMax-H3 mode
    assert.equal(await mtNode.getByText("复刻模式").count(), 0);
    assert.equal(await mtNode.getByText("推理步数").count(), 0);
    assert.equal(await mtNode.getByText("表情驱动强度").count(), 0);
    assert.equal(await mtNode.getByText("骨骼/追踪框时序平滑防抖").count(), 0);
    assert.equal(await mtNode.getByText(/骨架比例适配/).count(), 0);

    // Checking ControlNet reveals strength slider
    assert.equal(await mtNode.getByText("ControlNet 姿态强度").count(), 0);
    await mtNode.locator('label.wf-checkbox-row:has-text("姿态对齐 (ControlNet)") input[type="checkbox"]').check();
    await mtNode.getByText("ControlNet 姿态强度").waitFor({ state: "visible" });

    // Default maxSegmentSec=5s & segmentOverlapSec=0.0s after switching to MiniMax-H3
    const mtMaxSegVal = await mtNode.locator('input[aria-label="单段上限"]').inputValue();
    const mtOverlapVal = await mtNode.locator('input[aria-label="连续段前重叠"]').inputValue();
    assert.equal(mtMaxSegVal, "5");
    assert.equal(mtOverlapVal, "0");

    // 2b. Newly added motion_transfer node defaults to MiniMax-H3 (with MiniMax-H3 button first)
    await frame.locator("#btn-wf-add-node").click();
    await frame.locator('#wf-node-palette-menu [data-add-node="motion_transfer"]').click();
    await frame.locator("#btn-wf-auto-layout").click();
    await frame.locator("#btn-wf-fit-view").click();
    await page.waitForTimeout(160);
    const newMtNode = frame.locator('.react-flow__node [data-wf-node-type="motion_transfer"]').last();
    await newMtNode.waitFor({ state: "visible" });
    const mtEngineBtns = newMtNode.locator('[role="group"][aria-label="推理引擎"] button');
    assert.equal((await mtEngineBtns.first().textContent())?.trim(), "MiniMax-H3", "MiniMax-H3 button must be first");
    assert.equal(
      await mtEngineBtns.first().evaluate((el) => el.classList.contains("active")),
      true,
      "Newly added motion_transfer node must default to MiniMax-H3 engine"
    );
    await newMtNode.getByText("Turbo 4步").waitFor({ state: "visible" });

    // 2c. BgmGenNode dual-engine switcher (ACE-Step 1.5 default / DiffRhythm 2)
    await frame.locator("#btn-wf-add-node").click();
    await frame.locator('#wf-node-palette-menu [data-add-node="bgm_gen"]').click();
    await frame.locator("#btn-wf-auto-layout").click();
    await frame.locator("#btn-wf-fit-view").click();
    await page.waitForTimeout(160);
    const bgmNode = frame.locator('.react-flow__node [data-wf-node-type="bgm_gen"]').first();
    await bgmNode.waitFor({ state: "visible" });

    const aceBtn = bgmNode.getByRole("button", { name: "ACE-Step 1.5" });
    const dr2Btn = bgmNode.getByRole("button", { name: "DiffRhythm 2" });
    const instCheckbox = bgmNode.locator('label.wf-checkbox-row:has-text("纯音乐（无人声）") input[type="checkbox"]');
    assert.equal(await aceBtn.evaluate((el) => el.classList.contains("active")), true, "BgmGenNode must default to ACE-Step 1.5");
    assert.equal(await instCheckbox.isChecked(), true, "ACE-Step 1.5 default instrumental must be checked");
    await bgmNode.getByText("BPM（30–300）").waitFor({ state: "visible" });
    await bgmNode.getByText("人声语种").waitFor({ state: "visible" });
    assert.equal(await bgmNode.getByText(/歌词（可选/).count(), 0, "Lyrics editor hidden when ACE-Step 1.5 instrumental is checked");

    // Switch to DiffRhythm 2 -> auto-unchecks instrumental, expands lyrics editor, hides BPM/vocalLanguage
    await dr2Btn.click();
    assert.equal(await dr2Btn.evaluate((el) => el.classList.contains("active")), true);
    assert.equal(await instCheckbox.isChecked(), false, "Switching to DiffRhythm 2 must auto-uncheck instrumental");
    await bgmNode.getByText(/歌词（可选/).waitFor({ state: "visible" });
    assert.equal(await bgmNode.getByText("BPM（30–300）").count(), 0);
    assert.equal(await bgmNode.getByText("人声语种").count(), 0);

    // P1-2: Re-checking instrumental on DiffRhythm 2 hides lyrics editor consistently across engines
    await instCheckbox.click();
    assert.equal(await instCheckbox.isChecked(), true);
    assert.equal(await bgmNode.getByText(/歌词（可选/).count(), 0, "Checking instrumental on DiffRhythm 2 must hide lyrics editor");
    await instCheckbox.click();
    await bgmNode.getByText(/歌词（可选/).waitFor({ state: "visible" });

    // Switch back to ACE-Step 1.5 -> reveals BPM & vocal language controls again
    await aceBtn.click();
    assert.equal(await aceBtn.evaluate((el) => el.classList.contains("active")), true);
    await bgmNode.getByText("BPM（30–300）").waitFor({ state: "visible" });
    await bgmNode.getByText("人声语种").waitFor({ state: "visible" });

    // P1-7: BPM draft typing intermediate values ("1", "12") works smoothly and clamps on blur/Enter
    const bpmInput = bgmNode.locator('input[type="number"][min="30"][max="300"]');
    await bpmInput.fill("12");
    assert.equal(await bpmInput.inputValue(), "12", "Intermediate BPM draft '12' must not be prematurely clobbered");
    await bpmInput.press("Enter");
    assert.equal(await bpmInput.inputValue(), "30", "Pressing Enter on BPM '12' must clamp to 30");
    await bpmInput.fill("128");
    assert.equal(await bpmInput.inputValue(), "128");
    await bpmInput.fill("999");
    await bpmInput.blur();
    assert.equal(await bpmInput.inputValue(), "300", "Blurring BPM '999' must clamp to 300");

    // 3. Load preset_minimax_h3_r2v from selector and verify invariants
    await frame.locator("#wf-selector").click();
    await frame.locator('#wf-selector-menu [data-select-option="preset_minimax_h3_r2v"]').click();
    await frame.locator('[data-wf-node-id="h3vid_1"]').waitFor({ state: "visible" });
    const inv = await inspectFrameInvariants(contentFrame);
    assert.equal(inv.overflowX, false);
    assert.deepEqual(inv.overlaps, []);
    assert.deepEqual(inv.badStepMatches, []);

    assert.deepEqual(errors, []);
    await context.close();
  });

  // 11. AI Director UI entry (Topbar & WorkflowToolbar), modal interactions, live canvas context & non-messaging clipboard fallback
  await t.test("AI Director modal from Topbar & WorkflowToolbar, prompt formatting, canvas context, themes/narrow layout & copy fallback", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const editableWf = {
      id: "wf_director_canvas",
      name: "AI 导演续做画布",
      description: "Existing canvas for director refine test",
      isPreset: false,
      nodes: [
        {
          id: "dir_prompt_1",
          type: "prompt",
          position: { x: 80, y: 120 },
          data: { label: "分镜提示词", config: { text: "sunset rooftop anime scene" } },
        },
      ],
      edges: [],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [editableWf] },
        };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    // 1. Topbar entry (#btn-open-ai-director) opens #ai-director-modal from Gallery view
    await frame.locator("#btn-open-ai-director").waitFor({ state: "visible" });
    await frame.locator("#btn-open-ai-director").click();
    await frame.locator("#ai-director-modal").waitFor({ state: "visible" });
    assert.equal(await frame.locator("#btn-ai-director-submit").isDisabled(), true, "Submit must be disabled when idea is empty");

    // Close via Escape
    await page.keyboard.press("Escape");
    await frame.locator("#ai-director-modal").waitFor({ state: "detached" });

    // 2. WorkflowToolbar entry (#btn-wf-ai-director) opens #ai-director-modal in Workflow view
    await frame.locator("#btn-view-workflow").click();
    await frame.locator("#workflow-workspace").waitFor({ state: "visible" });
    await frame.locator('[data-wf-node-id="dir_prompt_1"]').waitFor({ state: "visible" });
    await frame.locator("#btn-wf-ai-director").click();
    await frame.locator("#ai-director-modal").waitFor({ state: "visible" });

    // Switch anime_short -> music_mv -> anime_short and verify auto-default style & audio updates
    const styleInput = frame.locator("#ai-director-style");
    const kyoaniChip = frame.locator('#ai-director-modal [data-director-style="kyoani_2d"]');
    const initialAnimeStyle = await styleInput.inputValue();
    assert.equal(initialAnimeStyle, "手绘日漫", "2D anime style preset in zh must be clean '手绘日漫' without parentheses");
    assert.equal((await kyoaniChip.textContent())?.trim(), "手绘日漫");
    const upscaleLabelZh =
      (await frame.locator('label[for="ai-director-upscale"]').textContent())?.trim() || "";
    assert.equal(upscaleLabelZh, "成片超分至 1080p", "Upscale checkbox label in zh must omit parenthetical node name");
    const keyframeLabelZh =
      (await frame.locator('label[for="ai-director-keyframe-first"]').textContent())?.trim() || "";
    const subtitleLabelZh =
      (await frame.locator('label[for="ai-director-burn-subtitles"]').textContent())?.trim() || "";
    assert.equal(keyframeLabelZh, "关键帧先行", "Keyframe First checkbox label in zh must be crisp without parentheses or middle dots");
    assert.equal(subtitleLabelZh, "烧录字幕", "Burn Subtitles checkbox label in zh must be crisp without parentheses or middle dots");
    for (const lbl of [upscaleLabelZh, keyframeLabelZh, subtitleLabelZh]) {
      assert.ok(!/[·()（）]/.test(lbl), `Checkbox label must not contain middle dot or parentheses: ${lbl}`);
    }
    const voiceModeLabelsZh = await frame
      .locator("#ai-director-modal [data-director-voice-mode]")
      .allTextContents();
    assert.deepEqual(
      voiceModeLabelsZh.map((s) => s.trim()),
      ["独立配音", "原生音画", "仅配乐"]
    );
    for (const lbl of voiceModeLabelsZh) {
      assert.ok(!/[·()（）]/.test(lbl), `Voice mode label must not contain middle dot or parentheses: ${lbl}`);
    }
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-voice-mode="qwen_tts"]').getAttribute("aria-pressed"),
      "true",
      "anime_short must default voiceMode to qwen_tts"
    );
    assert.equal(await frame.locator("#ai-director-keyframe-first").isChecked(), false);
    assert.equal(await frame.locator("#ai-director-burn-subtitles").isChecked(), false);
    assert.equal(
      await frame.locator("#ai-director-include-canvas").count(),
      0,
      "#ai-director-include-canvas must NOT be rendered even when canvas has nodes"
    );
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-audio="ja"]').getAttribute("aria-pressed"),
      "true"
    );

    await frame.locator('#ai-director-modal [data-director-type="music_mv"]').click();
    const mvStyle = await styleInput.inputValue();
    assert.notEqual(mvStyle, initialAnimeStyle, "Switching to music_mv must update default style when untouched");
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-audio="bgm_only"]').getAttribute("aria-pressed"),
      "true",
      "Switching to music_mv must default audio to bgm_only"
    );
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-voice-mode="bgm_only"]').getAttribute("aria-pressed"),
      "true",
      "Switching to music_mv must default voiceMode to bgm_only"
    );

    await frame.locator('#ai-director-modal [data-director-type="anime_short"]').click();
    assert.equal(await styleInput.inputValue(), initialAnimeStyle);
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-audio="ja"]').getAttribute("aria-pressed"),
      "true"
    );
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-voice-mode="qwen_tts"]').getAttribute("aria-pressed"),
      "true"
    );

    // Click starter chip 0 to populate #ai-director-idea
    const starter0Text = (await frame.locator('#ai-director-modal [data-director-starter="0"]').textContent())?.trim() || "";
    assert.ok(starter0Text.length > 5);
    await frame.locator('#ai-director-modal [data-director-starter="0"]').click();
    assert.equal(await frame.locator("#ai-director-idea").inputValue(), starter0Text);

    // Explicitly select duration 15, audio ja, check upscale, keyframe-first, burn-subtitles
    await frame.locator('#ai-director-modal [data-director-duration="15"]').click();
    await frame.locator('#ai-director-modal [data-director-audio="ja"]').click();
    await frame.locator("#ai-director-upscale").check();
    await frame.locator("#ai-director-keyframe-first").check();
    await frame.locator("#ai-director-burn-subtitles").check();

    // Clear recorded MCP calls and submit
    await page.evaluate(() => {
      window.__mcpCalls = [];
    });
    assert.equal(await frame.locator("#btn-ai-director-submit").isDisabled(), false);
    await frame.locator("#btn-ai-director-submit").click();

    // Modal closes and confirmation toast appears
    await frame.locator("#ai-director-modal").waitFor({ state: "detached" });
    await frame.locator("#alert-slot .alert-banner").waitFor({ state: "visible" });

    const msgCalls1 = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message")
    );
    assert.equal(msgCalls1.length, 1, "Submitting AI Director must call ui/message once");
    const sentText1 = msgCalls1[0].params?.content?.[0]?.text || "";
    assert.ok(sentText1.startsWith("[google-flow-action:director]"), `Message must start with [google-flow-action:director], got: ${sentText1}`);
    assert.ok(sentText1.includes("anime_short"), "Message must include projectType anime_short");
    assert.ok(sentText1.includes(starter0Text), "Message must include populated idea");
    assert.ok(sentText1.includes(initialAnimeStyle), "Message must include selected style");
    assert.ok(sentText1.includes("15s"), "Message must include 15s duration");
    assert.ok(sentText1.includes("3×5s"), "Message must include 3×5s single-window split");
    assert.ok(sentText1.includes("ja"), "Message must include audio ja");
    assert.ok(sentText1.includes("配音方式: 独立配音 (qwen_tts)"), `Message must include Voice Mode ZH line, got: ${sentText1}`);
    assert.ok(sentText1.includes("video_upscale"), "Message must include upscale flag");
    assert.ok(sentText1.includes("关键帧先行: 是 (FL2VA)"), `Message must include Keyframe First ZH flag, got: ${sentText1}`);
    assert.ok(sentText1.includes("烧录字幕: 是 (SRT/ASS)"), `Message must include Burn Subtitles ZH flag, got: ${sentText1}`);
    assert.ok(!sentText1.includes("Live Workflow Canvas Context"), "Director modal must start fresh without canvas context");

    // 3. P1-2 & P0-2 & Ctrl+Enter & failed ui/message handling + English clean labels check
    await frame.locator("#btn-wf-ai-director").click();
    await frame.locator("#ai-director-modal").waitFor({ state: "visible" });
    assert.equal(await frame.locator("#ai-director-include-canvas").count(), 0);

    // Select a style preset chip (shinkai_sky), toggle language to en and verify input + aria-pressed sync + clean EN labels
    const shinkaiChip = frame.locator('#ai-director-modal [data-director-style="shinkai_sky"]');
    await shinkaiChip.click();
    assert.equal(await styleInput.inputValue(), "新海诚电影光影");
    assert.equal(await shinkaiChip.getAttribute("aria-pressed"), "true");

    await page.evaluate(() => {
      window.__pushToolResult({
        settings: { language: "en" },
      });
    });
    await frame.locator("#ai-director-modal").getByText("Visual Style").waitFor({ state: "visible" });
    assert.equal(
      await styleInput.inputValue(),
      "Makoto Shinkai Light & Sky",
      "Style preset input value must update to English on language toggle"
    );
    assert.equal(
      await shinkaiChip.getAttribute("aria-pressed"),
      "true",
      "Active style preset chip must preserve aria-pressed=true after language toggle"
    );
    assert.equal(
      (await kyoaniChip.textContent())?.trim(),
      "2D Hand-Drawn Anime",
      "2D anime style chip in en must be clean '2D Hand-Drawn Anime' without parentheses"
    );
    const upscaleLabelEn =
      (await frame.locator('label[for="ai-director-upscale"]').textContent())?.trim() || "";
    const keyframeLabelEn =
      (await frame.locator('label[for="ai-director-keyframe-first"]').textContent())?.trim() || "";
    const subtitleLabelEn =
      (await frame.locator('label[for="ai-director-burn-subtitles"]').textContent())?.trim() || "";
    assert.equal(
      upscaleLabelEn,
      "Upscale final cut to 1080p",
      "Upscale checkbox label in en must omit parenthetical node name"
    );
    assert.equal(
      keyframeLabelEn,
      "Keyframe First",
      "Keyframe First checkbox label in en must be crisp without parentheses or middle dots"
    );
    assert.equal(
      subtitleLabelEn,
      "Burn Subtitles",
      "Burn Subtitles checkbox label in en must be crisp without parentheses or middle dots"
    );
    for (const lbl of [upscaleLabelEn, keyframeLabelEn, subtitleLabelEn]) {
      assert.ok(!/[·()（）]/.test(lbl), `EN checkbox label must not contain middle dot or parentheses: ${lbl}`);
    }
    const voiceModeLabelsEn = await frame
      .locator("#ai-director-modal [data-director-voice-mode]")
      .allTextContents();
    assert.deepEqual(
      voiceModeLabelsEn.map((s) => s.trim()),
      ["Studio Voice", "Native Audio", "BGM Only"]
    );
    for (const lbl of voiceModeLabelsEn) {
      assert.ok(!/[·()（）]/.test(lbl), `EN voice mode label must not contain middle dot or parentheses: ${lbl}`);
    }
    await frame.locator('#ai-director-modal [data-director-voice-mode="h3_native"]').click();
    assert.equal(
      await frame.locator('#ai-director-modal [data-director-voice-mode="h3_native"]').getAttribute("aria-pressed"),
      "true"
    );

    // Select 5s duration in English -> verify Ctrl+Enter submits and formats "single 5s window" + checked v1.4 options
    await frame.locator('#ai-director-modal [data-director-duration="5"]').click();
    await page.evaluate(() => {
      window.__mcpCalls = [];
    });
    await frame.locator("#ai-director-idea").focus();
    await page.keyboard.press("Control+Enter");
    await frame.locator("#ai-director-modal").waitFor({ state: "detached" });

    const msgCalls5sEn = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message")
    );
    assert.equal(msgCalls5sEn.length, 1, "Ctrl+Enter must submit AI Director modal");
    const sentText5sEn = msgCalls5sEn[0].params?.content?.[0]?.text || "";
    assert.ok(
      sentText5sEn.includes("Target Duration: 5s (single 5s window)"),
      `5s EN format mismatch, got: ${sentText5sEn}`
    );
    assert.ok(
      sentText5sEn.includes("Voice Mode: Native Audio (h3_native)"),
      `EN message must include Voice Mode: Native Audio (h3_native), got: ${sentText5sEn}`
    );
    assert.ok(
      sentText5sEn.includes("Keyframe First: Yes (FL2VA)"),
      `EN message must include Keyframe First: Yes (FL2VA), got: ${sentText5sEn}`
    );
    assert.ok(
      sentText5sEn.includes("Burn Subtitles: Yes (SRT/ASS)"),
      `EN message must include Burn Subtitles: Yes (SRT/ASS), got: ${sentText5sEn}`
    );

    // Switch back to zh-CN, verify style preset syncs back & 5s formats "1×5s 单窗直出"
    await page.evaluate(() => {
      window.__pushToolResult({
        settings: { language: "zh-CN" },
      });
    });
    await frame.locator("#btn-wf-ai-director").click();
    await frame.locator("#ai-director-modal").waitFor({ state: "visible" });
    assert.equal(await styleInput.inputValue(), "新海诚电影光影");
    assert.equal(await shinkaiChip.getAttribute("aria-pressed"), "true");

    // Failed ui/message must keep #ai-director-modal open and display a warning toast
    await page.evaluate(() => {
      window.__setMockConfig({ failSendMessage: true });
      window.__mcpCalls = [];
    });
    await frame.locator("#btn-ai-director-submit").click();
    await frame.locator("#alert-slot .alert-banner.warn").waitFor({ state: "visible" });
    assert.equal(
      await frame.locator("#ai-director-modal").isVisible(),
      true,
      "Failed ui/message must keep #ai-director-modal open"
    );

    // Restore ui/message success, uncheck keyframe-first & burn-subtitles, and submit 5s in zh-CN via Ctrl+Enter from #ai-director-style
    await frame.locator("#ai-director-keyframe-first").uncheck();
    await frame.locator("#ai-director-burn-subtitles").uncheck();
    await page.evaluate(() => {
      window.__setMockConfig({ failSendMessage: false });
      window.__mcpCalls = [];
    });
    await styleInput.focus();
    await page.keyboard.press("Control+Enter");
    await frame.locator("#ai-director-modal").waitFor({ state: "detached" });
    const msgCalls5sZh = await page.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message")
    );
    assert.equal(msgCalls5sZh.length, 1);
    const sentText5sZh = msgCalls5sZh[0].params?.content?.[0]?.text || "";
    assert.ok(
      sentText5sZh.includes("目标时长: 5s (1×5s 单窗直出)"),
      `5s ZH format mismatch, got: ${sentText5sZh}`
    );
    assert.ok(
      sentText5sZh.includes("关键帧先行: 否"),
      `Unchecked ZH message must include 关键帧先行: 否, got: ${sentText5sZh}`
    );
    assert.ok(
      sentText5sZh.includes("烧录字幕: 否"),
      `Unchecked ZH message must include 烧录字幕: 否, got: ${sentText5sZh}`
    );

    // 3b. Check dark theme + narrow 360x844 viewport in English: zero clipping on #btn-open-ai-director
    await page.evaluate(() => {
      window.__pushToolResult({
        settings: { language: "en" },
      });
    });
    await frame.locator("#btn-toggle-theme").click();
    await page.setViewportSize({ width: 360, height: 844 });
    await page.waitForTimeout(140);

    const topbar360Clip = await contentFrame.evaluate(() => {
      const left = document.querySelector(".topbar-left");
      const btn = document.getElementById("btn-open-ai-director");
      if (!left || !btn) return null;
      const lr = left.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return {
        leftRight: lr.right,
        btnLeft: br.left,
        btnRight: br.right,
        btnWidth: br.width,
      };
    });
    assert.ok(topbar360Clip && topbar360Clip.btnWidth > 0, "360x844 EN: #btn-open-ai-director must be visible");
    assert.ok(
      topbar360Clip.btnRight <= topbar360Clip.leftRight + 0.5,
      `360x844 EN: #btn-open-ai-director right (${topbar360Clip.btnRight}) must be <= .topbar-left right (${topbar360Clip.leftRight})`
    );

    await frame.locator("#btn-open-ai-director").click();
    await frame.locator("#ai-director-modal").waitFor({ state: "visible" });
    await frame.locator("#ai-director-keyframe-first").waitFor({ state: "visible" });
    await frame.locator("#ai-director-burn-subtitles").waitFor({ state: "visible" });
    const narrowInv = await inspectFrameInvariants(contentFrame);
    assert.equal(narrowInv.overflowX, false, `360x844 EN dark AI Director modal overflowX: ${narrowInv.scrollWidth} > ${narrowInv.clientWidth}`);
    assert.deepEqual(narrowInv.overlaps, []);
    assert.deepEqual(narrowInv.badStepMatches, []);
    await frame.locator("#btn-close-ai-director").click();
    await frame.locator("#ai-director-modal").waitFor({ state: "detached" });

    assert.deepEqual(errors, []);
    await context.close();

    // 4. Non-messaging host fallback (canSendMessage = false) copies brief cleanly without errors
    const copyCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const copyPage = await copyCtx.newPage();
    const copyErrors = await attachErrorListeners(copyPage);

    await copyPage.goto(server.url);
    await copyPage.evaluate(() => {
      window.__setMockConfig({
        capabilities: { serverTools: {}, openLinks: {} },
        context: { theme: "dark", styles: { variables: {} } },
      });
    });
    await copyPage.exposeFunction("__handleToolCall", async (name) => {
      if (name === "get_state") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: defaultStatePayload({
            jobs: [],
            settings: {
              ...defaultStatePayload().settings,
              language: "en",
            },
          }),
        };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, presets: PRESETS, workflows: [] } };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await copyPage.evaluate(() => window.__mountStudio());
    const copyFrame = copyPage.frameLocator("#studio-frame");
    const copyFrameHandle = await copyPage.$("#studio-frame");
    const copyContentFrame = await copyFrameHandle.contentFrame();

    // Stub clipboard inside iframe to capture copied text deterministically
    await copyFrame.locator("#btn-open-ai-director").waitFor({ state: "visible" });
    await copyContentFrame.evaluate(() => {
      window.__copiedDirectorText = "";
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (txt) => {
            window.__copiedDirectorText = String(txt || "");
          },
        },
      });
    });

    await copyFrame.locator("#btn-open-ai-director").click();
    await copyFrame.locator("#ai-director-modal").waitFor({ state: "visible" });
    assert.match(
      (await copyFrame.locator("#btn-ai-director-submit").textContent()) || "",
      /Copy Director Brief/,
      "Non-messaging host must show Copy Director Brief label in English"
    );

    await copyFrame.locator('#ai-director-modal [data-director-starter="1"]').click();
    await copyFrame.locator("#btn-ai-director-submit").click();
    await copyFrame.locator("#ai-director-modal").waitFor({ state: "detached" });
    await copyFrame.locator("#alert-slot .alert-banner").waitFor({ state: "visible" });

    const copiedText = await copyContentFrame.evaluate(() => window.__copiedDirectorText || "");
    assert.ok(copiedText.startsWith("[google-flow-action:director]"), `Copied text must start with [google-flow-action:director], got: ${copiedText}`);
    assert.ok(copiedText.includes("Project Type: Anime Short (anime_short)"));
    assert.ok(copiedText.includes("15s") && copiedText.includes("3×5s"));
    assert.ok(copiedText.includes("Keyframe First: No"), `Default EN copy brief must include Keyframe First: No, got: ${copiedText}`);
    assert.ok(copiedText.includes("Burn Subtitles: No"), `Default EN copy brief must include Burn Subtitles: No, got: ${copiedText}`);

    const msgCallsCopy = await copyPage.evaluate(() =>
      window.__mcpCalls.filter((c) => c.method === "ui/message")
    );
    assert.equal(msgCallsCopy.length, 0, "Non-messaging host must NOT call ui/message");
    assert.deepEqual(copyErrors, []);
    await copyCtx.close();
  });

  // 12. Phase 1 VideoConcatNode mastering & subtitle controls in zh-CN & en (0 middle dots, 0 errors)
  await t.test("VideoConcatNode audio mastering & subtitle controls in zh-CN and en (0 middle dots)", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const concatWf = {
      id: "wf_concat_mastering",
      name: "Mastering & Subtitles",
      description: "",
      isPreset: false,
      nodes: [
        {
          id: "bgm_m",
          type: "bgm_gen",
          position: { x: 40, y: 120 },
          data: { config: { prompt: "piano", durationSec: 15, instrumental: true, tags: "", seed: null } },
        },
        {
          id: "cat_m",
          type: "video_concat",
          position: { x: 420, y: 80 },
          data: {
            config: {
              slots: ["clip_1", "clip_2"],
              transition: "none",
              transitionDuration: 0.5,
              bgmPath: "",
              bgmVolume: 0.35,
              muteOriginalAudio: false,
              bgmFadeOut: 1.0,
              loudnessNormalize: false,
              bgmDucking: false,
              subtitlePath: "",
              subtitleText: "1\n00:00:00,000 --> 00:00:02,000\n测试字幕",
            },
          },
        },
      ],
      edges: [
        { id: "e_bgm_m", source: "bgm_m", sourceHandle: "audio", target: "cat_m", targetHandle: "bgm" },
      ],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, presets: PRESETS, workflows: [concatWf] } };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    const catNode = frame.locator('[data-wf-node-id="cat_m"]');
    await catNode.waitFor({ state: "visible" });
    await frame.locator("#btn-wf-toggle-minimap").click();

    // zh-CN checks
    const zhText = (await catNode.innerText()) || "";
    assert.ok(zhText.includes("响度均衡"), `zh-CN missing 响度均衡: ${zhText}`);
    assert.ok(zhText.includes("对白压低配乐"), `zh-CN missing 对白压低配乐: ${zhText}`);
    assert.ok(zhText.includes("字幕"), `zh-CN missing 字幕: ${zhText}`);
    assert.ok(zhText.includes("内联字幕"), `zh-CN missing 内联字幕: ${zhText}`);
    assert.equal(zhText.includes("·"), false, `zh-CN VideoConcatNode must not contain middle dot: ${zhText}`);

    // Toggle loudnessNormalize & bgmDucking
    const loudCb = catNode.locator('[data-wf-concat-field="loudnessNormalize"]');
    const duckCb = catNode.locator('[data-wf-concat-field="bgmDucking"]');
    const muteCb = catNode.locator('[data-wf-concat-field="muteOriginalAudio"]');
    await loudCb.click();
    await duckCb.click();
    assert.equal(await loudCb.isChecked(), true);
    assert.equal(await duckCb.isChecked(), true);

    // Muting original audio hides loudnessNormalize and bgmDucking
    await muteCb.click();
    assert.equal(await loudCb.count(), 0);
    assert.equal(await duckCb.count(), 0);
    await muteCb.click();
    assert.equal(await loudCb.count(), 1);
    assert.equal(await duckCb.count(), 1);

    // Switch to English & verify exact EN labels + 0 middle dots
    await page.evaluate(() => {
      window.__pushToolResult({ settings: { language: "en" } });
    });
    await catNode.getByText("Loudness Normalize").waitFor({ state: "visible" });
    const enText = (await catNode.innerText()) || "";
    assert.ok(enText.includes("Loudness Normalize"), `en missing Loudness Normalize: ${enText}`);
    assert.ok(enText.includes("Duck BGM on Speech"), `en missing Duck BGM on Speech: ${enText}`);
    assert.ok(enText.includes("Subtitles"), `en missing Subtitles: ${enText}`);
    assert.ok(enText.includes("Inline Subtitles"), `en missing Inline Subtitles: ${enText}`);
    assert.equal(enText.includes("·"), false, `en VideoConcatNode must not contain middle dot: ${enText}`);

    // Clearing inline subtitles reveals Upload .srt/.ass button
    await catNode.locator('[data-wf-concat-subtitle-active="true"] button').click();
    await catNode.getByText("Upload .srt/.ass").waitFor({ state: "visible" });
    assert.equal(await catNode.locator('[data-wf-concat-subtitle-active="true"]').count(), 0);

    const inv = await inspectFrameInvariants(contentFrame);
    assert.equal(inv.overflowX, false);
    assert.deepEqual(inv.overlaps, []);
    assert.deepEqual(errors, []);
    await context.close();
  });

  // 13. Phase 2 preset_minimax_h3_keyframe_drama in Presets modal + MiniMaxH3VideoNode one-click Lock Seed button
  await t.test("preset_minimax_h3_keyframe_drama modal/load and MiniMaxH3VideoNode one-click Lock Seed button (zh-CN & en, 0 middle dots)", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const h3SeedWf = {
      id: "wf_h3_seed_lock",
      name: "H3 Seed Lock Flow",
      description: "",
      isPreset: false,
      nodes: [
        {
          id: "h3_lock_node",
          type: "minimax_h3_video",
          position: { x: 80, y: 80 },
          data: {
            label: "MiniMax-H3 抽卡节点",
            config: {
              mode: "i2v",
              prompt: "anime sunset breeze",
              resolution: "480p",
              durationSec: 5,
              stepsMode: "turbo_4",
              latentUpscale: false,
              precompress: true,
              seed: null,
            },
          },
        },
        {
          id: "h3_running_stale",
          type: "minimax_h3_video",
          position: { x: 460, y: 80 },
          data: {
            label: "运行中随机节点",
            config: {
              mode: "i2v",
              prompt: "running clip",
              resolution: "480p",
              durationSec: 5,
              stepsMode: "turbo_4",
              latentUpscale: false,
              precompress: true,
              seed: null,
            },
          },
        },
        {
          id: "h3_running_locked",
          type: "minimax_h3_video",
          position: { x: 840, y: 80 },
          data: {
            label: "运行中锁种节点",
            config: {
              mode: "i2v",
              prompt: "running locked clip",
              resolution: "480p",
              durationSec: 5,
              stepsMode: "turbo_4",
              latentUpscale: false,
              precompress: true,
              seed: 777,
            },
          },
        },
      ],
      edges: [],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    const h3CompletedRun = {
      id: "wfrun_h3_seed_1",
      workflowId: h3SeedWf.id,
      workflowName: h3SeedWf.name,
      projectId: "proj_1",
      granularity: "full",
      startNodeId: null,
      force: false,
      status: "running",
      waitingNodeId: null,
      error: "",
      errorCode: null,
      nodeStates: {
        h3_lock_node: {
          status: "completed",
          cached: false,
          fingerprint: "fp_h3_seed_1",
          outputs: {
            seed: 2147483647,
          },
        },
        h3_running_stale: {
          status: "running",
          cached: false,
          fingerprint: "fp_h3_seed_2",
          outputs: {
            seed: 12345,
          },
        },
        h3_running_locked: {
          status: "running",
          cached: false,
          fingerprint: "fp_h3_seed_3",
          outputs: {},
        },
      },
      createdAt: "2026-12-28T00:01:00.000Z",
      updatedAt: "2026-12-28T00:01:10.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [h3SeedWf] },
        };
      }
      if (name === "list_workflow_runs") {
        const list = args?.workflowId === h3SeedWf.id ? [h3CompletedRun] : [];
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: list } };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    const h3Node = frame.locator('[data-wf-node-id="h3_lock_node"]');
    await h3Node.waitFor({ state: "visible" });

    // 1. One-click Lock Seed button with 10-digit max seed (2147483647) in zh-CN + layout bounds check
    const lockBtnZh = h3Node.getByRole("button", { name: "锁定 2147483647" });
    await lockBtnZh.waitFor({ state: "visible" });
    const h3ZhText = (await h3Node.innerText()) || "";
    assert.equal(h3ZhText.includes("·"), false, `zh-CN MiniMaxH3VideoNode must not contain middle dot: ${h3ZhText}`);

    // Verify 10-digit max seed row stays strictly within .wf-node-card & .wf-node-body bounds without horizontal overflow or icon clipping
    const seedBounds = await h3Node.evaluate((el) => {
      const card = el.closest(".wf-node-card") || el;
      const body = el.querySelector(".wf-node-body") || card;
      const row = el.querySelector(".wf-seed-row");
      const input = row.querySelector('input[type="number"]');
      const btn = el.querySelector(".wf-seed-action-btn");
      const svg = btn?.querySelector("svg");
      const span = btn?.querySelector("span");
      const cardRect = card.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      const btnRect = btn.getBoundingClientRect();
      const svgRect = svg.getBoundingClientRect();
      return {
        bodyOverflow: body.scrollWidth > body.clientWidth + 1,
        rowOverflow: row.scrollWidth > row.clientWidth + 1,
        spanTruncated: span ? span.scrollWidth > span.clientWidth + 1 : false,
        rowWithinCard: rowRect.left >= cardRect.left - 1 && rowRect.right <= cardRect.right + 1,
        btnWithinRow: btnRect.right <= rowRect.right + 1,
        noInputBtnOverlap: inputRect.right <= btnRect.left + 1,
        svgWidth: svgRect.width,
      };
    });
    assert.equal(seedBounds.bodyOverflow, false, `Node body overflowed with 10-digit seed: ${JSON.stringify(seedBounds)}`);
    assert.equal(seedBounds.rowOverflow, false, `Seed row overflowed with 10-digit seed: ${JSON.stringify(seedBounds)}`);
    assert.equal(seedBounds.spanTruncated, false, `10-digit seed label truncated unexpectedly: ${JSON.stringify(seedBounds)}`);
    assert.equal(seedBounds.rowWithinCard, true, `Seed row exceeded card bounds: ${JSON.stringify(seedBounds)}`);
    assert.equal(seedBounds.btnWithinRow, true, `Lock button exceeded row bounds: ${JSON.stringify(seedBounds)}`);
    assert.equal(seedBounds.noInputBtnOverlap, true, `Seed input and Lock button overlapped: ${JSON.stringify(seedBounds)}`);
    assert.ok(seedBounds.svgWidth >= 8, `Lock icon should remain unclipped: ${JSON.stringify(seedBounds)}`);

    // Verify running nodes disable seed input, hide stale Lock Seed button, and disable Unlock button
    const runningStaleNode = frame.locator('[data-wf-node-id="h3_running_stale"]');
    await runningStaleNode.waitFor({ state: "visible" });
    assert.equal(await runningStaleNode.locator('.wf-seed-row input[type="number"]').isDisabled(), true);
    assert.equal(
      await runningStaleNode.locator(".wf-seed-action-btn").count(),
      0,
      "Stale Lock Seed button must be hidden while node is running"
    );

    const runningLockedNode = frame.locator('[data-wf-node-id="h3_running_locked"]');
    await runningLockedNode.waitFor({ state: "visible" });
    assert.equal(await runningLockedNode.locator('.wf-seed-row input[type="number"]').isDisabled(), true);
    assert.equal(await runningLockedNode.getByRole("button", { name: "清除锁定种子" }).isDisabled(), true);

    // Click Lock Seed -> input becomes 2147483647, Lock button hides, Unlock button appears
    await lockBtnZh.click();
    const seedInput = h3Node.locator('.wf-seed-row input[type="number"]');
    assert.equal(await seedInput.inputValue(), "2147483647");
    assert.equal(await lockBtnZh.count(), 0);
    const unlockBtnZh = h3Node.getByRole("button", { name: "清除锁定种子" });
    await unlockBtnZh.waitFor({ state: "visible" });

    // Typing an out-of-range integer clamps cleanly to 2147483647
    await seedInput.fill("9999999999");
    assert.equal(await seedInput.inputValue(), "2147483647");

    // Click Unlock -> input clears, Lock button returns
    await unlockBtnZh.click();
    assert.equal(await seedInput.inputValue(), "");
    await lockBtnZh.waitFor({ state: "visible" });

    // Switch to English -> Lock button updates to "Lock 2147483647" with 0 middle dots
    await page.evaluate(() => {
      window.__pushToolResult({ settings: { language: "en" } });
    });
    const lockBtnEn = h3Node.getByRole("button", { name: "Lock 2147483647" });
    await lockBtnEn.waitFor({ state: "visible" });
    const h3EnText = (await h3Node.innerText()) || "";
    assert.equal(h3EnText.includes("·"), false, `en MiniMaxH3VideoNode must not contain middle dot: ${h3EnText}`);

    // 2. Presets modal displays preset_minimax_h3_keyframe_drama cleanly & loads with 0 overlaps/overflow
    await frame.locator("#btn-wf-presets").click();
    await frame.locator("#wf-presets-modal").waitFor({ state: "visible" });
    const dramaCard = frame.locator('#wf-presets-modal [data-preset-card="preset_minimax_h3_keyframe_drama"]');
    await dramaCard.waitFor({ state: "visible" });
    const dramaCardText = (await dramaCard.innerText()) || "";
    assert.equal(dramaCardText.includes("·"), false, `preset_minimax_h3_keyframe_drama card must not contain middle dot: ${dramaCardText}`);
    await frame.locator('[data-preview-preset="preset_minimax_h3_keyframe_drama"]').click();
    await frame.locator("#wf-presets-modal").waitFor({ state: "detached" });
    await frame.locator('[data-wf-node-id="h3_2"]').waitFor({ state: "visible" });

    const inv = await inspectFrameInvariants(contentFrame);
    assert.equal(inv.overflowX, false);
    assert.deepEqual(inv.overlaps, []);
    assert.deepEqual(inv.badStepMatches, []);
    assert.deepEqual(errors, []);
    await context.close();
  });

  // 14. VoiceGenNode (palette add, single/script mode, character/line editing, SRT cue count, seed lock) & 3-track VideoConcatNode mastering
  await t.test("VoiceGenNode palette/mode/script editing and 3-track VideoConcatNode voice+subtitles mastering (zh-CN & en, 0 middle dots)", async () => {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const voiceConcatWf = {
      id: "wf_voice_3track",
      name: "Voice + 3-Track Mastering",
      description: "",
      isPreset: false,
      nodes: [
        {
          id: "voice_1",
          type: "voice_gen",
          position: { x: 40, y: 60 },
          data: {
            label: "AI 配音",
            config: {
              mode: "single",
              language: "zh",
              text: "雨停了，我们走吧。",
              voiceInstruct: "温柔清亮少女音",
              refAudioPath: "",
              refText: "",
              clipDurationSec: 5.17,
              characters: [],
              lines: [],
              speed: 1.0,
              generateSubtitles: true,
              speakerPrefixInSubtitles: true,
              fitToClipSlot: true,
              seed: null,
            },
          },
        },
        {
          id: "bgm_v",
          type: "bgm_gen",
          position: { x: 420, y: 60 },
          data: {
            config: {
              prompt: "soft anime piano",
              durationSec: 15,
              instrumental: true,
              tags: "",
              seed: null,
            },
          },
        },
        {
          id: "cat_v",
          type: "video_concat",
          position: { x: 800, y: 60 },
          data: {
            config: {
              slots: ["clip_1", "clip_2"],
              transition: "none",
              transitionDuration: 0.5,
              bgmPath: "",
              bgmVolume: 0.35,
              originalAudioVolume: 0.25,
              voiceVolume: 1.0,
              muteOriginalAudio: false,
              bgmFadeOut: 1.0,
              loudnessNormalize: true,
              bgmDucking: true,
              subtitlePath: "",
              subtitleText: "",
            },
          },
        },
      ],
      edges: [
        { id: "e_v_aud", source: "voice_1", sourceHandle: "audio", target: "cat_v", targetHandle: "voice" },
        { id: "e_v_sub", source: "voice_1", sourceHandle: "subtitles", target: "cat_v", targetHandle: "subtitles" },
        { id: "e_v_bgm", source: "bgm_v", sourceHandle: "audio", target: "cat_v", targetHandle: "bgm" },
      ],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    };

    const voiceCompletedRun = {
      id: "wfrun_voice_1",
      workflowId: voiceConcatWf.id,
      workflowName: voiceConcatWf.name,
      projectId: "proj_wf_1",
      granularity: "full",
      startNodeId: null,
      force: false,
      status: "completed",
      waitingNodeId: null,
      error: "",
      errorCode: null,
      nodeStates: {
        voice_1: {
          status: "completed",
          cached: false,
          fingerprint: "fp_voice_1",
          outputs: {
            audio: "/tmp/flow-outputs/voice_1.wav",
            subtitles:
              "1\n00:00:00,250 --> 00:00:03,100\n林夏：雨停了，我们走吧。\n\n2\n00:00:05,420 --> 00:00:08,200\n陈默：好，伞给你。\n",
            seed: 424242,
          },
        },
      },
      createdAt: "2026-12-29T00:01:00.000Z",
      updatedAt: "2026-12-29T00:01:20.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [voiceConcatWf] },
        };
      }
      if (name === "list_workflow_runs") {
        const list = args?.workflowId === voiceConcatWf.id ? [voiceCompletedRun] : [];
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: list } };
      }
      if (name === "get_media_preview") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            path: args.path,
            mimeType: "audio/wav",
            previewable: true,
            dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=",
          },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    const voiceNode = frame.locator('[data-wf-node-id="voice_1"]');
    const catNode = frame.locator('[data-wf-node-id="cat_v"]');
    await voiceNode.waitFor({ state: "visible" });
    await catNode.waitFor({ state: "visible" });
    await frame.locator("#btn-wf-toggle-minimap").click();

    // 1. Verify VoiceGenNode outputs (SRT cue count = 2, Lock 424242) & 0 middle dots in zh-CN
    assert.equal(
      await voiceNode.locator('[data-wf-voice-srt-count="2"]').count(),
      1,
      "VoiceGenNode must render SRT cue count badge for 2 cues"
    );
    const lockVoiceSeedBtn = voiceNode.getByRole("button", { name: "锁定 424242" });
    await lockVoiceSeedBtn.waitFor({ state: "visible" });
    await lockVoiceSeedBtn.click();
    assert.equal(await voiceNode.locator('.wf-seed-row input[type="number"]').inputValue(), "424242");
    await voiceNode.getByRole("button", { name: "清除锁定种子" }).click();
    assert.equal(await voiceNode.locator('.wf-seed-row input[type="number"]').inputValue(), "");

    // 1b. Single mode: switch built-in speaker ThemedSelect and verify label changes from 声线描述 to 情绪语气
    await voiceNode.getByText("声线描述").waitFor({ state: "visible" });
    const singleSpeakerTrigger = voiceNode.locator('[data-wf-voice-field="speaker"] .themed-select-trigger');
    await singleSpeakerTrigger.waitFor({ state: "visible" });
    await singleSpeakerTrigger.click();
    await frame.locator('.themed-select-menu [data-select-option="Serena"]').click();
    await voiceNode.getByText("情绪语气").waitFor({ state: "visible" });
    assert.equal(await singleSpeakerTrigger.getAttribute("data-value"), "Serena");
    assert.equal(
      await voiceNode.locator('[data-wf-voice-field="voiceInstruct"]').getAttribute("placeholder"),
      "输入情绪或语气指令…"
    );
    await singleSpeakerTrigger.click();
    await frame.locator('.themed-select-menu [data-select-option=""]').click();
    await voiceNode.getByText("声线描述").waitFor({ state: "visible" });
    assert.equal(await singleSpeakerTrigger.getAttribute("data-value"), "");

    // 2. Toggle VoiceGenNode single -> script mode and add character + script line
    await voiceNode.locator('[data-wf-voice-mode="script"]').click();
    await voiceNode.locator('[data-wf-voice-field="clipDurationSec"]').waitFor({ state: "visible" });
    assert.equal(await voiceNode.locator('[data-wf-voice-field="clipDurationSec"]').inputValue(), "5.17");
    await voiceNode.locator('[data-wf-voice-add-char="true"]').click();
    const charRow0 = voiceNode.locator('[data-wf-voice-char-row="0"]');
    await charRow0.waitFor({ state: "visible" });

    // Character speaker switch: Serena hides char.instruct; Custom Design restores it
    const charInstruct0 = charRow0.locator('input[placeholder="声线与语气描述"]');
    await charInstruct0.waitFor({ state: "visible" });
    const charSpeakerTrigger0 = charRow0.locator('[data-wf-voice-char-speaker="0"] .themed-select-trigger');
    await charSpeakerTrigger0.click();
    await frame.locator('.themed-select-menu [data-select-option="Serena"]').click();
    assert.equal(await charSpeakerTrigger0.getAttribute("data-value"), "Serena");
    assert.equal(await charInstruct0.count(), 0, "Selecting built-in speaker must hide char.instruct input");
    await charSpeakerTrigger0.click();
    await frame.locator('.themed-select-menu [data-select-option=""]').click();
    assert.equal(await charSpeakerTrigger0.getAttribute("data-value"), "");
    await charInstruct0.waitFor({ state: "visible" });

    await voiceNode.locator('[data-wf-voice-add-line="true"]').click();
    const lineRow0 = voiceNode.locator('[data-wf-voice-line-row="0"]');
    await lineRow0.waitFor({ state: "visible" });
    const lineInstruct0 = lineRow0.locator('[data-wf-voice-line-instruct="0"]');
    await lineInstruct0.waitFor({ state: "visible" });
    await lineInstruct0.fill("压低声音急切追问");
    assert.equal(await lineInstruct0.inputValue(), "压低声音急切追问");

    assert.equal(await frame.locator("#workflow-workspace select").count(), 0, "VoiceGenNode must not use native <select>");

    const voiceZhText = (await voiceNode.innerText()) || "";
    assert.equal(voiceZhText.includes("·"), false, `zh-CN VoiceGenNode must not contain middle dot: ${voiceZhText}`);

    // 3. Add a brand new voice_gen node from the Toolbar Add Node palette
    await frame.locator("#btn-wf-add-node").click();
    await frame.locator('#wf-node-palette-menu [data-add-node="voice_gen"]').waitFor({ state: "visible" });
    const paletteVoiceText = (await frame.locator('#wf-node-palette-menu [data-add-node="voice_gen"]').innerText()).trim();
    assert.equal(paletteVoiceText, "AI 配音");
    await frame.locator('#wf-node-palette-menu [data-add-node="voice_gen"]').click();
    await frame.locator('[data-wf-node-id="voice_2"]').waitFor({ state: "visible" });

    // 4. VideoConcatNode 3-track handles & mastering controls when voice + subtitles are wired
    assert.equal(await catNode.locator('[data-handleid="voice"]').count(), 1, "VideoConcatNode must render voice handle");
    assert.equal(await catNode.locator('[data-handleid="subtitles"]').count(), 1, "VideoConcatNode must render subtitles handle");
    assert.equal(await catNode.locator('[data-wf-concat-field="voiceVolume"]').count(), 1, "Wired voice must show voiceVolume slider");
    assert.equal(await catNode.locator('[data-wf-concat-field="originalAudioVolume"]').count(), 1, "Unmuted + wired voice must show originalAudioVolume slider");
    assert.equal(await catNode.locator('[data-wf-concat-wired-subtitles="true"]').count(), 1, "Wired subtitles must display wired status");
    assert.ok(((await catNode.innerText()) || "").includes("已接入上游字幕"));

    // Checking muteOriginalAudio with wired voice MUST hide originalAudioVolume but KEEP loudnessNormalize & bgmDucking!
    const muteCb = catNode.locator('[data-wf-concat-field="muteOriginalAudio"]');
    await muteCb.click();
    assert.equal(await muteCb.isChecked(), true);
    assert.equal(await catNode.locator('[data-wf-concat-field="originalAudioVolume"]').count(), 0);
    assert.equal(await catNode.locator('[data-wf-concat-field="voiceVolume"]').count(), 1);
    assert.equal(await catNode.locator('[data-wf-concat-field="loudnessNormalize"]').count(), 1, "loudnessNormalize must stay visible when voice is wired even if original audio is muted");
    assert.equal(await catNode.locator('[data-wf-concat-field="bgmDucking"]').count(), 1, "bgmDucking must stay visible when voice+bgm are wired even if original audio is muted");

    const catZhText = (await catNode.innerText()) || "";
    assert.equal(catZhText.includes("·"), false, `zh-CN 3-track VideoConcatNode must not contain middle dot: ${catZhText}`);

    // 5. Switch to English & verify labels + 0 middle dots
    await page.evaluate(() => {
      window.__pushToolResult({ settings: { language: "en" } });
    });
    await catNode.getByText("Wired subtitles").waitFor({ state: "visible" });
    await catNode.getByText("Voice Volume").waitFor({ state: "visible" });
    assert.equal(
      await voiceNode.locator('[data-wf-voice-line-instruct="0"]').getAttribute("placeholder"),
      "Line emotion or tone…"
    );
    const voiceEnText = (await voiceNode.innerText()) || "";
    const catEnText = (await catNode.innerText()) || "";
    assert.equal(voiceEnText.includes("·"), false, `en VoiceGenNode must not contain middle dot: ${voiceEnText}`);
    assert.equal(catEnText.includes("·"), false, `en 3-track VideoConcatNode must not contain middle dot: ${catEnText}`);

    const inv = await inspectFrameInvariants(contentFrame);
    assert.equal(inv.overflowX, false);
    assert.deepEqual(inv.overlaps, []);
    assert.deepEqual(inv.badStepMatches, []);
    assert.deepEqual(errors, []);
    await context.close();
  });

  // 15. VoiceGenNode preset + wired refAudio honesty, lowercase speaker normalization & EN select overflow check
  await t.test("VoiceGenNode preset+wired refAudio honesty, lowercase speaker normalization and EN Custom Design fit", async () => {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    const errors = await attachErrorListeners(page);

    const presetRefWf = {
      id: "wf_voice_preset_ref",
      name: "Voice Preset + Wired Ref",
      description: "",
      isPreset: false,
      nodes: [
        {
          id: "bgm_ref",
          type: "bgm_gen",
          position: { x: 40, y: 120 },
          data: {
            config: {
              prompt: "dry voice ref",
              durationSec: 5,
              instrumental: false,
              tags: "",
              seed: null,
            },
          },
        },
        {
          id: "voice_p",
          type: "voice_gen",
          position: { x: 440, y: 60 },
          data: {
            label: "AI 配音",
            config: {
              mode: "single",
              language: "zh",
              speaker: "serena",
              voiceSource: "preset",
              text: "测试显式声优与外接参考音频。",
              voiceInstruct: "轻柔克制",
              refAudioPath: "",
              refText: "",
              clipDurationSec: 5.17,
              characters: [
                {
                  id: "S1",
                  name: "角色一",
                  speaker: "serena",
                  voiceSource: "preset",
                  instruct: "",
                  refAudioPath: "",
                  refText: "",
                  sampleText: "",
                },
                {
                  id: "S2",
                  name: "角色二",
                  speaker: "",
                  voiceSource: "auto",
                  instruct: "冷静低沉",
                  refAudioPath: "",
                  refText: "",
                  sampleText: "",
                },
              ],
              lines: [
                {
                  clipIndex: 1,
                  offsetSec: 0.25,
                  character: "S1",
                  text: "先走这里。",
                  instruct: "小声提醒",
                },
              ],
              speed: 1.0,
              generateSubtitles: true,
              speakerPrefixInSubtitles: true,
              fitToClipSlot: true,
              seed: null,
            },
          },
        },
      ],
      edges: [
        {
          id: "e_ref_aud",
          source: "bgm_ref",
          sourceHandle: "audio",
          target: "voice_p",
          targetHandle: "refAudio",
        },
      ],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    };

    await page.goto(server.url);
    await page.exposeFunction("__handleToolCall", async (name, args) => {
      if (name === "get_state") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: defaultStatePayload({ jobs: [] }) };
      }
      if (name === "flow_list_models") return defaultModelsResponse();
      if (name === "flow_list_workflows") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, presets: PRESETS, workflows: [presetRefWf] },
        };
      }
      if (name === "list_workflow_runs") {
        return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, runs: [] } };
      }
      if (name === "upload_media") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { ok: true, path: "/tmp/uploaded_ref.wav" },
        };
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    });

    await page.evaluate(() => window.__mountStudio());
    const frame = page.frameLocator("#studio-frame");
    const frameHandle = await page.$("#studio-frame");
    const contentFrame = await frameHandle.contentFrame();

    await frame.locator("#btn-view-workflow").click();
    const voiceNode = frame.locator('[data-wf-node-id="voice_p"]');
    await voiceNode.waitFor({ state: "visible" });

    // 1. Lowercase "serena" + voiceSource="preset" + wired refAudio: speaker selector stays visible and normalized
    const speakerTrigger = voiceNode.locator('[data-wf-voice-field="speaker"] .themed-select-trigger');
    await speakerTrigger.waitFor({ state: "visible" });
    assert.equal(await speakerTrigger.getAttribute("data-value"), "Serena");
    await voiceNode.getByText("情绪语气").waitFor({ state: "visible" });
    assert.equal(await voiceNode.locator('[data-wf-voice-wired-ref="true"]').count(), 1);
    assert.equal(await voiceNode.locator('[data-wf-voice-field="refText"]').count(), 0);

    // 2. Switching back to Custom Design resets voiceSource="auto", hides speaker selector, reveals refText clone UI
    await speakerTrigger.click();
    await frame.locator('.themed-select-menu [data-select-option=""]').click();
    assert.equal(await voiceNode.locator('[data-wf-voice-field="speaker"]').count(), 0);
    await voiceNode.locator('[data-wf-voice-field="refText"]').waitFor({ state: "visible" });
    assert.equal(await voiceNode.locator('[data-wf-voice-wired-ref="true"]').count(), 1);

    // 3. Script mode: lowercase "serena" character normalizes to "Serena" and hides char.instruct; Custom Design row shows char.instruct
    await voiceNode.locator('[data-wf-voice-mode="script"]').click();
    const char0Trigger = voiceNode.locator('[data-wf-voice-char-speaker="0"] .themed-select-trigger');
    await char0Trigger.waitFor({ state: "visible" });
    assert.equal(await char0Trigger.getAttribute("data-value"), "Serena");
    assert.equal(
      await voiceNode.locator('[data-wf-voice-char-row="0"] input[placeholder="声线与语气描述"]').count(),
      0
    );
    await voiceNode.locator('[data-wf-voice-char-row="1"] input[placeholder="声线与语气描述"]').waitFor({ state: "visible" });

    // 4. Switch to English & verify "Custom Design" trigger fits inside 124px without truncation/overflow + invariants
    await page.evaluate(() => {
      window.__pushToolResult({ settings: { language: "en" } });
    });
    const char1TriggerText = voiceNode.locator('[data-wf-voice-char-speaker="1"] .themed-select-trigger-text');
    await char1TriggerText.getByText("Custom Design").waitFor({ state: "visible" });
    const fitMetrics = await char1TriggerText.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert.ok(
      fitMetrics.scrollWidth <= fitMetrics.clientWidth + 1,
      `Expected English "Custom Design" to fit without truncation, got scrollWidth=${fitMetrics.scrollWidth}, clientWidth=${fitMetrics.clientWidth}`
    );

    const voiceEnText = (await voiceNode.innerText()) || "";
    assert.equal(voiceEnText.includes("·"), false, `en VoiceGenNode must not contain middle dot: ${voiceEnText}`);
    assert.equal(await frame.locator("#workflow-workspace select").count(), 0);

    const inv = await inspectFrameInvariants(contentFrame);
    assert.equal(inv.overflowX, false);
    assert.deepEqual(inv.overlaps, []);
    assert.deepEqual(inv.badStepMatches, []);
    assert.deepEqual(errors, []);
    await context.close();
  });
});
