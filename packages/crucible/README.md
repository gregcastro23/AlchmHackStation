# @alchm/crucible

Zero-footprint codebase diagnostics, monotonic debt ratchets, token-compressed XML handoffs, and blind cross-model verification — built to sit underneath Claude Code, Codex, Gemini CLI, Cursor, or manual workflows.

## Quick Start (Zero Auth, Read-Only)

```bash
npx @alchm/crucible
# or
bunx @alchm/crucible
```

Leaves `git status` untouched. Ephemeral caches (`verify-receipt.json`, `.tsbuildinfo`, witness proofs) live in `~/.cache/alchm/crucible/<realpath-hash>/` (`XDG_CACHE_HOME` respected).

## Core Commands

- `crucible` / `crucible scan` — 60-second diagnostic + ranked `[+N pts]` prescriptions (`--ci` fails on blockers)
- `crucible brief --fix <boundaries|dead|types|hygiene>` — Emit a `<1,200`-token fix brief for any coding agent
- `crucible init` — Initialize sealed `.alchm/baselines/crucible-baseline.json` + XML `NEXT_SESSION_PROMPT.md`
- `crucible check --agent` — Fast change-aware inner loop with tree-hash receipt caching
- `crucible seal --agent` — Atomic outer loop (verify + monotonic ratchet + handoff + clean-HEAD receipt)
- `crucible login` / `open` / `sync` — Optional device-code login to sync metadata-only telemetry into AlchmHackStation Deck
