import type { PluginContext } from "@paperclipai/plugin-sdk"
import { classifyTask, type TaskClass } from "./core/classify.js"
import { decideRoute, deferRoute, type RouteRequest, type RouteResult } from "./core/decide.js"
import { classifyRunError } from "./core/failures.js"
import { memberStates, type MemberState } from "./core/members.js"
import { repairDecisions } from "./core/repair.js"
import type { Candidate, RankingPolicy } from "./core/score.js"
import {
  DECISION_CAP,
  activeFailures,
  decisionsKey,
  failuresKey,
  pushDecision,
  type DecisionRecord,
  type FailureRecord,
} from "./core/store.js"
import { assessUsage, type MemberUsage, type WindowUsage } from "./core/windows.js"

/** Seeded tiers for common models. Anything unknown is tier 2. Config overrides. */
export const SEEDED_MODEL_TIERS: Readonly<Record<string, 1 | 2 | 3>> = {
  "claude-haiku-5": 1,
  "claude-haiku-5-5": 1,
  "gpt-6-mini": 1,
  "gpt-5-mini": 1,
  "deepseek-v4.1-flash": 1,
  "glm-5.3-flash": 1,
  "gemini-3-flash": 1,
  "claude-sonnet-5": 2,
  "claude-sonnet-5-5": 2,
  "gpt-5": 2,
  "gpt-6": 2,
  "glm-5.3": 2,
  "deepseek-v4.1": 2,
  "gemini-3-pro": 2,
  "claude-opus-5": 3,
  "gpt-6-sol": 3,
}

export interface RouterConfig {
  /** Operator acknowledgement after checking provider cooldowns have cleared. */
  readonly cooldownClearedAt?: string | undefined
  readonly dryRun: boolean
  readonly safetyMarginPercent: number
  readonly memoryMinutes: number
  readonly expiryWeight: number
  readonly floorByTier: Readonly<Record<1 | 2 | 3, number>>
  readonly modelTier: Readonly<Record<string, 1 | 2 | 3>>
}

export const defaultConfig = (): RouterConfig => ({
  dryRun: false,
  safetyMarginPercent: 85,
  memoryMinutes: 30,
  expiryWeight: 1,
  floorByTier: { 1: 1, 2: 2, 3: 3 },
  modelTier: SEEDED_MODEL_TIERS,
})

const normalizeTier = (value: unknown, fallback: 1 | 2 | 3): 1 | 2 | 3 =>
  value === 1 || value === 2 || value === 3 ? value : fallback

export const configFrom = (raw: Record<string, unknown> | null | undefined): RouterConfig => {
  const base = defaultConfig()
  if (!raw) return base
  const floors = (raw.floorByTier ?? {}) as Record<string, unknown>
  const tiers = (raw.modelTier ?? {}) as Record<string, unknown>
  return {
    cooldownClearedAt: typeof raw.cooldownClearedAt === "string" ? raw.cooldownClearedAt : undefined,
    dryRun: raw.dryRun === true,
    safetyMarginPercent:
      typeof raw.safetyMarginPercent === "number" ? Math.max(50, Math.min(100, raw.safetyMarginPercent)) : base.safetyMarginPercent,
    memoryMinutes:
      typeof raw.memoryMinutes === "number" ? Math.max(5, Math.min(240, raw.memoryMinutes)) : base.memoryMinutes,
    expiryWeight: typeof raw.expiryWeight === "number" ? Math.max(0, Math.min(3, raw.expiryWeight)) : base.expiryWeight,
    floorByTier: {
      1: normalizeTier(floors["1"], 1),
      2: normalizeTier(floors["2"], 2),
      3: normalizeTier(floors["3"], 3),
    },
    modelTier: { ...SEEDED_MODEL_TIERS, ...(tiers as Record<string, 1 | 2 | 3>) },
  }
}

