# Spec: fork_of over-alerts on fork-gated EVM features (fork-gate blindness)

- **Date**: 2026-06-16
- **Status**: PROPOSED (for review; do not implement until approved)
- **Area**: `src/extensions/impact-checker` (fork_of verdict path)
- **Related**: `docs/spark/2026-06-16-impact-check-severity-confidence-gate-defect.md` (stale-mirror deterministic severity); `references/tests/glamsterdam-eip-regression.json` (`_alignmentFindings` fragility-1); memory `impact-alert-severity-bar`

## TL;DR

The Glamsterdam alignment test (7/7 EIPs aligned this run) surfaced one real fragility: for upstream EVM-feature changes that are **gated behind a not-yet-activated fork** (`if rules.IsAmsterdam { … }`), the impact-checker's `fork_of` path can rate severity `critical`/`high` and fire a 🚨 alert — but the human eval correctly classifies them as **无影响 / no-alert**, because the gated code does not execute until Mantle deliberately activates that fork (a planned stage-2 task), so an unmerged fork-gated feature cannot break Mantle today.

Concretely: EIP-7708 (ETH-transfer log) alerted `critical/high` in a prior simulation and came back `uncertain` this run — pure LLM jitter, because the `fork_of` severity is LLM-judged with no deterministic signal, and the LLM cannot tell the change sits behind an inactive `IsAmsterdam` gate. EIP-7610 also came back `uncertain/critical/low`, but the replayed #34718 case is a rework of already-present behavior (guarded by `IsEIP158`), not the load-bearing `IsAmsterdam` fork-gate fixture for this spec; keep it as evidence of generic `fork_of` severity jitter, not as a validation target for this cap.

This spec proposes a deterministic **fork-gate signal** and a downward severity cap on the `fork_of` path. The cap fires ONLY when the change is **fully** fork-gated (new behavior reachable only via the guard; rules-plumbing allowed) AND it is NOT a **stage-1 operational dependency** AND the target has **explicitly not activated** that fork. The stage-1-dependency check is the crux: EIP-7708 and EIP-7976 are structurally identical in the upstream diff, so the difference cannot be read from diff shape — it must come from whether a Mantle stage-1 component (e.g. op-batcher calling `FloorDataGas(IsAmsterdam:true)`) actively depends on the changed symbol. So deferred pure-EVM features (7708) stop jittering into 🚨, while operationally-depended-upon changes (7976) keep alerting.

## Background

### Two verdict paths, only one is deterministic

`buildContractDriftBlock` runs a deterministic pre-pass on every check. When it finds a stale **contract mirror** (a header/struct field the fork lacks), `deriveStaleMirrorClassification` (added in the prior spec) assigns severity/confidence by code. This is why the P0 header EIPs are reliable:

- **EIP-7843 / EIP-8159 / EIP-7928**: add `Header.SlotNumber` / `Header.BlockAccessListHash` / BAL header hash. These are struct-field/RLP changes → the stale-mirror path fires `critical`/`high` deterministically → alert every run. **Correct and stable** (the human P0: op-node parses L1 headers unconditionally; a missing RLP field breaks hashing the moment L1 activates — there is no Mantle-side gate to hide behind).

The `fork_of` path (`getForkOfInstructions`, `strategies.ts:20`) is **purely LLM-judged**: Phase 3 asks the model to "set severity on operational grounds." There is no deterministic override. So when a change has **no struct mirror** (a function-body EVM change), the verdict — including severity — is whatever the LLM samples.

### The fork-gate distinction the LLM misses

L1 header changes and L2 EVM-feature changes have fundamentally different urgency, and the diff encodes the difference:

