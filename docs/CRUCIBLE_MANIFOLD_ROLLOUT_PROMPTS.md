# Alchm Crucible v1.1 — Cross-Repo Manifold Rollout Prompts

Copy the matching `<session_handoff>` XML prompt into a fresh Antigravity, Codex, or Claude Code session inside each repository. All prompts preserve existing dirty worktrees, enforce isolated `~/alchm-work/` branches, and wire `alchm brief` → `alchm check --agent` → `alchm crosscheck --agent` → `alchm seal --agent`.

---

## 1. WhatToEatNext (`alchm.kitchen`)

```xml
<session_handoff version="1.0.0" date="2026-12-22" mission="wten-crucible-v1-rollout" engine="alchm-crucible">
  <metadata>
    <repository>/Users/cookingwithcastro/Desktop/WhatToEatNext-master</repository>
    <base_branch protection="GH013_PR_ONLY">origin/master</base_branch>
    <control_hub>/Users/cookingwithcastro/Desktop/AlchmHackStation</control_hub>
    <hardware_profile>Apple Silicon M5 / 16 GB Unified Memory</hardware_profile>
    <runtime_policy>Bun-strict (bun run ..., bunx ..., bun --bun run dev). Never invoke npm or npx. Global CLI: /Users/cookingwithcastro/.bun/bin/alchm.</runtime_policy>
  </metadata>

  <boot_sequence mandatory="true">
    <step order="1" name="verify_global_cli">Confirm `export PATH="$HOME/.bun/bin:$PATH" &amp;&amp; which alchm` resolves `/Users/cookingwithcastro/.bun/bin/alchm`.</step>
    <step order="2" name="preserve_shared_checkout">Inspect `git status -sb` and `lsof -ti:3000 -ti:5175` (exit 1 = clean). Never commit directly to `master` (GH013 requires PR checks).</step>
    <step order="3" name="isolated_worktree">Run `alchm worktree create crucible-v1-rollout --base origin/master` so work lives under `~/alchm-work/WhatToEatNext-master/crucible-v1-rollout` outside iCloud `~/Desktop`. Verify `.husky/_/` files are present in the worktree.</step>
    <step order="4" name="no_reaudit_rule">Do NOT modify or re-audit completed culinary, physics, baking, butcher, sauce, ESMS, or migration tracks already settled in `NEXT_SESSION_PROMPT.md`.</step>
  </boot_sequence>

  <hard_invariants>
    <invariant id="lossless_cold_archive" mandatory="true">Cold-archiving `NEXT_SESSION_PROMPT.md` (~197.7 KB, 67 tracks) MUST preserve the latest 3 tracks inline, move the older 64 tracks verbatim into `.alchm/history/completed-tracks.xml`, embed `&lt;cold_archive path=".alchm/history/completed-tracks.xml" track_count="64" sha256="..." /&gt;`, and preserve existing `&lt;boot_sequence&gt;`, domain `&lt;hard_invariants&gt;`, `&lt;next_horizon_backlog&gt;` custom objectives, and `&lt;verification_gates&gt;`.</invariant>
    <invariant id="existing_ratchets_untouched" mandatory="true">Do NOT replace or delete `.lint-debt-baseline.json`, `.bare-json-casts-baseline.json`, `.read-json-baseline.json`, or `.route-validation-baseline.json`. Crucible sits alongside them.</invariant>
    <invariant id="cache_gitignore" mandatory="true">Keep `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` git-ignored while tracking `.alchm/baselines/`, `.alchm/history/`, and `.alchm/config.json`.</invariant>
    <invariant id="non_interactive_hook_path" mandatory="true">Ensure `.husky/pre-push` (or chained hook) exports `PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"` before invoking `ALCHM_AGENT=1 alchm verify --pre-push --agent`.</invariant>
  </hard_invariants>

  <next_horizon_backlog priority_ordered="true">
    <objective id="WTEN-CRUCIBLE-1" priority="P0" order="1" name="Add .alchm/config.json Risk Policy &amp; .gitignore Entries">
      <target_files>
        .gitignore
        .alchm/config.json
      </target_files>
      <specification>Ensure `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` are git-ignored. Create `.alchm/config.json` escalating external cross-model council on `database/init/**`, `crates/thermo-core/**`, `public/wasm/**`, `src/app/api/**`, `src/lib/auth/**`, `src/lib/database/**`, `src/lib/economy/**`, `scripts/check-route-sizes.cjs`, and `next.config.*` with `maxLowRiskLines: 150`.</specification>
      <acceptance_command>alchm check --agent</acceptance_command>
    </objective>
    <objective id="WTEN-CRUCIBLE-2" priority="P0" order="2" name="Preview &amp; Apply Lossless Cold-Archive on NEXT_SESSION_PROMPT.md">
      <target_files>
        NEXT_SESSION_PROMPT.md
        .alchm/history/completed-tracks.xml
        .alchm/baselines/crucible-baseline.json
      </target_files>
      <specification>Run `alchm handoff compile --dry-run --json` first and record before/after byte and token savings. Initialize `.alchm/baselines/crucible-baseline.json` via `alchm crucible init --skip-toolchain` (or full scan when idle on 16 GB RAM), apply cold-archive compilation preserving all 67 tracks (64 archived + 3 inline), and verify `alchm handoff verify --json` exits 0 with zero `ARCHIVE_TAMPERED` or `STALE_PATH` errors.</specification>
      <acceptance_command>alchm handoff verify</acceptance_command>
    </objective>
    <objective id="WTEN-CRUCIBLE-3" priority="P1" order="3" name="Wire AGENTS.md, CLAUDE.md &amp; Non-Interactive Pre-Push Hook">
      <target_files>
        AGENTS.md
        CLAUDE.md
        .husky/pre-push
      </target_files>
      <specification>Add concise XML `AGENTS.md` and update `CLAUDE.md` to reference `alchm brief --task &lt;ID&gt;`, `alchm check --agent`, `alchm crosscheck --agent`, and `alchm seal --agent` alongside existing `bun run verify:static` gates. Prepend `export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"` to the pre-push hook.</specification>
      <acceptance_command>alchm seal --agent</acceptance_command>
    </objective>
  </next_horizon_backlog>

  <verification_gates mandatory_before_commit="true">
    <gate order="1">alchm handoff verify</gate>
    <gate order="2">alchm check --agent</gate>
    <gate order="3">alchm seal --agent (on clean committed PR branch)</gate>
    <gate order="4">Open PR targeting `master` (never push directly to `master`)</gate>
  </verification_gates>
