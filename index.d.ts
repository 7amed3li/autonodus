export type AiCommandValue =
  | "NORMAL_MODE"
  | "ACTIVATE_CIRCUIT_BREAKER"
  | "ACTIVATE_THROTTLE"
  | "USE_CACHE_ONLY";

export type ControlStateValue = "CLOSED" | "OPEN" | "HALF_OPEN";
export type StrategyName = "rules" | "llm-zero-shot" | "llm-few-shot" | "hybrid" | "always-normal"
  | "hybrid-core" | "hybrid-knowledge-rules" | "hybrid-knowledge" | "hybrid-shadow" | "custom";
export type KnowledgeMode = "core" | "rules" | "examples" | "full";
export interface KnowledgeSelection {
  knowledgeVersion: string; knowledgeFingerprint: string; mode: string;
  ruleIds: string[]; exampleIds: string[]; distances: number[];
}

export interface Snapshot {
  trigger: string;
  requestId: string;
  errorType: string;
  errorCode: string | null;
  errorCategory: string;
  errorFingerprint: string | null;
  memoryPressure: number;
  memoryBudgetMB: number;
  memoryBudgetSource: "operator" | "max-old-space-size" | "heap_size_limit-default";
  heapUsedMB: number;
  heapLimitMB: number;
  heapUsedVsLimit: number;
  rssMB: number;
  eventLoopUtilization: number;
  eventLoopDelayP95Ms: number;
  eventLoopDelayP99Ms: number;
  eventLoopDelayMaxMs: number;
  eventLoopBlockCount: number;
  eventLoopBlockMaxDriftMs: number;
  crashesInWindow: number;
  dependencySource: "explicit" | "request-proxy" | "none";
  dependencySamples: number;
  dependencyErrorRate: number;
  dependencyP95Ms: number | null;
  dependencyRecentSamples: number;
  dependencyRecentErrorRate: number;
  dependencyRecentSlowRate: number;
  dependencyRecentDegradedRate: number;
  dependencyRecentP95Ms: number | null;
  timestamp: string;
}

export interface DecisionResult {
  command: AiCommandValue | null;
  source: string;
  latencyMs: number;
  usage: unknown;
  invalid: boolean;
  knowledge: KnowledgeSelection | null;
  vetoed: boolean;
  vetoedCommand: AiCommandValue | null;
  shadow: (KnowledgeSelection & { estimatedTokens: number; executed: boolean }) | null;
}

export interface DecisionEntry {
  seq: number;
  at: string;
  trigger: string;
  source: string;
  command: AiCommandValue | null;
  outcome: "applied" | "invalid" | "no-command" | "skipped" | "vetoed-fallback-rules" | "shadow" | "observed";
  /** Shadow mode only: true on would-be decisions, applied is false. */
  shadowMode?: boolean;
  applied?: boolean;
  wouldApply?: AiCommandValue | null;
  floored?: boolean;
  latencyMs?: number;
  usage?: unknown;
  reason?: string;
  input?: Record<string, unknown>;
  stateBefore?: ControlSnapshot;
  crashesInWindow?: number;
  knowledge?: KnowledgeSelection | null;
  vetoed?: boolean;
  vetoedCommand?: AiCommandValue | null;
  shadow?: DecisionResult["shadow"];
}

export interface ControlSnapshot {
  state: ControlStateValue;
  mode: AiCommandValue;
  isProbeLocked: boolean;
  retryAfterMs: number;
  modeExpiresAt: number | null;
}

export interface Thresholds {
  memoryBreaker?: number;
  memoryWarn?: number;
  eventLoopThrottle?: number;
  eventLoopDelayThrottleMs?: number;
  eventLoopDelayCorroborationMs?: number;
  dependencyDegradedRateCache?: number;
  dependencyErrorCache?: number;
  dependencyMinSamples?: number;
  dependencyRecentErrorCache?: number;
  dependencyRecentMinSamples?: number;
  dependencySlowRateCache?: number;
  dependencySlowMinSamples?: number;
  crashesBreaker?: number;
}

