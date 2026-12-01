import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
const { startWorkerRpcHost } = await import(process.env.PAPERCLIP_TEST_SDK_URL ?? '@paperclipai/plugin-sdk')
import plugin from '../dist/worker.js'
import manifest from '../dist/manifest.js'

// Only simulated host RPCs. There is no provider, credential, or live server.
globalThis.fetch = async () => { throw Error('Network forbidden in simulation') }
const now = '2026-11-30T12:00:00.000Z'
const window = (fill, extra = {}) => ({ id: '5h', label: 'Five-hour', scope: null, windowDurationSeconds: 18000, resetsAt: '2026-11-30T15:00:00Z', usedPercent: fill, remainingPercent: 100 - fill, limitReached: false, allowed: true, ...extra })
const candidate = (id = 'personal', plan = 'plus', mode = 'delegated') => ({
  member: { id, binding: { mode, provider: 'openai', method: 'subscription', connectionId: 'connection-' + id, grantId: 'grant-' + id }, profile: { provider: 'codex', model: 'test' } },
  runtimeConfig: { provider: 'codex', model: 'test' }, notes: [],
  usage: { connectionId: 'connection-' + id, grantId: 'grant-' + id, provider: 'openai', method: 'subscription', status: 'ok', checkedAt: now, source: 'simulated', planType: plan,
    limits: [window(20), window(30, { id: 'weekly', windowDurationSeconds: 604800, resetsAt: '2026-12-05T12:00:00Z' })], overage: null },
})
const request = (candidates = [candidate()]) => ({
  companyId: 'test-company', pool: { id: 'pool', companyId: 'test-company', pluginKey: manifest.id, revision: 1, name: 'Simulation', enabled: true, mode: 'usage_aware', thresholdPercent: 85, members: candidates.map(c => c.member) },
  agentId: 'test-agent', taskKey: 'test-task', memberOrder: ['unauthorized', ...candidates.map(c => c.member.id)], lastMemberId: null, candidates, now,
})

function harness(state = new Map()) {
  const input = new PassThrough(), output = new PassThrough(), pending = new Map(), methods = new Set()
  let config = {}, serial = 0, failState = false
  const worker = startWorkerRpcHost({ plugin, stdin: input, stdout: output, rpcTimeoutMs: 2000 })
  const write = message => input.write(JSON.stringify(message) + '\n')
  const lines = createInterface({ input: output })
  lines.on('line', line => {
    const msg = JSON.parse(line)
    if (msg.method) {
      methods.add(msg.method)
      if (msg.id === undefined) return
      const p = msg.params ?? {}, key = `${p.scopeId}:${p.stateKey}`
      let value = null
      if (msg.method === 'config.get') value = config
      else if (msg.method === 'state.get') {
        if (failState) { write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Simulated failure' } }); return }
        value = state.get(key) ?? null
      } else if (msg.method === 'state.set') state.set(key, p.value)
      else if (!['issues.get', 'events.subscribe'].includes(msg.method)) { write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unexpected host method' } }); return }
      write({ jsonrpc: '2.0', id: msg.id, result: value })
    } else {
      const waiter = pending.get(msg.id)
      if (waiter) { pending.delete(msg.id); clearTimeout(waiter.timer); msg.error ? waiter.reject(Error(msg.error.message)) : waiter.resolve(msg.result) }
    }
  })
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = 'host-' + (++serial)
    const timer = setTimeout(() => { pending.delete(id); reject(Error('RPC timeout ' + method)) }, 4500)
    pending.set(id, { resolve, reject, timer }); write({ jsonrpc: '2.0', id, method, params })
  })
  return { call, methods, setConfig: c => { config = c }, failState: () => { failState = true },
    initialize: () => call('initialize', { manifest, config: {}, instanceInfo: { instanceId: 'simulation', hostVersion: '2026.1117.0' }, apiVersion: 1 }),
    close: () => { worker.stop(); lines.close(); input.destroy(); output.destroy() } }
}
async function run(body, state) {
  const h = harness(state)
  try {
    const init = await h.initialize()
    assert.equal(init.ok, true); assert.ok(init.supportedMethods.includes('routeAiConnection'))
    await body(h)
    for (const m of h.methods) assert.ok(['config.get', 'state.get', 'state.set', 'issues.get', 'events.subscribe'].includes(m), 'Unexpected capability: ' + m)
  } finally { h.close() }
}

