# Spec: stale-mirror impact-checks under-alert chain-halt risks (severity jitter + confidence cap)

- **Date**: 2026-06-16
- **Status**: PROPOSED (for review; do not implement until approved)
- **Area**: `src/extensions/impact-checker` (contract-drift / verdict / alert gate)
- **Related**: `docs/spark/2026-06-15-impact-check-contract-drift-detection.md`; memory `impact-alert-severity-bar`; `references/tests/impact-check-cases.json` case `eip7843-slotnumber-add`

## TL;DR

For the deterministic **stale-mirror** path (Mantle hand-maintains a copy of an upstream contract; upstream changed; the copy is now provably out of sync), the verdict's `affected` is pinned to `yes` deterministically, but **`severity` and `confidence` are still effectively decided by the LLM**. The override only applies a `medium` *floor* to each — it never pins them. Consequence:

1. **Severity jitter** — the same PR is rated `critical` on one run and `medium` on another (pure LLM sampling variance), because severity is not derived deterministically from the verified facts.
2. **Structural under-alerting** — the override caps confidence at `medium` (floor `low→medium`, never raised to `high`), and the alert gate requires `confidence === "high"`. So a verified stale mirror of a **consensus block-header field** — a genuine chain-halt-at-hardfork risk — **can never push an alert**; it always lands in the digest, regardless of severity.

The most dangerous class of finding (a stale consensus-header mirror that will break block-hash computation at hardfork activation) is exactly the class the current logic suppresses. This spec proposes making severity AND confidence **deterministic functions of the verified drift facts** on this path, scoped so cosmetic/display mirrors stay in the digest.

## Background

### The stale-mirror deterministic override

`src/extensions/impact-checker/checker.ts:707-712`, after the contract-drift pre-pass has *read the actual clone* and confirmed a local mirror struct is missing a member (or has a divergent serialization tag) that upstream just changed:

```ts
if (stalePrimary && stalePrimary.mirror) {
  const m = stalePrimary.mirror;
  rawVerdict.affected = "yes";                                   // pinned (deterministic)  ✓
  if (rawVerdict.severity === "low") rawVerdict.severity = "medium";     // FLOOR only — LLM value otherwise
  rawVerdict.evidenceKind = "code_evidence";
  if (rawVerdict.confidence === "low") rawVerdict.confidence = "medium"; // FLOOR only — never reaches "high"
  // ... evidence/summary/recommendedAction set deterministically ...
}
```

`affected` is treated as a verified fact (correct). But `severity` and `confidence` are left to the LLM, with only a `medium` floor.

### The alert gate

`src/extensions/impact-checker/alert-card.ts:150-151`:

```ts
function passesGate(v): boolean {
  return v.affected === "yes" && v.confidence === "high" && ALERTABLE_SEVERITIES.has(v.severity); // {critical, high}
}
```

A verdict pushes a 🚨 alert card **only** if `affected=yes` AND `confidence=high` AND `severity ∈ {critical, high}`. Otherwise it routes to the low-priority digest (per memory `impact-alert-severity-bar`).

Because the stale-mirror override never sets `confidence = "high"`, **no stale-mirror finding can ever satisfy the gate.** The `affected=yes` and the (sometimes `critical`) severity are moot.

## The defect (observed)

Case `eip7843-slotnumber-add` (`references/tests/impact-check-cases.json`): upstream go-ethereum #33589 adds `Header.SlotNumber` (EIP-7843). Mantle hand-maintains `RPCHeader` in `op-service/sources/types.go` as a copy of go-ethereum's `Header`; that copy lacks `SlotNumber`. The drift pre-pass detects this deterministically.

Two live runs of the SAME PR against the SAME pre-adaptation pin produced **different severities**, but the **same final routing**:

| Run | affected | severity | confidence | Gate result | Source |
|-----|----------|----------|------------|-------------|--------|
| Earlier single run | yes | **critical** | medium | **digest** (no push) | `_validationResults_2026-06-15` C1-positive: "Severity rated critical by the LLM (RLP hash path); confidence=medium so it routes to digest, no push" |
| Batch simulation 2026-06-16 | yes | **medium** | medium | **digest** (no push) | `scripts/simulate-lark-output.ts` log line: `affected=yes severity=medium confidence=medium → sub-threshold → digest` |

So: the visible **severity label flipped `critical → medium`** between runs (LLM sampling variance), while the **routing was digest both times** — because `confidence=medium` fails the gate independent of severity. The PR has never pushed an alert in any run.

