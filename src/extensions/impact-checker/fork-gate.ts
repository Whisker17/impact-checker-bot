// Fork-gate detection: a deterministic de-noise layer for the fork_of verdict path.
//
// An upstream EVM-feature change that is gated behind a not-yet-activated fork (`if rules.IsAmsterdam
// { … }`) cannot break the Mantle fork until Mantle deliberately activates that fork (planned stage-2
// work). The LLM-judged fork_of severity cannot see the gate, so it jitters into false 🚨 alerts. This
// module produces a deterministic signal the checker uses to CAP such findings to `medium` (digest).
//
// The hard part — verified on the real diffs — is that EIP-7708 (must NOT alert) and EIP-7976 (MUST
// alert) are STRUCTURALLY IDENTICAL upstream (both add a *params.Rules param, gate new behavior behind
// IsAmsterdam, add a new exported const, are backward-compatible when the fork is inactive). The only
// difference is downstream: a Mantle stage-1 component (op-batcher) actively depends on 7976's
// FloorDataGas/TxCostFloorPerToken. So the cap is blocked by a STAGE-1 OPERATIONAL-DEPENDENCY signal,
// not by diff shape. See docs/spark/2026-06-16-impact-check-fork-gate-blindness.md.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Trusted, current stage-1 clone context supplied by the pipeline AFTER syncTarget() refreshed the
// configured branch. B may only establish a safe negative (`false`) from such a trusted-current clone.
export interface Stage1CloneState {
  cloneDir: string;
  configuredBranch: string; // the mantle-v2 target branch from config, e.g. "mantle-elysium"
  commitHash: string; // commit returned by this run's syncTarget(mantle-v2)
  lastFetchAt: string;
  syncedThisRun: true; // pipeline-set wrapper flag
}

export interface DetectForkGateOpts {
  cloneDir?: string; // the target clone (for the targetActivated config read)
  clonesDir?: string; // shared clones root; fallback locator only (raw paths cannot prove a negative)
  stage1CloneDirs?: { mantleV2?: string }; // explicit path override; raw path → positive hits only
  stage1CloneStates?: { mantleV2?: Stage1CloneState }; // trusted pipeline context (needed for `false`)
  architectureNotes?: string;
}

export interface ForkGateResult {
  fullyForkGated: boolean;
  fork: string | null;
  targetActivated: boolean | null; // null = UNKNOWN, never coerced to false
  stage1OperationalDependency: boolean | null; // null = UNKNOWN, never coerced to false
  changedSymbols: string[]; // newly-added specific exported symbols B greps on
  reason: string;
}

// ----------------------------------------------------------------------------
// Fork-guard token recognition
// ----------------------------------------------------------------------------

// `Is<X>` predicates that are NOT fork-activation gates (historical/already-active forks + value
// predicates). A match against these never counts as a fork guard.
const NON_FORK_IS = new Set([
  // historical / already-active EL forks
  "EIP150", "EIP155", "EIP158", "Homestead", "Byzantium", "Constantinople", "Petersburg",
  "Istanbul", "Berlin", "London", "Merge", "Paris", "Shanghai", "Cancun", "Prague",
  "GrayGlacier", "ArrowGlacier", "MuirGlacier", "DAOFork",
  // value/identity predicates that look like Is<Cap> but aren't forks
  "Zero", "Empty", "Nil", "Equal", "Valid", "Optimism", "Set", "EOF",
]);

// Receiver-qualified fork guard: rules.IsAmsterdam / evm.chainRules.IsAmsterdam / config.IsAmsterdam(
// (the immediate receiver must be a rules/config-like object), plus a bare Is<Fork>(timestamp) form.
const GUARD_QUALIFIED_RE = /\b(?:rules|chainRules|cfg|config)\.Is([A-Z][A-Za-z0-9]+)\b/g;
const GUARD_CONFIG_CALL_RE = /\bIs([A-Z][A-Za-z0-9]+)\(\s*(?:[a-zA-Z_]\w*\.)?(?:block|header|time|timestamp|num|number|blockTime|blockNum)/g;

function addedLines(diff: string): string[] {
  return diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1));
}
function removedLines(diff: string): string[] {
  return diff
    .split("\n")
    .filter((l) => l.startsWith("-") && !l.startsWith("---"))
    .map((l) => l.slice(1));
}