test('cold worker defers without selecting any member', async () => {
  const h = harness(); try { assert.equal((await h.call('routeAiConnection', request())).kind, 'exhausted') } finally { h.close() }
})
test('Personal and Business subscription fixtures retain authorized identity', () => run(async h => {
  for (const args of [['personal', 'plus', 'delegated'], ['business', 'business', 'shared']]) {
    const req = request([candidate(...args)]), snapshot = JSON.stringify(req)
    assert.deepEqual(await h.call('routeAiConnection', req), { kind: 'selected', memberId: args[0], skipped: {} })
    assert.equal(JSON.stringify(req), snapshot)
  }
}))
test('API keys, mismatched observations, missing usage, non-Codex profiles defer', () => run(async h => {
  for (const mutate of [c => { c.usage.method = 'api_key' }, c => { c.usage.grantId = 'other' }, c => { c.usage.connectionId = 'other' }, c => { c.member.profile.provider = 'opencode' }, c => { delete c.usage }]) {
    const c = candidate(); mutate(c); assert.equal((await h.call('routeAiConnection', request([c]))).kind, 'exhausted')
  }
}))
test('built worker enforces pool threshold, allowed false, and weekly cap', () => run(async h => {
  const c = candidate(); c.usage.limits = [window(60)]
  const req = request([c]); req.pool.thresholdPercent = 50
  assert.equal((await h.call('routeAiConnection', req)).kind, 'exhausted')
  req.pool.thresholdPercent = 90; assert.equal((await h.call('routeAiConnection', req)).kind, 'selected')
  for (const limits of [[window(20, { allowed: false })], [window(20), window(100, { id: 'weekly', resetsAt: '2026-12-05T12:00:00Z' })]]) {
    c.usage.limits = limits; assert.equal((await h.call('routeAiConnection', request([c]))).kind, 'exhausted')
  }
}))
test('round-robin and missing/exhausted pins never fall back', () => run(async h => {
  let req = request(); req.pool.mode = 'round_robin'
  assert.equal((await h.call('routeAiConnection', req)).kind, 'exhausted')
  req = request([candidate(), candidate('business', 'business', 'shared')]); req.pinnedMemberId = 'missing'
  assert.equal((await h.call('routeAiConnection', req)).kind, 'exhausted')
  req.pinnedMemberId = 'personal'; req.candidates[0].usage.limits = [window(100)]
  assert.equal((await h.call('routeAiConnection', req)).kind, 'exhausted')
}))
test('dry-run rotation honors threshold and never switches a healthy pin', () => run(async h => {
  h.setConfig({ dryRun: true })
  const req = request([candidate(), candidate('business', 'business', 'shared')]); req.lastMemberId = 'personal'
  req.candidates[1].usage.limits = [window(100)]
  assert.equal((await h.call('routeAiConnection', req)).memberId, 'personal')
  req.candidates[1] = candidate('business', 'business', 'shared'); req.pinnedMemberId = 'personal'
  assert.equal((await h.call('routeAiConnection', req)).memberId, 'personal')
}))
test('quota event persists across restart; acknowledgement needs fresh usage', async () => {
  const state = new Map()
  await run(async h => {
    await h.call('onEvent', { event: { eventId: 'e1', eventType: 'agent.run.failed', companyId: 'test-company', entityId: 'run', entityType: 'heartbeat_run', occurredAt: '2026-11-30T11:59:00Z', actorType: 'agent', actorId: 'test-agent', payload: { agentId: 'test-agent', issueId: 'test-task', errorCode: 'provider_quota' } } })
    assert.equal((await h.call('routeAiConnection', request())).kind, 'exhausted')
  }, state)
  await run(async h => {
    assert.equal((await h.call('routeAiConnection', request())).kind, 'exhausted')
    h.setConfig({ cooldownClearedAt: '2026-11-30T11:59:45Z' })
    assert.equal((await h.call('routeAiConnection', request())).kind, 'selected')
    const c = candidate(); c.usage.checkedAt = '2026-11-30T11:59:30Z'
    assert.equal((await h.call('routeAiConnection', request([c]))).kind, 'exhausted')
  }, state)
})
test('state failure defers through the actual SDK bridge', () => run(async h => {
  h.failState(); assert.equal((await h.call('routeAiConnection', request())).kind, 'exhausted')
}))
