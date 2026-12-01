# Smart Router for Paperclip

A router plugin for [Paperclip](https://paperclip.ing). Paperclip gives an agent a **pool** of AI accounts. This plugin decides which account and model each new task gets, and writes down why.

Paperclip provides the connection-pool host contract. This plugin supplies task classification and account selection. See [quota admission and compatibility](docs/QUOTA-ADMISSION.txt) for the strict subscription policy and cooldown limitations, and [deterministic reproductions](docs/QUOTA-REGRESSIONS.txt) for the baseline defects.

## What it looks at

**The task, classified locally.** A weighted read of the issue title and description, across scope, architecture, security, debugging, design, constraints and imperatives. No model call, no network, under a millisecond.

**How firm that read is.** The classifier returns a confidence derived from how close the task sits to a tier boundary. `tier 2 · borderline` means the task could reasonably have been tier 1 or 3; the page says so instead of pretending certainty.

**Allowance, when the host can see it.** Where Paperclip reports subscription usage for an account, allowance that resets soon is cheaper to spend, because the alternative is losing it. This build requires fresh, applicable usage from an authorized OpenAI subscription connection. Missing, stale, unsupported, or incomplete observations defer admission. Generic gateways and API-key connections are excluded.

**Recent rejections.** A member that produced a deterministic request rejection is held back for new tasks on that task signature. Quota and rate-limit failures conservatively hold new router admissions for the company until verified operator clearance. The host event does not identify the affected connection or report a structured cooldown time.

**Fairness.** Ties rotate through the pool rather than pinning every task to the first account.

## What it writes down

Every decision lands on a **Smart Router** page inside Paperclip:

- **Pool standing** first, because a held-back member is the only thing here that is actionable. Each account's model, its standing, how many decisions it has served, its share of them, and when it was last used, with the time it becomes eligible again.
- **Decisions** newest first, led by the task that was routed rather than the model that answered it, because the task is what a person recognises. Each row expands in place to show the member that was chosen, the task tier and how confident that read was, a plain sentence for every member passed over, and any deviation worth stating.
- **Repair.** Records written before titles, labels, and confidence were stored are enriched at read time from the host, so the page never shows a raw id or a bare UUID where a task name belongs. Nothing in storage is rewritten.

It follows the host theme, light or dark, by reading Paperclip's own CSS tokens. The logo is the product's real mark, and its colors are picked per theme against measured contrast so it stays legible on both.

The page is the product. If the router cannot explain a choice, the choice should not be made.

## What it will not do

- **Reroute a task Paperclip has already pinned.** Pinning is the host's session-continuity rule. An exhausted or unavailable pin waits on that account; investigate its access without resetting the session or moving the pin.
- **Switch models inside an account.** A pool member is one account with one model. Choosing a model means choosing the member that has it.
- **Fail a task to protect a rule.** When no member reaches the tier floor, the router uses the nearest and records the deviation. A pool with unknown model names still routes.
- **Return `exhausted` on a guess.** That result defers the task until a reset time, so it is only returned when every candidate's usage was observed and blocked.

## Install

Tested against Paperclip **2026.1117.0**, with Node.js **24.11+** required. The experimental router contract can change; revalidate before using a different host release. The manifest declares a minimum host of 2026.1117.0.

Build and test a reviewed checkout:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run verify
```

Use a separate staging instance first and confirm the CLI target before installing the absolute local path. No npm release is assumed:

```sh
paperclipai plugin target --api-base http://127.0.0.1:STAGING_PORT
paperclipai plugin install /absolute/path/to/reviewed-checkout --local --api-base http://127.0.0.1:STAGING_PORT
```

Replace the staging port placeholder. Create a paused Smart Router pool from existing authorized OpenAI subscription connections, use Codex profiles, select `usage_aware`, and set `thresholdPercent` explicitly (for example 85). Enable only after reviewing the documented limits and authorizing any live workload. Dry run still routes work and can consume usage.

## Supported connections

This correction intentionally admits only OpenAI subscription connections on the Codex harness. Each observation must match its authorized connection and grant. Personal and Business subscription metadata are covered by tests. Actual model entitlement and workspace policy remain provider- and account-specific. API-key connections, generic gateways, paid-overage capacity and unrelated code-review allowance are not used as ordinary task capacity.

## Configuration

Settings, per company. After a provider quota/rate-limit hold, `cooldownClearedAt` is an explicit operator acknowledgement after verifying provider clearance; it never replaces fresh post-clearance usage. See the [policy notes](docs/QUOTA-ADMISSION.txt).

| Setting | Default | Meaning |
|---|---|---|
| Dry run | off | Record decisions and rotate among eligible subscriptions; admission limits and pins still apply. |
| Safety margin | 85 | Fallback strict threshold; the pool thresholdPercent is authoritative. All applicable windows must be below it. |
| Hold a rejecting member back | 30 minutes | How long a deterministic rejection keeps a member out of new tasks. |
| Weight for expiring allowance | 1 | How strongly a soon-to-reset window discounts a member. |
| Model tier floor | 1 / 2 / 3 | The model tier each task tier requires. |
| Model tier overrides | seeded | Add tiers for models the plugin does not know. Unknown models are tier 2. |

## Development

```bash
pnpm install && pnpm test && pnpm run build
```

The decision core in `src/core/` imports nothing from the host and is tested on its own: `classify` (weighted task tiers with confidence), `windows` (usage to a cost proxy or an honest unknown), `score` (ranking and every skip reason), `decide` (pinned, unavailable, exhausted), `store` and `failures` (bounded history and rejection memory).

The classifier and failure handling were designed against two MIT routers, [ClawRouter](https://github.com/BlockRunAI/ClawRouter) and [LLMRouter](https://github.com/ulab-uiuc/LLMRouter), taking their weighted-dimension scoring and confidence model, and deliberately fixing their flat simplicity penalty and retry-the-same-model behavior. `docs/DESIGN.md` records the reasoning.

MIT. Upstream authorship and copyright are preserved.