</session_handoff>
```

---

## 2. AlchmAgentsSolana (`agents.alchm.kitchen`)

```xml
<session_handoff version="1.0.0" date="2026-12-22" mission="asol-crucible-v1-rollout" engine="alchm-crucible">
  <metadata>
    <repository>/Users/cookingwithcastro/Desktop/AlchmAgentsSolana</repository>
    <base_branch>origin/main</base_branch>
    <control_hub>/Users/cookingwithcastro/Desktop/AlchmHackStation</control_hub>
    <hardware_profile>Apple Silicon M5 / 16 GB Unified Memory</hardware_profile>
    <runtime_policy>Bun-strict (never npm/npx). Global CLI: /Users/cookingwithcastro/.bun/bin/alchm.</runtime_policy>
  </metadata>

  <boot_sequence mandatory="true">
    <step order="1" name="protect_live_codex_work">CRITICAL: The shared checkout at `/Users/cookingwithcastro/Desktop/AlchmAgentsSolana` has active uncommitted files on `codex/fix-dev-consciousness` (`NEXT_SESSION_PROMPT.md`, `app/(app)/gallery/page.tsx`, `app/api/consciousness/batch/route.ts`, `app/api/consciousness/live/route.ts`). Do NOT revert, overwrite, stash, or mix those edits.</step>
    <step order="2" name="isolated_worktree">Run `git fetch origin main &amp;&amp; alchm worktree create crucible-v1-rollout --base origin/main` so all Crucible rollout changes stay cleanly isolated under `~/alchm-work/AlchmAgentsSolana/crucible-v1-rollout`.</step>
    <step order="3" name="no_reaudit_rule">Preserve PR #118 (merged `05fa10ac`, historical agent profiles and inline 3D Court previews) and keep SpacetimeDB Maincloud verification explicitly deferred until credits are restored.</step>
  </boot_sequence>

  <hard_invariants>
    <invariant id="vessel_contract_stability" mandatory="true">Keep `lib/vessel/contract.ts` additive-only and preserve Vessel/Pentacles separation invariants (I1–I7: Pentacles balances live only in Pentacles SpacetimeDB; no ⛤ ledger in ASOL).</invariant>
    <invariant id="high_risk_solana_escalation" mandatory="true">`.alchm/config.json` MUST force external council review on `Anchor.toml`, `Cargo.toml`, `programs/**`, `lib/vessel/contract.ts`, `app/api/**`, `backend/**`, `**/*.sql`, `.env*`, and `src/crucible/**`.</invariant>
    <invariant id="cache_gitignore" mandatory="true">Ignore `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json`; commit `.alchm/baselines/`, `.alchm/history/`, and `.alchm/config.json`.</invariant>
  </hard_invariants>

  <next_horizon_backlog priority_ordered="true">
    <objective id="ASOL-CRUCIBLE-1" priority="P0" order="1" name="Configure .gitignore &amp; .alchm/config.json">
      <target_files>
        .gitignore
        .alchm/config.json
      </target_files>
      <specification>Add `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` to `.gitignore`. Author `.alchm/config.json` covering `Anchor.toml`, `Cargo.toml`, `programs/**`, `lib/vessel/**`, `app/api/**`, `backend/**`, and `scripts/**`.</specification>
      <acceptance_command>alchm check --agent</acceptance_command>
    </objective>
    <objective id="ASOL-CRUCIBLE-2" priority="P0" order="2" name="Initialize Baseline &amp; Upgrade NEXT_SESSION_PROMPT.md to Verified XML">
      <target_files>
        NEXT_SESSION_PROMPT.md
        .alchm/baselines/crucible-baseline.json
      </target_files>
      <specification>Run `alchm crucible init` in the isolated worktree. Upgrade legacy Markdown `NEXT_SESSION_PROMPT.md` (~35.8 KB) into verified XML `&lt;session_handoff&gt;` preserving PR #118 delivered state and the deferred Maincloud verification note, with zero stale paths.</specification>
      <acceptance_command>alchm handoff verify</acceptance_command>
    </objective>
    <objective id="ASOL-CRUCIBLE-3" priority="P1" order="3" name="Add AGENTS.md, Update CLAUDE.md &amp; Install Pre-Push Hook">
      <target_files>
        AGENTS.md
        CLAUDE.md
      </target_files>
      <specification>Add XML `AGENTS.md` (and prepend a concise Crucible v1.1 protocol section to `CLAUDE.md` without deleting existing project rules). Run `alchm hooks install` so `.git/hooks/pre-push` sets `PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"` and runs `ALCHM_AGENT=1 alchm verify --pre-push --agent`.</specification>
      <acceptance_command>alchm hooks status &amp;&amp; alchm seal --agent</acceptance_command>
    </objective>
  </next_horizon_backlog>

  <verification_gates mandatory_before_commit="true">
    <gate order="1">alchm handoff verify</gate>
    <gate order="2">alchm check --agent</gate>
    <gate order="3">alchm seal --agent (after committing in worktree)</gate>
    <gate order="4">alchm verify --pre-push --agent (confirm &lt;50ms receipt hit)</gate>
  </verification_gates>