// Recognized fork-activation guards introduced by the diff's added lines. Returns the set of fork names.
export function recognizedForkGuards(diff: string): string[] {
  const forks = new Set<string>();
  for (const line of addedLines(diff)) {
    for (const re of [GUARD_QUALIFIED_RE, GUARD_CONFIG_CALL_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        const fork = m[1]!;
        if (!NON_FORK_IS.has(fork)) forks.add(fork);
      }
    }
  }
  return [...forks];
}

// ----------------------------------------------------------------------------
// Changed-symbol extraction
// ----------------------------------------------------------------------------

const GENERIC_SYMBOLS = new Set([
  "Rules", "Config", "Header", "Block", "Transfer", "TransferFunc", "State", "StateDB", "Receipt",
  "Log", "Hash", "Address", "Bytes", "Int", "Big", "Context", "Message", "Account", "Genesis",
]);

// Match a Go top-level declaration name on a changed line. Returns the exported identifier or null.
function declName(line: string): string | null {
  const body = line.replace(/^[+-]/, "");
  let m =
    body.match(/^\s*func\s+(?:\([^)]*\)\s+)?([A-Z]\w+)\s*\(/) || // func / method
    body.match(/^\s*type\s+([A-Z]\w+)\b/) || // type
    body.match(/^\s*([A-Z]\w+)\s+[A-Za-z0-9_*.\[\]{}]+\s*=/) || // typed const/var
    body.match(/^\s*([A-Z]\w+)\s*=/); // untyped const/var (inside a const/var block)
  return m ? m[1]! : null;
}

function isSpecificSymbol(name: string): boolean {
  return name.length >= 7 && !GENERIC_SYMBOLS.has(name);
}

// ALL symbols touched by the diff (added OR modified) — used for the allowlist (A) check.
export function allChangedSymbols(diff: string): string[] {
  const out = new Set<string>();
  for (const line of [...addedLines(diff), ...removedLines(diff)]) {
    const n = declName("+" + line);
    if (n) out.add(n);
  }
  return [...out];
}

// NEWLY-ADDED, specific exported symbols — the new API surface a stage-1 consumer would reference.
// Modified-existing symbols (a name present in BOTH +/- lines, e.g. a plumbed signature like `Transfer`
// or `FloorDataGas`) are NOT new API; they are generic plumbing targets and must NOT be grepped for B's
// negative (they would false-match common words). Generic names are excluded too.
export function newlyAddedSymbols(diff: string): string[] {
  const added = new Set<string>();
  for (const line of addedLines(diff)) {
    const n = declName("+" + line);
    if (n) added.add(n);
  }
  const removed = new Set<string>();
  for (const line of removedLines(diff)) {
    const n = declName("+" + line);
    if (n) removed.add(n);
  }
  return [...added].filter((n) => !removed.has(n) && isSpecificSymbol(n));
}

// ----------------------------------------------------------------------------
// allNewBehaviorGuarded — mixed-PR guard
// ----------------------------------------------------------------------------

const CONSENSUS_FILE_RE = /^(core\/|params\/|miner\/|consensus\/|eth\/)/;
const RULES_TOKEN_RE = /\bchainRules\b|\brules\b|\*?params\.Rules\b/;
const CONTROL_FLOW_RE = /^(if|for|switch|select|return|case|else|go|defer|range)\b/;
const BARE_RULES_ARG_RE = /(^|[(,])\s*&?(?:[A-Za-z_]\w*\.)*(?:chainRules|rules)\s*(?=,|\))/;
const PARAMS_RULES_ARG_RE = /(^|[(,])\s*\*?params\.Rules\s*(?=,|\))/;
const NAMED_PARAMS_RULES_RE = /\b[A-Za-z_]\w*\s+\*?params\.Rules\b/;

// rules-ARGUMENT plumbing: a function signature or call site that merely threads a `params.Rules` /
// `chainRules` argument through. This is the ONLY shape the plumbing exemption covers — it must NOT
// excuse control-flow changes (e.g. moving a `return`/`if` between fork gates changes behavior even
// though the line mentions `rules`). Control-flow lines are never plumbing.
function isRulesArgPlumbing(text: string): boolean {
  const t = text.trim();
  if (CONTROL_FLOW_RE.test(t)) return false;
  if (!RULES_TOKEN_RE.test(text)) return false;
  const carriesRulesArg =
    NAMED_PARAMS_RULES_RE.test(text) ||
    PARAMS_RULES_ARG_RE.test(text) ||
    BARE_RULES_ARG_RE.test(text);
  if (!carriesRulesArg) return false;
  return /^func\b/.test(t) || t.includes("("); // a signature or a call that carries the rules arg
}

