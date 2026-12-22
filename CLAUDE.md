<claude_operating_protocol repo="AlchmHackStation" engine="alchm-crucible" version="1.1.0">
  <delegation>Follow `AGENTS.md` in the repository root as the canonical operating contract for Alchm Crucible v1.1.</delegation>
  <quick_commands>
    <cmd order="1">`alchm brief --task &lt;ID&gt;` — Compact &lt;1,200-token session brief with live hygiene, hard invariants, and symbol snippets.</cmd>
    <cmd order="2">`alchm check --agent` — Fast change-aware inner loop with tree-hash receipts.</cmd>
    <cmd order="3">`alchm crosscheck --agent` — Risk-gated blind adversarial verification.</cmd>
    <cmd order="4">`alchm seal --agent` — Atomic full verify + monotonic ratchet + XML handoff compile + clean HEAD receipt.</cmd>
    <cmd order="5">`alchm hooks install` — Installs `.git/hooks/pre-push` with `PATH="$HOME/.bun/bin:$PATH"`.</cmd>
  </quick_commands>
  <verify_gates>`bun run test:crucible`, `bun run lint`, `bun run build`, `alchm verify --pre-push --agent`.</verify_gates>
</claude_operating_protocol>
