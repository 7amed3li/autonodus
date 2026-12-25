#!/usr/bin/env node

import http from "node:http";
import { AiCommand } from "../src/control-plane.js";
import { createHealer } from "../src/index.js";

/**
 * Parses CLI arguments and resolves the listening port.
 * @param {string[]} argv - Process argument list excluding node and script.
 * @returns {number} TCP port.
 */
function parsePort(argv) {
  let port = 3000;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === "--port") {
      const candidate = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isFinite(candidate)) {
        port = candidate;
      }
      i += 1;
      continue;
    }

    if (token.startsWith("--port=")) {
      const candidate = Number.parseInt(token.slice("--port=".length), 10);
      if (Number.isFinite(candidate)) {
        port = candidate;
      }
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid --port value. Expected an integer between 1 and 65535.");
  }

  return port;
}

/**
 * Detects whether the user explicitly provided a port flag.
 * @param {string[]} argv - Process argument list excluding node and script.
 * @returns {boolean} True when --port is explicitly present.
 */
function hasExplicitPortFlag(argv) {
  return argv.some((token) => token === "--port" || token.startsWith("--port="));
}

/**
 * Sends a JSON response.
 * @param {http.ServerResponse} res - Outgoing response.
 * @param {number} statusCode - HTTP status code.
 * @param {Record<string, any>} payload - JSON payload.
 * @returns {void}
 */
function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

/**
 * Serializes SSE payload chunks.
 * @param {string} event - Event name.
 * @param {Record<string, any>} payload - Event payload.
 * @returns {string} Encoded SSE frame.
 */
function toSseFrame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Creates a deterministic mock command generator that cycles all commands in random order.
 * @returns {(diagnosticPayload: any, config: any, abortSignal?: AbortSignal) => Promise<string | null>} Mock consultation function.
 */