// A consensus/operational file we should analyze for unguarded behavior: a .go SOURCE file (not a test,
// not testdata/example fixtures) under a consensus directory.
function isGoConsensusSource(file: string): boolean {
  if (!CONSENSUS_FILE_RE.test(file)) return false;
  if (!file.endsWith(".go")) return false;
  if (file.endsWith("_test.go")) return false;
  if (/(^|\/)(testdata|tests|testing)\//.test(file)) return false;
  return true;
}

// Returns false iff the diff modifies/adds EXECUTABLE behavior on an EXISTING code path, in a
// consensus/operational file, in a hunk that contains NO fork guard, and that is not mere rules-plumbing.
// This catches the "mixed PR" case (a fork-gated feature plus an unrelated unguarded behavior change).
function consensusHunks(diff: string): Array<{ file: string; header: string; body: string[] }> {
  const out: Array<{ file: string; header: string; body: string[] }> = [];
  let curFile = "";
  let hunkFile = "";
  let hunkHeader = "";
  let body: string[] = [];
  const flush = () => {
    // Only Go SOURCE in consensus dirs counts. Exclude _test.go and testdata/example fixtures (e.g. a
    // .sol contract or a JSON fixture under core/) — those are not runtime behavior and their syntax is
    // not Go, so the executable-statement heuristics misfire on them.
    if (body.length && isGoConsensusSource(hunkFile)) out.push({ file: hunkFile, header: hunkHeader, body });
    body = [];
  };
  for (const line of diff.split("\n")) {
    const fm = line.match(/^\+\+\+ b\/(.+)$/);
    if (fm) {
      flush();
      curFile = fm[1]!;
      continue;
    }
    if (line.startsWith("@@")) {
      flush();
      hunkFile = curFile;
      hunkHeader = line;
      continue;
    }
    body.push(line);
  }
  flush();
  return out;
}

function leadingWidth(s: string): number {
  return (s.match(/^[\t ]*/)?.[0].length) ?? 0;
}
// A changed line is an executable statement (assignment / call / return / control flow), not a decl,
// comment, brace, or import.
function isExecutableStmt(trimmed: string): boolean {
  if (trimmed === "" || /^(\/\/|\/\*|\*|}|{|\)|func\b|type\b|const\b|var\b|import\b|package\b)/.test(trimmed)) return false;
  return /^[A-Za-z_]\w*\s*:/.test(trimmed) || /[A-Za-z0-9_.\]]\s*(:?=|\()/.test(trimmed) || /^(return|if|for|switch|go|defer|panic|case\b)/.test(trimmed);
}
function opensForkGuardLine(text: string): boolean {
  const noComment = text.replace(/\/\/.*$/, "");
  return recognizedForkGuards("+" + text).length > 0 && /\{\s*$/.test(noComment);
}
function opensAddedFunctionDecl(text: string): boolean {
  const trimmed = text.trim();
  return /^func\s+(?:\([^)]*\)\s+)?[A-Za-z_]\w*\s*\(/.test(trimmed) && /\{\s*$/.test(trimmed.replace(/\/\/.*$/, ""));
}

function isInterfaceMethodSignature(trimmed: string, hunkHeader: string): boolean {
  if (!/\binterface\b/.test(hunkHeader)) return false;
  return /^[A-Za-z_]\w*\s*\([^{};]*\)(?:\s+(?:\*?[A-Za-z_][\w.]*(?:\[[^\]]*\])?|\([^)]*\)))?\s*$/.test(trimmed);
}

function isAnnotatedNonConsensusMetadataDeletion(trimmed: string, hunkBody: string[], index: number): boolean {
  if (!/^[A-Za-z_]\w*\s*:/.test(trimmed)) return false;
  const nearby = hunkBody
    .slice(Math.max(0, index - 4), index + 1)
    .filter((line) => line.startsWith("-") || line.startsWith(" "))
    .map((line) => line.slice(1).trim())
    .join("\n");
  return /\bnon-consensus field\b/i.test(nearby);
}

