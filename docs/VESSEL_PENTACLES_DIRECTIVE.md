# Directive: one Vessel, with pentacles kept apart from the Kitchen

**Written:** 2026-10-03, against WTEN `bfa1cdec`, ASOL `1a2b2cdd`, Pentacles `43bb44f0`, HackStation `a7fcee3a`.
**Executes from:** AlchmHackStation, the hub over ASOL (`gregcastro23/alchm-agents-solana`), Pentacles (`gregcastro23/Pentacles`) and this repo. WTEN changes go in WTEN PRs.
**Background:** read `docs/ALCHM_VESSEL.md`, `docs/PHASE4_ECONOMY_AND_PENTACLES_PLAN.md` and `docs/PHASE4_STEERING_ADDENDUM.md` on `origin/main`. Where they conflict, this directive wins.
**First step:** commit this file to `docs/VESSEL_PENTACLES_DIRECTIVE.md` on your first branch. It was written into the local checkout's root, untracked.

---

## 0. Owner rulings

**2026-09-29:**
1. **Pentacles are separate from the Kitchen.** Pentacles (⛤) are their own quantity, and only the Pentacles game holds them. alchm.kitchen (WTEN) never holds, prices or spends them.
2. **Pentacles are spent only on the agents site and in the Pentacles game.** This supersedes addendum P7 ("no pentacle-priced items in V1").
3. **The Vessel is one treasury shared by WTEN, the agents site and Pentacles.** It contains pentacles, and they convert to Spirit, Essence, Matter and Substance (ESMS) at a rate set by **the user's chart and the moment of conversion**.

**Still standing:**
- `yield_claim` stays refused at WTEN (2026-09-29): the agents-daily-yield cron already pays that baseline.
- The premium tier is retired; ESMS is the only unlock (2026-09-28).
- Kitchen achievements pay ESMS directly and never pentacles (addendum, 2026-09-17).

## 1. Four verbs, never mixed

| Verb | What moves | Where | Against whom |
|---|---|---|---|
| **Convert** | ⛤ of one element ↔ ESMS of the same element | Agents-site Vessel widget and Pentacles drawer | The house, at the chart × moment rate (this directive) |
| **Swap** | ESMS coin A → ESMS coin B | WTEN `/api/economy/swap`, and automatically inside payments (Swapping Bridge) | The house, at index parity, no spread (WTEN ADR-017) |
| **Transmute** | ESMS ↔ ESMS between two practitioners | WTEN Transmutation Circle `/feed?tab=transmute`; agents use `sync-transmute` | Another practitioner (WTEN ADR-018) |
| **Spend ⛤** | Pentacles out | Pentacles reducers only: in the game, or from the agents site through a reducer | The game |

The Vessel's **Transmute** button already opens the Circle (HackStation #9, Pentacles #68, ASOL #54). **Convert** is its own button. Never route a conversion through the Circle or the bridge.

## 2. Invariants

Each one needs a test that fails under a named mutation.

