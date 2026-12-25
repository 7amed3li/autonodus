import { randomUUID } from "node:crypto";
import { AiCommand, ControlState } from "./control-plane.js";

export function createTracerMiddleware(asyncStorage, options = {}) {
  let hasSeenValidContext = false;
  const middleware = (req, _res, next) => {
    const requestId = randomUUID();
    if (req && typeof req === "object") {
      req.autonodus = { ...(req.autonodus ?? {}), requestId };
    }
    asyncStorage.run({ requestId }, () => {
      if (!hasSeenValidContext) {
        hasSeenValidContext = true;
        options.onContextDetected?.(requestId);
      }
      next();
    });
  };
  Object.defineProperty(middleware, "hasSeenValidContext", { get: () => hasSeenValidContext });
  return middleware;
}

/**
 * Default probe health: a real success status. 404 is NOT healthy
 * (1.0.1 counted anything < 500, including 404, as recovery).
 */
export function defaultIsHealthy(req, res) {
  return res.statusCode >= 200 && res.statusCode < 400;
}

export function createHealerMiddleware(controlPlane, config = {}) {
  const throttleRps = Number.isFinite(config.throttleRps) ? Math.max(1, Math.floor(config.throttleRps)) : 10;
  const isHealthy = typeof config.isHealthy === "function" ? config.isHealthy : defaultIsHealthy;
  const sensor = config.sensor ?? null;
  // Internal probe: healer settles HALF_OPEN itself via probeCheck;
  // no user request may become the probe. probePath restricts the
  // first-request probe to a known health path.
  const internalProbe = Boolean(config.internalProbe);
  const probePath = typeof config.probePath === "string" ? config.probePath : null;
  // Shadow mode: observe only. The middleware records request outcomes
  // for the sensor and always passes the request through untouched:
  // no 429, no 503, no cacheOnly flag, no probe acquisition, whatever
  // state the control plane is in.
  const shadowMode = Boolean(config.shadowMode);
  // Per-client throttle buckets (socket address; X-Forwarded-For is
  // attacker-controlled and never trusted). Behind a proxy all
  // clients share the proxy bucket, documented in TRUST.md.
  const buckets = new Map(); // addr -> {windowStart, count}

  const sendJson = (res, statusCode, payload, headers = {}) => {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json");
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end(JSON.stringify(payload));
  };

  const isRateLimited = (req) => {
    const now = Date.now();
    const addr = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "unknown";
    let b = buckets.get(addr);
    if (!b || now - b.windowStart >= 1000) {
      if (buckets.size > 10_000) {
        for (const [k, v] of buckets) if (now - v.windowStart >= 1000) buckets.delete(k);
        if (buckets.size > 10_000) buckets.clear();
      }
      b = { windowStart: now, count: 0 };
      buckets.set(addr, b);
    }
    b.count += 1;
    return b.count > throttleRps;
  };

  const trackOutcome = (req, res) => {
    if (!sensor) return;
    const started = performance.now();
    res.once("finish", () => {
      // Request outcomes are a proxy stream, kept separate from explicit
      // dependency samples so application 500s cannot masquerade as
      // dependency failure when the app instruments its dependencies.
      try {
        const record = sensor.recordRequest ?? sensor.recordDependency;
        record.call(sensor, {
          ok: res.statusCode < 500,
          latencyMs: Math.round(performance.now() - started)
        });
      } catch { /* telemetry must never crash the host process */ }
    });
  };

  return (req, res, next) => {
    if (shadowMode) {
      trackOutcome(req, res);
      next();
      return;
    }
    const snapshot = controlPlane.getSnapshot();

    if (snapshot.state === ControlState.OPEN) {
      const retryAfter = Math.max(1, Math.ceil(snapshot.retryAfterMs / 1000));
      sendJson(res, 503,
        { error: "Service temporarily unavailable", retryAfter },
        { "Retry-After": String(retryAfter) });
      return;
    }

    if (snapshot.state === ControlState.HALF_OPEN) {
      const path = typeof req?.url === "string" ? req.url.split("?")[0] : null;
      if (internalProbe || (probePath && path !== probePath) ||
          !controlPlane.tryAcquireProbe()) {
        sendJson(res, 503, { error: "Service temporarily unavailable", retryAfter: 1 },
          { "Retry-After": "1" });
        return;
      }
      if (req && typeof req === "object") req.autonodus = { ...(req.autonodus ?? {}), probe: true };
      const token = controlPlane.probeToken;
      let settled = false;
      const settle = (success) => {
        if (settled) return;
        settled = true;
        controlPlane.recordProbeResult(Boolean(success), token);
      };
      res.once("finish", () => {
        // A throwing user isHealthy must not crash the process from
        // inside a finish handler; treat it as an unhealthy probe.
        let healthy = false;
        try { healthy = isHealthy(req, res); } catch { healthy = false; }
        settle(healthy);
      });
      res.once("close", () => { if (!res.writableEnded) settle(false); });
      try { next(); } catch (e) { settle(false); throw e; }
      return;
    }

    if (snapshot.mode === AiCommand.ACTIVATE_THROTTLE && isRateLimited(req)) {
      sendJson(res, 429, { error: "Too many requests", retryAfter: 1 }, { "Retry-After": "1" });
      return;
    }
    if (snapshot.mode === AiCommand.USE_CACHE_ONLY && req && typeof req === "object") {
      req.autonodus = { ...(req.autonodus ?? {}), cacheOnly: true };
    }
    trackOutcome(req, res);
    next();
  };
}
