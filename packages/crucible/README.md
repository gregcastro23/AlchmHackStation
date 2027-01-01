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

## Optional Tier-1 Semantic Commands (TypeSafe Jev 1.16)

Set `TYPESAFE_API_KEY` in your shell or `.env` to enable sub-second, calibrated System One verification and context ranking (all deterministic commands stay offline and backward-compatible when omitted):

```bash
export TYPESAFE_API_KEY="apikey_..."
```

- `crucible crosscheck --models typesafe` — Blind Tier-1 hazard, invariant, and change-scope cascade before escalating to a Tier-2 reasoning council
- `crucible handoff verify --semantic` — Audit `NEXT_SESSION_PROMPT.md` claims against actual git diff and verification receipts (`PASS` / `FAIL` / `ESCALATE`, fail-closed)
- `crucible brief --semantic [--task "<intent>"]` — Two-stage 1-hop AST import/caller recall + Jev role classification (`Edit Targets`, `Contracts & Invariants`, `Verification Targets`, noise pruning, and `contextGap` detection)

Large diffs on `crosscheck` and `handoff verify --semantic` are automatically split across up to 3 parallel Jev windows with a shared `all_windows_manifest` and `--base <A..B>` commit-range auditing.
