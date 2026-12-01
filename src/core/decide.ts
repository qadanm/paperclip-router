import type { TaskClass } from "./classify.js"
import { rankCandidates, type Candidate, type RankingPolicy } from "./score.js"
import { assessUsage, RECHECK_MS } from "./windows.js"
/** Candidates are the host-authorized subset, never the pool membership. */
export interface RouteRequest {
  readonly pinnedMemberId?: string | undefined
  readonly candidates: ReadonlyArray<Candidate>
  readonly memberOrder: readonly string[]
  readonly lastMemberId: string | null
}
export type RouteResult =
  | { kind: "selected"; memberId: string; skipped: Record<string, string>; note?: string | undefined }
  | { kind: "exhausted"; retryAt: string; skipped: Record<string, string> }
  | { kind: "unavailable"; skipped: Record<string, string> }
export interface DecideInput {
  readonly request: RouteRequest
  readonly task: TaskClass
  readonly memory: ReadonlySet<string>
  readonly policy: RankingPolicy
  readonly now: Date
}
/** The host's only scheduled-wait result also covers unavailable evidence. */
export const deferRoute = (now: Date, skipped: Record<string, string> = {}): RouteResult => ({
  kind: "exhausted",
  retryAt: new Date((Number.isFinite(now.getTime()) ? now.getTime() : Date.now()) + RECHECK_MS).toISOString(),
  skipped,
})
export const decideRoute = (input: DecideInput): RouteResult => {
  const { request, task, memory, policy, now } = input
  try {
    const candidates = request.pinnedMemberId ? request.candidates.filter(c => c.memberId === request.pinnedMemberId) : request.candidates
    if (!candidates.length) return deferRoute(now, { [request.pinnedMemberId ?? "pool"]: "no authorized compatible candidate; pin retained" })
    const ranked = rankCandidates({ task, candidates, memberOrder: request.memberOrder, lastMemberId: request.lastMemberId, memory: request.pinnedMemberId ? new Set() : memory, policy, now })
    if (ranked.chosen) return { kind: "selected", memberId: ranked.chosen, skipped: ranked.skipped, ...(ranked.note ? { note: ranked.note } : {}) }
    const retries = candidates.map(c => Date.parse(assessUsage(c.usage, now, policy.safetyMarginPercent ?? 85).retryAt ?? new Date(now.getTime() + RECHECK_MS).toISOString()))
    return { kind: "exhausted", retryAt: new Date(Math.min(...retries)).toISOString(), skipped: ranked.skipped }
  } catch {
    return deferRoute(now, { pool: "admission evaluation failed; no account selected" })
  }
}