function createMockAiConsult() {
  const commands = [
    AiCommand.NORMAL_MODE,
    AiCommand.ACTIVATE_CIRCUIT_BREAKER,
    AiCommand.ACTIVATE_THROTTLE,
    AiCommand.USE_CACHE_ONLY
  ];

  let seed = 1337;
  let bag = [];

  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const refillBag = () => {
    bag = [...commands];
    for (let i = bag.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
  };

  return async (_diagnosticPayload, _config, abortSignal) => {
    if (abortSignal?.aborted) {
      return null;
    }

    if (bag.length === 0) {
      refillBag();
    }

    return bag.pop() ?? AiCommand.NORMAL_MODE;
  };
}

/**
 * Builds the inline dashboard HTML.
 * @param {number} port - Server port.
 * @param {boolean} mockMode - Whether mock AI mode is active.
 * @returns {string} HTML document.
 */
function buildHtml(port, mockMode) {
  const mockBanner = mockMode
    ? `<div class="banner">Running in MOCK AI mode - set AUTONODUS_GEMINI_KEY for real healing</div>`
    : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>autonodus chaos demo</title>
    <style>
      :root {
        --bg: #f6f7f9;
        --card: #ffffff;
        --ink: #121420;
        --muted: #5b6072;
        --accent: #1769ff;
        --ok: #14854f;
        --warn: #de8a00;
        --danger: #bf1029;
        --ink-soft: #2a2f42;
        --line: #e6e8ef;
      }

      * { box-sizing: border-box; }

      body {
        margin: 0;
        font-family: "Segoe UI", "Helvetica Neue", sans-serif;
        color: var(--ink);
        background:
          radial-gradient(circle at 12% 10%, #d8e8ff 0, transparent 33%),
          radial-gradient(circle at 90% 20%, #ffe9cd 0, transparent 25%),
          linear-gradient(180deg, #f7f9fc 0%, #eef2f9 100%);
      }

      .shell {
        max-width: 1120px;
        margin: 0 auto;
        padding: 24px;
      }

      .hero {
        padding: 18px 20px;
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 16px;
        box-shadow: 0 10px 25px rgba(16, 26, 56, 0.06);
      }

      h1 {
        margin: 0;
        font-size: clamp(1.7rem, 3vw, 2.4rem);
        letter-spacing: 0.2px;
      }

      .sub {
        margin-top: 8px;
        color: var(--muted);
      }

      .banner {
        margin-top: 14px;
        padding: 10px 12px;
        border-radius: 10px;
        color: #6e4d00;
        background: #ffefbf;
        border: 1px solid #ffd66f;
        font-weight: 600;
      }

      .grid {
        margin-top: 18px;
        display: grid;
        gap: 16px;
        grid-template-columns: 1.2fr 1fr;
      }

      .panel {
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 16px;
        padding: 16px;
        box-shadow: 0 8px 22px rgba(16, 26, 56, 0.06);
      }

      .buttons {
        display: grid;
        gap: 12px;
      }

      button {
        border: none;
        border-radius: 12px;
        padding: 18px;
        font-size: 1.03rem;
        font-weight: 700;
        color: #ffffff;
        cursor: pointer;
        transition: transform 120ms ease, box-shadow 120ms ease;
      }

      button:hover {
        transform: translateY(-1px);
      }

      button:active {
        transform: translateY(0);
      }

      .red { background: linear-gradient(135deg, #db183a, #a91128); box-shadow: 0 8px 18px rgba(191, 16, 41, 0.22); }
      .amber { background: linear-gradient(135deg, #ffba2f, #e18400); box-shadow: 0 8px 18px rgba(222, 138, 0, 0.22); }
      .blue { background: linear-gradient(135deg, #2d81ff, #1559d6); box-shadow: 0 8px 18px rgba(23, 105, 255, 0.22); }

      .controls {
        margin-top: 14px;
        display: grid;
        gap: 8px;
      }

      .controls label {
        color: var(--ink-soft);
        font-size: 0.9rem;
        font-weight: 600;
      }

      .controls input {
        border: 1px solid #ccd3e0;
        border-radius: 10px;
        padding: 10px 12px;
        font-size: 0.95rem;
      }

      .state-card {
        margin-top: 14px;
        border: 1px dashed #cdd6e8;
        border-radius: 12px;
        padding: 12px;
        color: var(--ink-soft);
        background: #f8fbff;
        font-family: Consolas, "SFMono-Regular", monospace;
        white-space: pre-wrap;
      }

      .log-title {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      #status {
        font-size: 0.82rem;
        color: var(--muted);
      }

      #log {
        margin-top: 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-height: 460px;
        overflow: auto;
        padding-right: 4px;
      }

      .entry {
        border: 1px solid #dfe4ef;
        border-radius: 10px;
        padding: 9px 10px;
        background: #fdfefe;
      }

      .row {
        display: flex;
        gap: 8px;
        align-items: center;
        flex-wrap: wrap;
      }

      .badge {
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 0.75rem;
        color: #ffffff;
        font-weight: 700;
      }

      .b-crash { background: #bf1029; }
      .b-ai { background: #e18400; }
      .b-closed { background: #14854f; }
      .b-half { background: #1769ff; }
      .b-open { background: #10131d; }
      .b-info { background: #5d6378; }

      .meta {
        font-size: 0.78rem;
        color: #68708a;
      }

      .mono {
        margin-top: 4px;
        font-size: 0.82rem;
        font-family: Consolas, "SFMono-Regular", monospace;
        color: #1e2333;
        overflow-wrap: anywhere;
      }

      @media (max-width: 920px) {
        .grid {
          grid-template-columns: 1fr;
        }

        #log {
          max-height: 320px;
        }
      }
    </style>
  </head>
  <body>
    <main class="shell">
      <section class="hero">
        <h1>autonodus chaos lab</h1>
        <p class="sub">Live self-healing demo on <strong>localhost:${port}</strong>. Trigger failures and watch adaptive behavior in real time.</p>
        ${mockBanner}
      </section>

      <section class="grid">
        <article class="panel">
          <div class="buttons">
            <button class="red" id="btn-memory">🔴 Trigger Memory Bomb</button>
            <button class="amber" id="btn-async">🟡 Trigger Async Crash</button>
            <button class="blue" id="btn-state">🔵 Check System State</button>
          </div>

          <div class="controls">
            <label for="crash-message">Optional crash message for async crash (try: while(true))</label>
            <input id="crash-message" type="text" placeholder="while(true) in production" />
          </div>

          <pre id="state" class="state-card">Awaiting state...</pre>
        </article>

        <aside class="panel">
          <div class="log-title">
            <strong>Live Event Stream</strong>
            <span id="status">connecting...</span>
          </div>
          <div id="log"></div>
        </aside>
      </section>
    </main>

    <script>
      const statusEl = document.getElementById("status");
      const logEl = document.getElementById("log");
      const stateEl = document.getElementById("state");
      const messageInput = document.getElementById("crash-message");

      const badgeConfig = {
        CRASH_CAPTURED: ["🔴 CRASH CAPTURED", "b-crash"],
        AI_CONSULTED: ["🟠 AI CONSULTED", "b-ai"],
        STATE_CLOSED: ["🟢 STATE -> CLOSED", "b-closed"],
        STATE_HALF_OPEN: ["🔵 STATE -> HALF_OPEN", "b-half"],
        STATE_OPEN: ["⚫ STATE -> OPEN", "b-open"],
        INFO: ["ℹ️ INFO", "b-info"]
      };

      function addLog(type, text, detail) {
        const [label, css] = badgeConfig[type] || badgeConfig.INFO;
        const card = document.createElement("div");
        card.className = "entry";

        const row = document.createElement("div");
        row.className = "row";

        const badge = document.createElement("span");
        badge.className = "badge " + css;
        badge.textContent = label;

        const meta = document.createElement("span");
        meta.className = "meta";
        meta.textContent = new Date().toLocaleTimeString();

        row.appendChild(badge);
        row.appendChild(meta);

        const line = document.createElement("div");
        line.className = "mono";
        line.textContent = text;

        card.appendChild(row);
        card.appendChild(line);

        if (detail) {
          const d = document.createElement("div");
          d.className = "mono";
          d.textContent = detail;
          card.appendChild(d);
        }

        logEl.prepend(card);
      }

      async function checkState() {
        const response = await fetch("/state");
        const payload = await response.json();
        stateEl.textContent = JSON.stringify(payload, null, 2);
        addLog("INFO", "state check -> " + payload.state, "mode=" + payload.mode + " probeLocked=" + payload.isProbeLocked);
      }

      async function triggerMemoryBomb() {
        const response = await fetch("/trigger/memory-bomb", { method: "POST" });
        const payload = await response.json();
        addLog("INFO", payload.message);
      }

      async function triggerAsyncCrash() {
        const message = encodeURIComponent(messageInput.value.trim());
        const query = message ? "?message=" + message : "";
        const response = await fetch("/trigger/async-crash" + query, { method: "POST" });
        const payload = await response.json();
        addLog("INFO", payload.message);
      }

      document.getElementById("btn-memory").addEventListener("click", () => {
        triggerMemoryBomb().catch((error) => addLog("INFO", "memory bomb request failed", String(error)));
      });

      document.getElementById("btn-async").addEventListener("click", () => {
        triggerAsyncCrash().catch((error) => addLog("INFO", "async crash request failed", String(error)));
      });

      document.getElementById("btn-state").addEventListener("click", () => {
        checkState().catch((error) => addLog("INFO", "state check failed", String(error)));
      });

      const stream = new EventSource("/events");
      stream.addEventListener("open", () => {
        statusEl.textContent = "connected";
      });

      stream.addEventListener("error", () => {
        statusEl.textContent = "reconnecting...";
      });

      stream.addEventListener("telemetry", (event) => {
        const payload = JSON.parse(event.data);

        if (payload.type === "crash") {
          addLog("CRASH_CAPTURED", payload.errorType + ": " + payload.errorMessage, "requestId=" + payload.requestId);
          return;
        }

        if (payload.type === "ai") {
          addLog("AI_CONSULTED", "command=" + (payload.command ?? "null"), "source=" + payload.source);
          return;
        }

        if (payload.type === "state") {
          if (payload.to === "CLOSED") {
            addLog("STATE_CLOSED", payload.from + " -> " + payload.to);
          } else if (payload.to === "HALF_OPEN") {
            addLog("STATE_HALF_OPEN", payload.from + " -> " + payload.to);
          } else if (payload.to === "OPEN") {
            addLog("STATE_OPEN", payload.from + " -> " + payload.to);
          } else {
            addLog("INFO", payload.from + " -> " + payload.to);
          }
          return;
        }

        addLog("INFO", JSON.stringify(payload));
      });

      checkState().catch((error) => addLog("INFO", "initial state check failed", String(error)));
    </script>
  </body>
</html>`;
}

const argv = process.argv.slice(2);
const requestedPort = parsePort(argv);
const explicitPort = hasExplicitPortFlag(argv);
let activePort = requestedPort;
const mockMode = !process.env.AUTONODUS_GEMINI_KEY;
const clients = new Set();
const mockAiConsult = createMockAiConsult();

if (mockMode) {
  console.warn("\x1b[33mRunning in MOCK AI mode - set AUTONODUS_GEMINI_KEY for real healing\x1b[0m");
}

/**
 * Broadcasts a telemetry event to all active SSE clients.
 * @param {Record<string, any>} payload - Event payload.
 * @returns {void}
 */
function broadcast(payload) {
  const frame = toSseFrame("telemetry", {
    timestamp: new Date().toISOString(),
    ...payload
  });

  for (const client of clients) {
    client.write(frame);
  }
}

const { tracerMiddleware, healerMiddleware, controlPlane } = createHealer({
  geminiApiKey: mockMode ? "MOCK_AI_MODE" : process.env.AUTONODUS_GEMINI_KEY,
  aiConsult: mockMode ? mockAiConsult : null,
  debug: true,
  onCrashCaptured: (diagnosticPayload) => {
    broadcast({
      type: "crash",
      ...diagnosticPayload
    });
  },
  onAiConsulted: ({ command, source }) => {
    broadcast({
      type: "ai",
      command,
      source
    });
  },
  onStateChange: (to, from) => {
    broadcast({
      type: "state",
      from,
      to
    });
  }
});

/**
 * Runs tracer + healer middleware chain without Express.
 * @param {http.IncomingMessage & { autonodus?: Record<string, any> }} req - Incoming request.
 * @param {http.ServerResponse} res - Outgoing response.
 * @param {() => void} onComplete - Continuation once middleware allows request.
 * @returns {void}
 */
function runMiddlewareChain(req, res, onComplete) {
  const stack = [tracerMiddleware, healerMiddleware];
  let cursor = 0;

  const next = (error) => {
    if (error) {
      sendJson(res, 500, {
        error: "Middleware pipeline error",
        message: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    const middleware = stack[cursor];
    cursor += 1;

    if (!middleware) {
      onComplete();
      return;
    }

    try {
      middleware(req, res, next);
    } catch (caughtError) {
      next(caughtError);
    }
  };

  next();
}

/**
 * Triggers a memory pressure event and unhandled rejection.
 * @returns {void}
 */
function triggerMemoryBomb() {
  setTimeout(() => {
    const blocks = [];
    for (let i = 0; i < 42; i += 1) {
      blocks.push(Buffer.alloc(2 * 1024 * 1024, 7));
    }

    globalThis.__autonodusMemoryBomb = blocks;
    Promise.reject(new Error("Memory bomb induced unhandled rejection"));
  }, 15);
}

/**
 * Triggers an uncaught asynchronous exception.
 * @param {string} message - Crash message.
 * @returns {void}
 */
function triggerAsyncCrash(message) {
  setTimeout(() => {
    throw new Error(message);
  }, 20);
}

const server = http.createServer((req, res) => {
  const baseUrl = `http://${req.headers.host ?? `localhost:${activePort}`}`;
  const url = new URL(req.url ?? "/", baseUrl);

  if (url.pathname === "/") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(buildHtml(activePort, mockMode));
    return;
  }

  if (url.pathname === "/events") {
    if (clients.size >= 20) { // SSE client cap: demo is not a broadcast service
      res.statusCode = 503;
      res.end("Too many event clients");
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.write(": connected\n\n");

    clients.add(res);

    res.write(
      toSseFrame("telemetry", {
        type: "state",
        from: controlPlane.getSnapshot().state,
        to: controlPlane.getSnapshot().state,
        timestamp: new Date().toISOString()
      })
    );

    req.on("close", () => {
      clients.delete(res);
    });

    return;
  }

  if (url.pathname === "/state" && req.method === "GET") {
    sendJson(res, 200, controlPlane.getSnapshot());
    return;
  }

  if (url.pathname === "/trigger/memory-bomb" && req.method === "POST") {
    runMiddlewareChain(req, res, () => {
      triggerMemoryBomb();
      sendJson(res, 202, {
        ok: true,
        message: "Memory bomb scheduled. Watch crash and AI events in the live log."
      });
    });
    return;
  }

  if (url.pathname === "/trigger/async-crash" && req.method === "POST") {
    runMiddlewareChain(req, res, () => {
      const message = url.searchParams.get("message") || "Async crash from setTimeout";
      triggerAsyncCrash(message);
      sendJson(res, 202, {
        ok: true,
        message: `Async crash scheduled with message: ${message}`
      });
    });
    return;
  }

  sendJson(res, 404, { error: "Not Found" });
});

const keepAlive = setInterval(() => {
  const heartbeat = ": ping\n\n";
  for (const client of clients) {
    client.write(heartbeat);
  }
}, 15000);

if (typeof keepAlive.unref === "function") {
  keepAlive.unref();
}

const maxAutoPortAttempts = 20;
let autoPortAttempts = 0;

/**
 * Starts the HTTP server on a specific port.
 * @param {number} portToUse - TCP port to bind.
 * @returns {void}
 */
function startServer(portToUse) {
  activePort = portToUse;
  // Localhost only: the demo exposes unauthenticated crash/memory
  // triggers; binding all interfaces would ship a ready-made DoS.
  server.listen(portToUse, "127.0.0.1", () => {
    console.warn(`[autonodus-demo] Listening on http://localhost:${activePort}`);
  });
}

server.on("error", (error) => {
  const isPortBusy = error && typeof error === "object" && "code" in error && error.code === "EADDRINUSE";

  if (isPortBusy && !explicitPort && autoPortAttempts < maxAutoPortAttempts) {
    autoPortAttempts += 1;
    const fallbackPort = requestedPort + autoPortAttempts;
    console.warn(
      `[autonodus-demo] Port ${activePort} is busy. Retrying on http://localhost:${fallbackPort}`
    );
    startServer(fallbackPort);
    return;
  }

  if (isPortBusy && explicitPort) {
    console.warn(
      `[autonodus-demo] Port ${activePort} is already in use. Re-run with a different --port value.`
    );
  } else {
    console.warn(
      `[autonodus-demo] Server failed to start. ${error instanceof Error ? error.message : String(error)}`
    );
  }

  process.exit(1);
});

startServer(requestedPort);