/** Paperclip's usage payload, reduced. Structural so a host shape change is visible here only. */
export const usageFrom = (raw: unknown): MemberUsage | undefined => {
  if (!raw || typeof raw !== "object") return undefined
  const value = raw as Record<string, unknown>
  const status = value.status
  if (status !== "ok" && status !== "unsupported" && status !== "unavailable" && status !== "error") return undefined
  const limits = Array.isArray(value.limits) ? value.limits : []
  const mapped: WindowUsage[] = []
  let valid = true
  for (const entry of limits) {
    if (!entry || typeof entry !== "object") { valid = false; continue }
    const w = entry as Record<string, unknown>
    for (const key of ["usedPercent", "remainingPercent", "used", "limit", "remaining", "windowDurationSeconds"]) {
      if (w[key] != null && (typeof w[key] !== "number" || !Number.isFinite(w[key]))) valid = false
    }
    for (const key of ["allowed", "limitReached"]) if (w[key] != null && typeof w[key] !== "boolean") valid = false
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)
    mapped.push({
      id: typeof w.id === "string" ? w.id : "window",
      label: typeof w.label === "string" ? w.label : "Window",
      scope: typeof w.scope === "string" ? w.scope : null,
      windowSeconds: num(w.windowDurationSeconds),
      resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
      usedPercent: num(w.usedPercent),
      remainingPercent: num(w.remainingPercent),
      limitReached: typeof w.limitReached === "boolean" ? w.limitReached : null,
      allowed: typeof w.allowed === "boolean" ? w.allowed : null,
      used: num(w.used),
      limit: num(w.limit),
      remaining: num(w.remaining),
    })
  }
  return {
    status: valid ? status : "error",
    checkedAt: typeof value.checkedAt === "string" ? value.checkedAt : new Date(0).toISOString(),
    limits: mapped,
  }
}

const companyScope = (companyId: string, stateKey: string) => ({ scopeKind: "company" as const, scopeId: companyId, stateKey })

const withTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Host-facing glue. Keeps the route hook inside its budget by caching and by
 * never awaiting a state write: decisions are queued and flushed on a microtask
 * after the hook has answered the host.
 */
export class RouterHost {
  private readonly ctx: PluginContext
  private readonly decisions = new Map<string, DecisionRecord[]>()
  private readonly failures = new Map<string, FailureRecord[]>()
  private readonly providerHolds = new Map<string, string>()
  private readonly holdWrites = new Map<string, Promise<void>>()
  private readonly tasks = new Map<string, { task: TaskClass; title?: string | undefined; at: number }>()
  private readonly pending = new Map<string, DecisionRecord[]>()
  private loaded = new Set<string>()

  constructor(ctx: PluginContext) {
    this.ctx = ctx
  }

  async config(companyId: string): Promise<RouterConfig> {
    const raw = await withTimeout(this.ctx.config.get(companyId), 800)
    if (raw === undefined) throw new Error("Routing configuration unavailable")
    const config = configFrom(raw as Record<string, unknown> | undefined)
    return config
  }

  async ensureLoaded(companyId: string): Promise<void> {
    if (this.loaded.has(companyId)) return
    try {
      // Both reads in parallel: the route budget is 5 seconds for everything.
      const [decisions, failures] = await Promise.all([
        withTimeout(this.ctx.state.get(companyScope(companyId, decisionsKey(companyId))), 700),
        withTimeout(this.ctx.state.get(companyScope(companyId, failuresKey(companyId))), 700),
      ])
      if (Array.isArray(decisions)) this.decisions.set(companyId, decisions as DecisionRecord[])
      if (Array.isArray(failures)) this.failures.set(companyId, failures as FailureRecord[])
      // Only mark loaded when both reads produced an answer. A timed out or
      // failed read must be retried, and must never cause the next flush to
      // overwrite persisted history with an empty ring.
      if (Array.isArray(decisions) && Array.isArray(failures)) this.loaded.add(companyId)
    } catch {
      // State is advisory; a cold worker must still route.
    }
  }

  async taskFor(companyId: string, taskKey: string): Promise<{ task: TaskClass; title?: string | undefined }> {
    const cacheKey = `${companyId}\u0000${taskKey}`
    const cached = this.tasks.get(cacheKey)
    if (cached && Date.now() - cached.at < 60_000) return cached
    const issue = await withTimeout(this.ctx.issues.get(taskKey, companyId), 1200)
    const title = issue?.title?.trim()
    const task = issue
      ? classifyTask({ title: issue.title, description: issue.description ?? undefined })
      : classifyTask({ title: "" })
    const entry = { task, ...(title ? { title } : {}), at: Date.now() }
    this.tasks.set(cacheKey, entry)
    return entry
  }

  policy(config: RouterConfig): RankingPolicy {
    return {
      floorByTier: config.floorByTier,
      modelTier: config.modelTier,
      expiryWeight: config.expiryWeight,
      safetyMarginPercent: config.safetyMarginPercent,
    }
  }

