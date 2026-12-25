/**
 * Shadow-trial host: runs the real clinic-whatsapp-assistant Next.js
 * production build (unmodified, from CLINIC_DIR) behind a Node http
 * server with autonodus inserted in front, in one of three arms:
 * shadow (observe only), active (actions applied), none (no autonodus).
 *
 * cwd must be a sandbox containing data/store.json (fictional seed);
 * the service resolves its JSON store from cwd, so the clinic tree is
 * never written. DATABASE_URL/Meta/SMTP env must be unset by the runner:
 * no database, no WhatsApp sending, no email, no external calls.
 * Binds 127.0.0.1 ephemeral port, prints "READY <port>".
 *
 * Admin (bypasses autonodus): POST /__shadow/fault, GET /__shadow/state,
 * POST /__shadow/shutdown. Raw evidence appended under OUT_PREFIX:
 * <prefix>-decisions.jsonl, <prefix>-metrics.jsonl.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHealer } from "../../src/index.js";

const arm = process.env.SHADOW_ARM ?? "shadow";
const clinicDir = process.env.CLINIC_DIR;
const outPrefix = process.env.OUT_PREFIX;
if (!clinicDir || !outPrefix) throw new Error("CLINIC_DIR and OUT_PREFIX required");
if (!["shadow", "active", "none"].includes(arm)) throw new Error(`bad arm ${arm}`);

const append = (suffix, obj) =>
  fs.appendFileSync(`${outPrefix}-${suffix}.jsonl`, JSON.stringify(obj) + "\n");

const requireFromClinic = createRequire(path.join(clinicDir, "package.json"));
const next = requireFromClinic("next");
const app = next({ dev: false, dir: clinicDir });
await app.prepare();
const nextHandler = app.getRequestHandler();

const counters = { total: 0, reachedHandler: 0, cacheOnlySeen: 0,
  blocked429: 0, blocked503: 0, handler429: 0, handler503: 0 };

// v2 (SHADOW2_PROTOCOL.md): explicit dependency instrumentation in
// the host only, around the store-touching routes; clinic tree
// unmodified. dependencySlowMs is declared operator tuning.
const explicit = process.env.SHADOW_EXPLICIT === "1";
const depSlowMs = Number(process.env.SHADOW_DEP_SLOW_MS ?? 400);
const healer = arm === "none" ? null : createHealer({
  strategy: "rules",
  shadowMode: arm === "shadow",
  dependencySlowMs: depSlowMs,
  monitorIntervalMs: 500,
  monitorCooldownMs: 5000,
  memoryBudgetMB: 384,
  throttleRps: 30,
  modeTtlMs: 20_000,
  recoveryTimeout: 10_000,
  immediateLocalProtection: true,
  handleProcessErrors: true,
  exitOnCrashLoop: true,
  warnOnDefaultMemoryBudget: false,
  onDecision: (entry) => append("decisions", { t: Date.now(), ...entry })
});

// ---- fault injection (host-side, real faults in this process) ----
const faults = { eventloop: null, memory: null, retained: [], storeBackup: null };
const storeFile = path.join(process.cwd(), "data", "store.json");

function setEventLoop(on, blockMs = 300, periodMs = 1000) {
  if (faults.eventloop) { clearInterval(faults.eventloop); faults.eventloop = null; }
  if (on) {
    faults.eventloop = setInterval(() => {
      const end = performance.now() + blockMs;
      while (performance.now() < end) { /* busy block */ }
    }, periodMs);
    faults.eventloop.unref?.();
  }
}

function setMemory(on, mbPerSec = 8, capMB = 280) {
  if (faults.memory) { clearInterval(faults.memory); faults.memory = null; }
  if (!on) {
    faults.retained = [];
    globalThis.gc?.();
    return;
  }
  // Retain JS number arrays: heapUsed (not external buffers) must rise.
  const chunkDoubles = Math.floor((mbPerSec / 2) * 1024 * 1024 / 8);
  faults.memory = setInterval(() => {
    const retainedMB = faults.retained.length * (mbPerSec / 2);
    if (retainedMB >= capMB) return;
    faults.retained.push(new Array(chunkDoubles).fill(1.2345));
  }, 500);
  faults.memory.unref?.();
}

