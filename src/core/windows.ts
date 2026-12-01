/** Sanitized provider observations only; no credentials or provider calls. */
export interface WindowUsage {
  readonly id: string
  readonly label: string
  readonly scope: string | null
  readonly windowSeconds: number | null
  readonly resetsAt: string | null
  readonly usedPercent: number | null
  readonly remainingPercent: number | null
  readonly limitReached: boolean | null
  readonly allowed?: boolean | null
  readonly used?: number | null
  readonly limit?: number | null
  readonly remaining?: number | null
}
export interface MemberUsage {
  readonly status: "ok" | "unsupported" | "unavailable" | "error"
  readonly checkedAt: string
  readonly limits: ReadonlyArray<WindowUsage>
}
export interface UsageAssessment {
  readonly state: "unknown" | "ok" | "blocked"
  readonly pressure: number
  readonly fills: readonly number[]
  readonly notes: string[]
  readonly retryAt?: string
}
export const USAGE_MAX_AGE_MS = 60_000
export const RECHECK_MS = 60_000
// Ordinary Codex tasks: never draw on code-review allowance or paid overage.
// Unknown scopes remain applicable conservatively.
const applicable = (w: WindowUsage) => w.scope !== "code_review" && w.scope !== "overage"
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n)
const fillOf = (w: WindowUsage): number | undefined => {
  const fills: number[] = []
  if (finite(w.usedPercent) && w.usedPercent >= 0) fills.push(w.usedPercent / 100)
  if (finite(w.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100) fills.push(1 - w.remainingPercent / 100)
  if (finite(w.used) && w.used >= 0 && finite(w.limit) && w.limit > 0) fills.push(w.used / w.limit)
  if (finite(w.remaining) && w.remaining >= 0 && finite(w.limit) && w.limit > 0) fills.push(1 - w.remaining / w.limit)
  return fills.length ? Math.max(...fills) : undefined
}
export const assessUsage = (usage: MemberUsage | undefined, now: Date, threshold = 100): UsageAssessment => {
  const unknown = (note: string): UsageAssessment => ({ state: "unknown", pressure: 1, fills: [], notes: [note] })
  if (!Number.isFinite(now.getTime()) || !finite(threshold) || threshold <= 0 || threshold > 100) return unknown("invalid admission configuration or clock")
  if (!usage || usage.status !== "ok") return unknown(`usage is ${usage?.status ?? "missing"}`)
  const observedAt = Date.parse(usage.checkedAt)
  if (!Number.isFinite(observedAt) || observedAt > now.getTime() || now.getTime() - observedAt > USAGE_MAX_AGE_MS) return unknown("usage observation is stale or has an invalid timestamp")
  const windows = usage.limits.filter(applicable)
  if (!windows.length) return unknown("no applicable subscription usage windows")
  const fills: number[] = [], pressures: number[] = [], notes: string[] = [], resets: number[] = []
  let blocked = false, incomplete = false
  for (const w of windows) {
    const metrics = [w.usedPercent, w.remainingPercent, w.used, w.limit, w.remaining]
    if (metrics.some(v => v != null && (!finite(v) || v < 0)) || (w.remainingPercent != null && w.remainingPercent > 100)) incomplete = true
    const fill = fillOf(w)
    const reset = w.resetsAt === null ? NaN : Date.parse(w.resetsAt)
    // An old snapshot never proves that a window has reset.
    if (w.resetsAt !== null && (!Number.isFinite(reset) || (reset <= now.getTime() && observedAt < reset))) incomplete = true
    if (fill !== undefined) {
      fills.push(fill)
      const duration = w.windowSeconds && w.windowSeconds > 0 ? w.windowSeconds * 1000 : null
      const proximity = Number.isFinite(reset) && duration ? Math.max(0.25, Math.min(1.5, Math.max(0, reset - now.getTime()) / duration)) : 1
      pressures.push(fill * proximity)
    }
    const hardLimit = w.limitReached === true || w.allowed === false || (fill !== undefined && fill >= 1) || w.remaining === 0
    if (hardLimit || (fill !== undefined && fill * 100 >= threshold)) {
      blocked = true
      notes.push(`${w.label}: ${hardLimit ? "provider limit reached" : `at or above ${threshold}% admission threshold`}`)
      resets.push(Number.isFinite(reset) && reset > now.getTime() ? reset : now.getTime() + RECHECK_MS)
    } else if (fill === undefined && w.allowed !== true && w.limitReached !== false) {
      incomplete = true
      notes.push(`${w.label}: usage unavailable`)
    }
  }
  // Latest blocking reset within an account; both five-hour and weekly matter.
  if (blocked) return { state: "blocked", pressure: 1.5, fills, notes, retryAt: new Date(Math.max(...resets)).toISOString() }
  if (incomplete || !fills.length) return unknown("applicable usage is incomplete or needs refresh after reset")
  return { state: "ok", pressure: pressures.reduce((a, b) => a + b, 0) / pressures.length, fills, notes }
}
/** Earliest readiness across accounts; latest blocking reset within each one. */
export const earliestReset = (usages: ReadonlyArray<MemberUsage | undefined>, now: Date, threshold = 100): Date | undefined => {
  const resets = usages.map(u => assessUsage(u, now, threshold).retryAt).filter((v): v is string => v !== undefined).map(Date.parse)
  return resets.length ? new Date(Math.min(...resets)) : undefined
}