  async decide(input: {
    companyId: string
    agentId: string
    taskKey: string
    request: RouteRequest
    /** The host's clock for this request; worker clock skew must not decide. */
    now?: string | undefined
    thresholdPercent?: number | undefined
  }): Promise<RouteResult> {
    const now = input.now ? new Date(input.now) : new Date()
    let config: RouterConfig
    try {
      config = await this.config(input.companyId)
      const storedHold = await withTimeout(this.ctx.state.get(companyScope(input.companyId, "provider-admission-hold")), 700)
      if (storedHold === undefined || (storedHold !== null && (typeof storedHold !== "string" || !Number.isFinite(Date.parse(storedHold))))) return deferRoute(now, { pool: "provider cooldown state unavailable" })
      const localHold = this.providerHolds.get(input.companyId)
      const holds = [storedHold, localHold].filter((v): v is string => typeof v === "string")
      const latestHold = holds.length ? Math.max(...holds.map(Date.parse)) : undefined
      const clearedAt = Date.parse(config.cooldownClearedAt ?? "")
      if (latestHold !== undefined && !(clearedAt > latestHold && clearedAt <= now.getTime())) return deferRoute(now, { pool: "provider quota/rate-limit hold; operator must verify cooldown clearance" })
      // Acknowledgement never substitutes for fresh post-clearance usage.
      if (latestHold !== undefined) input = { ...input, request: { ...input.request, candidates: input.request.candidates.filter(c => Date.parse(c.usage?.checkedAt ?? "") >= clearedAt) } }
    } catch {
      return deferRoute(now, { pool: "admission settings or provider cooldown state unavailable" })
    }
    await this.ensureLoaded(input.companyId)
    const { task, title } = await this.taskFor(input.companyId, input.taskKey)
    // A quota event may arrive while the issue/state lookups above are pending.
    const latestLocalHold = this.providerHolds.get(input.companyId)
    if (latestLocalHold && !(Date.parse(config.cooldownClearedAt ?? "") > Date.parse(latestLocalHold))) return deferRoute(now, { pool: "provider cooldown observed during admission" })
    const memory = activeFailures(this.failures.get(input.companyId) ?? [], now, config.memoryMinutes, input.taskKey)
    const policy = { ...this.policy(config), safetyMarginPercent: input.thresholdPercent ?? config.safetyMarginPercent }
    const result = decideRoute({ request: input.request, task, memory, policy, now })

    const labelFor = new Map(input.request.candidates.map((candidate) => [candidate.memberId, `${candidate.model} · ${candidate.provider}`]))
    const chosenId = result.kind === "selected" ? result.memberId : null
    const record: DecisionRecord = {
      at: (Number.isFinite(now.getTime()) ? now : new Date()).toISOString(),
      companyId: input.companyId,
      taskKey: input.taskKey,
      ...(title ? { taskTitle: title } : {}),
      agentId: input.agentId,
      chosen: chosenId,
      ...(chosenId ? { chosenLabel: labelFor.get(chosenId) } : {}),
      labels: Object.fromEntries(labelFor),
      ...(result.kind === "selected" && result.note ? { note: result.note } : {}),
      skipped: result.skipped,
      signals: task.signals,
      tier: task.tier,
      confidence: task.confidence,
      mode: config.dryRun ? "dry-run" : "routed",
    }
    this.queueDecision(input.companyId, record)

    return config.dryRun ? this.referenceRotation(input.request, result, now, policy.safetyMarginPercent) : result
  }

  /**
   * Dry run changes ranking only; threshold, fresh usage, and pins still apply.
   */
  private referenceRotation(request: RouteRequest, ours: RouteResult, now: Date, threshold: number): RouteResult {
    if (ours.kind !== "selected" || request.pinnedMemberId) return ours
    const present = request.candidates.map((candidate) => candidate.memberId)
    const ordered = request.memberOrder.filter((id) => present.includes(id))
    for (const id of present) if (!ordered.includes(id)) ordered.push(id)
    const start = request.lastMemberId ? ordered.indexOf(request.lastMemberId) : -1
    const rotated = start >= 0 ? [...ordered.slice(start + 1), ...ordered.slice(0, start + 1)] : ordered
    const usable = rotated.find((id) => {
      const candidate = request.candidates.find((entry) => entry.memberId === id)
      return candidate && assessUsage(candidate.usage, now, threshold).state === "ok"
    })
    if (usable) return { kind: "selected", memberId: usable, skipped: ours.skipped }
    return ours
  }

  private queueDecision(companyId: string, record: DecisionRecord): void {
    // One list, one flush: decisions already includes anything pending, so
    // folding pending in again would duplicate rows.
    const ring = pushDecision(this.decisions.get(companyId) ?? [], record, DECISION_CAP)
    this.decisions.set(companyId, ring)
    this.pending.set(companyId, ring)
    // Never awaited by the route hook: a state write must not eat the budget.
    queueMicrotask(() => void this.flushDecisions(companyId))
  }

  private async flushDecisions(companyId: string): Promise<void> {
    const queue = this.pending.get(companyId)
    if (!queue || queue.length === 0) return
    this.pending.delete(companyId)
    try {
      await this.ctx.state.set(companyScope(companyId, decisionsKey(companyId)), this.decisions.get(companyId) ?? [])
    } catch {
      // Losing a decision row is acceptable; blocking a run is not.
    }
  }