export interface HealerOptions {
  geminiApiKey?: string;
  model?: string;
  strategy?: StrategyName;
  knowledgeMode?: KnowledgeMode;
  knowledgeBudgetTokens?: number;
  exampleOrder?: "nearest-last" | "nearest-first";
  knowledgeShadow?: boolean;
  thresholds?: Thresholds;
  throttleRps?: number;
  recoveryTimeout?: number;
  modeTtlMs?: number;
  probeTimeoutMs?: number;
  monitorIntervalMs?: number;
  monitorCooldownMs?: number;
  monitorThresholds?: Record<string, number>;
  enableMonitor?: boolean;
  handleProcessErrors?: boolean;
  exitOnCrashLoop?: boolean;
  crashLoopThreshold?: number;
  crashLoopWindowMs?: number;
  maxConsultsPerMinute?: number;
  dedupeWindowMs?: number;
  immediateLocalProtection?: boolean;
  /** Observe only: log would-be decisions, apply nothing. Default false. */
  shadowMode?: boolean;
  isHealthy?: (req: any, res: any) => boolean;
  aiConsult?: (snapshot: Snapshot, config: any, signal?: AbortSignal) =>
    Promise<AiCommandValue | { command: AiCommandValue } | null>;
  consult?: (snapshot: Snapshot, config: any, signal?: AbortSignal) =>
    Promise<{ command: AiCommandValue | null; usage?: unknown; latencyMs?: number; invalid?: boolean }>;
  fetchImpl?: typeof fetch;
  endpoint?: string;
  allowCustomEndpoint?: boolean;
  timeoutMs?: number;
  consultTimeoutMs?: number;
  maxConcurrentConsults?: number;
  probeCheck?: () => Promise<boolean> | boolean;
  probePath?: string;
  onStateChange?: ((next: ControlStateValue, prev: ControlStateValue) => void) | null;
  onCrashCaptured?: ((snapshot: Snapshot) => void) | null;
  onAiConsulted?: ((payload: { command: AiCommandValue | null; diagnosticPayload: Snapshot; source: string; entry: DecisionEntry }) => void) | null;
  onDecision?: ((entry: DecisionEntry) => void) | null;
  debug?: boolean;
  memoryBudgetMB?: number;
  dependencyWindowMs?: number;
  dependencySlowMs?: number;
  dependencyRecentSamples?: number;
  dependencyRecentMaxAgeMs?: number;
  dependencyMaxSamples?: number;
  eventLoopDelayWindowMs?: number;
  warnOnDefaultMemoryBudget?: boolean;
}

export interface Middleware {
  (req: any, res: any, next: (error?: any) => void): void;
}

export class ControlPlane {
  constructor(config?: { recoveryTimeout?: number; modeTtlMs?: number; probeTimeoutMs?: number;
    onStateChange?: HealerOptions["onStateChange"] });
  state: ControlStateValue;
  mode: AiCommandValue;
  getSnapshot(): ControlSnapshot;
  applyCommand(command: AiCommandValue, opts?: { ttlMs?: number }): ControlSnapshot;
  probeToken: number;
  tryAcquireProbe(): boolean;
  recordProbeResult(success: boolean, token?: number | null): ControlSnapshot;
  transitionTo(state: ControlStateValue): void;
  dispose(): void;
  on(event: string, listener: (...args: any[]) => void): this;
  emit(event: string, ...args: any[]): boolean;
}

export class Sensor {
  constructor(opts?: { dependencyWindowMs?: number; memoryBudgetMB?: number;
    dependencySlowMs?: number; dependencyRecentSamples?: number;
    dependencyRecentMaxAgeMs?: number; dependencyMaxSamples?: number;
    eventLoopDelayWindowMs?: number });
  recordDependency(e: { ok: boolean; latencyMs?: number | null }): void;
  recordRequest(e: { ok: boolean; latencyMs?: number | null }): void;
  dependencyStats(): {
    dependencySource: "explicit" | "request-proxy" | "none";
    dependencySamples: number; dependencyErrorRate: number;
    dependencyP95Ms: number | null; dependencyRecentSamples: number;
    dependencyRecentErrorRate: number; dependencyRecentSlowRate: number;
    dependencyRecentDegradedRate: number;
    dependencyRecentP95Ms: number | null;
  };
  snapshot(opts?: { requestId?: string; crashesInWindow?: number; error?: Error | null; trigger?: string; peek?: boolean }): Snapshot;
  dispose(): void;
}

export class DecisionLog {
  constructor(opts?: { capacity?: number; onEntry?: ((e: DecisionEntry) => void) | null });
  record(entry: Partial<DecisionEntry>): DecisionEntry;
  all(): DecisionEntry[];
  summary(): { total: number; bySource: Record<string, number>; byCommand: Record<string, number>; invalid: number; skipped: number };
  clear(): void;
}

export class Monitor {
  constructor(opts: { sensor: Sensor; intervalMs?: number; cooldownMs?: number;
    thresholds?: Record<string, number>; onSignal?: (signal: string, snapshot: Snapshot) => void;
    onCool?: ((signal: string, snapshot: Snapshot) => void) | null });
  start(): void;
  stop(): void;
  tick(snapshotOverride?: Snapshot | null): string | null;
}