function bigStore(leads) {
  const rows = [];
  for (let i = 0; i < leads; i++) {
    rows.push({
      id: `lead_seed_${i}`, clinicId: "demo-clinic",
      phone: `9050000${String(100000 + i)}`, name: `Seed Patient ${i}`,
      language: "ar", source: "whatsapp", treatment: "consultation",
      country: "TR", travel: "in_istanbul", contactMethod: "whatsapp",
      consent: true, optedOut: false, stage: "new",
      owner: "arabic-coordinator", priority: "medium",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      lastPatientMessageAt: "2026-12-01T00:00:00.000Z",
      summary: "fictional seed lead for shadow trial store size"
    });
  }
  return { leads: rows, tasks: [], audit: [], processedMessageIds: [] };
}

function setStoreSlow(on, leads = 10000) {
  if (faults.storeSlowTimer) {
    clearInterval(faults.storeSlowTimer);
    faults.storeSlowTimer = null;
  }
  if (on) {
    if (!faults.storeBackup) {
      faults.storeBackup = fs.readFileSync(storeFile, "utf8");
    }
    // The service rewrites its whole store from an in-memory snapshot
    // per write, unlocked: one in-flight small-store write overwrites
    // the injected big store and the fault self-heals in seconds
    // (measured in the first fault runs, protocol amendment 2).
    // Re-write the precomputed big store every second to sustain it.
    const big = JSON.stringify(bigStore(leads));
    fs.writeFileSync(storeFile, big);
    faults.storeSlowTimer = setInterval(() => {
      try { fs.writeFileSync(storeFile, big); } catch { /* keep fault on */ }
    }, 1000);
    faults.storeSlowTimer.unref?.();
  } else if (faults.storeBackup) {
    fs.writeFileSync(storeFile, faults.storeBackup);
    faults.storeBackup = null;
  }
}

function setStoreFail(on) {
  if (on) {
    if (!faults.storeBackup) {
      faults.storeBackup = fs.readFileSync(storeFile, "utf8");
    }
    fs.rmSync(storeFile, { force: true });
    fs.mkdirSync(storeFile); // readFile/writeFile on a directory throw
  } else {
    fs.rmSync(storeFile, { recursive: true, force: true });
    fs.writeFileSync(storeFile,
      faults.storeBackup ?? JSON.stringify(
        { leads: [], tasks: [], audit: [], processedMessageIds: [] }));
    faults.storeBackup = null;
  }
}

function applyFault(body) {
  switch (body.fault) {
    case "eventloop": setEventLoop(Boolean(body.on), body.blockMs, body.periodMs); break;
    case "memory": setMemory(Boolean(body.on), body.mbPerSec, body.capMB); break;
    case "store-slow": setStoreSlow(Boolean(body.on), body.leads); break;
    case "store-fail": setStoreFail(Boolean(body.on)); break;
    case "clear-all":
      setEventLoop(false); setMemory(false); setStoreSlow(false);
      if (faults.storeBackup) { setStoreFail(false); }
      break;
    default: throw new Error(`unknown fault ${body.fault}`);
  }
  append("faults", { t: Date.now(), ...body });
}