  async recordRunFailure(companyId: string, agentId: string, issueId: string | undefined, error: string | undefined, errorCode: string | undefined, occurredAt?: string): Promise<void> {
    const classification = classifyRunError({ error, errorCode })
    // The verified host event omits account identity and structured Retry-After.
    // Hold this company's router admissions rather than guess an account/reset.
    // Only timestamps are retained; never store or log provider error text.
    if (errorCode === "provider_quota" || errorCode === "quota_exhausted" || classification === "rate_limit") {
      const reportedAt = Date.parse(occurredAt ?? "")
      const hold = new Date(Math.max(Number.isFinite(reportedAt) ? reportedAt : Date.now(), Date.parse(this.providerHolds.get(companyId) ?? "") || 0)).toISOString()
      this.providerHolds.set(companyId, hold)
      const write = (this.holdWrites.get(companyId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const scope = companyScope(companyId, "provider-admission-hold")
        const stored = await this.ctx.state.get(scope)
        if (stored !== null && (typeof stored !== "string" || !Number.isFinite(Date.parse(stored)))) throw new Error("Provider cooldown state unavailable")
        const latest = new Date(Math.max(Date.parse(this.providerHolds.get(companyId)!), typeof stored === "string" ? Date.parse(stored) : 0)).toISOString()
        this.providerHolds.set(companyId, latest)
        await this.ctx.state.set(scope, latest)
      })
      this.holdWrites.set(companyId, write)
      await write
      return
    }
    if (classification !== "deterministic") return
    // Without an exact task key the join is a guess, and a wrong guess benches a
    // healthy member. Do nothing instead.
    if (!issueId) return
    await this.ensureLoaded(companyId)
    const eventAt = occurredAt ? Date.parse(occurredAt) : Number.NaN
    const recent = (this.decisions.get(companyId) ?? []).find((entry) => {
      if (entry.agentId !== agentId || entry.chosen === null || entry.taskKey !== issueId) return false
      if (!Number.isFinite(eventAt)) return true
      const at = Date.parse(entry.at)
      return Number.isFinite(at) && at <= eventAt
    })
    if (!recent?.chosen) return
    const failures = [
      { memberId: recent.chosen, at: new Date().toISOString(), taskKey: recent.taskKey, class: classification },
      ...(this.failures.get(companyId) ?? []),
    ].slice(0, 100)
    this.failures.set(companyId, failures)
    try {
      await this.ctx.state.set(companyScope(companyId, failuresKey(companyId)), failures)
    } catch {
      // Advisory.
    }
  }

  /**
   * Fill task titles for records written before titles were stored.
   *
   * The page is where a person asks "what was routed", so an eight character uuid
   * is the least useful possible answer. The titles are already in the host; this
   * reads them at display time instead of rewriting stored history. Bounded to the
   * rows being shown, deduplicated by task, and best effort: a task the agent has
   * since deleted stays as a reference, which is honest.
   */
  private async withTaskTitles(companyId: string, decisions: ReadonlyArray<DecisionRecord>): Promise<DecisionRecord[]> {
    const missing = [
      ...new Set(
        decisions
          .filter((decision) => !decision.taskTitle && decision.taskKey)
          .map((decision) => decision.taskKey),
      ),
    ].slice(0, 50)
    if (missing.length === 0) return [...decisions]

    const resolved = new Map<string, string>()
    await Promise.all(
      missing.map(async (taskKey) => {
        const { title } = await this.taskFor(companyId, taskKey)
        if (title) resolved.set(taskKey, title)
      }),
    )
    if (resolved.size === 0) return [...decisions]

    return decisions.map((decision) => {
      if (decision.taskTitle) return decision
      const title = resolved.get(decision.taskKey)
      return title ? { ...decision, taskTitle: title } : decision
    })
  }

  /**
   * Everything the page renders: the retained decisions (repaired for display),
   * current member standing, and the window the failure memory is using so the
   * page can say when a bench expires.
   */
  async pageData(companyId: string): Promise<{
    decisions: DecisionRecord[]
    members: MemberState[]
    memoryMinutes: number
    repaired: number
  }> {
    await this.ensureLoaded(companyId)
    const config = await this.config(companyId)
    const { decisions: ring, repaired } = repairDecisions((this.decisions.get(companyId) ?? []).slice(0, 50))
    const decisions = await this.withTaskTitles(companyId, ring)
    const members = memberStates({
      decisions,
      failures: this.failures.get(companyId) ?? [],
      now: new Date(),
      memoryMinutes: config.memoryMinutes,
    })
    return { decisions, members, memoryMinutes: config.memoryMinutes, repaired }
  }
}
