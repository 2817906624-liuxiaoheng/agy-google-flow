import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  ColabWebSocketBridge,
  DEFAULT_COLAB_GPU_PRIORITY,
  GET_ASYNC_CELL_TASK_TOOL_NAME,
  OPEN_COLAB_TOOL_NAME,
  RELEASE_COLAB_RUNTIME_TOOL_NAME,
  RUN_CELL_ASYNC_TOOL_NAME,
  buildColabFallbackCandidates,
  createColabMcpServer,
  resolveColabNotebookUrl,
} from "../server/colab-mcp-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const COLAB_SERVER_PATH = path.join(PLUGIN_ROOT, "server", "colab-mcp-server.mjs");

test("resolveColabNotebookUrl defaults to L4 worker notebook, strips fragments, and blocks non-Colab URLs", () => {
  const def = resolveColabNotebookUrl("");
  assert.ok(def.startsWith("https://colab.research.google.com/"));
  assert.ok(def.includes("google_flow_worker.ipynb"));

  const drive = resolveColabNotebookUrl("https://colab.research.google.com/drive/1abcXYZ#scrollTo=foo");
  assert.equal(drive, "https://colab.research.google.com/drive/1abcXYZ");

  const alt = resolveColabNotebookUrl("https://colab.google.com/drive/1abcXYZ");
  assert.equal(alt, "https://colab.google.com/drive/1abcXYZ");

  for (const bad of [
    "http://colab.research.google.com/drive/1abc",
    "https://evil.example.com/notebook.ipynb",
    "javascript:alert(1)",
    "file:///etc/passwd",
  ]) {
    assert.throws(() => resolveColabNotebookUrl(bad), /notebook_url must be/);
  }
});

test("ColabWebSocketBridge enforces Origin whitelist, Bearer/query token auth, mcp subprotocol, and single-client lock", async (t) => {
  const bridge = new ColabWebSocketBridge({ host: "127.0.0.1" });
  const port = await bridge.start();
  t.after(async () => {
    await bridge.close();
  });

  // 1. Rejects non-Colab Origin (403)
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?access_token=${bridge.token}`, ["mcp"], {
      headers: { Origin: "https://evil.example.com" },
    });
    ws.once("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 403);
      resolve();
    });
    ws.once("open", () => reject(new Error("Should not accept untrusted origin")));
    ws.once("error", () => {});
  });

  // 2. Rejects bad token (401)
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?access_token=wrong_token`, ["mcp"], {
      headers: { Origin: "https://colab.research.google.com" },
    });
    ws.once("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 401);
      resolve();
    });
    ws.once("open", () => reject(new Error("Should not accept bad token")));
    ws.once("error", () => {});
  });

  // 3. Accepts valid Colab Origin + token + mcp subprotocol, proxies MCP JSON-RPC, and rejects 2nd client (1013)
  const mockColabWs = new WebSocket(
    `ws://127.0.0.1:${port}/?access_token=${encodeURIComponent(bridge.token)}`,
    ["mcp"],
    { headers: { Origin: "https://colab.research.google.com" } }
  );
  t.after(() => {
    try {
      mockColabWs.close();
    } catch {
      // ignore
    }
  });

  mockColabWs.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    if (msg.method === "initialize") {
      mockColabWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-colab-frontend", version: "1.0.0" },
          },
        })
      );
    } else if (msg.method === "tools/list") {
      mockColabWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "run_cell",
                description: "Run a cell in Colab",
                inputSchema: { type: "object", properties: { index: { type: "number" } } },
              },
            ],
          },
        })
      );
    } else if (msg.method === "tools/call" && msg.params?.name === "run_cell") {
      mockColabWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: `ran cell ${msg.params?.arguments?.index ?? 0}` }],
          },
        })
      );
    }
  });

  const connected = await bridge.waitForConnection(5000);
  assert.equal(connected, true);
  assert.equal(bridge.isConnected(), true);

  const remoteTools = await bridge.proxyClient.listTools();
  assert.equal(remoteTools.tools.length, 1);
  assert.equal(remoteTools.tools[0].name, "run_cell");

  const callRes = await bridge.proxyClient.callTool({ name: "run_cell", arguments: { index: 4 } });
  assert.equal(callRes.content[0].text, "ran cell 4");

  // 4. Second client gets rejected with 1013 Server is busy
  await new Promise((resolve) => {
    const ws2 = new WebSocket(
      `ws://127.0.0.1:${port}/`,
      ["mcp"],
      {
        headers: {
          Origin: "https://colab.google.com",
          Authorization: `Bearer ${bridge.token}`,
        },
      }
    );
    ws2.once("close", (code) => {
      assert.equal(code, 1013);
      resolve();
    });
    ws2.once("error", () => {});
  });
});

test("Pure Node.js colab-mcp-server.mjs boots over stdio in <2s and exposes open_colab_browser_connection(notebook_url)", async (t) => {
  const startedAt = Date.now();
  const client = new Client({ name: "colab-stdio-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [COLAB_SERVER_PATH],
    cwd: PLUGIN_ROOT,
    stderr: "pipe",
  });

  t.after(async () => {
    await client.close().catch(() => {});
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 2000, `Expected fast startup (<2000ms), got ${elapsedMs}ms`);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, OPEN_COLAB_TOOL_NAME);
  assert.ok("notebook_url" in (tools[0].inputSchema?.properties || {}));

  // Reject invalid notebook_url via MCP tool call without opening browser
  const badRes = await client.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { notebook_url: "https://evil.example.com/bad.ipynb" },
  });
  assert.equal(badRes.isError, true);
});