</session_handoff>
```

---

## 3. Pentacles (`pentacles.alchm.kitchen`)

```xml
<session_handoff version="1.0.0" date="2026-12-22" mission="pentacles-crucible-v1-rollout" engine="alchm-crucible">
  <metadata>
    <repository>/Users/cookingwithcastro/Desktop/Spacetimedbhackathon/Pentacles</repository>
    <base_branch>origin/main</base_branch>
    <control_hub>/Users/cookingwithcastro/Desktop/AlchmHackStation</control_hub>
    <hardware_profile>Apple Silicon M5 / 16 GB Unified Memory</hardware_profile>
    <runtime_policy>Bun-strict (never npm/npx). Global CLI: /Users/cookingwithcastro/.bun/bin/alchm.</runtime_policy>
  </metadata>

  <boot_sequence mandatory="true">
    <step order="1" name="protect_dirty_docs">CRITICAL: The shared checkout at `/Users/cookingwithcastro/Desktop/Spacetimedbhackathon/Pentacles` has uncommitted edits in `docs/AGENT_COURT.md`, `docs/AGENT_RATING_FEED.md`, `docs/NEXT_SESSION_PROMPT.md`, and `docs/PENDING.md`. Do NOT revert or overwrite them.</step>
    <step order="2" name="isolated_worktree">Run `git fetch origin main &amp;&amp; alchm worktree create crucible-v1-rollout --base origin/main` under `~/alchm-work/Pentacles/crucible-v1-rollout`.</step>
    <step order="3" name="preserve_gameplay_specs">Preserve references to all 8 gameplay/architecture docs (`DEMO_SITE_FLOW.md`, `DEMO_TRAINING_LOOP.md`, `MELEE_QUANTITIES.md`, `ZONES_AND_LIVE_PLAY.md`, `BOARD_ROUND_REPLAY.md`, `CARD_INSPECTION.md`, `AGENT_COURT.md`, `HUMAN_MULTIPLAYER.md`) and Pentacle ledger invariants I1–I7.</step>
  </boot_sequence>

  <hard_invariants>
    <invariant id="pentacle_ledger_sovereignty" mandatory="true">Pentacle balances (⛤) live ONLY in Pentacles SpacetimeDB (`server/src/**`). Every debit is a one-shot reducer call per `(sink, reference)`.</invariant>
    <invariant id="high_risk_game_and_chain_escalation" mandatory="true">`.alchm/config.json` MUST escalate external council review on `server/src/**`, `contracts/**`, `Anchor.toml`, `Cargo.toml`, `.env*`, `**/*.sql`, and `src/idl/**`.</invariant>
    <invariant id="cache_gitignore" mandatory="true">Ignore `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json`; commit `.alchm/baselines/`, `.alchm/history/`, and `.alchm/config.json`.</invariant>
  </hard_invariants>

  <next_horizon_backlog priority_ordered="true">
    <objective id="PENTACLES-CRUCIBLE-1" priority="P0" order="1" name="Configure .gitignore &amp; .alchm/config.json">
      <target_files>
        .gitignore
        .alchm/config.json
      </target_files>
      <specification>Ignore `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json`. Add `.alchm/config.json` escalating on `server/src/**`, `contracts/**`, `Anchor.toml`, `Cargo.toml`, `src/idl/**`, and `src/lib/solana*`.</specification>
      <acceptance_command>alchm check --agent</acceptance_command>
    </objective>
    <objective id="PENTACLES-CRUCIBLE-2" priority="P0" order="2" name="Initialize Baseline &amp; Promote Verified Root XML NEXT_SESSION_PROMPT.md">
      <target_files>
        NEXT_SESSION_PROMPT.md
        .alchm/baselines/crucible-baseline.json
      </target_files>
      <specification>Run `alchm crucible init` in the isolated worktree. Migrate key context from `docs/NEXT_SESSION_PROMPT.md` (PR #77 demo-first melee/review/card exploration + 8 doc links) into a verified root XML `NEXT_SESSION_PROMPT.md` so `alchm brief --task &lt;ID&gt;` works uniformly across all 4 Alchm repos.</specification>
      <acceptance_command>alchm handoff verify</acceptance_command>
    </objective>
    <objective id="PENTACLES-CRUCIBLE-3" priority="P1" order="3" name="Add AGENTS.md, CLAUDE.md &amp; Install Pre-Push Hook">
      <target_files>
        AGENTS.md
        CLAUDE.md
      </target_files>
      <specification>Add concise XML `AGENTS.md` and `CLAUDE.md` binding Codex, Antigravity, and Claude Code sessions to `alchm brief` → `alchm worktree` → `alchm check --agent` → `alchm crosscheck --agent` → `alchm seal --agent`. Run `alchm hooks install` so `.git/hooks/pre-push` includes `PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`.</specification>
      <acceptance_command>alchm hooks status &amp;&amp; alchm seal --agent</acceptance_command>
    </objective>
  </next_horizon_backlog>

  <verification_gates mandatory_before_commit="true">
    <gate order="1">alchm handoff verify</gate>
    <gate order="2">alchm check --agent</gate>
    <gate order="3">alchm seal --agent (after committing in worktree)</gate>
    <gate order="4">alchm verify --pre-push --agent (confirm &lt;50ms receipt hit)</gate>
  </verification_gates>
</session_handoff>
```