- **I1. Pentacle balances live only in Pentacles SpacetimeDB.** No other database holds a pentacle balance or ledger row. ASOL and HackStation may cache a read for display, labelled with its source and time.
- **I2. WTEN sees only the ESMS legs of a conversion:**
  - `sync-credit` with `pentacle_conversion`;
  - `sync-debit` for ESMS → ⛤;
  - `sync-credit` with `pentacle_conversion_refund`, capped at the matching debit (WTEN #930).

  No WTEN screen offers to spend or convert ⛤; WTEN's Vessel view links out.
- **I3. Every pentacle debit is a Pentacles reducer call**, written to the pentacle ledger with a sink and a reference id, and one-shot per (sink, reference). ASOL keeps no ⛤ ledger of its own.
- **I4. Conversion rules:**
  - same element only, output floored;
  - one rate implementation, and the quote pins every input;
  - it refuses while the index is degraded, unavailable, or older than its current 60-second bucket.
- **I5. No round trip a user can plan gains anything.** For every element and every pair of instants a user can choose, ⛤ → ESMS → ⛤ and ESMS → ⛤ → ESMS return at most the input. This includes free element hops through the zero-spread bridge. Prove it by simulating the best adversary over a year of real index samples (§4).
- **I6. One Vessel contract.** It lives in ASOL `lib/vessel/contract.ts` and changes only additively. Every surface validates the same golden fixture and uses the same labels.
- **I7. Surfaces are honest.** Anything unknown renders as null or "unavailable", never an estimate.

## 3. Where things stand (verified 2026-10-03)

### Pentacles
- **No pentacle ledger exists:**
  - no `pentacle_balance` or `pentacle_entry` tables;
  - no `pentacle_gate` table;
  - no conversion reducers, on `main` or on any of the 30 branches.

  The game currency still lives in `jing_pool.esms` and `pillar_pool.esms`, which share one ESMS unit since #67.
- **The local checkout `~/Desktop/Spacetimedbhackathon/Pentacles` is stale:** it's on `main` at `20c4234` (#41), and git there is slow because of iCloud. Don't build from it.

### ASOL: the conversion pipeline exists but can't complete
- **The rate formula exists.** `lib/pentacles/rate.ts` implements V1: `G_MIN = 0.85`, floored output, gate allowed in `[G_MIN, 1]`.
- **Every conversion fails at its first step.** `executeConversionQuote` (`lib/pentacles/service.ts`) calls four reducers that don't exist.
  - **⛤ → ESMS** fails at escrow.
  - **ESMS → ⛤** first debits WTEN, then fails to credit pentacles, then sends a refund that needs WTEN #930.
- **Wrong identity.** `service.ts:250` sets `quote.identity` to the verified Solana **wallet address**, but the reducers take a **SpacetimeDB identity**. The Vessel summary resolves that identity separately (`lib/vessel/summary.ts:109`).
- **Users can re-roll their gate:**
  - `resolveUserNatalGate(userId)` is called without an identity (`service.ts:166`), so it never reads `pentacle_gate`. It falls back to ASOL's editable `user_natal_charts` (`isImmutable: false`).
  - It also interpolates the identity into SpacetimeDB SQL as a string literal (`natal-gate.ts:89`).
- **Freshness is too loose.** Quotes accept an index up to 10 minutes old and stay valid to bucket + 10 minutes. The oracle bucket is 60 seconds.
- **Daily caps aren't enforced.** `MAX_DAILY_PENTACLE_CONVERT_ATOMS` and `MAX_DAILY_ESMS_CONVERT_ATOMS` (`service.ts:25-26`) are defined and never read.
- **Replay protection is per instance.** It's an in-memory `Set` (`service.ts:56`), so each serverless instance has its own.
- **Kitchen refusals are classified by error text.** WTEN's 400 "Missing required fields" and its 404 `user_not_found` both read as "uncertain". Classify by HTTP status instead.
- **The refund result is ignored.** The player is told the debit was compensated whatever WTEN answered.
- **Conversions auto-swap.** The ESMS → ⛤ `sync-debit` call sends no `autoSwap: false`. Since WTEN #934, a short coin is funded by swapping the user's other coins at zero spread, which quietly turns a same-element conversion into a cross-element one.
- **The reconciler never runs.** `lib/pentacles/reconciler.ts` isn't wired to any cron or route.
- **The feature is off by default.** It's gated by `FEATURE_PENTACLE_CONVERT`; anything but `"true"` answers 503.
- **The Vessel contract has no pentacle balance.** It has only `pillarPool` and `arenaTokens`.
- **`duel_yield` already pays ESMS.** It's an ESMS rebate for a *paid* multi-agent round (`app/api/economy/duel-yield`), credited at WTEN since WTEN #918.

### WTEN
- **#930 (open):** `sync-credit` accepts `pentacle_conversion` and `pentacle_conversion_refund`. A refund may not exceed the matching `pentacle_conv:<quoteId>` debit; otherwise it gets 422 `no_matching_debit`.
- **`sync-status` is reconciler-safe.** It probes per-axis suffixed keys, so it can't call an applied credit "not applied".
- **WTEN's Vessel view isn't the shared contract.** `/api/economy/vessel` reads only the Kitchen ledger, and the profile Tokens tab (`AlchmVesselKitchen.tsx`) renders that.
  - `ALCHM_VESSEL.md` names `src/lib/economy/vessel.ts` and `loadVesselLedger.ts`, which don't exist; the streams are inline in the route.
- **The index oracle goes dark about 2% of the time.** In those hours an aspect modification makes one ESMS axis negative and `quantizeEsms` throws.
  - It threw in **174 hours of the past year**, including 15 hours straight on 2026-09-11.
  - A separate WTEN task is fixing it. Until then, conversions must refuse in those hours.
- **The natal chart is evaluated with the wrong day/night setting.** Live pricing uses the *current* sky's sect (`src/lib/economy/livePricing.ts:288`), not the birth chart's. This also affects WTEN's own chart-priced features.

### HackStation
- **`origin/main` has the cockpit.** `src/components/AlchmVessel.tsx` is read-only, and its Transmute button opens the Circle.
- **Don't touch the local checkout `~/Desktop/AlchmHackStation`.** It's on the stale branch `feat/token2022-canonical-esms-pipeline` with an untracked `src/components/HackathonSpace.tsx`. Leave it as it is.
- **The vite allowlist points at a different repo.** It names `~/Desktop/AlchmAgentsSolana`, which is the older `AlchmAgentsSolana` repo, not ASOL.
- **Old paths.** Earlier plans use `/Users/GregCastro/...` paths from another machine.

## 4. Measured: "the moment" is predictable, and V1 can be gamed

**Method:** WTEN `getLiveOracleQuote`, sampled hourly from 2026-10-01 to 2027-10-01 on `bfa1cdec`. The script is in Appendix A. `r_k` = coin index ÷ composite (the mean of the four indices).

**How far `r_k` moves:**

| Coin | `r_k` range | Median move at a day/night flip | Max one-hour move | Max move over any window up to a year |
|---|---|---|---|---|
| Spirit | 0.913–1.040 | 6.3% | 10.5% | 13.9% |
| Essence | 0.888–1.056 | 8.8% | 17.6% | 19.0% |
| Matter | 0.871–1.060 | 12.5% | 20.4% | 21.8% |
| Substance | 0.990–1.063 | 2.8% | 6.7% | 7.4% |

**Every one-hour move above 5% (2,053 of 2,053) happens at the day/night sect flip.** Away from a flip, no coin moves more than 0.82% in an hour. Flip times come from solar altitude at the observer, so they can be computed in advance.

**Why this breaks V1:**
- Weak elements are safe. With a gate near 0.85, a round trip needs a move above 1/0.85² = 1.384, and none happens.
- The strongest element isn't. Its V1 gate is **1.0**, and the zero-spread bridge lets anyone move ESMS into that element. The play:
  1. convert ⛤ → ESMS_k just before the flip, when `r_k` is low;
  2. convert ESMS_k → ⛤ just after it.

  That gains the flip move: a median 12.5% on Matter, twice a day. Only the caps limit it, and they aren't enforced. This breaks I5.
- **Don't enable `FEATURE_PENTACLE_CONVERT` until W2 lands.**

## 5. Decisions needed from the owner

Each has a recommendation; execute the recommendation unless the owner says otherwise.

| # | Decision | Recommendation |
|---|---|---|
| D1 | What "the moment" means in the rate | **The sky's configuration, without the day/night bit.** Evaluate the current planetary positions in both sects and average them. Add a top gate `G_MAX < 1`, set from the §4 simulation so the year-long adversary gains nothing. (Alternative: keep the instant index with a fixed spread of about 10% on every element.) |
| D2 | How chart × moment form the gate | `gate_k(t) = G_MIN + (G_MAX − G_MIN) · a_k(t) / max_j a_j(t)`, where `a_k = (natalWeight_k + skyWeight_k(t)) / 2`. That is the same affinity WTEN already charges with, so one implementation serves both. |
| D3 | Which chart is authoritative | **WTEN `user_profiles`**: it's the identity of record, and every ESMS price already reads it. Pin a chart hash in each quote. A chart edit made after the first conversion takes effect for conversions only after 30 days, so the gate can't be re-rolled. |
| D4 | What pentacles buy on the agents site | Arena actions started from the agents site (Jing and pillar casts, duel stakes) through Pentacles reducers. Agent operations stay ESMS. Name any other items. |
| D5 | Jing winnings | Keep `duel_yield` ESMS as the rebate on a paid multi-agent round, which the user bought with ESMS. Pay Pentacles Jing and pillar duels in pentacles only (addendum E4). |
| D6 | Limits | Set `G_MIN`, `G_MAX`, the fee, per-direction daily caps and minimums. Today's constants are 500 ⛤/day, 50 ESMS/day, minimum 10 ⛤ or 1 ESMS, `G_MIN` 0.85. |
| D7 | Bound and free pentacles (addendum P6) | Starter and faucet pentacles are **bound**: spendable in play, not convertible. |
| D8 | Agent accounts | Agents earn pentacles in Jing battles and hold them in their Vessel. Should they convert? Recommendation: yes, with the same caps, through the same quote and execute path. |

## 6. Workstreams

Order: W0 → (W1 ∥ W2) → W3 → W4 → W5 → W6. One PR per repo per workstream.

### W0. Recon (read-only; ask before any production read)
- **Which database the reducers would hit.** ASOL defaults to `cookingwithcastrollc` (`lib/pentacles/client.ts:202`); the Pentacles client defaults to `pentacles1`. Also record the last publish date.
- **Addendum step 0:** `SELECT COUNT(*) FROM pillar_pool` and `SELECT COUNT(*) FROM faucet_transaction`.
- **`FEATURE_PENTACLE_CONVERT` in ASOL production:** record presence and value only.
- **Conversions that already happened:**
  - WTEN `token_transactions` rows with `source_type IN ('pentacle_conversion','pentacle_conversion_refund')` or `idempotency_key LIKE 'pentacle_conv%'`;
  - ASOL's mirror rows.

  The expected count is 0.
- **Output:** `docs/VESSEL_W0_RECON.md`, with each number and the command that produced it.

### W1. Pentacle ledger (Pentacles)
This is the addendum's Phase 4 as written, minus `pentacle_gate` if D3 picks WTEN's chart.
- **Tables and core:**
  - `pentacle_balance { identity, free_atoms[4], bound_atoms[4] }`;
  - a `pentacle_entry` audit table;
  - a pure `apply_pentacle_delta`.
- **Rewiring:** every earn and spend site in the addendum's §6 table, plus `claim_profile`.
- **Conversion reducers:** `escrow_pentacles_for_conversion` (free atoms only), `settle_pentacle_conversion`, `refund_pentacle_conversion` and `credit_pentacles_from_conversion`.
  - All are one-shot per `conversion_id`, and only the feeder or owner identity may call them.
  - Settle and refund are mutually exclusive.
- **Spend reducer** for agents-site sinks: `spend_pentacles(identity, atoms[4], sink, ref_id)`.
  - It spends bound atoms first, is one-shot per `(sink, ref_id)`, and accepts only allowlisted sinks (D4).
- **Tests:**
  - Σ entries = balance (property test);
  - escrow takes free atoms only, and spending takes bound atoms first;
  - settle XOR refund, and replays are rejected;
  - a mutation check on each.
- **Publish:** follow the runbook, with explicit approval, then regenerate the bindings.

### W2. Rate V2 (ASOL `lib/pentacles/rate.ts`, plus one WTEN endpoint)
- **WTEN PR:**
  - First, fix the birth-sect bug in live pricing.
  - Then add a server-to-server endpoint (`X-Sync-Secret`) that returns, for one email: `{ bucketStartUtc, index per coin (D1 basis), composite, natalWeights, skyWeights, chartHash }`.
  - Build it from the same functions as `/api/economy/price-index` and live pricing. It never receives a pentacle amount.
- **ASOL:**
  - Implement the V2 gate (D2).
  - The quote pins every input plus the chart hash, and must be priced on the current bucket.
  - Choose the expiry (60–120 s, ending no later than the bucket plus a short grace) and justify it.
- **Adversary simulation (I5):**
  - Generate a fixture of a year of hourly samples from WTEN's oracle, and commit the generator.
  - The simulated adversary may use any element via the bridge, any entry and exit hour, and the caps. It must not gain.
  - Mutation: `G_MAX = 1` on the instant index must fail.
- **Golden vectors:** one JSON fixture, asserted in both WTEN and ASOL.
- **Keep** the R1 and R2 property tests.

### W3. Harden ASOL's conversion path
- **Identity:** resolve the SpacetimeDB identity bound to the verified wallet, the same way the Vessel summary does, and never pass a wallet address to a reducer.
- **Input safety:** validate the identity as 64 hex characters, and bind it instead of interpolating it into SQL.
- **Durable state:** a quote/execution table with a unique `quote_id` and a state machine, replacing the in-memory `Set`. Enforce the daily caps from that table.
- **No auto-swap:** send `autoSwap: false` on the ESMS → ⛤ `sync-debit`.
- **Classify Kitchen answers by HTTP status:**
  - 200 or 409: applied;
  - 400, 404 or 422: definitive refusal;
  - 5xx or timeout: unknown, left for the reconciler.
- **Refunds:** check the result. Tell the player "compensated" only after a 200 or 409.
- **Reconciler:** run it on a cron with a heartbeat; it reads WTEN `sync-status`.
- **Mirror credits (addendum P9):** record failures and retry them, instead of only logging.
- **Tests:** one per item, each with a mutation check.

### W4. Spending pentacles on the agents site (D4)
- ASOL routes call `spend_pentacles`; no ASOL table holds ⛤.
- Add a registry test: every ⛤ debit site in ASOL calls the reducer.

### W5. One Vessel across four surfaces
- **Contract (additive):**
  - `pentacles: { free: atoms[4], bound: atoms[4], recent: PentacleEntry[], pendingConversions: … } | null`;
  - `conversion: { enabled, reason?, gates?, bucketStartUtc? } | null`;
  - mark `pillarPool` deprecated.
- **Shared fixture:** ASOL publishes a JSON Schema and a golden fixture. HackStation `src/lib/alchmVessel.ts`, Pentacles `src/ui/vessel-model.js` and WTEN validate that same fixture in CI.
- **WTEN Tokens tab (WTEN PR):**
  - Render the shared contract read-only, through a new server-to-server read of ASOL `/api/vessel/summary` by email. It mirrors the existing sync-secret path in the other direction.
  - Pentacles are read-only, with a "Convert on Agents ↗" link and no ⛤ controls (I2).
- **Agents widget and Pentacles drawer:** a Convert panel showing:
  - the rate and each element's gate;
  - the bucket and expiry;
  - the floored output and dust;
  - remaining caps;
  - bound vs free pentacles.

  It says "unavailable" while the index is dark.
- **HackStation cockpit (this repo):**
  - a read-only pentacle layer;
  - an operator board with stale escrows, the reconciler's last run, conversions per day against the caps, Σ entries vs balance, and refunds vs debits.

  Live sources only.
- **Docs:** fix `docs/ALCHM_VESSEL.md` (the WTEN file names, and the four verbs from §1).

### W6. Registry and launch
- **Registry:** one table of every source type, reducer and sink, with its direction, ledger, cap and invariant. A CI check in all three repos keeps it complete.
- **Launch:**
  1. turn the flag on for operator accounts;
  2. then a canary list;
  3. then everyone.

  Watch the reconciler and the caps for 7 days.

## 7. Rules for the executing session
- **Locations:** clone or make worktrees **outside `~/Desktop`**; iCloud makes git hang there. Never `git stash`, never `git add -A`, and never change the branch of a local checkout you didn't create.
- **Merging:** don't merge without owner approval. WTEN PRs follow WTEN's `CLAUDE.md` gates: the PREPARE gate for SQL, `check:diff-assertions` and `lint:debt`.
- **Evidence:** back every claim with output that was actually run. Mutation checks name the test that failed. Never present a placeholder as a simulation.
- **Ask first** before publishing to SpacetimeDB, flipping `FEATURE_PENTACLE_CONVERT`, or reading any production database.
- **Stop and ask if:**
  - W0 finds live `pillar_pool` or `faucet_transaction` rows (a migration is needed);
  - any conversion has already settled;
  - the W2 simulation can't reach "no gain" with `G_MAX ≥ 0.80`.

## 8. Done means
- I1–I7 each have a passing test that fails under a named mutation.
- One real conversion in each direction completes on a canary account. It leaves WTEN ledger rows and `pentacle_entry` rows, and all four surfaces show both layers with the same labels.
- `FEATURE_PENTACLE_CONVERT` is on for the canary list only. The owner approves the general enable.

---

## Appendix A: index measurement (run from a WTEN worktree on master)

```ts
// bun scratch-measure-index-jumps.ts
import { getLiveOracleQuote } from "@/lib/economy/priceIndex";
import { isCurrentSkyDiurnal } from "@/utils/astrology/positions";

const HOUR = 3_600_000;
const tokens = ["Spirit", "Essence", "Matter", "Substance"] as const;
const start = Date.UTC(2026, 9, 1);
let prev: { r: Record<string, number>; diurnal: boolean } | null = null;
let threw = 0, big = 0, bigAtFlip = 0;
for (let h = 0; h < 24 * 365; h++) {
  const at = new Date(start + h * HOUR);
  const diurnal = isCurrentSkyDiurnal(at);
  try {
    const q = getLiveOracleQuote(at);
    const comp = tokens.reduce((s, k) => s + q.prices[k], 0) / 4;
    const r = Object.fromEntries(tokens.map((k) => [k, q.prices[k] / comp]));
    if (prev) for (const k of tokens) {
      const move = Math.max(r[k]! / prev.r[k]!, prev.r[k]! / r[k]!);
      if (move > 1.05) { big++; if (prev.diurnal !== diurnal) bigAtFlip++; }
    }
    prev = { r, diurnal };
  } catch { threw++; prev = null; }
}
console.log({ threw, big, bigAtFlip }); // 2026-10-03: threw 186, big 2053, bigAtFlip 2053
```
