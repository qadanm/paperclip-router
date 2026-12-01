import { definePlugin, runWorker } from "@paperclipai/plugin-sdk"
import { RouterHost, usageFrom } from "./host.js"
import { deferRoute } from "./core/decide.js"

/**
 * The worker is a thin shell: it normalizes the host request, hands the decision
 * to RouterHost, and defers admission when an exception prevents verification. Each
 * route call answers within the host's 5 second budget, so the only awaited
 * work is cached config, one issue lookup, and pure computation.
 */
const plugin = definePlugin({
  multiCompanyConfig: true,

  async setup(ctx) {
    host = new RouterHost(ctx)
    ctx.data.register("decisions", async (params) => {
      const companyId = typeof params.companyId === "string" ? params.companyId : undefined
      if (!companyId) return { decisions: [], members: [], memoryMinutes: 30, repaired: 0 }
      return host!.pageData(companyId)
    })
    ctx.events.on("agent.run.failed", async (event) => {
      const payload = event.payload as Record<string, unknown>
      const companyId = event.companyId
      const agentId = typeof payload.agentId === "string" ? payload.agentId : undefined
      if (!companyId || !agentId) return
      await host!.recordRunFailure(
        companyId,
        agentId,
        typeof payload.issueId === "string" ? payload.issueId : undefined,
        typeof payload.error === "string" ? payload.error : undefined,
        typeof payload.errorCode === "string" ? payload.errorCode : undefined,
        event.occurredAt,
      )
    })
  },

  async onRouteAiConnection(request) {
    const now = new Date(request.now)
    try {
      if (!host || !request.pool.enabled || request.pool.mode !== "usage_aware") return deferRoute(now, { pool: "router requires an enabled usage-aware pool and a ready worker" })
      const result = await host.decide({
        companyId: request.companyId,
        agentId: request.agentId,
        taskKey: request.taskKey,
        now: request.now,
        thresholdPercent: request.pool.thresholdPercent,
        request: {
          pinnedMemberId: request.pinnedMemberId,
          memberOrder: request.memberOrder,
          lastMemberId: request.lastMemberId,
          candidates: request.candidates.filter(candidate =>
            candidate.member.profile.provider === "codex" &&
            candidate.member.binding.provider === "openai" && candidate.member.binding.method === "subscription" &&
            candidate.usage?.provider === "openai" && candidate.usage.method === "subscription" &&
            candidate.usage.connectionId === candidate.member.binding.connectionId &&
            candidate.usage.grantId === candidate.member.binding.grantId
          ).map((candidate) => ({
            memberId: candidate.member.id,
            model: typeof candidate.runtimeConfig.model === "string" ? candidate.runtimeConfig.model : candidate.member.profile.model,
            provider: candidate.member.profile.provider,
            usage: usageFrom(candidate.usage),
          })),
        },
      })
      return result
    } catch {
      return deferRoute(now, { pool: "router error; no account selected" })
    }
  },
})

let host: RouterHost | null = null

export default plugin
runWorker(plugin, import.meta.url)