## Why this is a real defect (not just a label cosmetic)

### This PR is a chain-halt risk; it *should* alert

`RPCHeader` is reconstructed into a geth `Header` via `CreateGethHeader()` and used on the consensus path. Once Amsterdam activates and blocks carry `slotNumber`, computing a block-header hash from the stale mirror **drops `slotNumber` → wrong header hash → op-node rejects the block → chain halt.**

The locked expectation in the case file rationalizes `medium`/digest with: *"Field is `rlp:optional` and ignored in legacy headers, so a missing field would not halt the chain → NOT critical."* **This reasoning is wrong.** `rlp:optional` means the field is *absent in legacy/pre-fork headers*; it says nothing about post-activation safety. Post-activation the field is present and hash-relevant, so the stale mirror halts the chain. Per memory `impact-alert-severity-bar` (chain-halt / consensus / parsing breakage ⇒ critical+high ⇒ alert), this case **should be `critical` / `high` confidence / alert** — the current `medium`/`medium`/digest is an under-alert, and the case's own `expected` contradicts the severity bar.

### The suppression is structural and hits the worst class hardest

The alert decision for stale mirrors currently rests on two LLM-decided dimensions:
- **severity** — jittery (critical one run, medium the next), so even the severity signal is unreliable.
- **confidence** — capped at `medium`, so the gate's `confidence === "high"` requirement is *never* met.

A verified stale **consensus-header** mirror is the highest-consequence finding the detector can produce, yet it is precisely the one that can never alert. Operators reviewing only 🚨 pushes would miss it.

### Root-cause: two distinct uncertainties are collapsed into one `confidence`

There are two different questions, conflated into a single `confidence`:

1. **"Does the downstream actually diverge from upstream?"** — We deterministically read the real struct from the clone and confirmed the member is missing / the tag differs. This is a **fact**: confidence should be **high**.
2. **"Will this divergence actually break/halt downstream at runtime?"** — This is the *consequence* question (is the mirror on the consensus path? when does the fork activate?). Legitimate uncertainty lives here — but it belongs to **severity**, not to the confidence of the divergence fact.