// Normalize a changed line for pairing a `-`/`+` modification (or rules-plumbing replacement): strip the
// rules/chainRules/params.Rules tokens and all whitespace + commas, so `-func F(data)` pairs with
// `+func F(rules params.Rules, data)`. A `-` line with no matching `+` is a PURE deletion.
function normForPairing(text: string): string {
  let out = text;
  // Signature params: `rules params.Rules`, `rules *params.Rules`.
  out = out.replace(NAMED_PARAMS_RULES_RE, "");
  // Call-site args: `rules`, `chainRules`, `&evm.chainRules`.
  out = out.replace(BARE_RULES_ARG_RE, "$1");
  // Type-only function params: `func(..., *params.Rules)`.
  out = out.replace(PARAMS_RULES_ARG_RE, "$1");
  // Clean up empty argument slots left behind by the removals.
  out = out.replace(/\(\s*,/g, "(").replace(/,\s*\)/g, ")").replace(/,\s*,/g, ",");
  return out.replace(/[\s,]+/g, "").trim();
}

// Returns false iff the diff changes an existing (non-fork-gated) code path in a consensus/operational
// file: either ADDS an unguarded executable statement, or PURELY DELETES one (an unpaired `-` exec line
// not matched by a near-identical `+`, i.e. not a rules-plumbing replacement). Scope is tracked at the
// BLOCK level (by indentation) so a fork-guard block does NOT excuse an unguarded change in the SAME
// hunk — e.g. `if rules.IsAmsterdam { new() }` plus an unconditional `db.SubBalance(...)` change, or a
// deleted `return ErrX` / `validateFoo()`.
export function allNewBehaviorGuarded(diff: string): boolean {
  for (const h of consensusHunks(diff)) {
    // Fingerprints of ADDED lines that are rules-ARGUMENT plumbing (signature/call gained a rules arg).
    // A `-` line is a safe modification ONLY if its match here is itself plumbing — NOT any normalized
    // text match (which would wrongly excuse a moved `return`/control-flow line).
    const plumbingAddedNorm = new Set<string>();
    for (const raw of h.body) {
      if (raw.startsWith("+") && isRulesArgPlumbing(raw.slice(1))) plumbingAddedNorm.add(normForPairing(raw.slice(1)));
    }

    let guardIndent: number | null = null; // indent of the innermost active fork-guard `if`
    let addedFuncIndent: number | null = null; // top-level newly-added helper body; not reachable unless called
    for (let i = 0; i < h.body.length; i++) {
      const raw = h.body[i]!;
      const isRemoved = raw.startsWith("-");
      const isAdded = raw.startsWith("+");
      const text = isAdded || isRemoved || raw.startsWith(" ") ? raw.slice(1) : raw;
      const trimmed = text.trim();

      // Pure-deletion check: an executable `-` line removes behavior unconditionally → not fully
      // fork-gated, UNLESS it is paired with a rules-ARGUMENT-plumbing `+` (a signature/call-site that
      // merely gained a rules arg). Control-flow deletions are never plumbing, so a moved `return`/`if`
      // is always flagged. (Deletions aren't in the new file, so guard-scope can't see them; flag
      // conservatively — erring toward NOT capping.)
      if (isRemoved) {
        if (
          isExecutableStmt(trimmed) &&
          !declName("+" + text) &&
          !isAnnotatedNonConsensusMetadataDeletion(trimmed, h.body, i) &&
          !plumbingAddedNorm.has(normForPairing(text))
        ) {
          return false;
        }
        continue; // not part of the new-file guard-scope walk
      }

      const indent = leadingWidth(text);
      // A newly-added function/method body is additive API surface, not a change to an existing execution
      // path. If the same PR also adds an unguarded call to it, that call site is caught separately. This is
      // required for real EIP-7708: EmitLogsForBurnAccounts is a new helper whose body is unguarded, but its
      // call sites are fork-gated.
      if (addedFuncIndent !== null && trimmed !== "" && indent <= addedFuncIndent) {
        addedFuncIndent = null;
      }
      const inAddedFunc = addedFuncIndent !== null && indent > addedFuncIndent;

      // Dedent closes the guard block (a non-`} else` line at or below the guard's `if` indent).
      if (guardIndent !== null && trimmed !== "" && indent <= guardIndent && !/^}\s*else\b/.test(trimmed)) {
        guardIndent = null;
      }
      const inGuard = guardIndent !== null && indent > guardIndent;
      const opensGuard = opensForkGuardLine(text);
      const opensAddedFunc = isAdded && opensAddedFunctionDecl(text);
      if (
        isAdded &&
        !inAddedFunc &&
        !inGuard &&
        !opensGuard &&
        !opensAddedFunc &&
        !isInterfaceMethodSignature(trimmed, h.header) &&
        !isRulesArgPlumbing(text) &&
        !declName("+" + text) &&
        isExecutableStmt(trimmed)
      ) {
        return false;
      }
      if (opensAddedFunc) addedFuncIndent = indent;
      if (opensGuard) guardIndent = indent;
    }
  }
  return true;
}