test("run_code_cell_async supports fast inline completion, --wait CLI wakeups, watchOutputPattern for Cell 4, 401 auth, and disconnect fail-fast", async (t) => {
  const { server, bridge } = createColabMcpServer({
    host: "127.0.0.1",
    openBrowser: () => {},
  });
  const port = await bridge.start();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "async-cell-test", version: "1.0.0" });

  t.after(async () => {
    await mcpClient.close().catch(() => {});
    await server.close().catch(() => {});
    await bridge.close().catch(() => {});
  });

  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);

  const mockColabWs = new WebSocket(
    `ws://127.0.0.1:${port}/?access_token=${encodeURIComponent(bridge.token)}`,
    ["mcp"],
    { headers: { Origin: "https://colab.research.google.com" } }
  );
  t.after(() => {
    try {
      mockColabWs.close();
    } catch {
      // ignore
    }
  });

  let cell4OutputText = "Starting uvicorn...";
  mockColabWs.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    if (msg.method === "initialize") {
      mockColabWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-colab-frontend", version: "1.0.0" },
          },
        })
      );
    } else if (msg.method === "tools/list") {
      mockColabWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "run_code_cell", inputSchema: { type: "object", properties: { cellId: { type: "string" } } } },
              { name: "get_cells", inputSchema: { type: "object", properties: { includeOutputs: { type: "boolean" } } } },
            ],
          },
        })
      );
    } else if (msg.method === "tools/call" && msg.params?.name === "run_code_cell") {
      const cellId = msg.params?.arguments?.cellId;
      if (cellId === "cell-fast") {
        setTimeout(() => {
          mockColabWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: "fast ok" }] },
            })
          );
        }, 30);
      } else if (cellId === "cell-slow") {
        setTimeout(() => {
          mockColabWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: "slow done" }] },
            })
          );
        }, 260);
      } else if (cellId === "cell-4-launch-tunnel") {
        // Non-terminating server cell: never replies to run_code_cell, emits URL/Token via get_cells
        setTimeout(() => {
          cell4OutputText = "Worker URL : https://demo-abc.trycloudflare.com\nBearer Token : tok_secret_123";
        }, 220);
      }
      // cell-hang intentionally never replies
    } else if (msg.method === "tools/call" && msg.params?.name === "get_cells") {
      mockColabWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify([
                  {
                    id: "cell-4-launch-tunnel",
                    outputs: [{ text: cell4OutputText }],
                  },
                ]),
              },
            ],
          },
        })
      );
    }
  });

  assert.equal(await bridge.waitForConnection(5000), true);

  // Connected tools include run_code_cell_async and get_async_cell_task
  const { tools } = await mcpClient.listTools();
  const toolNames = tools.map((item) => item.name);
  assert.ok(toolNames.includes(RUN_CELL_ASYNC_TOOL_NAME));
  assert.ok(toolNames.includes(GET_ASYNC_CELL_TASK_TOOL_NAME));

  // 1. Fast cell completes inline within initialWaitMs
  const fastRes = await mcpClient.callTool({
    name: RUN_CELL_ASYNC_TOOL_NAME,
    arguments: { cellId: "cell-fast", initialWaitMs: 500 },
  });
  const fastData = JSON.parse(fastRes.content[0].text);
  assert.equal(fastData.status, "completed");
  assert.equal(fastData.output, "fast ok");
  assert.equal(fastData.waitCommand, undefined);

  // 2. Slow cell returns running + waitUrl, rejects bad token (401), and wakes --wait CLI immediately on finish
  const slowRes = await mcpClient.callTool({
    name: RUN_CELL_ASYNC_TOOL_NAME,
    arguments: { cellId: "cell-slow", initialWaitMs: 40 },
  });
  const slowData = JSON.parse(slowRes.content[0].text);
  assert.equal(slowData.status, "running");
  assert.ok(slowData.waitUrl && slowData.waitCommand);

  const badStatus = await new Promise((resolve, reject) => {
    const badUrl = slowData.waitUrl.replace(/token=[^&]+/, "token=wrong_token");
    http.get(badUrl, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(badStatus, 401);

  const slowCliOut = await new Promise((resolve, reject) => {
    execFile(process.execPath, [COLAB_SERVER_PATH, "--wait", slowData.waitUrl], (err, stdout, stderr) => {
      if (err) reject(new Error(`--wait failed: ${err.message} stderr=${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
  assert.equal(slowCliOut.status, "completed");
  assert.equal(slowCliOut.output, "slow done");

  const queried = await mcpClient.callTool({
    name: GET_ASYNC_CELL_TASK_TOOL_NAME,
    arguments: { taskId: slowData.taskId },
  });
  assert.equal(JSON.parse(queried.content[0].text).status, "completed");

  // 3. Non-terminating Cell 4 triggers early matched wakeup via watchOutputPattern
  const c4Res = await mcpClient.callTool({
    name: RUN_CELL_ASYNC_TOOL_NAME,
    arguments: {
      cellId: "cell-4-launch-tunnel",
      watchOutputPattern: "trycloudflare\\.com[\\s\\S]*Bearer Token",
      initialWaitMs: 40,
      pollIntervalMs: 200,
    },
  });
  const c4Data = JSON.parse(c4Res.content[0].text);
  assert.equal(c4Data.status, "running");

  const c4CliOut = await new Promise((resolve, reject) => {
    execFile(process.execPath, [COLAB_SERVER_PATH, "--wait", c4Data.waitUrl], (err, stdout, stderr) => {
      if (err) reject(new Error(`--wait cell4 failed: ${err.message} stderr=${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
  assert.equal(c4CliOut.status, "matched");
  assert.ok(c4CliOut.output.includes("https://demo-abc.trycloudflare.com"));

  // 4. Closing Colab WebSocket immediately fails & wakes pending --wait CLI
  const hangRes = await mcpClient.callTool({
    name: RUN_CELL_ASYNC_TOOL_NAME,
    arguments: { cellId: "cell-hang", initialWaitMs: 20 },
  });
  const hangData = JSON.parse(hangRes.content[0].text);
  assert.equal(hangData.status, "running");

  const hangWaitPromise = new Promise((resolve) => {
    execFile(process.execPath, [COLAB_SERVER_PATH, "--wait", hangData.waitUrl], (err, stdout) => {
      resolve({ exitCode: err?.code ?? 0, data: JSON.parse(stdout) });
    });
  });
  setTimeout(() => mockColabWs.close(), 100);
  const hangOutcome = await hangWaitPromise;
  assert.equal(hangOutcome.exitCode, 1);
  assert.equal(hangOutcome.data.status, "failed");
  assert.match(hangOutcome.data.error, /connection closed/i);
});

test("GPU tier notebook resolution, ordered allowedGpus priority, and force_reconnect token rotation", async (t) => {
  assert.deepEqual([...DEFAULT_COLAB_GPU_PRIORITY], ["G4", "A100", "L4", "T4"]);
  assert.ok(resolveColabNotebookUrl("", "G4").endsWith("/google_flow_worker_g4.ipynb"));
  assert.ok(resolveColabNotebookUrl("", "A100").endsWith("/google_flow_worker_a100.ipynb"));
  assert.ok(resolveColabNotebookUrl("", "L4").endsWith("/google_flow_worker.ipynb"));
  assert.ok(resolveColabNotebookUrl("", "T4").endsWith("/google_flow_worker_t4.ipynb"));
  assert.throws(() => resolveColabNotebookUrl("", "H999"), /Unsupported gpu_type/);

  // User list order directly controls GPU priority
  const customOrder = buildColabFallbackCandidates(["A100", "G4", "L4", "T4"]);
  assert.deepEqual(
    customOrder.map((c) => c.gpuType),
    ["A100", "G4", "L4", "T4"]
  );
  assert.ok(customOrder[0].notebookUrl.endsWith("/google_flow_worker_a100.ipynb"));

  const g4First = buildColabFallbackCandidates(["G4", "A100", "L4"]);
  assert.deepEqual(
    g4First.map((c) => c.gpuType),
    ["G4", "A100", "L4"]
  );
  assert.ok(g4First[0].notebookUrl.endsWith("/google_flow_worker_g4.ipynb"));

  const l4ThenT4 = buildColabFallbackCandidates(["L4", "T4"]);
  assert.deepEqual(
    l4ThenT4.map((c) => c.gpuType),
    ["L4", "T4"]
  );

  const t4ThenL4 = buildColabFallbackCandidates(["T4", "L4"]);
  assert.deepEqual(
    t4ThenL4.map((c) => c.gpuType),
    ["T4", "L4"]
  );

  const unrestricted = buildColabFallbackCandidates([]);
  assert.deepEqual(
    unrestricted.map((c) => c.gpuType),
    ["G4", "A100", "L4", "T4"]
  );

  // P1-5 regression: full GPU names match via word-boundary regex, and non-Colab allowlists NEVER silently fall back to L4
  const fullNames = buildColabFallbackCandidates([
    "NVIDIA RTX PRO 6000 Blackwell Server Edition",
    "NVIDIA A100-SXM4-40GB",
    "NVIDIA L4",
    "Tesla T4",
  ]);
  assert.deepEqual(
    fullNames.map((c) => c.gpuType),
    ["G4", "A100", "L4", "T4"]
  );
  const h100Only = buildColabFallbackCandidates(["H100", "RTX 4090"]);
  assert.deepEqual(h100Only, [], "Explicit non-Colab allowlist must not silently fall back to disallowed L4");

  const customDrive = buildColabFallbackCandidates(
    ["T4", "L4", "G4", "A100"],
    "https://colab.research.google.com/drive/1customId"
  );
  assert.equal(customDrive.length, 1);
  assert.equal(customDrive[0].gpuType, "CUSTOM");

  // force_reconnect rotates proxy token and opens next GPU notebook
  const openedUrls = [];
  const sockets = [];
  const { server, bridge } = createColabMcpServer({
    host: "127.0.0.1",
    connectionTimeoutMs: 5000,
    releaseTimeoutMs: 250,
    postUnassignDelayMs: 0,
    openBrowser: (url) => {
      openedUrls.push(url);
      const hash = new URL(url).hash.replace(/^#/, "");
      const params = new URLSearchParams(hash);
      const token = params.get("mcpProxyToken");
      const port = params.get("mcpProxyPort");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?access_token=${encodeURIComponent(token)}`, ["mcp"], {
        headers: { Origin: "https://colab.research.google.com" },
      });
      sockets.push(ws);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.method === "initialize") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-colab", version: "1.0.0" },
              },
            })
          );
        } else if (msg.method === "tools/list") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: [] },
            })
          );
        }
      });
    },
  });
  await bridge.start();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcpClient = new Client({ name: "test-gpu-switch", version: "1.0.0" }, { capabilities: {} });
  await mcpClient.connect(clientTransport);
  t.after(async () => {
    for (const s of sockets) {
      try { s.close(); } catch {}
    }
    await mcpClient.close().catch(() => {});
    await bridge.close().catch(() => {});
  });

  const first = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "G4" },
  });
  assert.equal(first.structuredContent.result, true);
  assert.equal(first.structuredContent.gpuType, "G4");
  assert.ok(openedUrls[0].includes("google_flow_worker_g4.ipynb"));
  const firstToken = new URLSearchParams(new URL(openedUrls[0]).hash.slice(1)).get("mcpProxyToken");

  const second = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "A100", force_reconnect: true },
  });
  assert.equal(second.structuredContent.result, true);
  assert.equal(second.structuredContent.gpuType, "A100");
  assert.ok(openedUrls[1].includes("google_flow_worker_a100.ipynb"));
  const secondToken = new URLSearchParams(new URL(openedUrls[1]).hash.slice(1)).get("mcpProxyToken");
  assert.notEqual(firstToken, secondToken, "force_reconnect must rotate proxy token");

  // P1-4 regression: half-open / disconnected state with force_reconnect=true MUST still rotate token & close stale WS
  for (const s of sockets) {
    try { s.close(); } catch {}
  }
  await new Promise((r) => setTimeout(r, 40));
  const tokenBeforeHalfOpen = bridge.token;
  // Open raw WS without completing MCP initialize handshake (bridge.isConnected() stays false while activeWs is open)
  const halfOpenWs = new WebSocket(
    `ws://127.0.0.1:${bridge.port}/?access_token=${encodeURIComponent(tokenBeforeHalfOpen)}`,
    ["mcp"],
    { headers: { Origin: "https://colab.research.google.com" } }
  );
  await new Promise((resolve) => halfOpenWs.once("open", resolve));
  sockets.push(halfOpenWs);
  assert.equal(bridge.isConnected(), false);

  const third = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "L4", force_reconnect: true },
  });
  assert.equal(third.structuredContent.result, true);
  assert.equal(third.structuredContent.gpuType, "L4");
  const thirdToken = new URLSearchParams(new URL(openedUrls[2]).hash.slice(1)).get("mcpProxyToken");
  assert.notEqual(tokenBeforeHalfOpen, thirdToken, "force_reconnect must rotate token even when previous WS was half-open");
});

function validateMockToolCall(tools, toolName, toolArgs) {
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) return `Unknown tool: ${toolName}`;
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const argsObj = toolArgs && typeof toolArgs === "object" ? toolArgs : {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(argsObj)) {
      if (!(key in props)) {
        return `Additional property not allowed for ${toolName}: ${key}`;
      }
    }
  }
  if (Array.isArray(schema.required)) {
    for (const reqKey of schema.required) {
      if (!(reqKey in argsObj) || argsObj[reqKey] === undefined) {
        return `Missing required property for ${toolName}: ${reqKey}`;
      }
    }
  }
  return null;
}

function createMockColabRemoteTools({ includeAddCell = true, includeDeleteCell = true } = {}) {
  const tools = [
    {
      name: "get_cells",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cellIndexStart: { type: "integer" },
          cellIndexEnd: { type: "integer" },
          includeOutputs: { type: "boolean" },
        },
      },
    },
    {
      name: "run_code_cell",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cellId: { type: "string" },
        },
        required: ["cellId"],
      },
    },
  ];
  if (includeAddCell) {
    tools.push({
      name: "add_code_cell",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cellIndex: { type: "integer" },
          code: { type: "string" },
          language: { type: "string", enum: ["python", "r", "julia"] },
        },
        required: ["cellIndex", "language", "code"],
      },
    });
  }
  if (includeDeleteCell) {
    tools.push({
      name: "delete_cell",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cellId: { type: "string" },
        },
        required: ["cellId"],
      },
    });
  }
  return tools;
}