Today, consequence-uncertainty (#2) drags down the divergence-confidence (#1) to `medium`, which then suppresses the alert via the gate. That is the core modeling error.

## Proposed solution

On the deterministic stale-mirror override path **only** (`checker.ts:707-712`), replace the `medium`-floor handling of `severity` and `confidence` with deterministic derivations from the verified drift facts. Leave all non-stale-mirror paths (ordinary LLM verdicts) unchanged.

### 1. Pin `confidence = "high"` for a verified stale mirror

The divergence is read from the clone, not inferred. The override already sets `affected = "yes"` on that basis; `confidence` for that fact should likewise be `high`. (Evidence verification at `checker.ts:754+` still runs and can drop confidence honestly if the injected `code_evidence` fails to re-verify against the clone — so a bogus finding cannot ride through. This safety valve is load-bearing: see validation test V5.)

Pinning `confidence=high` is safe **only because severity becomes deterministic** (next section): for low-consequence domains severity stays `medium`, which fails the gate's `severity ∈ {critical,high}` requirement, so confidence=high does not by itself cause an alert. Severity carries all the gating weight for stale mirrors.

### 2. Two deterministic escalation signals (`consensusEncoded`, `apiBoundary`)

Severity must NOT be promoted to `critical`/`high` from `semanticDomain` alone — `inferDomain` is a substring classifier (`contract-drift.ts:97-104`), so any struct named `Header*` lands in the `header` domain. Promotion requires an explicit escalation signal; **the default for a verified divergence is `medium` (digest)**, and we only climb above it when a signal below fires.

**Signal A — `consensusEncoded`** (the member participates in consensus/block-hash encoding). True iff ANY of:
- the member's upstream raw struct tag contains an `rlp:` token (e.g. `rlp:"optional"`) — RLP participation ⇒ block-hash / consensus encoding relevant; **or**
- the `(upstreamFile, enclosingContract, member)` triple is in a small hard allowlist of known consensus fields, keyed precisely by file to avoid a same-named struct in another package matching. Seed entries: `core/types/block.go::Header::SlotNumber`, `core/types/block.go::Header::BlockAccessListHash`; **or**
- the target's `architectureNotes` explicitly mark that struct/file as on the hash/consensus path.

**Signal B — `apiBoundary`** (the divergence breaks a wire/API exchange contract, even if not consensus-hashed). True iff `semanticDomain ∈ {payload, engine-api}` **AND the drifted member is actually a serialized/API field** — i.e. `serializedKey != null` or the raw tag carries a `json:`/`serde` token. The serialization requirement matters: without it, a missing *non-serialized internal* field in a payload/engine struct would wrongly escalate to `high`+alert. This is the only path that escalates a *non*-`consensusEncoded` divergence above `medium`, and only for `actual = missing`.

> **Implementation prerequisites (blocking) — TWO tag problems, not one:**
> 1. **`consensusEncoded` is uncomputable today.** `ContractDelta.expectedTag` / `MirrorMatch.expectedTag` store ONLY the `json:` token (via `jsonTagToken`, `contract-drift.ts:87-92`); the `rlp:` portion is discarded. `extractContractDeltas` must capture the full raw tag (or a precomputed `consensusEncoded` flag) from `ParsedField.rawTag` (which already holds the full backtick contents) and propagate it onto the delta and `stalePrimary`.
> 2. **RLP-only tag drift is currently UNDETECTABLE.** `tag-diverged` deltas are produced by comparing `jsonTagToken()` only, so if upstream changes ONLY the `rlp:` tag (json unchanged) — exactly the consensus-relevant case — **no `tag-diverged` delta is produced at all**, making the table's `tag-diverged + consensusEncoded → high` cell unreachable. `extractContractDeltas` must compare the full raw tag (split into `jsonTag` / `rlpTag` and diff each), and `verifyContractDrift` must likewise be able to confirm an `rlp:` tag divergence against the clone (today it re-checks the json/struct shape only).
>
> Both real cases survive Signal A: `SlotNumber` and `BlockAccessListHash` are tagged `rlp:"optional"`.

### 3. Derive `severity` deterministically (default `medium`, escalate only on a signal)

Inputs: `stalePrimary.delta.semanticDomain`, `actual` (`missing | tag-diverged`), `consensusEncoded`, `apiBoundary`. The LLM severity is **never** consulted on this path. The rule is "default medium, escalate on signal" — read top-to-bottom, first match wins:

1. `semanticDomain ∈ {header, consensus}` **AND** `actual = missing` **AND** `consensusEncoded` → **critical** (RLP/hash field absent → wrong block hash at activation → chain halt).
2. `semanticDomain ∈ {header, consensus}` **AND** `actual = tag-diverged` **AND** `consensusEncoded` (i.e. the `rlp:` tag itself diverged) → **high** (consensus encoding shape diverges).
3. `apiBoundary` (`payload`/`engine-api` **with a serialized member**, per Signal B) **AND** `actual = missing` → **high** (Engine-API / payload exchange field absent → breaks the EL↔CL / cross-layer exchange).
4. **everything else → `medium`** (→ digest). This explicitly includes: `header`/`consensus` + `missing` but NOT `consensusEncoded` (a JSON-only display field on a header struct — NOT a chain-halt); any json-only `tag-diverged`; `payload`/`engine-api` + `tag-diverged` (even with an rlp tag); `payload`/`engine-api` + `missing` on a NON-serialized field; all `config`; all `unknown`.

Resulting matrix (for reference; the prose rules above are authoritative):

| semanticDomain | `missing` + consensusEncoded | `missing`, NOT consensusEncoded | `tag-diverged` + consensusEncoded (rlp tag) | `tag-diverged`, json-only |
|---|---|---|---|---|
| `header`, `consensus` | **critical** | **medium** | **high** | **medium** |
| `payload`, `engine-api` (serialized member) | **high** (via Signal B) | **high** (via Signal B) | **medium** | **medium** |
| `payload`, `engine-api` (non-serialized member) | **medium** | **medium** | **medium** | **medium** |
| `config` | **medium** | **medium** | **medium** | **medium** |
| `unknown` | **medium** | **medium** | **medium** | **medium** |

`critical` requires header/consensus **AND** missing **AND** consensusEncoded. The ONLY non-`consensusEncoded` escalation above medium is `apiBoundary + missing → high` (and `apiBoundary` itself requires a serialized member). `payload`/`engine-api` + `tag-diverged` is **medium** even with an rlp tag — the high-escalation for tag drift is reserved to header/consensus (rule 2). `config`/`unknown` are always `medium` regardless of any LLM output. Intentionally conservative: when unsure, medium → digest.

### 4. Net effect on the gate

After (1)–(3): a stale **header/consensus** mirror missing an **RLP-encoded** member → `affected=yes`, `confidence=high`, `severity=critical` → **passes the gate → 🚨 alert** (the operator-expected chain-halt warning; e.g. `eip7843-slotnumber-add`, `eip8159-blockaccesslisthash-add`). A header struct missing only a **JSON-only** display field, any json-only tag drift, a `config`/`unknown` mirror → `severity=medium` → digest (does NOT alert, even though `confidence=high`). The single non-consensus path that alerts is a **missing serialized/API field on the Engine-API/payload exchange boundary** (`apiBoundary + missing → high`, where `apiBoundary` already requires a serialized member). No path consults the (jittery) LLM severity.

### 5. Update the ground-truth expectation

`references/tests/impact-check-cases.json` → `eip7843-slotnumber-add.test.positive.expected`: change from `{ affected: yes, severity: medium, wouldAlert: false }` to `{ affected: yes, severity: critical, confidence: high, wouldAlert: true }`, and rewrite the rationale to reflect the activation-halt argument (delete the incorrect "rlp:optional ⇒ not critical" reasoning — note `rlp:"optional"` is exactly the `consensusEncoded` signal that makes it critical). The companion `eip8159-blockaccesslisthash-add` (also `header`-domain, missing, `rlp:"optional"`) should be confirmed `critical`/alert under the new rule — it already alerted in the simulation, so the rule codifies that outcome instead of leaving it to chance.

## Scope, non-goals, risks

- **In scope**: deterministic severity+confidence ONLY on the stale-mirror override path. Mantle-v2 `depends_on` mirror drift and op-geth `fork_of` mirror drift both flow through this path.
- **Non-goals**: changing the gate definition itself (`affected && high && critical|high` stays); changing ordinary LLM-verdict severity/confidence for non-mirror findings; the fork_of "is this EL change already merged" forensic (separate logic).
- **Risk — over-alerting**: pinning `confidence=high` makes severity the sole remaining gate variable for stale mirrors. Mitigations now built INTO the v1 rule (not deferred): (a) `critical` requires `header`/`consensus` domain AND `missing` AND `consensusEncoded` (RLP tag / allowlist / archNotes) — a substring-classified `Header*` struct with only a JSON tag drift does NOT alert; (b) `unknown` and `config` are always `medium` → digest, with the LLM severity never consulted; (c) the domain guardrail already requires same-domain sibling overlap to register a mirror at all (`contract-drift.ts:531+`), filtering cross-domain false matches. Residual risk: a struct that is RLP-encoded but not actually consensus-critical, or an over-broad allowlist entry. Kept narrow in v1 (seed allowlist of two known fields; rely primarily on the RLP-tag signal).
- **Risk — two tag-handling gaps block the rule (see §2 prerequisites)**: (1) `consensusEncoded` can't be computed because the `rlp:` tag is discarded at extraction; (2) an rlp-only upstream tag change produces NO `tag-diverged` delta because diffing is json-token-only. BOTH must be fixed first, or `critical` has no signal to gate on (collapses to domain-only → over-alert) and the `tag-diverged + consensusEncoded → high` cell is unreachable. This is the single most important prerequisite.
- **Note — `inferDomain` is private**: it is file-local to `contract-drift.ts`, but the override reads `stalePrimary.delta.semanticDomain` (already populated on the delta), so no new export is required; confirm the field is reliably set on the `stalePrimary` path.
- **Design — extract the rule as a pure function (recommended)**: implement the §3 derivation as a single pure function `deriveStaleMirrorClassification(delta, mirror, target): { severity, confidence }` with no LLM and no I/O, called from the override. V1/V6 unit-test this function directly; V5 tests it composed with the verifier ordering. This keeps the LLM severity from leaking back in during implementation and makes the mapping table 1:1 testable.

## Affected files

- `src/extensions/impact-checker/contract-drift.ts` — **prerequisite (two parts)**: (a) capture the full raw struct tag (or precompute `consensusEncoded`) from `ParsedField.rawTag` onto `ContractDelta` / `MirrorMatch`; (b) make `extractContractDeltas` diff the FULL raw tag — split `jsonTag` / `rlpTag` and compare each — so an rlp-only upstream tag change yields a `tag-diverged` delta, and make `verifyContractDrift` able to confirm an `rlp:` tag divergence against the clone (today both are json-token-only via `jsonTagToken`).
- `src/extensions/impact-checker/checker.ts` — replace the severity/confidence floors at 710 & 712 with a call to `deriveStaleMirrorClassification` (§3 rule (1)–(3)); add the seed allowlist + archNotes check for `consensusEncoded` and the `apiBoundary` domain check.
- `references/tests/impact-check-cases.json` — revise `eip7843-slotnumber-add` (and confirm `eip8159-blockaccesslisthash-add`) expectations (5).
- `prompts/impact-check/fork.md` (+ depends_on instructions) — note that for verified stale mirrors the severity/confidence are assigned deterministically by code, not by the model (so the prompt's severity guidance does not fight the override).
- Tests: `src/extensions/impact-checker/contract-drift.test.ts` + `checker.test.ts` (or alert-card tests) — see validation plan.

## Validation plan

1. **V1 — deterministic mapping (no LLM)**: unit-test `deriveStaleMirrorClassification` against the §3 table. Assert: `header`+`missing`+rlp → **critical**; `header`+`missing`+json-only → **medium**; `header`+`tag-diverged`+rlp → **high**; `header`+`tag-diverged`+json-only → **medium**; `payload`/`engine-api`+`missing`+serialized → **high** (apiBoundary); `payload`/`engine-api`+`missing`+NON-serialized → **medium**; `payload`/`engine-api`+`tag-diverged`+rlp → **medium** (NOT high — apiBoundary escalates missing only); `payload`+`tag-diverged`+json-only → **medium**; `config`+anything → **medium**; `unknown`+anything → **medium**.
   1b. **V1b — rlp-only tag drift is detected**: a fixture where upstream changes ONLY the `rlp:` tag (json unchanged) MUST produce a `tag-diverged` delta with `consensusEncoded=true` (guards the §2 prerequisite #2; without it the `tag-diverged + consensusEncoded → high` cell is unreachable).
2. **V2 — jitter gone**: replay `eip7843-slotnumber-add` positive 3× → every run `affected=yes, severity=critical, confidence=high`, **alert pushed**, identical severity each time (no jitter).
3. **V3 — no new false alerts**: `eip7843-slotnumber-omitempty` (payload-domain) and the op-geth fork_of negatives must NOT newly alert.
4. **V4 — non-consensus header divergence stays digest**: TWO fixtures on a header struct with NO `rlp:` tag and not on the allowlist — (a) a JSON-only tag drift, and (b) a **missing** JSON-only display field — both → `severity=medium` → digest, NOT alert. (4b is the explicit guard for the prior `missing, NOT consensusEncoded` contradiction: it must be medium, not high.)
5. **V5 — evidence-verification safety valve (load-bearing)**: construct a `stalePrimary` whose injected `contractCheck` does NOT re-verify against the clone (e.g. the member actually IS present, or the struct/snippet mismatches) → after the verifier at `checker.ts:754+`, final `confidence=low` (or affected downgraded), **no alert** — proving the pinned `confidence=high` is always subordinate to verification and cannot be bypassed if code is later reordered.
6. **V6 — unknown domain**: fixture stale mirror in an `unknown`-domain struct even when the LLM returned `severity=critical` → final `severity=medium`, digest (LLM severity is not consulted).

## Open questions for reviewer

(Resolved into v1 rules per the first GPT review: `missing→critical` now gated on `consensusEncoded`; `tag-diverged` split rlp-vs-json; `unknown` pinned deterministic `medium`. Remaining genuinely-open:)

1. Is pinning `confidence=high` for any clone-verified divergence the right model — i.e. is "does it diverge" (high, verified) correctly separated from "will it halt" (severity)? Or should confidence also reflect consensus-path uncertainty?
2. Is the RLP-tag signal a sufficient proxy for "consensus/hash-relevant", or do we need an explicit per-target allowlist as the primary mechanism (with RLP as secondary)? (RLP-encoded ≠ always consensus-critical, but it is a strong, cheap, deterministic signal.)
3. Should severity stabilization (sample-N-take-max) also apply to *non-mirror* LLM verdicts, or is deterministic derivation on the mirror path sufficient for now?
4. Do we want a new `notify` tier (verified-divergence but sub-critical) between `alert` and `digest`, instead of promoting straight to 🚨 vs burying in digest?