// ----------------------------------------------------------------------------
// stage1OperationalDependency (A: allowlist, B: trusted downstream grep)
// ----------------------------------------------------------------------------

// Option A — symbols/areas Mantle stage-1 components consume operationally (seeded from the Elysium
// upgrade plan §4.2.2: op-batcher's calldata floor-gas estimation). Intentionally small; extensible.
const STAGE1_OPERATIONAL_ALLOWLIST: RegExp[] = [
  /^FloorDataGas$/,
  /^TxCostFloorPerToken/, // TxCostFloorPerToken / TxCostFloorPerToken7976
  /FloorDataGas/,
  /L1FeeScalar/i,
  /CalldataGas/i,
];

function matchesAllowlist(symbols: string[]): boolean {
  return symbols.some((s) => STAGE1_OPERATIONAL_ALLOWLIST.some((re) => re.test(s)));
}

const STAGE1_DIRS = ["op-batcher", "op-node", "op-proposer", "op-service"];

function gitBranch(cloneDir: string): string | null {
  try {
    return execFileSync("git", ["-C", cloneDir, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}
function gitHead(cloneDir: string): string | null {
  try {
    return execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

// Grep the stage-1 dirs for any of `symbols`. Returns true on a hit, false on a clean miss, null if the
// dirs can't be searched.
function stage1DirsReference(cloneDir: string, symbols: string[]): boolean | null {
  if (symbols.length === 0) return null;
  const dirs = STAGE1_DIRS.map((d) => join(cloneDir, d)).filter((d) => existsSync(d));
  if (dirs.length === 0) return null;
  const args = ["-C", cloneDir, "grep", "-l", "-I", "-w"];
  for (const s of symbols.slice(0, 16)) args.push("-e", s);
  args.push("--", ...STAGE1_DIRS);
  // spawnSync (not execFileSync) so we can read the exit status: git grep exits 0 = match found,
  // 1 = clean no-match (a real negative), >1 = error (inconclusive → null). Treating an error as a
  // clean miss would let a broken grep produce a wrong `false` → a wrong cap.
  const res = spawnSync("git", args, { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
  if (res.error) return null;
  if (res.status === 0) return (res.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).length > 0;
  if (res.status === 1) return false; // clean no-match
  return null; // any other status (>1) is a git error, not a negative
}

// Resolve a TRUSTED-current mantle-v2 stage-1 clone state. Only such a state may produce a `false`.
function trustedMantleV2(opts: DetectForkGateOpts): { cloneDir: string } | null {
  const st = opts.stage1CloneStates?.mantleV2;
  if (!st) return null;
  if (st.syncedThisRun !== true) return null;
  const branch = gitBranch(st.cloneDir);
  if (!branch || branch !== st.configuredBranch) return null; // wrong branch / detached / pinned
  const head = gitHead(st.cloneDir);
  if (!head || head !== st.commitHash) return null; // not at the synced commit (drifted/--ref pinned)
  return { cloneDir: st.cloneDir };
}

// Raw candidate clone (from clonesDir / stage1CloneDirs) — usable for CONSERVATIVE positive hits only.
function rawMantleV2Candidate(opts: DetectForkGateOpts): string | null {
  if (opts.stage1CloneDirs?.mantleV2 && existsSync(opts.stage1CloneDirs.mantleV2)) return opts.stage1CloneDirs.mantleV2;
  if (opts.clonesDir) {
    const guess = join(opts.clonesDir, "mantle-xyz-mantle-v2");
    if (existsSync(guess)) return guess;
  }
  return null;
}

// tri-state: true (A hit OR B reference) | false (A miss AND trusted B clean) | null (unknown)
export function stage1OperationalDependency(
  allSymbols: string[],
  newSymbols: string[],
  opts: DetectForkGateOpts
): { value: boolean | null; reason: string } {
  // A — allowlist hit on any changed symbol.
  if (matchesAllowlist(allSymbols)) return { value: true, reason: "allowlist hit (stage-1 operational symbol)" };

  // B — conservative positive: a reference found in ANY readable candidate clone counts as a dependency.
  const trusted = trustedMantleV2(opts);
  const raw = rawMantleV2Candidate(opts);
  for (const cloneDir of [trusted?.cloneDir, raw].filter((d): d is string => !!d)) {
    const ref = stage1DirsReference(cloneDir, newSymbols);
    if (ref === true) return { value: true, reason: "stage-1 dir references a newly-added symbol" };
  }

  // B — safe negative requires (i) a non-generic newly-added symbol to grep, AND (ii) a TRUSTED-current
  // mantle-v2 clone with a clean miss. A raw/stale clone miss proves nothing.
  if (newSymbols.length === 0) return { value: null, reason: "no non-generic changed symbol to corroborate a negative" };
  if (!trusted) return { value: null, reason: "no trusted-current mantle-v2 stage-1 clone state" };
  const ref = stage1DirsReference(trusted.cloneDir, newSymbols);
  if (ref === false) return { value: false, reason: "allowlist miss + trusted mantle-v2 stage-1 dirs have no reference" };
  return { value: null, reason: "trusted stage-1 grep inconclusive" };
}

// ----------------------------------------------------------------------------
// targetActivated — is the gating fork active in the target clone?
// ----------------------------------------------------------------------------

// Read the target clone's chain config for the gating fork's activation time field. Mantle gates the
// Glamsterdam EVM via MantleElysiumTime → AmsterdamTime, both nil in stage-1.
export function readForkActivation(cloneDir: string | undefined, fork: string | null): boolean | null {
  if (!cloneDir || !fork) return null;
  // Scan ALL of params/*.go — the real op-geth assigns MantleElysiumTime/AmsterdamTime in params/mantle.go,
  // not only params/config.go (which just declares the struct field). Reading config.go alone would see
  // the bare field and wrongly report "inactive". Fall back to a fixed candidate list if params/ can't be
  // listed. Fields: <Fork>Time and the Mantle gate MantleElysiumTime (which drives AmsterdamTime).
  let files: string[];
  try {
    files = readdirSync(join(cloneDir, "params"))
      .filter((f) => f.endsWith(".go"))
      .map((f) => join("params", f));
  } catch {
    files = ["params/config.go", "params/mantle.go", "params/mantle_config.go", "params/optimism_config.go"];
  }
  const fields = [`${fork}Time`, "MantleElysiumTime"];
  let sawField = false;
  for (const rel of files) {
    let content: string;
    try {
      content = readFileSync(join(cloneDir, rel), "utf-8");
    } catch {
      continue;
    }
    for (const field of fields) {
      if (!content.includes(field)) continue;
      sawField = true;
      // A concrete activation assigns a non-nil timestamp, e.g. `cfg.AmsterdamTime = newUint64(...)`,
      // `= u64(...)`, `= &x`, or a numeric literal. A bare struct-field declaration / `= nil` is inactive.
      const activeRe = new RegExp(`${field}\\s*[:=]\\s*(?:newUint64|u64|uint64ptr|&|new\\()\\s*\\(?|${field}\\s*[:=]\\s*\\d`);
      if (activeRe.test(content)) return true;
    }
  }
  // Field exists somewhere but no concrete activation → not activated. Field never found → unknown.
  return sawField ? false : null;
}

// ----------------------------------------------------------------------------
// Orchestrator
// ----------------------------------------------------------------------------

export function detectForkGate(diff: string, opts: DetectForkGateOpts = {}): ForkGateResult {
  const forks = recognizedForkGuards(diff);
  const fork = forks[0] ?? null;
  const newSymbols = newlyAddedSymbols(diff);
  const allSymbols = allChangedSymbols(diff);

  if (forks.length === 0) {
    return {
      fullyForkGated: false,
      fork: null,
      targetActivated: null,
      stage1OperationalDependency: null,
      changedSymbols: newSymbols,
      reason: "no fork-activation guard detected in the diff",
    };
  }

  const guarded = allNewBehaviorGuarded(diff);
  const dep = stage1OperationalDependency(allSymbols, newSymbols, opts);
  const targetActivated = readForkActivation(opts.cloneDir, fork);

  const fullyForkGated = guarded && dep.value === false;
  const reasonParts = [
    `fork=${fork}`,
    `allNewBehaviorGuarded=${guarded}`,
    `stage1OperationalDependency=${dep.value} (${dep.reason})`,
    `targetActivated=${targetActivated}`,
  ];
  return {
    fullyForkGated,
    fork,
    targetActivated,
    stage1OperationalDependency: dep.value,
    changedSymbols: newSymbols,
    reason: reasonParts.join("; "),
  };
}