test("release_colab_runtime tool visibility, temp cell unassign+cleanup, empty add_code_cell diffing, and kernel disconnect handling", async (t) => {
  const { server, bridge } = createColabMcpServer({
    host: "127.0.0.1",
    releaseTimeoutMs: 2000,
    postUnassignDelayMs: 0,
    openBrowser: () => {},
  });
  const port = await bridge.start();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "release-runtime-test", version: "1.0.0" });
  const sockets = [];

  t.after(async () => {
    for (const s of sockets) {
      try { s.close(); } catch {}
    }
    await mcpClient.close().catch(() => {});
    await server.close().catch(() => {});
    await bridge.close().catch(() => {});
  });

  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);

  // 1. Disconnected: release_colab_runtime is NOT listed; direct call reports not_connected
  const disconnectedTools = (await mcpClient.listTools()).tools.map((tool) => tool.name);
  assert.equal(disconnectedTools.includes(RELEASE_COLAB_RUNTIME_TOOL_NAME), false);

  const notConnectedRes = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(notConnectedRes.isError, true);
  assert.deepEqual(notConnectedRes.structuredContent, {
    ok: false,
    released: false,
    reason: "not_connected",
  });

  // Helper to connect a mock Colab frontend with customizable behavior
  async function attachMockColab({
    returnEmptyAddResult = false,
    disconnectOnRun = false,
    failInitialGetCells = false,
    omitSourceInGetCells = false,
    customTools = null,
    runCellResponse = null,
    onEvent = () => {},
  } = {}) {
    const tools = customTools || createMockColabRemoteTools();
    const cells = [
      { id: "cell-0-intro", code: "# User intro cell" },
      { id: "cell-1-params", code: "PROFILE = 'Custom'" },
    ];
    let addedCounter = 0;
    let getCellsCalls = 0;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?access_token=${encodeURIComponent(bridge.token)}`,
      ["mcp"],
      { headers: { Origin: "https://colab.research.google.com" } }
    );
    sockets.push(ws);

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.method === "initialize") {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-colab-frontend", version: "1.0.0" },
            },
          })
        );
      } else if (msg.method === "tools/list") {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools },
          })
        );
      } else if (msg.method === "tools/call") {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        onEvent({ toolName, toolArgs });

        const schemaErr = validateMockToolCall(tools, toolName, toolArgs);
        if (schemaErr) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { isError: true, content: [{ type: "text", text: schemaErr }] },
            })
          );
          return;
        }

        if (toolName === "get_cells") {
          getCellsCalls += 1;
          if (failInitialGetCells && getCellsCalls === 1) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { isError: true, content: [{ type: "text", text: "Temporary get_cells failure" }] },
              })
            );
            return;
          }
          const payloadCells = omitSourceInGetCells
            ? cells.map(({ id }) => ({ id }))
            : cells;
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: JSON.stringify(payloadCells) }],
              },
            })
          );
        } else if (toolName === "add_code_cell") {
          addedCounter += 1;
          const newId = `temp-unassign-${addedCounter}`;
          const rawIdx = toolArgs.cellIndex ?? toolArgs.cell_index ?? cells.length;
          const idx = Math.min(cells.length, Math.max(0, Number(rawIdx)));
          cells.splice(idx, 0, { id: newId, code: toolArgs.code });
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: returnEmptyAddResult ? "{}" : JSON.stringify({ newCellId: newId }),
                  },
                ],
              },
            })
          );
        } else if (toolName === "run_code_cell") {
          if (disconnectOnRun) {
            // Simulate Colab runtime.unassign() killing the kernel & dropping WebSocket mid-call
            ws.terminate();
            return;
          }
          if (runCellResponse) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: runCellResponse,
              })
            );
            return;
          }
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: "[ColabMCP] Releasing current Colab runtime via unassign()...\n[ColabMCP] Runtime unassign() completed.",
                  },
                ],
              },
            })
          );
        } else if (toolName === "delete_cell") {
          const idx =
            toolArgs.cellId !== undefined
              ? cells.findIndex((c) => c.id === toolArgs.cellId)
              : Number(toolArgs.cell_index ?? toolArgs.cellIndex ?? -1);
          if (idx >= 0 && idx < cells.length) cells.splice(idx, 1);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: "{}" }] },
            })
          );
        }
      }
    });

    assert.equal(await bridge.waitForConnection(5000), true);
    return { ws, cells };
  }

  // 2. Connected: release_colab_runtime is listed, inserts temp unassign() cell, executes it, and deletes it
  const events1 = [];
  const conn1 = await attachMockColab({ onEvent: (e) => events1.push(e) });

  const connectedTools = (await mcpClient.listTools()).tools.map((tool) => tool.name);
  assert.ok(connectedTools.includes(RELEASE_COLAB_RUNTIME_TOOL_NAME));

  const res1 = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(res1.isError, false);
  assert.equal(res1.structuredContent.ok, true);
  assert.equal(res1.structuredContent.released, true);
  assert.equal(res1.structuredContent.reason, "unassigned");
  assert.equal(res1.structuredContent.tempCellId, "temp-unassign-1");
  assert.equal(res1.structuredContent.tempCellDeleted, true);
  assert.equal(conn1.cells.length, 2, "Temporary cell should be deleted after unassign()");

  const addCall1 = events1.find((e) => e.toolName === "add_code_cell");
  assert.ok(addCall1);
  assert.equal(addCall1.toolArgs.cellIndex, 2);
  assert.equal(addCall1.toolArgs.language, "python");
  assert.match(addCall1.toolArgs.code, /google\.colab.*runtime.*unassign\(\)/s);
  assert.deepEqual(
    events1.map((e) => e.toolName),
    ["get_cells", "add_code_cell", "run_code_cell", "delete_cell"]
  );

  // 3. add_code_cell returns empty {} -> diffs get_cells before/after to find newly created cell ID
  await bridge.disconnectActiveClient("reset for diff test");
  const events2 = [];
  const conn2 = await attachMockColab({
    returnEmptyAddResult: true,
    onEvent: (e) => events2.push(e),
  });

  const res2 = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(res2.isError, false);
  assert.equal(res2.structuredContent.ok, true);
  assert.equal(res2.structuredContent.released, true);
  assert.equal(res2.structuredContent.tempCellId, "temp-unassign-1");
  assert.equal(res2.structuredContent.tempCellDeleted, true);
  assert.equal(conn2.cells.length, 2);
  assert.deepEqual(
    events2.map((e) => e.toolName),
    ["get_cells", "add_code_cell", "get_cells", "run_code_cell", "delete_cell"]
  );

  // 4. Kernel/WebSocket disconnect during run_code_cell is treated as released: true without throwing
  await bridge.disconnectActiveClient("reset for disconnect test");
  await attachMockColab({ disconnectOnRun: true });

  const res3 = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(res3.isError, false);
  assert.equal(res3.structuredContent.ok, true);
  assert.equal(res3.structuredContent.released, true);
  assert.equal(res3.structuredContent.reason, "kernel_disconnected");

  // 5a. P0 regression: initial get_cells fails + add_code_cell returns {} + after get_cells HAS code marker
  // -> matches ONLY the newly inserted temp cell by unique marker, runs it, and deletes ONLY it
  await bridge.disconnectActiveClient("reset for marker match test");
  const events5a = [];
  const conn5a = await attachMockColab({
    returnEmptyAddResult: true,
    failInitialGetCells: true,
    omitSourceInGetCells: false,
    onEvent: (e) => events5a.push(e),
  });
  const res5a = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(res5a.isError, false);
  assert.equal(res5a.structuredContent.released, true);
  assert.equal(res5a.structuredContent.tempCellId, "temp-unassign-1");
  assert.equal(res5a.structuredContent.tempCellDeleted, true);
  assert.deepEqual(
    conn5a.cells.map((c) => c.id),
    ["cell-0-intro", "cell-1-params"],
    "Existing user cells must remain completely untouched"
  );
  const run5a = events5a.find((e) => e.toolName === "run_code_cell");
  assert.equal(run5a?.toolArgs?.cellId, "temp-unassign-1");

  // 5b. P0 regression: initial get_cells fails + add_code_cell returns {} + after get_cells has NO marker match
  // -> MUST abort with missing_cell_id and NEVER run or delete any existing user cell!
  await bridge.disconnectActiveClient("reset for missing_cell_id safety test");
  const events5b = [];
  const conn5b = await attachMockColab({
    returnEmptyAddResult: true,
    failInitialGetCells: true,
    omitSourceInGetCells: true,
    onEvent: (e) => events5b.push(e),
  });
  const res5b = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(res5b.isError, true);
  assert.equal(res5b.structuredContent.released, false);
  assert.equal(res5b.structuredContent.reason, "missing_cell_id");
  assert.equal(events5b.some((e) => e.toolName === "run_code_cell"), false, "Must NEVER run an unverified cell");
  assert.equal(events5b.some((e) => e.toolName === "delete_cell"), false, "Must NEVER delete an unverified cell");
  assert.ok(conn5b.cells.some((c) => c.id === "cell-0-intro"));
  assert.ok(conn5b.cells.some((c) => c.id === "cell-1-params"));

  // 6. P1 false-positive disconnect error guards: busy / connect-failed / unassign skipped/error must return released: false
  await bridge.disconnectActiveClient("reset for busy error test");
  const connBusy = await attachMockColab({
    runCellResponse: {
      isError: true,
      content: [{ type: "text", text: "Cannot execute cell: kernel is busy" }],
    },
  });
  const resBusy = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(resBusy.isError, true);
  assert.equal(resBusy.structuredContent.released, false);
  assert.equal(resBusy.structuredContent.reason, "run_error");
  assert.equal(resBusy.structuredContent.tempCellDeleted, true);
  assert.equal(connBusy.cells.length, 2);

  await bridge.disconnectActiveClient("reset for failed-to-connect error test");
  await attachMockColab({
    runCellResponse: {
      isError: true,
      content: [{ type: "text", text: "Failed to establish connection to runtime" }],
    },
  });
  const resConnFail = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(resConnFail.isError, true);
  assert.equal(resConnFail.structuredContent.released, false);
  assert.equal(resConnFail.structuredContent.reason, "run_error");

  await bridge.disconnectActiveClient("reset for unassign skipped/error test");
  await attachMockColab({
    runCellResponse: {
      isError: false,
      content: [{ type: "text", text: "[ColabMCP] Runtime unassign() skipped/error: no colab" }],
    },
  });
  const tSkipStart = Date.now();
  const resSkipped = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 120 },
  });
  const skipElapsedMs = Date.now() - tSkipStart;
  assert.equal(resSkipped.isError, true);
  assert.equal(resSkipped.structuredContent.released, false);
  assert.equal(resSkipped.structuredContent.reason, "unassign_exception");
  assert.ok(skipElapsedMs < 100, `postUnassignDelayMs must NOT wait when released is false (took ${skipElapsedMs}ms)`);

  // 7. postUnassignDelayMs > 0 waits when released: true
  await bridge.disconnectActiveClient("reset for postUnassignDelayMs test");
  await attachMockColab();
  const tDelayStart = Date.now();
  const resDelay = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 70 },
  });
  const delayElapsedMs = Date.now() - tDelayStart;
  assert.equal(resDelay.structuredContent.released, true);
  assert.ok(delayElapsedMs >= 55, `Expected postUnassignDelayMs wait >= 55ms, got ${delayElapsedMs}ms`);

  // 8. P2 snake_case cell_index schema support
  await bridge.disconnectActiveClient("reset for snake_case cell_index test");
  const snakeEvents = [];
  const snakeTools = [
    {
      name: "get_cells",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      name: "add_code_cell",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { cell_index: { type: "integer" }, code: { type: "string" } },
        required: ["cell_index", "code"],
      },
    },
    {
      name: "run_code_cell",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { cell_index: { type: "integer" } },
        required: ["cell_index"],
      },
    },
    {
      name: "delete_cell",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { cell_index: { type: "integer" } },
        required: ["cell_index"],
      },
    },
  ];
  const connSnake = await attachMockColab({
    returnEmptyAddResult: true,
    customTools: snakeTools,
    onEvent: (e) => snakeEvents.push(e),
  });
  const resSnake = await mcpClient.callTool({
    name: RELEASE_COLAB_RUNTIME_TOOL_NAME,
    arguments: { postUnassignDelayMs: 0 },
  });
  assert.equal(resSnake.isError, false);
  assert.equal(resSnake.structuredContent.released, true);
  assert.equal(connSnake.cells.length, 2);
  assert.equal(snakeEvents.find((e) => e.toolName === "add_code_cell")?.toolArgs?.cell_index, 2);
  assert.equal(snakeEvents.find((e) => e.toolName === "run_code_cell")?.toolArgs?.cell_index, 2);
  assert.equal(snakeEvents.find((e) => e.toolName === "delete_cell")?.toolArgs?.cell_index, 2);
});

test("open_colab_browser_connection(force_reconnect: true) releases current runtime before switching, cancels in-flight async tasks first, honors release_current_runtime: false, and tolerates timeouts/unsupported tools", async (t) => {
  const timeline = [];
  const sockets = [];
  let sessionCounter = 0;
  let nextSessionMode = "normal"; // "normal" | "timeout_run" | "no_add_cell"

  const { server, bridge } = createColabMcpServer({
    host: "127.0.0.1",
    connectionTimeoutMs: 5000,
    releaseTimeoutMs: 500,
    postUnassignDelayMs: 0,
    openBrowser: (url) => {
      sessionCounter += 1;
      const sid = sessionCounter;
      const mode = nextSessionMode;
      const tools = createMockColabRemoteTools({
        includeAddCell: mode !== "no_add_cell",
      });
      timeline.push(`open_browser:${sid}`);

      const hash = new URL(url).hash.replace(/^#/, "");
      const params = new URLSearchParams(hash);
      const token = params.get("mcpProxyToken");
      const port = params.get("mcpProxyPort");

      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/?access_token=${encodeURIComponent(token)}`,
        ["mcp"],
        { headers: { Origin: "https://colab.research.google.com" } }
      );
      sockets.push(ws);

      ws.once("close", () => {
        timeline.push(`ws_closed:${sid}`);
      });

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.method === "initialize") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: msg.params?.protocolVersion || "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: `mock-colab-${sid}`, version: "1.0.0" },
              },
            })
          );
        } else if (msg.method === "tools/list") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools },
            })
          );
        } else if (msg.method === "tools/call") {
          const toolName = msg.params?.name;
          const toolArgs = msg.params?.arguments || {};
          const schemaErr = validateMockToolCall(tools, toolName, toolArgs);
          if (schemaErr) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { isError: true, content: [{ type: "text", text: schemaErr }] },
              })
            );
            return;
          }
          if (toolName === "get_cells") {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify([{ id: "cell-1-params" }]) }] },
              })
            );
          } else if (toolName === "add_code_cell") {
            timeline.push(`add_unassign_cell:${sid}`);
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify({ newCellId: `unassign-${sid}` }) }] },
              })
            );
          } else if (toolName === "run_code_cell") {
            if (toolArgs.cellId === "cell-long-running") {
              // Simulates an in-flight async cell that never finishes before GPU switch
              return;
            }
            timeline.push(`run_unassign_cell:${sid}`);
            if (mode === "timeout_run") {
              // Intentionally hang until releaseTimeoutMs expires
              return;
            }
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: "[ColabMCP] Runtime unassign() completed." }],
                },
              })
            );
          } else if (toolName === "delete_cell") {
            timeline.push(`delete_unassign_cell:${sid}`);
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: "{}" }] },
              })
            );
          }
        }
      });
    },
  });

  await bridge.start();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcpClient = new Client({ name: "force-reconnect-release-test", version: "1.0.0" });
  await mcpClient.connect(clientTransport);

  t.after(async () => {
    for (const s of sockets) {
      try { s.close(); } catch {}
    }
    await mcpClient.close().catch(() => {});
    await server.close().catch(() => {});
    await bridge.close().catch(() => {});
  });

  // Connect session 1 (e.g. A100 downgraded to T4)
  const s1 = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "A100" },
  });
  assert.equal(s1.structuredContent.result, true);
  assert.equal(s1.structuredContent.gpuType, "A100");

  // Start an in-flight async cell task on session 1 with a --wait listener to verify force_reconnect fails it cleanly first
  const asyncRes = await mcpClient.callTool({
    name: RUN_CELL_ASYNC_TOOL_NAME,
    arguments: {
      cellId: "cell-long-running",
      watchOutputPattern: "NEVER_MATCHES",
      initialWaitMs: 20,
      pollIntervalMs: 200,
    },
  });
  const asyncData = JSON.parse(asyncRes.content[0].text);
  assert.equal(asyncData.status, "running");

  const asyncWaitPromise = new Promise((resolve, reject) => {
    http
      .get(asyncData.waitUrl, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          timeline.push("async_wait_resolved");
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        });
      })
      .on("error", reject);
  });

  // 5. Switch to G4 with force_reconnect: true -> MUST fail async task, unassign() session 1 BEFORE disconnecting & opening session 2
  const s2 = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "G4", force_reconnect: true },
  });
  assert.equal(s2.structuredContent.result, true);
  assert.equal(s2.structuredContent.gpuType, "G4");
  assert.equal(s2.structuredContent.previousRuntimeReleased, true);
  assert.equal(s2.structuredContent.previousRuntimeReleaseReason, "unassigned");

  const asyncOutcome = await asyncWaitPromise;
  assert.equal(asyncOutcome.status, "failed");
  assert.equal(asyncOutcome.error, "Switching Colab GPU notebook");

  const queriedTask = await mcpClient.callTool({
    name: GET_ASYNC_CELL_TASK_TOOL_NAME,
    arguments: { taskId: asyncData.taskId },
  });
  assert.equal(queriedTask.structuredContent.status, "failed");
  assert.equal(queriedTask.structuredContent.error, "Switching Colab GPU notebook");

  const idxAdd1 = timeline.indexOf("add_unassign_cell:1");
  const idxRun1 = timeline.indexOf("run_unassign_cell:1");
  const idxDel1 = timeline.indexOf("delete_unassign_cell:1");
  const idxOpen2 = timeline.indexOf("open_browser:2");
  assert.ok(idxAdd1 >= 0 && idxRun1 > idxAdd1 && idxDel1 > idxRun1, `Unexpected release sequence: ${timeline.join(", ")}`);
  assert.ok(idxDel1 < idxOpen2, `unassign() must finish before opening next notebook: ${timeline.join(", ")}`);

  // 6. Switch to L4 with release_current_runtime: false -> skips unassign() on session 2
  nextSessionMode = "timeout_run"; // session 3 will hang on run_code_cell when later switched away from
  const s3 = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "L4", force_reconnect: true, release_current_runtime: false },
  });
  assert.equal(s3.structuredContent.result, true);
  assert.equal(s3.structuredContent.gpuType, "L4");
  assert.equal(s3.structuredContent.previousRuntimeReleased, false);
  assert.equal(s3.structuredContent.previousRuntimeReleaseReason, undefined);
  assert.equal(timeline.includes("add_unassign_cell:2"), false, "release_current_runtime: false must skip unassign()");
  assert.equal(timeline.includes("run_unassign_cell:2"), false);

  // 7a. Switch away from session 3 where run_code_cell times out -> still disconnects & opens session 4
  nextSessionMode = "no_add_cell"; // session 4 lacks add_code_cell
  const s4 = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "T4", force_reconnect: true },
  });
  assert.equal(s4.structuredContent.result, true);
  assert.equal(s4.structuredContent.gpuType, "T4");
  assert.equal(s4.structuredContent.previousRuntimeReleased, false);
  assert.equal(s4.structuredContent.previousRuntimeReleaseReason, "timeout");
  assert.ok(timeline.includes("run_unassign_cell:3"));
  assert.ok(timeline.includes("open_browser:4"));

  // 7b. Switch away from session 4 where remote tools lack add_code_cell -> still disconnects & opens session 5
  nextSessionMode = "normal";
  const s5 = await mcpClient.callTool({
    name: OPEN_COLAB_TOOL_NAME,
    arguments: { gpu_type: "G4", force_reconnect: true },
  });
  assert.equal(s5.structuredContent.result, true);
  assert.equal(s5.structuredContent.gpuType, "G4");
  assert.equal(s5.structuredContent.previousRuntimeReleased, false);
  assert.equal(s5.structuredContent.previousRuntimeReleaseReason, "unsupported_remote_tools");
  assert.ok(timeline.includes("open_browser:5"));
});