// ---- metrics sampler ----
const cpuStart = process.cpuUsage();
const metricsTimer = setInterval(() => {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage(cpuStart);
  // peek: polling must not reset the monitor's ELU/delay windows.
  const snap = healer ? healer.sensor.snapshot({ trigger: "metrics", peek: true }) : null;
  append("metrics", {
    t: Date.now(), arm,
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    rssMB: +(mem.rss / 1048576).toFixed(1),
    heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
    heapTotalMB: +(mem.heapTotal / 1048576).toFixed(1),
    control: healer ? healer.controlPlane.getSnapshot() : null,
    sensor: snap ? {
      memoryPressure: snap.memoryPressure,
      eventLoopUtilization: snap.eventLoopUtilization,
      eventLoopDelayP95Ms: snap.eventLoopDelayP95Ms,
      dependencySource: snap.dependencySource,
      dependencySamples: snap.dependencySamples,
      dependencyErrorRate: snap.dependencyErrorRate,
      dependencyRecentSamples: snap.dependencyRecentSamples,
      dependencyRecentErrorRate: snap.dependencyRecentErrorRate,
      dependencyRecentSlowRate: snap.dependencyRecentSlowRate,
      dependencyRecentDegradedRate: snap.dependencyRecentDegradedRate,
      dependencyRecentP95Ms: snap.dependencyRecentP95Ms,
      eventLoopBlockCount: snap.eventLoopBlockCount,
      eventLoopBlockMaxDriftMs: snap.eventLoopBlockMaxDriftMs,
      eventLoopDelayP99Ms: snap.eventLoopDelayP99Ms,
      eventLoopDelayMaxMs: snap.eventLoopDelayMaxMs
    } : null,
    counters: { ...counters }
  });
}, 1000);
metricsTimer.unref?.();

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/__shadow/")) {
    if (req.url === "/__shadow/state") {
      return sendJson(res, 200, {
        arm, pid: process.pid,
        control: healer ? healer.controlPlane.getSnapshot() : null,
        shadowMode: healer ? healer.shadowMode : null,
        counters, heapUsedMB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
        decisions: healer ? healer.decisionLog.all().length : 0
      });
    }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        if (req.url === "/__shadow/fault") {
          applyFault(parsed);
          return sendJson(res, 200, { ok: true });
        }
        if (req.url === "/__shadow/shutdown") {
          sendJson(res, 200, { ok: true });
          setTimeout(() => process.exit(0), 50);
          return;
        }
        return sendJson(res, 404, { error: "unknown admin route" });
      } catch (e) {
        return sendJson(res, 500, { error: String(e?.message ?? e) });
      }
    });
    return;
  }

  counters.total++;
  let reached = false;
  res.on("finish", () => {
    if (!reached && res.statusCode === 429) counters.blocked429++;
    if (!reached && res.statusCode === 503) counters.blocked503++;
    if (reached && res.statusCode === 429) counters.handler429++;
    if (reached && res.statusCode === 503) counters.handler503++;
  });
  const handler = (r, s) => {
    reached = true;
    counters.reachedHandler++;
    if (r.autonodus?.cacheOnly) counters.cacheOnlySeen++;
    const runNext = () => nextHandler(r, s).catch((e) => {
      if (!s.headersSent) sendJson(s, 500, { error: "host handler failure" });
      console.error("[shadow-host] next handler error", e);
      throw e;
    });
    // Explicit dependency sample for store-touching routes (webhook
    // + leads import the clinic JSON store; page/health/rag do not):
    // ok = status < 500, latency to response finish. This is
    // host-side instrumentation of store-touching handling, not an
    // in-process store client, and nothing is exposed externally.
    const storeRoute = explicit && healer &&
      (r.url.startsWith("/api/webhook/whatsapp") || r.url.startsWith("/api/leads"));
    if (storeRoute) {
      const wrapped = healer.wrapDependency(() => new Promise((resolve, reject) => {
        s.once("finish", () => {
          if (s.statusCode >= 500) reject(new Error("store-route-5xx"));
          else resolve();
        });
        runNext().catch(reject);
      }));
      wrapped().catch(() => { /* response already sent; sample recorded */ });
    } else {
      runNext().catch(() => { /* already logged */ });
    }
  };
  if (!healer) { handler(req, res); return; }
  healer.tracerMiddleware(req, res, () =>
    healer.healerMiddleware(req, res, () => handler(req, res)));
});

server.listen(0, "127.0.0.1", () => {
  console.log(`READY ${server.address().port}`);
});
process.on("SIGTERM", () => process.exit(0));
