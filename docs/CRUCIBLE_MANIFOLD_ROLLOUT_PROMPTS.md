# Alchm Crucible v0.1.0 — Cross-Repo Manifold Rollout Prompts

Copy the matching `<session_handoff>` XML prompt into a fresh Antigravity, Codex, or Claude Code session inside each repository.

**What `@alchm/crucible` `v0.1.0` (`~/.bun/bin/alchm` → `AlchmHackStation`) guarantees across all 3 sibling repos:**
- **Portable identity:** Derives `<repository>{repoName}</repository>` from `remote.origin.url` and canonical default `<base_branch>` from `refs/remotes/origin/HEAD` — never stamping `/Users/...`, `/home/...`, or worktree folder slugs into git-tracked handoff or baseline files.
- **Anchored path hygiene:** Preserves repo-relative paths containing `/home/` (e.g., `src/components/home/cuisines/*`) and URLs verbatim while still normalizing and flagging standalone local `/Users/<user>/...` and `/home/<user>/...` leaks.
- **Zero-footprint OS caching:** Routes ephemeral state (`verify-receipt.json`, `tsconfig.tsbuildinfo`, `witness-cache.json`) to `~/.cache/alchm/crucible/<slug>-<sha256(realpath)>/` (honoring `ALCHM_CACHE_DIR` / `XDG_CACHE_HOME` with `os.tmpdir()` fallback) so `git status` stays untouched even before `alchm init`. Keep `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` in `.gitignore` defensively.
- **Leading-flag fallthrough & non-zero prescriptions:** `alchm --agent` and `alchm --json` run read-only `scan` directly, emit only non-zero risk/prescription clauses, and pair axis-bundled `[+N pts]` fixes with `alchm brief --fix <boundaries|dead|types|hygiene>`.
- **Explicit `crosscheck` status:** `alchm crosscheck --agent` reports `status=<ok|local-only|no-credentials|auth-error|runner-error>` and falls back to `local:heuristic-static` when external verifiers fail or lack credentials.

---

## 1. WhatToEatNext (`alchm.kitchen`)