| | EIP-7843/8159 (header) | EIP-7708 / additive EVM feature |
|---|---|---|
| Shape | struct field `SlotNumber *uint64 ` + `rlp:"optional"` | `if rules.IsAmsterdam { …emit log… }` |
| Runtime guard | none — RLP encoding is unconditional | `rules.IsAmsterdam` / `evm.chainRules.IsAmsterdam` |
| Who controls activation | **L1** (op-node must parse L1 blocks no matter what) | **Mantle** (`MantleElysiumTime`/`AmsterdamTime`, nil in stage-1) |
| If unmerged when L1 activates | chain halt (hash mismatch) → **P0** | nothing runs → **no impact** until Mantle opts in |

Verified in the real diffs:
- EIP-7708 `b87340a856` added lines include `if rules.IsAmsterdam && !amount.IsZero()…`, `if evm.chainRules.IsAmsterdam {…}`.
- EIP-7843 `Header.SlotNumber` has **no** `if Is…` runtime guard — only a struct field + `rlp:"optional"` ("ignored in legacy headers").

So "is the new behavior wrapped in a fork-activation guard?" is a deterministic, diff-visible signal that cleanly separates deferrable EVM features from unconditional parse/encode breaks.

## The defect (observed)

From `references/tests/glamsterdam-eip-regression.json` `_runResults_2026-06-16`:

| EIP | human | run (this) | prior simulation | issue |
|-----|-------|------------|------------------|-------|
| EIP-7708 | 无影响 / no-alert | uncertain/medium/low → no-alert | **critical/high → 🚨 ALERT** | fork_of severity jitters into a false alert |
| EIP-7610 | 无影响 / no-alert | uncertain/critical/low → no-alert | (n/a) | generic fork_of severity jitter; #34718 is a rework of already-present behavior, not a load-bearing fork-gate fixture |

EIP-7708 is the concrete `IsAmsterdam`-gated false-alert risk this spec fixes. EIP-7610 remains useful as a non-load-bearing example that `fork_of` severity can jitter, but it should not be used to prove the fork-gate detector. The same fork-gate fragility applies to the ~9 other "Elysium 对齐" EVM/gas EIPs (2780/7778/7904/7954/7981/7997/8024/8038/7975) at a pre-merge pin when their new behavior is truly guarded by the inactive fork.

## Proposed solution

Add a deterministic **fork-gate pre-pass** and use it to cap `fork_of` severity for deferred, fork-gated changes. Mirror the structure of the existing stale-mirror override (deterministic, testable, applied before evidence verification).

### 1. Detect the fork-gate signal (`detectForkGate`)

