import http from "node:http";

const agent = new http.Agent({ keepAlive: true, maxSockets: 400 });

function oneRequest(port, client) {
  const started = performance.now();
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/work", agent,
        headers: { "x-client": client }, timeout: 3000 },
      (res) => {
        let stale = res.headers["x-cache"] === "stale";
        res.resume();
        res.on("end", () => resolve({
          client, status: res.statusCode,
          latencyMs: performance.now() - started, stale
        }));
      }
    );
    req.on("timeout", () => { req.destroy(); resolve({ client, status: 0, latencyMs: performance.now() - started, stale: false }); });
    req.on("error", () => resolve({ client, status: 0, latencyMs: performance.now() - started, stale: false }));
    req.end();
  });
}

/**
 * Open-loop load: issues requests at fixed rates regardless of responses.
 * Records completion time offset (ms from load start) per request.
 */
export class LoadGen {
  constructor(port) { this.port = port; this.records = []; this.timers = []; this.t0 = null; }
  start(profiles) {
    this.t0 = performance.now();
    for (const { rps, client } of profiles) {
      const perTick = Math.max(1, Math.round(rps / 20)); // 50 ms ticks
      const timer = setInterval(() => {
        for (let i = 0; i < perTick; i++) {
          oneRequest(this.port, client).then((r) => {
            this.records.push({ ...r, doneAtMs: performance.now() - this.t0 });
          });
        }
      }, 50);
      this.timers.push(timer);
    }
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; }
  async drain(ms = 1200) { await new Promise((r) => setTimeout(r, ms)); }
}

export async function admin(port, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  return res.json();
}