```xml
<session_handoff version="1.1.0" date="2026-12-22" mission="wten-crucible-v1-rollout" engine="alchm-crucible" engine_version="0.1.0">
  <metadata>
    <repository>WhatToEatNext</repository>
    <base_branch protection="GH013_PR_ONLY">master</base_branch>
    <control_hub>AlchmHackStation</control_hub>
    <hardware_profile>Apple Silicon M5 / 16 GB Unified Memory</hardware_profile>
    <runtime_policy>Bun-strict (bun run ..., bunx ..., bun --bun run dev). Never invoke npm or npx. Global CLI: alchm (~/.bun/bin/alchm, @alchm/crucible v0.1.0).</runtime_policy>
  </metadata>

  <boot_sequence mandatory="true">
    <step order="1" name="verify_global_cli">Confirm `export PATH="$HOME/.bun/bin:$PATH" &amp;&amp; which alchm &amp;&amp; alchm --agent` resolves the v0.1.0 global CLI and prints a single `SCAN health=...` line without dirtying `git status`.</step>
    <step order="2" name="workstation_checkout_hint">Local workstation checkout is `/Users/cookingwithcastro/Desktop/WhatToEatNext-master` (do NOT stamp this path into tracked files). Existing PR #1189 worktree lives at `~/alchm-work/WhatToEatNext-master/crucible-v1-rollout` (`crucible/crucible-v1-rollout`, off `origin/master`). Check `lsof -ti:3000 -ti:5175` (exit 1 = clean) and never push directly to `master` (GH013 requires PR checks).</step>
    <step order="3" name="no_reaudit_rule">Do NOT modify or re-audit completed culinary, physics, baking, butcher, sauce, ESMS, or migration tracks already settled in `NEXT_SESSION_PROMPT.md` or `.alchm/history/completed-tracks.xml`.</step>
  </boot_sequence>

  <hard_invariants>
    <invariant id="portable_repo_identity" mandatory="true">Tracked artifacts (`NEXT_SESSION_PROMPT.md`, `.alchm/history/completed-tracks.xml`, `.alchm/baselines/crucible-baseline.json`, `AGENTS.md`, `CLAUDE.md`) MUST use `&lt;repository&gt;WhatToEatNext&lt;/repository&gt;` and `&lt;base_branch&gt;master&lt;/base_branch&gt;` with zero standalone `/Users/`, `/home/`, or `crucible-v1-rollout` strings, while preserving repo-relative `src/components/home/cuisines/*` paths verbatim.</invariant>
    <invariant id="lossless_cold_archive" mandatory="true">Cold-archiving `NEXT_SESSION_PROMPT.md` (~204 KB → ~37 KB, ~41.7K tokens saved) MUST keep the latest 3 tracks inline, preserve all older tracks verbatim in `.alchm/history/completed-tracks.xml` with `repo="WhatToEatNext"`, embed `&lt;cold_archive path=".alchm/history/completed-tracks.xml" track_count="..." sha256="..." /&gt;`, and preserve `&lt;boot_sequence&gt;`, domain `&lt;hard_invariants&gt;`, `&lt;next_horizon_backlog&gt;`, and `&lt;verification_gates&gt;`.</invariant>
    <invariant id="existing_ratchets_untouched" mandatory="true">Do NOT replace or delete `.lint-debt-baseline.json`, `.bare-json-casts-baseline.json`, `.read-json-baseline.json`, or `.route-validation-baseline.json`. Crucible sits alongside them.</invariant>
    <invariant id="os_cache_and_defensive_gitignore" mandatory="true">v0.1.0 writes ephemeral caches to `~/.cache/alchm/crucible/...`. Keep `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` in `.gitignore` defensively while tracking `.alchm/baselines/`, `.alchm/history/`, and `.alchm/config.json`.</invariant>
    <invariant id="non_interactive_hook_path" mandatory="true">Ensure `.husky/pre-push` exports `PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"` before invoking `ALCHM_AGENT=1 alchm verify --pre-push --agent`.</invariant>
  </hard_invariants>

  <completed_state do_not_reaudit="true">
    <track id="PR-1189-DRAFT" name="Initial Crucible v1.1 Rollout Branch">
      <item>Isolated worktree created at `~/alchm-work/WhatToEatNext-master/crucible-v1-rollout` (`345a3914`), PR #1189 open against `master`.</item>
      <item>All 14/14 non-skipped CI and Monica Integrity checks passed on the initial draft; `.lint-debt-baseline.json` and sibling WTEN ratchets remained untouched.</item>
    </track>
  </completed_state>

  <next_horizon_backlog priority_ordered="true">
    <objective id="WTEN-CRUCIBLE-1" priority="P0" order="1" name="Calibrate .alchm/config.json &amp; Defensive .gitignore">
      <target_files>
        .gitignore
        .alchm/config.json
      </target_files>
      <specification>Ensure `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` remain git-ignored defensively. Update `.alchm/config.json` with `maxLowRiskLines: 150`, high-risk globs (`database/init/**`, `crates/thermo-core/**`, `public/wasm/**`, `src/app/api/**`, `src/lib/auth/**`, `src/lib/database/**`, `src/lib/economy/**`, `scripts/check-route-sizes.cjs`, `next.config.*`), `migrations: { uniquePrefixFloor: 105, legacyAllowlist: [...] }` for historical SQL files, and `deadModules: { entryGlobs, excludeGlobs }` only as needed beyond `tsconfig.json`.</specification>
      <acceptance_command>alchm check --agent</acceptance_command>
    </objective>
    <objective id="WTEN-CRUCIBLE-2" priority="P0" order="2" name="Re-Compile Portable Cold Archive &amp; Re-Seal Baseline (Option 1)">
      <target_files>
        NEXT_SESSION_PROMPT.md
        .alchm/history/completed-tracks.xml
        .alchm/baselines/crucible-baseline.json
      </target_files>
      <specification>Run `alchm handoff compile --dry-run --json` to confirm portable `&lt;repository&gt;WhatToEatNext&lt;/repository&gt;`, `&lt;base_branch&gt;master&lt;/base_branch&gt;`, and verbatim `src/components/home/cuisines/*` preservation. Re-compile `NEXT_SESSION_PROMPT.md` + `.alchm/history/completed-tracks.xml`, refresh `.alchm/baselines/crucible-baseline.json` (calibrated `deadModules`, `wireJsonCasts` vs `jsonParseCasts`, density-normalized health), and confirm `alchm handoff verify --json` exits 0 with zero `ARCHIVE_TAMPERED` or `STALE_PATH` errors.</specification>
      <acceptance_command>alchm handoff verify --json</acceptance_command>
    </objective>
    <objective id="WTEN-CRUCIBLE-3" priority="P1" order="3" name="Verify AGENTS.md, CLAUDE.md, Pre-Push Hook &amp; Merge PR #1189">
      <target_files>
        AGENTS.md
        CLAUDE.md
        .husky/pre-push
      </target_files>
      <specification>Confirm `AGENTS.md`, `CLAUDE.md`, and `.husky/pre-push` reference v0.1.0 commands (`alchm --agent`, `alchm brief --fix &lt;axis&gt;`, `alchm check --agent`, `alchm crosscheck --agent`, `alchm seal --agent`) with zero hardcoded local home paths. Commit on `crucible/crucible-v1-rollout`, seal, verify pre-push receipt (&lt;50ms), push PR #1189, merge after CI turns green, and tear down `~/alchm-work/WhatToEatNext-master/crucible-v1-rollout`.</specification>
      <acceptance_command>alchm seal --agent &amp;&amp; alchm verify --pre-push --agent</acceptance_command>
    </objective>
  </next_horizon_backlog>

  <verification_gates mandatory_before_commit="true">
    <gate order="1">alchm --agent</gate>
    <gate order="2">alchm handoff verify --json</gate>
    <gate order="3">git grep -nE '(^|[^A-Za-z0-9_./:-])(/Users/|/home/|crucible-v1-rollout)' -- NEXT_SESSION_PROMPT.md AGENTS.md CLAUDE.md .alchm/config.json .husky/pre-push .alchm/history/completed-tracks.xml .alchm/baselines/crucible-baseline.json (must return no matches, exit 1)</gate>
    <gate order="4">alchm check --agent &amp;&amp; alchm crosscheck --agent</gate>
    <gate order="5">alchm seal --agent &amp;&amp; alchm verify --pre-push --agent (after clean commit on PR branch; confirm &lt;50ms receipt hit before pushing PR #1189)</gate>
  </verification_gates>
</session_handoff>
```

---

## 2. AlchmAgentsSolana (`agents.alchm.kitchen`)

```xml
<session_handoff version="1.1.0" date="2026-12-22" mission="asol-crucible-v1-rollout" engine="alchm-crucible" engine_version="0.1.0">
  <metadata>
    <repository>AlchmAgentsSolana</repository>
    <base_branch>main</base_branch>
    <control_hub>AlchmHackStation</control_hub>
    <hardware_profile>Apple Silicon M5 / 16 GB Unified Memory</hardware_profile>
    <runtime_policy>Bun-strict (never npm/npx). Global CLI: alchm (~/.bun/bin/alchm, @alchm/crucible v0.1.0).</runtime_policy>
  </metadata>

  <boot_sequence mandatory="true">
    <step order="1" name="verify_global_cli">Confirm `export PATH="$HOME/.bun/bin:$PATH" &amp;&amp; which alchm &amp;&amp; alchm --agent` resolves the v0.1.0 global CLI and leaves `git status` clean (caches live in `~/.cache/alchm/crucible/...`).</step>
    <step order="2" name="protect_live_codex_work">CRITICAL: Local workstation checkout is `/Users/cookingwithcastro/Desktop/AlchmAgentsSolana` (do NOT stamp this path into tracked files). It has active uncommitted edits on `codex/fix-dev-consciousness` (`NEXT_SESSION_PROMPT.md`, `app/(app)/gallery/page.tsx`, `app/api/consciousness/batch/route.ts`, `app/api/consciousness/live/route.ts`). Do NOT revert, overwrite, stash, or mix those edits.</step>
    <step order="3" name="remove_stray_pre_v010_cache">After confirming `git status --porcelain -- .alchm` shows only untracked pre-v0.1.0 cache files in the shared Desktop checkout, remove the stale dir (`rm -rf ~/Desktop/AlchmAgentsSolana/.alchm`). Under v0.1.0 OS caching it will not return.</step>
    <step order="4" name="isolated_worktree">Work strictly inside `~/alchm-work/AlchmAgentsSolana/crucible-v1-rollout` (reuse existing unpushed rollout commit `745e9a4` if present, or run `git fetch origin main &amp;&amp; alchm worktree create crucible-v1-rollout --base origin/main`).</step>
  </boot_sequence>

  <hard_invariants>
    <invariant id="portable_repo_identity" mandatory="true">Tracked artifacts (`NEXT_SESSION_PROMPT.md`, `.alchm/baselines/crucible-baseline.json`, `AGENTS.md`, `CLAUDE.md`) MUST use `&lt;repository&gt;AlchmAgentsSolana&lt;/repository&gt;` and `&lt;base_branch&gt;main&lt;/base_branch&gt;` with zero standalone `/Users/`, `/home/`, or `crucible-v1-rollout` strings.</invariant>
    <invariant id="vessel_contract_stability" mandatory="true">Keep `lib/vessel/contract.ts` additive-only and preserve Vessel/Pentacles separation invariants (I1–I7: Pentacles balances live only in Pentacles SpacetimeDB; no ⛤ ledger in ASOL).</invariant>
    <invariant id="high_risk_solana_escalation" mandatory="true">`.alchm/config.json` MUST force external council review on `Anchor.toml`, `Cargo.toml`, `programs/**`, `lib/vessel/contract.ts`, `app/api/**`, `backend/**`, `**/*.sql`, `.env*`, and `src/crucible/**`.</invariant>
    <invariant id="os_cache_and_defensive_gitignore" mandatory="true">v0.1.0 stores ephemeral caches in `~/.cache/alchm/crucible/...`. Keep `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` in `.gitignore` defensively; track `.alchm/baselines/`, `.alchm/history/`, and `.alchm/config.json`.</invariant>
  </hard_invariants>

  <completed_state do_not_reaudit="true">
    <track id="PR-118" name="Historical Agent Profiles &amp; Inline 3D Court Previews">
      <item>Merged `05fa10ac` (PR #118); preserve as settled state.</item>
      <item>SpacetimeDB Maincloud verification remains explicitly deferred until credits are restored.</item>
    </track>
  </completed_state>

  <next_horizon_backlog priority_ordered="true">
    <objective id="ASOL-CRUCIBLE-1" priority="P0" order="1" name="Verify Defensive .gitignore &amp; .alchm/config.json">
      <target_files>
        .gitignore
        .alchm/config.json
      </target_files>
      <specification>Confirm `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` are git-ignored defensively. Confirm `.alchm/config.json` covers `Anchor.toml`, `Cargo.toml`, `programs/**`, `lib/vessel/**`, `app/api/**`, `backend/**`, and `scripts/**`.</specification>
      <acceptance_command>alchm check --agent</acceptance_command>
    </objective>
    <objective id="ASOL-CRUCIBLE-2" priority="P0" order="2" name="Re-Compile Portable XML NEXT_SESSION_PROMPT.md &amp; Re-Seal Baseline">
      <target_files>
        NEXT_SESSION_PROMPT.md
        .alchm/baselines/crucible-baseline.json
      </target_files>
      <specification>Run `alchm crucible init` (or `alchm handoff compile` if already initialized) under v0.1.0 in the isolated worktree so `&lt;repository&gt;AlchmAgentsSolana&lt;/repository&gt;` and `&lt;base_branch&gt;main&lt;/base_branch&gt;` are portable, PR #118 and the deferred Maincloud note are preserved, and `alchm handoff verify --json` exits 0 with zero stale paths.</specification>
      <acceptance_command>alchm handoff verify --json</acceptance_command>
    </objective>
    <objective id="ASOL-CRUCIBLE-3" priority="P1" order="3" name="Align AGENTS.md, CLAUDE.md, Pre-Push Hook &amp; Push PR">
      <target_files>
        AGENTS.md
        CLAUDE.md
      </target_files>
      <specification>Confirm XML `AGENTS.md` and `CLAUDE.md` reference `alchm --agent`, `alchm brief --fix &lt;axis&gt;`, `alchm check --agent`, `alchm crosscheck --agent`, and `alchm seal --agent` without deleting existing rules. Run `alchm hooks install`, amend/commit the rollout branch (`745e9a4` if reusing), seal, verify &lt;50ms pre-push receipt, and push the PR branch.</specification>
      <acceptance_command>alchm hooks status &amp;&amp; alchm seal --agent</acceptance_command>
    </objective>
  </next_horizon_backlog>

  <verification_gates mandatory_before_commit="true">
    <gate order="1">alchm --agent</gate>
    <gate order="2">alchm handoff verify --json</gate>
    <gate order="3">git grep -nE '(^|[^A-Za-z0-9_./:-])(/Users/|/home/|crucible-v1-rollout)' -- NEXT_SESSION_PROMPT.md AGENTS.md CLAUDE.md .alchm/config.json .husky/pre-push .alchm/history/completed-tracks.xml .alchm/baselines/crucible-baseline.json (must return no matches, exit 1)</gate>
    <gate order="4">alchm check --agent &amp;&amp; alchm crosscheck --agent</gate>
    <gate order="5">alchm seal --agent &amp;&amp; alchm verify --pre-push --agent (after committing in worktree; confirm &lt;50ms receipt hit before pushing PR)</gate>
  </verification_gates>
</session_handoff>
```

---

## 3. Pentacles (`pentacles.alchm.kitchen`)

```xml
<session_handoff version="1.1.0" date="2026-12-22" mission="pentacles-crucible-v1-rollout" engine="alchm-crucible" engine_version="0.1.0">
  <metadata>
    <repository>Pentacles</repository>
    <base_branch>main</base_branch>
    <control_hub>AlchmHackStation</control_hub>
    <hardware_profile>Apple Silicon M5 / 16 GB Unified Memory</hardware_profile>
    <runtime_policy>Bun-strict (never npm/npx). Global CLI: alchm (~/.bun/bin/alchm, @alchm/crucible v0.1.0).</runtime_policy>
  </metadata>

  <boot_sequence mandatory="true">
    <step order="1" name="verify_global_cli">Confirm `export PATH="$HOME/.bun/bin:$PATH" &amp;&amp; which alchm &amp;&amp; alchm --agent` resolves `@alchm/crucible` v0.1.0 and leaves `git status` untouched (ephemeral caches go to `~/.cache/alchm/crucible/...`).</step>
    <step order="2" name="protect_dirty_docs">CRITICAL: Local workstation checkout is `/Users/cookingwithcastro/Desktop/Spacetimedbhackathon/Pentacles` (do NOT stamp this path into tracked files). It has uncommitted edits in `docs/AGENT_COURT.md`, `docs/AGENT_RATING_FEED.md`, `docs/NEXT_SESSION_PROMPT.md`, and `docs/PENDING.md`. Do NOT revert or overwrite them.</step>
    <step order="3" name="isolated_worktree">Run `git fetch origin main &amp;&amp; alchm worktree create crucible-v1-rollout --base origin/main` under `~/alchm-work/Pentacles/crucible-v1-rollout` (outside iCloud `~/Desktop`).</step>
    <step order="4" name="preserve_gameplay_specs">Preserve references to all 8 gameplay/architecture docs (`DEMO_SITE_FLOW.md`, `DEMO_TRAINING_LOOP.md`, `MELEE_QUANTITIES.md`, `ZONES_AND_LIVE_PLAY.md`, `BOARD_ROUND_REPLAY.md`, `CARD_INSPECTION.md`, `AGENT_COURT.md`, `HUMAN_MULTIPLAYER.md`) and Pentacle ledger invariants I1–I7.</step>
  </boot_sequence>

  <hard_invariants>
    <invariant id="portable_repo_identity" mandatory="true">Tracked artifacts (`NEXT_SESSION_PROMPT.md`, `.alchm/baselines/crucible-baseline.json`, `AGENTS.md`, `CLAUDE.md`) MUST use `&lt;repository&gt;Pentacles&lt;/repository&gt;` and `&lt;base_branch&gt;main&lt;/base_branch&gt;` with zero standalone `/Users/`, `/home/`, or `crucible-v1-rollout` strings.</invariant>
    <invariant id="pentacle_ledger_sovereignty" mandatory="true">Pentacle balances (⛤) live ONLY in Pentacles SpacetimeDB (`server/src/**`). Every debit is a one-shot reducer call per `(sink, reference)`.</invariant>
    <invariant id="high_risk_game_and_chain_escalation" mandatory="true">`.alchm/config.json` MUST escalate external council review on `server/src/**`, `contracts/**`, `Anchor.toml`, `Cargo.toml`, `.env*`, `**/*.sql`, `src/idl/**`, and `src/lib/solana*`.</invariant>
    <invariant id="os_cache_and_defensive_gitignore" mandatory="true">v0.1.0 stores ephemeral caches in `~/.cache/alchm/crucible/...`. Keep `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` in `.gitignore` defensively; track `.alchm/baselines/`, `.alchm/history/`, and `.alchm/config.json`.</invariant>
  </hard_invariants>

  <completed_state do_not_reaudit="true">
    <track id="PR-77" name="Demo-First Melee, Review &amp; Card Exploration">
      <item>Settled gameplay/architecture specifications in `docs/` (`PR #77`); preserve links to all 8 core docs without rewriting them.</item>
    </track>
  </completed_state>

  <next_horizon_backlog priority_ordered="true">
    <objective id="PENTACLES-CRUCIBLE-1" priority="P0" order="1" name="Configure Defensive .gitignore &amp; .alchm/config.json">
      <target_files>
        .gitignore
        .alchm/config.json
      </target_files>
      <specification>Add `.alchm/cache/`, `.alchm/runs/`, and `.alchm/workspaces.json` to `.gitignore` defensively. Add `.alchm/config.json` with `maxLowRiskLines: 150`, high-risk globs (`server/src/**`, `contracts/**`, `Anchor.toml`, `Cargo.toml`, `.env*`, `**/*.sql`, `src/idl/**`, `src/lib/solana*`), and optional `deadModules: { entryGlobs, excludeGlobs }` if generated SpacetimeDB bindings need root/exclude calibration.</specification>
      <acceptance_command>alchm check --agent</acceptance_command>
    </objective>
    <objective id="PENTACLES-CRUCIBLE-2" priority="P0" order="2" name="Initialize Baseline &amp; Promote Portable Root XML NEXT_SESSION_PROMPT.md">
      <target_files>
        NEXT_SESSION_PROMPT.md
        .alchm/baselines/crucible-baseline.json
      </target_files>
      <specification>Run `alchm crucible init` in the isolated worktree (single v0.1.0 pass). Migrate key context from `docs/NEXT_SESSION_PROMPT.md` (PR #77 + 8 gameplay doc links + I1–I7 invariants) into portable root XML `NEXT_SESSION_PROMPT.md` (`&lt;repository&gt;Pentacles&lt;/repository&gt;`, `&lt;base_branch&gt;main&lt;/base_branch&gt;`) so `alchm brief --task &lt;ID&gt;` and `alchm brief --fix &lt;axis&gt;` work uniformly across all 4 Alchm repos.</specification>
      <acceptance_command>alchm handoff verify --json</acceptance_command>
    </objective>
    <objective id="PENTACLES-CRUCIBLE-3" priority="P1" order="3" name="Add AGENTS.md, CLAUDE.md &amp; Install Non-Interactive Pre-Push Hook">
      <target_files>
        AGENTS.md
        CLAUDE.md
      </target_files>
      <specification>Add concise XML `AGENTS.md` and `CLAUDE.md` binding Codex, Antigravity, and Claude Code sessions to `alchm --agent` → `alchm brief` → `alchm worktree` → `alchm check --agent` → `alchm crosscheck --agent` → `alchm seal --agent`. Run `alchm hooks install` so `.git/hooks/pre-push` includes `PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`.</specification>
      <acceptance_command>alchm hooks status &amp;&amp; alchm seal --agent</acceptance_command>
    </objective>
  </next_horizon_backlog>

  <verification_gates mandatory_before_commit="true">
    <gate order="1">alchm --agent</gate>
    <gate order="2">alchm handoff verify --json</gate>
    <gate order="3">git grep -nE '(^|[^A-Za-z0-9_./:-])(/Users/|/home/|crucible-v1-rollout)' -- NEXT_SESSION_PROMPT.md AGENTS.md CLAUDE.md .alchm/config.json .husky/pre-push .alchm/history/completed-tracks.xml .alchm/baselines/crucible-baseline.json (must return no matches, exit 1)</gate>
    <gate order="4">alchm check --agent &amp;&amp; alchm crosscheck --agent</gate>
    <gate order="5">alchm seal --agent &amp;&amp; alchm verify --pre-push --agent (after committing in worktree; confirm &lt;50ms receipt hit before pushing PR)</gate>
  </verification_gates>
</session_handoff>
```