export interface Healer {
  tracerMiddleware: Middleware;
  healerMiddleware: Middleware;
  controlPlane: ControlPlane;
  sensor: Sensor;
  monitor: Monitor;
  decisionLog: DecisionLog;
  shadowMode: boolean;
  shadowDecisions(): DecisionEntry[];
  decide(snapshot: Snapshot, trigger?: string): Promise<AiCommandValue | null>;
  recordDependency(e: { ok: boolean; latencyMs?: number | null }): void;
  wrapDependency<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R>;
  handleCrash(error: Error, errorType: string): Promise<void>;
  suppressedCrashes(): number;
  dispose(): void;
}

export function createHealer(options?: HealerOptions): Healer;
export default createHealer;

export const AiCommand: Readonly<Record<AiCommandValue, AiCommandValue>>;
export const ControlState: Readonly<Record<ControlStateValue, ControlStateValue>>;
export const DEFAULT_THRESHOLDS: Readonly<Required<Thresholds>>;
export const FEW_SHOT_EXAMPLES: ReadonlyArray<{ input: Record<string, unknown>; command: AiCommandValue }>;

export function classifyError(error: unknown): { errorType: string; errorCode: string | null; errorCategory: string };
export function fingerprintError(error: unknown): string;
export function sanitizeForModel(snapshot: Snapshot): Record<string, unknown>;
export function rulesDecision(snapshot: Partial<Snapshot>, thresholds?: Thresholds): AiCommandValue;
export function degradationPresent(snapshot: Partial<Snapshot>, thresholds?: Thresholds): boolean;
export function mitigationCorroborated(snapshot: Partial<Snapshot>, thresholds?: Thresholds): boolean;
export function deriveMemoryBudgetMB(opts?: {
  memoryBudgetMB?: number | null; execArgv?: string[]; env?: Record<string, string | undefined>;
}): { memoryBudgetMB: number | null;
     memoryBudgetSource: "operator" | "max-old-space-size" | "heap_size_limit-default" };
export function isClearSignal(snapshot: Partial<Snapshot>, thresholds?: Thresholds): boolean;
export function validateCommand(value: unknown): AiCommandValue | null;
export function consultGemini(snapshot: Snapshot, config?: Record<string, unknown>, signal?: AbortSignal):
  Promise<{ command: AiCommandValue | null; usage: unknown; latencyMs: number; invalid: boolean }>;

type Strategy = (snapshot: Snapshot, ctx?: { config?: any; signal?: AbortSignal }) => Promise<DecisionResult>;
export function createRulesStrategy(opts?: { thresholds?: Thresholds }): Strategy;
export function createLlmStrategy(opts?: { fewShot?: boolean; consult?: HealerOptions["consult"];
  knowledgeMode?: KnowledgeMode; knowledgeBudgetTokens?: number;
  exampleOrder?: "nearest-last" | "nearest-first" }): Strategy;
export function createHybridStrategy(opts?: { thresholds?: Thresholds; fewShot?: boolean;
  consult?: HealerOptions["consult"]; knowledgeMode?: KnowledgeMode;
  knowledgeBudgetTokens?: number; exampleOrder?: "nearest-last" | "nearest-first";
  knowledgeShadow?: boolean }): Strategy;
export const KNOWLEDGE_VERSION: string;
export const KNOWLEDGE_FINGERPRINT: string;
export const KNOWLEDGE_TOKEN_CAP: number;
export const CORE_PROMPT: string;
export const KNOWLEDGE_RULES: readonly unknown[];
export const KNOWLEDGE_EXAMPLES: readonly unknown[];
export function signalFingerprint(snapshot: Partial<Snapshot>): number[];
export function retrieveKnowledge(snapshot: Partial<Snapshot>, opts?: Record<string, unknown>): unknown;
export function buildKnowledgePrompt(snapshot: Partial<Snapshot>, opts?: {
  mode?: KnowledgeMode; budgetTokens?: number;
  exampleOrder?: "nearest-last" | "nearest-first";
}): { prompt: string; system: string; user: string; estimatedTokens: number;
  selection: KnowledgeSelection };
export function forbiddenActions(snapshot: Partial<Snapshot>): Set<AiCommandValue>;
export function applyVeto(command: AiCommandValue | null, snapshot: Partial<Snapshot>):
  { command: AiCommandValue | null; vetoed: boolean; vetoedCommand?: AiCommandValue };
export function estimateTokens(text: string): number;
export function createAlwaysNormalStrategy(): Strategy;
export function governCommand(command: AiCommandValue | null, snapshot: Partial<Snapshot>,
  thresholds?: Thresholds, source?: string):
  { command: AiCommandValue | null; vetoed: boolean;
    vetoedCommand: AiCommandValue | null; floored: boolean };
export function eventLoopThrottleSignal(snapshot: Partial<Snapshot>, thresholds?: Thresholds): boolean;
export function sanitizeUsage(usage: unknown): Record<string, number> | null;
