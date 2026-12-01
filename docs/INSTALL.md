# Install a reviewed local checkout

The verified target for this correction is Paperclip 2026.1117.0 with Node.js 24.11 or later. Follow the build and staging installation commands in [README](../README.md#install). No npm publication is assumed.

1. Use a separate staging instance with its own database and data directory. Confirm the explicit CLI API target before installing the local checkout.
2. Confirm the experimental connection-router flag is enabled and the plugin is ready.
3. Create a paused pool from existing authorized OpenAI subscription connections. Use Codex profiles, `usage_aware`, and an explicit admission threshold such as 85.
4. Verify ownership, workspace access, model entitlements and provider-side billing controls. Do not copy credentials between instances or workspaces.
5. Enable only after the applicable workload has been authorized. Dry run still routes work and can consume allowance.
6. Preserve active task pins and sessions. Do not switch an exhausted task to another account as a recovery shortcut.

See [quota admission and compatibility](QUOTA-ADMISSION.txt) for cooldown holds, operator clearance, validation limits, and rollback. Supported usage inspection is non-inference; it does not prove an unrelated rate-limit cooldown has ended.
