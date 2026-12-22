<agent_operating_protocol repo="AlchmHackStation" engine="alchm-crucible" version="1.1.0">
  <runtime_policy mandatory="true">
    <package_manager>Bun-strict (`bun run ...`, `bunx ...`, `bun --bun run dev`). Never invoke `npm` or `npx`.</package_manager>
    <port_hygiene>Check and clear port `5173` (`lsof -ti:5173 | xargs kill -9`) before starting Vite; terminate spawned servers before finishing.</port_hygiene>
    <hardware_budget>Apple Silicon / 16 GB unified memory. Avoid concurrent builds/browsers during full scans.</hardware_budget>
  </runtime_policy>

  <crucible_workflow mandatory="true">
    <step order="1" name="boot_brief">Run `alchm brief --task &lt;ID&gt;` (&lt;1,200 tokens) instead of reading cold archives in `.alchm/history/completed-tracks.xml`.</step>
    <step order="2" name="isolate_worktree">For heavy multi-file work, run `alchm worktree create &lt;slug&gt; --base HEAD` (places worktree under `~/alchm-work/`, outside iCloud `~/Desktop`).</step>
    <step order="3" name="fast_inner_loop">During edits, run `alchm check --agent` (docs-only fast path, diffGuard, changed-file eslint, incremental tsc, tree-hash receipt cache).</step>
    <step order="4" name="risk_gated_crosscheck">Before sealing, run `alchm crosscheck --agent` (uses `$0.00` local verifier on low-risk diffs; escalates to external council on `.alchm/**`, `src/crucible/**`, manifests, `.env*`, SQL, auth/secrets, API routes, Token-2022/PDA code, or &gt;150 lines).</step>
    <step order="5" name="atomic_seal">Close out with `alchm seal --agent` (enforces clean-tree HEAD receipt, monotonic ratchet, and cold-archiving XML `NEXT_SESSION_PROMPT.md` verification).</step>
    <step order="6" name="pre_push_hook">Keep `.git/hooks/pre-push` managed via `alchm hooks install` so non-interactive clients include `$HOME/.bun/bin`.</step>
  </crucible_workflow>

  <hard_invariants>
    <invariant id="machine_owned_baseline" mandatory="true">Never hand-edit `.alchm/baselines/crucible-baseline.json` or `.alchm/history/completed-tracks.xml`. Lock improvements exclusively via `alchm seal --agent` or `alchm ratchet`.</invariant>
    <invariant id="zero_new_debt" mandatory="true">All code under `src/crucible/**`, `src/cli/commands/crucible.ts`, `src/components/AlchmCrucibleDeck.tsx`, `vite.config.ts`, and `scripts/test_crucible_engine.ts` must keep 0 `any`, 0 `as` casts, 0 `!` non-null assertions, and 0 ESLint errors/warnings.</invariant>
    <invariant id="secret_isolation" mandatory="true">Never expose provider API keys or auth tokens to the browser bundle or commit artifacts.</invariant>
  </hard_invariants>
</agent_operating_protocol>