> **Key correction (GPT reviews #1 + #2):** the discriminator is NOT detectable from the upstream diff's *shape*. Verified: EIP-7708 (must NOT alert) and EIP-7976 (must alert) are **structurally identical upstream** — both add a `*params.Rules` param to an existing function (`Transfer` / `FloorDataGas`), both rewrite call sites to thread it, both add new exported constants (`EthTransferLogEvent`/`EthBurnLogEvent` vs `TxCostFloorPerToken7976`), both gate the new behavior behind `if rules.IsAmsterdam`, and both are backward-compatible when the fork is inactive (7976's `else` branch returns the OLD `TxCostFloorPerToken`). A "modified-signature / new-const" rule therefore catches BOTH and wrongly blocks 7708. **The real difference is purely downstream**: a Mantle stage-1 component (op-batcher) calls `FloorDataGas(params.Rules{IsAmsterdam:true})` — it *forces the fork rules ON* to estimate L1 calldata gas, because L1 will apply them regardless of Mantle's own fork. Nothing in stage-1 forces 7708's `Transfer` with `IsAmsterdam:true`. So the cap must be blocked by a **stage-1 operational-dependency** signal, not by diff shape; and rules-plumbing signature/const/call-site changes must be explicitly ALLOWED.

A new pure-ish function in `contract-drift.ts` (or a sibling `fork-gate.ts`):

```
detectForkGate(diff: string, opts: {
  cloneDir?: string;                       // the target clone (for targetActivated config read)
  clonesDir?: string;                      // shared clones root, fallback locator only; not enough to prove a safe negative
  stage1CloneDirs?: { mantleV2?: string }; // explicit path override for tests/manual probes; still needs trust checks before a negative
  stage1CloneStates?: {
    mantleV2?: {
      cloneDir: string;
      configuredBranch: string;  // mantle-v2 target branch from config, e.g. mantle-elysium
      commitHash: string;        // commit returned by this run's syncTarget(mantle-v2)
      lastFetchAt: string;
      syncedThisRun: true;       // pipeline-set wrapper flag; do not require CloneSyncState itself to grow this field
    };
  };                                      // trusted stage-1 context from the pipeline after syncTarget()
  architectureNotes?: string;
}):
  { fullyForkGated: boolean; fork: string | null; targetActivated: boolean | null;
    stage1OperationalDependency: boolean | null;   // null = UNKNOWN, never coerce to false
    changedSymbols: string[];                       // non-generic top-level symbols B can grep on
    reason: string }
```

- **fork-guard tokens**: `rules.Is<Fork>`, `evm.chainRules.Is<Fork>`, `chainRules.Is<Fork>`, `config.Is<Fork>(`, `b.IsForkActivated(`, or a bare `Is<Fork>(timestamp)` where `<Fork>` matches the generic `Is<Capitalized>` shape MINUS a denylist of historical/already-active gates (`IsEIP158`, `IsHomestead`, `IsByzantium`, `IsBerlin`, `IsLondon`, `IsShanghai`, `IsCancun`, …). Generic-shape + denylist preferred so new fork names don't silently fall through (open question 2).
- **`allNewBehaviorGuarded`**: every NEW *executable behavior* is reachable only via a fork guard, i.e. when the fork is inactive the existing code path behaves identically. **Rules-plumbing is explicitly NOT a behavior change**: adding a `*params.Rules`/`chainRules` parameter to a function, threading it through call sites, and adding constants/methods that are only *referenced from inside* a guarded block do NOT disqualify. (Both 7708 and 7976 pass this — it does not separate them.)
- **`stage1OperationalDependency`** (THE gate-breaker that separates 7976 from 7708): true if the changed symbol is something a Mantle **stage-1** component relies on operationally, detected by EITHER:
  - **(A) maintained allowlist** of stage-1-operational symbols/areas, seeded from doc2 §4.2.2 (`FloorDataGas`, `TxCostFloorPerToken*`, calldata / L1-data gas floor; L1-fee scalars). Extensible; intentionally small. OR
  - **(B) downstream-usage corroboration — LOAD-BEARING, in v1**: grep the Mantle stage-1 component dirs (`op-batcher/`, `op-node/`, `op-proposer/`, `op-service/`) in the **mantle-v2 clone** for the change's **`changedSymbols`** (see below); if a stage-1 (non-EVM-execution) component references one — especially with a forced `IsAmsterdam: true` / fork-rules literal — it IS an operational dependency. B is what lets us positively establish `false` (an allowlist *miss* alone is only "unknown"). The mantle-v2 clone comes from trusted pipeline context (`stage1CloneStates.mantleV2`) after `syncTarget()` has refreshed the configured branch; `clonesDir` / `stage1CloneDirs` can locate a clone for conservative positive hits, but a raw readable path is NOT enough to prove a safe negative.
  - **`changedSymbols` requirement (GPT — B's negative needs a real symbol)**: B can only establish `false` from a grep MISS if it has at least one **non-generic, top-level changed symbol** to grep — an exported function/method/const/type name modified by the diff (`FloorDataGas`, `TxCostFloorPerToken7976`, `EmitLogsForBurnAccounts`, `EthTransferLogEvent`). Generic tokens (`Rules`, `params`, `IsAmsterdam`, `rules`, single-letter receivers) are excluded and never count. If NO non-generic symbol can be extracted, a grep miss proves nothing ⇒ `stage1OperationalDependency = null` (not `false`).
  - **stale-clone safety (GPT — readable-but-stale is more dangerous than absent)**: checking only `git rev-parse --abbrev-ref HEAD` is NOT enough. A clone can be on `mantle-elysium` and still be weeks behind, so a grep miss could hide a reference added recently → a wrong `false` → a wrong cap. Therefore B may return `false` ONLY from a **trusted-current** stage-1 clone state supplied by the pipeline: `stage1CloneStates.mantleV2.syncedThisRun === true`, `configuredBranch` matches the mantle-v2 target config, and the clone HEAD matches the `commitHash` returned by that sync. The detector itself never fetches. If only a raw path is available (from `clonesDir` / `stage1CloneDirs`), B may use it for conservative positive hits (`true` if a reference is found), but a miss from that path is `null`, not `false`.
  - **tri-state result**: `true` (allowlist hit, OR B finds a stage-1 reference in any readable candidate clone) ⇒ NOT cappable (alerts); `false` (allowlist miss AND a non-generic `changedSymbols` exists AND a trusted-current mantle-v2 stage-1 clone was supplied AND none of the symbols are referenced in its stage-1 dirs) ⇒ cappable; **`null` / UNKNOWN** (any of: allowlist miss with no extractable symbol, clone absent/unreadable, no trusted-current clone state, clone not confirmed as the synced configured branch) ⇒ NOT cappable. `null` must NEVER be coerced to `false`.
- **`fullyForkGated`**: true iff a fork-guard token is present on the added behavior AND `allNewBehaviorGuarded === true` AND **`stage1OperationalDependency === false`** (strictly false — `null`/unknown ⇒ `fullyForkGated=false`, with a recorded skip reason). This is the only flag the cap consumes.
- **fork**: the gating fork name (e.g. `Amsterdam`).
- **targetActivated**: read the clone's chain config (`params/config.go` and any Mantle config) for the gating fork's activation field (`AmsterdamTime` / `MantleElysiumTime`): non-nil ⇒ `true`, explicitly parsed nil/absent ⇒ `false`, file unreadable / field renamed / not found ⇒ `null` (UNKNOWN, not false).

Expected on the real EIPs: 7708 → `stage1OperationalDependency=false` (allowlist miss AND op-batcher/op-node do not reference `EthTransferLog`/`EmitLogsForBurnAccounts`) ⇒ `fullyForkGated=true` ⇒ capped; 7976 → `stage1OperationalDependency=true` (allowlist hit on `FloorDataGas`/`TxCostFloorPerToken`, and op-batcher references it) ⇒ `fullyForkGated=false` ⇒ keeps alerting; 7843/8159 header → not fork-guarded at all (and caught by the stale-mirror path anyway).

### 2. Cap severity on the fork_of path (deterministic)

In `checker.ts`, after the LLM verdict and **only when `stalePrimary` is null** (no contract-mirror drift — the header/struct cases must stay critical), apply:

```
if (relationship == fork_of
    && forkGate.fullyForkGated            // every alert-worthy change is behind the gate
    && forkGate.targetActivated === false // EXPLICITLY not activated (null/unknown => do NOT cap)
    && rawVerdict.affected === "yes") {
  // Deferred EVM feature: fully gated behind a fork the target has NOT activated, and NOT a stage-1
  // operational dependency. Not merging it cannot break Mantle until Mantle deliberately activates the
  // fork (planned stage-2 work).
  if (severity is critical|high) severity = "medium";   // cap, never raise
  // affected stays "yes" (the fork DOES need the merge eventually); it just routes to digest, not 🚨.
  summary/recommendedAction: note it is a fully fork-gated (<fork>) feature, non-urgent until activation.
}
```

The cap is **only downward**, requires **`fullyForkGated`** (which is false unless `stage1OperationalDependency === false` — so 7976 keeps alerting because `FloorDataGas`/`TxCostFloorPerToken` is a stage-1 operational dependency, NOT because of its signature/const shape), requires **`targetActivated === false`** (an unknown/unreadable config does NOT cap — it could hide a live break), and is skipped whenever a contract-mirror already fired (header cases stay critical). When unsure, it does not cap — residual jitter is acceptable; wrongly suppressing an operational alert is not.

### 3. Why `affected` stays `yes`

The fork DOES still need to merge the feature before it activates the fork. So `affected=yes` is honest; what changes is the **urgency** (severity → medium → digest, not alert). This matches the human: 7708 is "无影响" for *alerting/stage-1*, but it IS on the stage-2 merge list.

## Scope, non-goals, risks

- **In scope**: a downward severity cap on the `fork_of` path for diff-detected, **fully** fork-gated changes (no unguarded behavior change beyond rules-plumbing) that are **not a stage-1 operational dependency** (`stage1OperationalDependency === false`) and whose gating fork is **explicitly not activated** (`targetActivated === false`), with no contract-mirror drift.
- **Non-goals**: changing the stale-mirror path (header/struct cases stay deterministic critical); changing the gate definition; making ALL fork_of severity deterministic (that is the broader fragility-2 — see below).
- **Risk — false suppression of an operationally-depended-upon fork-gated PR (GPT #1 / EIP-7976)**: 7976 is fork-gated and structurally identical to 7708 upstream, yet op-batcher depends on it in stage-1. Mitigation: the cap requires `stage1OperationalDependency === false`, so 7976 is NOT capped and still alerts. **Weakest link: an operational dependency missing from the allowlist (option A) when option B is unavailable yields `null` (unknown) → `fullyForkGated=false` → NOT capped (fail-safe: residual jitter, not a missed alert).** This is why the tri-state matters: a miss degrades to "don't cap", never to "wrongly cap".
- **Risk — option B needs a clone the check does not have (GPT #2), and B is load-bearing**: an allowlist alone CANNOT safely establish `stage1OperationalDependency === false` — an allowlist *miss* is "not in my small list", i.e. UNKNOWN, not "definitely not a dependency". If a miss were coerced to `false` the cap would risk missing an unlisted operational dependency; if a miss stayed `null` the cap would never fire (7708 is also a miss). So establishing `false` REQUIRES a trusted "not depended on downstream" signal — option B. **v1 decision (pin this): implement BOTH A and B, and have the pipeline sync/pass a trusted mantle-v2 stage-1 context clone state before fork-gate checks.** Resolution: allowlist hit ⇒ `true`; allowlist miss AND non-generic symbols exist AND trusted-current mantle-v2 stage-1 dirs contain no reference ⇒ `false` (cappable); allowlist miss AND no trusted-current mantle-v2 state ⇒ `null` (no cap, fail-safe). Raw sibling paths are allowed for conservative positive hits only; a miss from a raw/stale clone never yields `false`. Plumbing: `detectForkGate` receives `stage1CloneStates` (preferred) plus `clonesDir` / `stage1CloneDirs` for locating candidates.
- **Risk — under-alert if the target HAS activated the fork (GPT #2)**: capping a live gated change would hide a real break. Mitigation: cap ONLY when `targetActivated === false` (explicitly parsed nil). When `targetActivated === null` (config unreadable, field renamed, fork config moved to a Mantle-custom file, or partial clone) we **do NOT cap** — an unknown is not evidence of non-activation. The audit trace records the skipped-cap reason. (Reverses the earlier draft's "cap on unknown" recommendation, which was unsafe.)
- **Risk — guard-token drift**: new fork names must be recognized. Mitigation: match the generic `rules.Is<Capitalized>` / `chainRules.Is<Capitalized>` shape and exclude a denylist of historical/already-active gates, rather than enumerating only known future forks (open question 2).
- **Risk — mixed PR (GPT #3)**: a PR with both a fully-gated feature and an unguarded change to existing behavior. Mitigation: `allNewBehaviorGuarded` scans the WHOLE diff — any modification that alters an existing code path when the fork is inactive (a real behavior change, NOT mere rules-plumbing) sets it false → no cap. Plus `stage1OperationalDependency` (whole-diff symbol scan) and the `stalePrimary === null` guard are additional layers.

## Related: fragility-2 (fork_of severity jitter generally)

Even with this cap, non-fork-gated or non-load-bearing `fork_of` severities remain LLM-judged and can jitter (e.g. the #34718 EIP-7610 rework returned `critical` once). The cap handles the truly fork-gated majority of the Glamsterdam "对齐" EIPs; a fuller fix would extend deterministic severity to the whole fork_of path (e.g. derive from changed-file domain × consensus-relevance like the stale-mirror classifier). Out of scope here; flagged as follow-up.

## Affected files

- `src/extensions/impact-checker/contract-drift.ts` (or new `fork-gate.ts`) — `detectForkGate(diff, opts)`: fork-guard token matcher (generic shape + historical denylist), `allNewBehaviorGuarded` (rules-plumbing allowed; real existing-behavior modifications disallowed), `changedSymbols` extractor (non-generic top-level exported names only; generic-token denylist), tri-state `stage1OperationalDependency` (allowlist A **+** mantle-v2 stage-1-dir grep B; B returns `false` only from a trusted-current `stage1CloneStates.mantleV2`; raw paths can only produce conservative `true` or `null`), `fullyForkGated` derivation, chain-config activation read (`null` on unreadable/renamed). `opts` includes `stage1CloneStates` plus `clonesDir`/`stage1CloneDirs` to locate candidate clones for B.
- `src/pipeline/stages/impact-check.ts` — sync or otherwise provide a trusted-current `mantle-xyz/mantle-v2` clone state for fork-gate B before running `go-ethereum → mantle-xyz/op-geth` fork_of checks. If syncing/providing the stage-1 context fails, pass no trusted state and let B return `null` (no cap). The pipeline can wrap the existing `CloneSyncState` with `syncedThisRun: true`; `syncTarget()` itself does not need a new public field.
- `src/extensions/impact-checker/checker.ts` — extend `CheckerInput` to carry optional trusted `stage1CloneStates`; pass that (preferred) and `settings.impactCheck.clonesDir` into `detectForkGate`; never let `checker.ts` infer a negative from an arbitrary readable sibling clone.
- `src/extensions/impact-checker/checker.ts` — run `detectForkGate` in/after `buildContractDriftBlock`; apply the deterministic severity cap on the fork_of path ONLY when `stalePrimary === null && fullyForkGated && targetActivated === false`; set a clear Chinese summary/recommendedAction for the deferred-feature case; record skip reasons (unknown activation, unconditional change) in the audit trace.
- `references/tests/glamsterdam-eip-regression.json` — record the post-fix expectation: 7708 (and the fully-gated additive 对齐 group) → `medium`/digest deterministically; **7976 stays `high`/alert** (fullyForkGated=false).
- Tests: `contract-drift.test.ts` / `checker.test.ts` — see validation.

## Validation plan

1. **V1 — detector unit (no LLM)**: `detectForkGate` on fixtures — (a) `if rules.IsAmsterdam { emit }` purely-additive diff, no stage-1 symbol → `fullyForkGated=true, fork="Amsterdam"`; (b) header struct-field-add diff (no `if`) → not fork-guarded → `fullyForkGated=false`; (c) `IsEIP158`/`IsHomestead` gate → not recognized (denylisted).
2. **V1-7708 (GPT #1 regression guard — the must-still-cap case)**: a fixture mirroring the REAL EIP-7708 diff — `Transfer` signature gains `rules *params.Rules`, call sites thread it, new `EthTransferLogEvent` const, new guarded `EmitLogsForBurnAccounts` — but NO stage-1-operational symbol → `allNewBehaviorGuarded=true` (rules-plumbing allowed), `stage1OperationalDependency=false` → `fullyForkGated=true`. This is the case GPT showed the previous rule wrongly excluded.
3. **V2 — activation read**: `AmsterdamTime` nil → `targetActivated=false`; non-nil → `true`; **missing/unparseable/renamed → `null`** (NOT false).
4. **V3 — cap applied**: fork_of, `stalePrimary=null`, `fullyForkGated`, `targetActivated=false`, LLM returns `critical` → final `severity=medium`, `affected=yes`, no alert. Run 3× → stable (no jitter).
5. **V4 — cap NOT applied to header path**: EIP-7843-style header drift → stale-mirror critical UNCHANGED (stalePrimary set → cap skipped) → still alerts.
6. **V5 — cap NOT applied when activated**: clone config has the fork active (`AmsterdamTime` non-nil) → NOT capped.
7. **V6 — cap NOT applied on unknown activation**: `targetActivated=null` → NOT capped; audit records skip reason.
8. **V7 — EIP-7976 still alerts (GPT #1)**: a fixture mirroring the REAL 7976 diff (rules-plumbing identical to 7708) where the changed symbol IS a stage-1 op-dependency (`FloorDataGas`/`TxCostFloorPerToken` on the allowlist, and/or op-batcher references it) → `stage1OperationalDependency=true` → `fullyForkGated=false` → NOT capped → still `high`/alert. **Must pass alongside V1-7708 to prove the discriminator separates the two structurally-identical diffs.**
9. **V8 — mixed PR (GPT #3, round 1)**: one fully-guarded additive feature AND a separate unguarded modification of existing behavior → `allNewBehaviorGuarded=false` → NOT capped.
10. **V8b — stale/untrusted sibling clone must NOT yield `false` (GPT — readable-but-stale)**: mantle-v2 clone present but on the wrong branch / detached / `--ref`-pinned / same branch but old commit / raw path with no trusted `stage1CloneStates` → B untrusted for negative proof → `stage1OperationalDependency=null` → NOT capped. (Asserts a readable stale clone can never produce a `false`; only a trusted-current synced state can.)
11. **V8c — no extractable non-generic symbol → `null` (GPT — B's negative needs a symbol)**: a fork-gated diff whose only changed identifiers are generic (`Rules`/`params`/`IsAmsterdam`) → `changedSymbols=[]` → grep miss is meaningless → `stage1OperationalDependency=null` → NOT capped.
12. **V8d — trusted-current sibling clone enables the 7708 negative proof**: pipeline supplies a `stage1CloneStates.mantleV2` produced by `syncTarget()` for the configured `mantle-elysium` branch; stage-1 dirs contain no `EthTransferLogEvent` / `EmitLogsForBurnAccounts` reference → `stage1OperationalDependency=false` → 7708 can cap.
13. **V9 — alignment re-run**: re-run `scripts/glamsterdam-align.ts`; 7708 deterministically `medium`/no-alert across repeated runs when the trusted mantle-v2 stage-1 context is available; 7843/8159/7928/**7976** still alert. If the trusted stage-1 context is unavailable, 7708 may remain uncapped (`null`) but must never be wrongly capped from stale evidence.

## Open questions for reviewer

1. (Resolved per GPT #2) `targetActivated === null` → do NOT cap. Confirm this conservative default is acceptable (leaves residual jitter on unparseable configs).
2. Fork-name detection: maintained allowlist of upcoming forks vs. generic `rules.Is<Cap>` shape + historical denylist. (Recommended: generic shape + denylist.)
3. (Decided per GPT #1+#2+#3+#4) stage-1 operational-dependency = **A∪B**, tri-state; B needs non-generic `changedSymbols`; B returns `false` only from a trusted-current `stage1CloneStates.mantleV2` supplied by the pipeline after syncing the configured branch. Raw sibling paths from `clonesDir`/`stage1CloneDirs` may help find conservative positives, but a miss from them is `null`, not `false`. Open sub-question: exact code organization for passing `stage1CloneStates` (pipeline-built explicit context vs. checker-level resolver) — correctness requires the trusted state, not a branch-name-only check.
4. Is capping to `medium` right, or should a fork-gated but ZKP-proving-relevant gas change be `high`? (Human treats stage-1 gated features as 无影响; proving alignment is stage-2.)
5. Should the cap also apply to the `depends_on` path, or is fork_of sufficient (gated EVM features reach Mantle via op-geth = fork_of)?
