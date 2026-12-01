import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Pure policy reproduction on Node 24: no Paperclip server, provider or credential.
// Optional argument: another checkout's repository root (for baseline comparison).
const repository = process.argv[2] ?? fileURLToPath(new URL('../', import.meta.url))
const core = pathToFileURL(resolve(repository, 'src/core') + sep).href
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.startsWith(core)) {
      const source = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (existsSync(source)) return next(source.href, context)
    }
    return next(specifier, context)
  },
})
const { decideRoute } = await import(new URL('decide.ts', core))
const now = new Date('2026-11-30T12:00:00Z')
const window = (percent, extra = {}) => ({ id: 'window', label: 'Window', scope: null, windowSeconds: 18000, resetsAt: '2026-11-30T15:00:00Z', usedPercent: percent, remainingPercent: 100 - percent, limitReached: false, ...extra })
const usage = (...limits) => ({ status: 'ok', checkedAt: now.toISOString(), limits })
const member = (memberId, observed) => ({ memberId, model: 'test', provider: 'codex', usage: observed })
const cases = [
  ['mixed-windows', [member('near-limit', usage(window(95), window(10))), member('healthy', usage(window(40)))], {}],
  ['all-above-threshold', [member('a', usage(window(95))), member('b', usage(window(96)))], {}],
  ['100-percent-without-flag', [member('full', usage(window(100)))], {}],
  ['unknown-usage', [member('unknown', undefined)], {}],
  ['exhausted-pin', [member('pinned', usage(window(100, { limitReached: true })))], { pinnedMemberId: 'pinned' }],
  ['explicit-hard-limits-control', [member('a', usage(window(100, { limitReached: true }))), member('b', usage(window(100, { limitReached: true })))], {}],
]
for (const [name, candidates, pin] of cases) {
  const result = decideRoute({ request: { candidates, memberOrder: candidates.map(c => c.memberId), lastMemberId: null, ...pin }, task: { kind: 'feature', tier: 2, confidence: 1, signals: [] }, memory: new Set(), policy: { floorByTier: { 1: 1, 2: 2, 3: 3 }, modelTier: { test: 2 }, expiryWeight: 0, safetyMarginPercent: 85 }, now })
  console.log(JSON.stringify({ case: name, result }))
}
