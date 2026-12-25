/**
 * Bounded in-memory decision log: the Knowledge store of MAPE-K and the
 * raw material for reproducibility (inputs, source, latency, outcome).
 * Entries are deep-frozen and all() returns copies: the log is
 * research evidence and must not be tamperable through its own API.
 * usage is allowlisted to numeric token counts so a provider or
 * custom consult cannot smuggle secrets or megabytes into the log.
 */
const USAGE_FIELDS = ["promptTokenCount", "candidatesTokenCount",
  "totalTokenCount", "cachedContentTokenCount", "thoughtsTokenCount",
  "inputTokens", "outputTokens", "totalTokens"];

export function sanitizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const out = {};
  for (const k of USAGE_FIELDS) {
    const v = usage[k];
    if (Number.isFinite(v) && v >= 0) out[k] = Math.min(1e9, Math.floor(v));
  }
  return Object.keys(out).length ? out : null;
}

const clone = (v) => {
  try { return structuredClone(v); }
  catch { return JSON.parse(JSON.stringify(v ?? null)); }
};

/**
 * Bounded copy for caller-influenced fields (knowledge/shadow/input):
 * a custom strategy returning megabytes must not blow up the log or
 * the clone. Depth/keys/array/string caps; truncation is marked.
 */
export function boundedClone(v, depth = 0) {
  if (v == null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.length > 200 ? v.slice(0, 200) + "…" : v;
  if (depth >= 4) return "[truncated]";
  if (Array.isArray(v)) {
    const out = v.slice(0, 32).map((x) => boundedClone(x, depth + 1));
    if (v.length > 32) out.push("[truncated]");
    return out;
  }
  if (typeof v === "object") {
    const out = {};
    let count = 0;
    for (const [k, x] of Object.entries(v)) {
      if (count++ >= 32) { out.truncated = true; break; }
      out[k.slice(0, 64)] = boundedClone(x, depth + 1);
    }
    return out;
  }
  return String(v).slice(0, 200);
}
const deepFreeze = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
};

export class DecisionLog {
  constructor({ capacity = 500, onEntry = null, coalesceWindowMs = 1000 } = {}) {
    // NaN capacity would make the bound check always false (unbounded).
    this.capacity = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity)) : 500;
    this.onEntry = typeof onEntry === "function" ? onEntry : null;
    this.entries = [];
    this.seq = 0;
    // Repetitive skipped entries (fabricated-crash flood, rate-limit
    // spam) coalesce: identical trigger/source/reason within the
    // window is counted, not stored, so an attacker cannot evict
    // real evidence or amplify onEntry I/O. Applied/shadow entries
    // are never coalesced.
    this.coalesceWindowMs = Number.isFinite(coalesceWindowMs)
      ? Math.max(0, coalesceWindowMs) : 1000;
    this.lastSkipped = new Map(); // key -> {at, suppressed}
    this.suppressedSkipped = 0;
  }

  record(entry) {
    const raw = entry ?? {};
    if (raw.outcome === "skipped" && this.coalesceWindowMs > 0) {
      const key = `${raw.trigger}|${raw.source}|${raw.reason}`;
      const now = Date.now();
      const last = this.lastSkipped.get(key);
      if (last && now - last.at < this.coalesceWindowMs) {
        last.suppressed++;
        this.suppressedSkipped++;
        return null;
      }
      const suppressed = last?.suppressed ?? 0;
      this.lastSkipped.set(key, { at: now, suppressed: 0 });
      if (this.lastSkipped.size > 64) {
        for (const [k, v] of this.lastSkipped) {
          if (now - v.at >= this.coalesceWindowMs) this.lastSkipped.delete(k);
        }
      }
      if (suppressed > 0) entry = { ...raw, suppressedSkipped: suppressed };
    }
    // Bound caller-influenced fields BEFORE cloning the rest, so a
    // megabyte knowledge/shadow object is never fully cloned.
    const pre = { ...(entry ?? {}) };
    for (const field of ["knowledge", "shadow", "input", "stateBefore"]) {
      if (field in pre && pre[field] != null) {
        try { pre[field] = boundedClone(pre[field]); }
        catch { pre[field] = { truncated: true }; }
      }
    }
    let clean;
    try { clean = clone(pre); }
    catch {
      clean = { trigger: String(pre.trigger ?? "unknown").slice(0, 64),
        source: String(pre.source ?? "unknown").slice(0, 64),
        command: null, outcome: "invalid", reason: "unserializable-entry" };
    }
    if ("usage" in clean) clean.usage = sanitizeUsage(clean.usage);
    if (typeof clean.latencyMs !== "undefined" && !Number.isFinite(clean.latencyMs)) {
      clean.latencyMs = null;
    }
    // seq/at last: caller-supplied fields must not forge log order.
    const full = deepFreeze({ ...clean, seq: ++this.seq, at: new Date().toISOString() });
    this.entries.push(full);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    if (this.onEntry) {
      try { this.onEntry(clone(full)); } catch { /* logging must never break serving */ }
    }
    return full;
  }

  all() { return this.entries.map((e) => clone(e)); }

  summary() {
    const bySource = {}, byCommand = {};
    let invalid = 0, skipped = 0;
    for (const e of this.entries) {
      bySource[e.source] = (bySource[e.source] ?? 0) + 1;
      if (e.command) byCommand[e.command] = (byCommand[e.command] ?? 0) + 1;
      if (e.outcome === "invalid") invalid++;
      if (e.outcome === "skipped") skipped++;
    }
    return { total: this.entries.length, bySource, byCommand, invalid, skipped };
  }

  clear() { this.entries = []; }
}
