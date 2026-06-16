import { describe, it, expect, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectForkGate,
  recognizedForkGuards,
  newlyAddedSymbols,
  allChangedSymbols,
  allNewBehaviorGuarded,
  stage1OperationalDependency,
  readForkActivation,
  type Stage1CloneState,
} from "./fork-gate";

// ---------------------------------------------------------------------------
// tmp git clone helper (for the trusted-stage-1 and targetActivated reads)
// ---------------------------------------------------------------------------
const dirs: string[] = [];
function makeClone(files: Record<string, string>): { dir: string; branch: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "forkgate-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  const git = (args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  git(["init", "-q"]);
  git(["config", "user.email", "t@t.t"]);
  git(["config", "user.name", "t"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "x"]);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const head = git(["rev-parse", "HEAD"]).trim();
  return { dir, branch, head };
}
function trustedState(c: { dir: string; branch: string; head: string }): Stage1CloneState {
  return { cloneDir: c.dir, configuredBranch: c.branch, commitHash: c.head, lastFetchAt: "x", syncedThisRun: true };
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// ---------------------------------------------------------------------------
// Fixtures: 7708-like (fully-gated additive, NEW specific symbol, no stage-1 dep)
//           7976-like (allowlist hit on FloorDataGas) — structurally identical plumbing
// ---------------------------------------------------------------------------
const DIFF_7708 = `diff --git a/core/evm.go b/core/evm.go
--- a/core/evm.go
+++ b/core/evm.go
@@ -10,4 +10,9 @@ func Transfer() {
-func Transfer(db vm.StateDB, sender, recipient common.Address, amount *uint256.Int) {
+func Transfer(db vm.StateDB, sender, recipient common.Address, amount *uint256.Int, rules *params.Rules) {
+	if rules.IsAmsterdam && !amount.IsZero() {
+		db.EmitLogsForBurnAccounts()
+	}
 	db.SubBalance(sender, amount)
diff --git a/params/protocol_params.go b/params/protocol_params.go
--- a/params/protocol_params.go
+++ b/params/protocol_params.go
@@ -1,1 +1,2 @@
+	EthTransferLogEvent = common.HexToHash("0xddf252ad")
`;

const DIFF_7976 = `diff --git a/core/state_transition.go b/core/state_transition.go
--- a/core/state_transition.go
+++ b/core/state_transition.go
@@ -50,4 +50,9 @@ func FloorDataGas() {
-func FloorDataGas(data []byte) (uint64, error) {
+func FloorDataGas(rules params.Rules, data []byte) (uint64, error) {
+	if rules.IsAmsterdam {
+		tokenCost = params.TxCostFloorPerToken7976
+	} else {
+		tokenCost = params.TxCostFloorPerToken
+	}
diff --git a/params/protocol_params.go b/params/protocol_params.go
--- a/params/protocol_params.go
+++ b/params/protocol_params.go
@@ -1,1 +1,2 @@
+	TxCostFloorPerToken7976 uint64 = 16
`;

// header field add (no runtime guard) — the stale-mirror path's domain, NOT fork-gated
const DIFF_HEADER = `diff --git a/core/types/block.go b/core/types/block.go
--- a/core/types/block.go
+++ b/core/types/block.go
@@ -100,2 +100,3 @@ type Header struct {
+	SlotNumber *uint64 \`json:"slotNumber" rlp:"optional"\`
`;

// mixed PR: a fully-gated feature AND an unguarded modification of existing behavior in a txpool file
const DIFF_MIXED = DIFF_7708 + `diff --git a/core/txpool/validation.go b/core/txpool/validation.go
--- a/core/txpool/validation.go
+++ b/core/txpool/validation.go
@@ -20,3 +20,3 @@ func validateTx() {
-	if tx.Gas() < intrGas {
+	if tx.Gas() < intrGas*2 {
 		return ErrIntrinsicGas
`;

// fully-gated but ONLY generic identifiers → no specific new symbol to corroborate a negative
const DIFF_GENERIC_ONLY = `diff --git a/core/vm/evm.go b/core/vm/evm.go
--- a/core/vm/evm.go
+++ b/core/vm/evm.go
@@ -10,2 +10,5 @@ func run() {
+	if rules.IsAmsterdam {
+		state.Apply(rules)
+	}
`;

describe("recognizedForkGuards", () => {
  it("detects rules.IsAmsterdam / chainRules.IsAmsterdam, ignores IsZero", () => {
    expect(recognizedForkGuards(DIFF_7708)).toEqual(["Amsterdam"]);
  });
  it("header field add has NO fork guard", () => {
    expect(recognizedForkGuards(DIFF_HEADER)).toEqual([]);
  });
  it("historical/value Is-predicates are not fork guards", () => {
    const d = `+++ b/core/x.go\n+\tif rules.IsEIP158 || x.IsZero() || c.IsLondon() {\n`;
    expect(recognizedForkGuards(d)).toEqual([]);
  });
});

describe("changedSymbols extraction", () => {
  it("newlyAddedSymbols = specific NEW decls only (excludes modified Transfer/FloorDataGas, generic names)", () => {
    expect(newlyAddedSymbols(DIFF_7708)).toEqual(["EthTransferLogEvent"]); // NOT Transfer (modified)
    expect(newlyAddedSymbols(DIFF_7976)).toEqual(["TxCostFloorPerToken7976"]); // NOT FloorDataGas (modified)
  });
  it("allChangedSymbols includes modified existing symbols (for allowlist A)", () => {
    expect(allChangedSymbols(DIFF_7976)).toEqual(expect.arrayContaining(["FloorDataGas", "TxCostFloorPerToken7976"]));
  });
});

describe("allNewBehaviorGuarded", () => {
  it("7708 / 7976 (guarded + plumbing) → true", () => {
    expect(allNewBehaviorGuarded(DIFF_7708)).toBe(true);
    expect(allNewBehaviorGuarded(DIFF_7976)).toBe(true);
  });
  it("mixed PR with an unguarded behavior change in txpool → false", () => {
    expect(allNewBehaviorGuarded(DIFF_MIXED)).toBe(false);
  });
  it("SAME-hunk guarded block + unconditional change must be false (GPT review #2: hunk-level skip was wrong)", () => {
    const SAME_HUNK = `diff --git a/core/evm.go b/core/evm.go
--- a/core/evm.go
+++ b/core/evm.go
@@ -10,3 +10,7 @@ func Transfer() {
+\tif rules.IsAmsterdam {
+\t\tdb.EmitLogsForBurnAccounts()
+\t}
-\tdb.SubBalance(sender, amount)
+\tdb.SubBalance(sender, amount, extraUnconditionalArg)
`;
    expect(recognizedForkGuards(SAME_HUNK)).toEqual(["Amsterdam"]); // a guard IS present in the hunk
    expect(allNewBehaviorGuarded(SAME_HUNK)).toBe(false); // …but the unconditional SubBalance change disqualifies
  });
  it("PURE DELETION of unconditional behavior alongside a guarded feature → false (GPT review #3)", () => {
    const DELETION = `diff --git a/core/state_transition.go b/core/state_transition.go
--- a/core/state_transition.go
+++ b/core/state_transition.go
@@ -50,5 +50,7 @@ func execute() {
+\tif rules.IsAmsterdam {
+\t\tst.emitBurnLog()
+\t}
-\treturn ErrIntrinsicGasTooLow
`;
    expect(recognizedForkGuards(DELETION)).toEqual(["Amsterdam"]);
    expect(allNewBehaviorGuarded(DELETION)).toBe(false); // the deleted unconditional `return` disqualifies
  });
  it("moving behavior between fork gates (Prague→Amsterdam) is NOT plumbing → false (GPT review #4)", () => {
    const GATE_MOVE = `diff --git a/core/state_transition.go b/core/state_transition.go
--- a/core/state_transition.go
+++ b/core/state_transition.go
@@ -50,6 +50,8 @@ func execute() {
+\tif rules.IsAmsterdam {
+\t\tst.emitBurnLog()
+\t}
-\tif rules.IsPrague {
-\t\treturn ErrFoo
-\t}
+\tif rules.IsAmsterdam {
+\t\treturn ErrFoo
+\t}
`;
    // Behavior changes when the fork is inactive (ErrFoo was Prague-gated, now Amsterdam-gated).
    expect(allNewBehaviorGuarded(GATE_MOVE)).toBe(false);
  });
  it("non-Go fixtures under a consensus dir (.sol/testdata) are IGNORED (real EIP-7708 had a .sol const)", () => {
    const WITH_SOL = `diff --git a/core/state_transition.go b/core/state_transition.go
--- a/core/state_transition.go
+++ b/core/state_transition.go
@@ -50,3 +50,5 @@ func execute() {
+\tif rules.IsAmsterdam {
+\t\tst.emitBurnLog()
+\t}
diff --git a/core/vm/testdata/precompiles/example.sol b/core/vm/testdata/precompiles/example.sol
--- a/core/vm/testdata/precompiles/example.sol
+++ b/core/vm/testdata/precompiles/example.sol
@@ -1,1 +1,2 @@
+  address public constant target_contract = 0x00000000000000000000000000000000DeaDBeef;
`;
    // The Solidity const line is not Go consensus code; only the guarded Go change remains → true.
    expect(allNewBehaviorGuarded(WITH_SOL)).toBe(true);
  });
  it("rules-plumbing call-site modification (paired -/+) is NOT a behavior deletion → true", () => {
    const PLUMB = `diff --git a/core/state_transition.go b/core/state_transition.go
--- a/core/state_transition.go
+++ b/core/state_transition.go
@@ -50,3 +50,3 @@ func execute() {
-\tfloorDataGas, err = FloorDataGas(msg.Data)
+\tfloorDataGas, err = FloorDataGas(rules, msg.Data)
`;
    expect(allNewBehaviorGuarded(PLUMB)).toBe(true); // -/+ pair is plumbing, not a deletion
  });
  it("real 7708-style &evm.chainRules call-site plumbing remains guarded → true", () => {
    const CHAIN_RULES_PLUMB = `diff --git a/core/vm/evm.go b/core/vm/evm.go
--- a/core/vm/evm.go
+++ b/core/vm/evm.go
@@ -283,3 +283,3 @@ func (evm *EVM) Call() {
-\tevm.Context.Transfer(evm.StateDB, caller, addr, value)
+\tevm.Context.Transfer(evm.StateDB, caller, addr, value, &evm.chainRules)
diff --git a/core/vm/instructions.go b/core/vm/instructions.go
--- a/core/vm/instructions.go
+++ b/core/vm/instructions.go
@@ -934,3 +934,8 @@ func opSelfdestruct6780() {
+\tif evm.chainRules.IsAmsterdam && !balance.IsZero() {
+\t\tevm.StateDB.AddLog(types.EthTransferLog(this, beneficiary, balance))
+\t}
`;
    expect(allNewBehaviorGuarded(CHAIN_RULES_PLUMB)).toBe(true);
  });
  it("new helper function body is additive, but an unguarded call to it is not", () => {
    const NEW_HELPER_ONLY = `diff --git a/core/state/statedb.go b/core/state/statedb.go
--- a/core/state/statedb.go
+++ b/core/state/statedb.go
@@ -1,2 +1,9 @@
+func (s *StateDB) EmitLogsForBurnAccounts() {
+\tfor addr := range s.journal.dirties {
+\t\ts.AddLog(types.EthBurnLog(addr))
+\t}
+}
diff --git a/core/vm/instructions.go b/core/vm/instructions.go
--- a/core/vm/instructions.go
+++ b/core/vm/instructions.go
@@ -934,3 +934,8 @@ func opSelfdestruct6780() {
+\tif evm.chainRules.IsAmsterdam {
+\t\tevm.StateDB.EmitLogsForBurnAccounts()
+\t}
`;
    expect(allNewBehaviorGuarded(NEW_HELPER_ONLY)).toBe(true);

    const UNGUARDED_CALL = NEW_HELPER_ONLY + `diff --git a/core/vm/evm.go b/core/vm/evm.go
--- a/core/vm/evm.go
+++ b/core/vm/evm.go
@@ -283,3 +283,4 @@ func (evm *EVM) Call() {
+\tevm.StateDB.EmitLogsForBurnAccounts()
`;
    expect(allNewBehaviorGuarded(UNGUARDED_CALL)).toBe(false);
  });
  it("annotated non-consensus metadata field deletion does not block a fully-gated feature", () => {
    const NON_CONSENSUS_METADATA = `diff --git a/core/vm/instructions.go b/core/vm/instructions.go
--- a/core/vm/instructions.go
+++ b/core/vm/instructions.go
@@ -934,6 +934,13 @@ func opSelfdestruct6780() {
+\tif evm.chainRules.IsAmsterdam && !balance.IsZero() {
+\t\tevm.StateDB.AddLog(types.EthBurnLog(this, balance))
+\t}
@@ -1086,9 +1093,6 @@ func makeLog(size int) executionFunc {
 \t\t\tAddress: scope.Contract.Address(),
-\t\t\t// This is a non-consensus field, but assigned here because
-\t\t\t// core/state doesn't know the current block number.
-\t\t\tBlockNumber: evm.Context.BlockNumber.Uint64(),
 \t\t})
`;
    expect(allNewBehaviorGuarded(NON_CONSENSUS_METADATA)).toBe(true);
  });
  it("interface method additions are declarations, not unguarded calls", () => {
    const INTERFACE_METHOD = `diff --git a/core/vm/interface.go b/core/vm/interface.go
--- a/core/vm/interface.go
+++ b/core/vm/interface.go
@@ -87,6 +87,7 @@ type StateDB interface {
 \tAddLog(*types.Log)
+\tEmitLogsForBurnAccounts()
 \tAddPreimage(common.Hash, []byte)
diff --git a/core/vm/instructions.go b/core/vm/instructions.go
--- a/core/vm/instructions.go
+++ b/core/vm/instructions.go
@@ -934,6 +934,13 @@ func opSelfdestruct6780() {
+\tif evm.chainRules.IsAmsterdam {
+\t\tevm.StateDB.EmitLogsForBurnAccounts()
+\t}
`;
    expect(allNewBehaviorGuarded(INTERFACE_METHOD)).toBe(true);
  });
  it("unannotated struct-literal field deletion still blocks the cap", () => {
    const CONSENSUS_FIELD_DELETE = `diff --git a/core/vm/instructions.go b/core/vm/instructions.go
--- a/core/vm/instructions.go
+++ b/core/vm/instructions.go
@@ -934,6 +934,13 @@ func opSelfdestruct6780() {
+\tif evm.chainRules.IsAmsterdam && !balance.IsZero() {
+\t\tevm.StateDB.AddLog(types.EthBurnLog(this, balance))
+\t}
@@ -1086,9 +1093,6 @@ func makeLog(size int) executionFunc {
 \t\t\tAddress: scope.Contract.Address(),
-\t\t\tGas: evm.Context.GasLimit.Uint64(),
 \t\t})
`;
    expect(allNewBehaviorGuarded(CONSENSUS_FIELD_DELETE)).toBe(false);
  });
});

describe("stage1OperationalDependency (A allowlist + B trusted grep)", () => {
  it("A: allowlist hit (FloorDataGas) → true", () => {
    const r = stage1OperationalDependency(allChangedSymbols(DIFF_7976), newlyAddedSymbols(DIFF_7976), {});
    expect(r.value).toBe(true);
  });
  it("no trusted clone + no allowlist hit → null (UNKNOWN, never false)", () => {
    const r = stage1OperationalDependency(allChangedSymbols(DIFF_7708), newlyAddedSymbols(DIFF_7708), {});
    expect(r.value).toBeNull();
  });
  it("trusted clone with NO reference + specific symbol → false (cappable)", () => {
    const c = makeClone({ "op-batcher/driver.go": "package batcher\nfunc send() { core.FloorDataGas() }\n" });
    const r = stage1OperationalDependency(allChangedSymbols(DIFF_7708), newlyAddedSymbols(DIFF_7708), { stage1CloneStates: { mantleV2: trustedState(c) } });
    expect(r.value).toBe(false);
  });
  it("trusted clone that DOES reference the new symbol → true", () => {
    const c = makeClone({ "op-node/derive.go": "package derive\nvar x = EthTransferLogEvent\n" });
    const r = stage1OperationalDependency(allChangedSymbols(DIFF_7708), newlyAddedSymbols(DIFF_7708), { stage1CloneStates: { mantleV2: trustedState(c) } });
    expect(r.value).toBe(true);
  });
  it("V8b — stale/untrusted clone (wrong branch) → null, never false", () => {
    const c = makeClone({ "op-batcher/driver.go": "package batcher\n" });
    const bad: Stage1CloneState = { ...trustedState(c), configuredBranch: "some-other-branch" };
    const r = stage1OperationalDependency(allChangedSymbols(DIFF_7708), newlyAddedSymbols(DIFF_7708), { stage1CloneStates: { mantleV2: bad } });
    expect(r.value).toBeNull();
  });
  it("V8c — no specific new symbol → null even with a trusted clone", () => {
    const c = makeClone({ "op-batcher/driver.go": "package batcher\n" });
    const r = stage1OperationalDependency(allChangedSymbols(DIFF_GENERIC_ONLY), newlyAddedSymbols(DIFF_GENERIC_ONLY), { stage1CloneStates: { mantleV2: trustedState(c) } });
    expect(r.value).toBeNull();
  });
});

describe("readForkActivation", () => {
  it("AmsterdamTime field present but nil → false (not activated)", () => {
    const c = makeClone({ "params/config.go": "package params\ntype ChainConfig struct {\n\tAmsterdamTime *uint64 `json:\"amsterdamTime,omitempty\"`\n}\n" });
    expect(readForkActivation(c.dir, "Amsterdam")).toBe(false);
  });
  it("AmsterdamTime assigned a concrete timestamp → true", () => {
    const c = makeClone({ "params/config.go": "package params\nfunc apply(cfg *ChainConfig) {\n\tcfg.AmsterdamTime = newUint64(100)\n}\n" });
    expect(readForkActivation(c.dir, "Amsterdam")).toBe(true);
  });
  it("config not found → null (unknown)", () => {
    const c = makeClone({ "README.md": "x" });
    expect(readForkActivation(c.dir, "Amsterdam")).toBeNull();
  });
});

describe("detectForkGate — end to end (V1-7708 / V7-7976)", () => {
  // One repo doubles as the target clone (params/config.go) AND the trusted mantle-v2 stage-1 clone.
  const cleanRepo = () =>
    makeClone({
      "params/config.go": "package params\ntype ChainConfig struct {\n\tAmsterdamTime *uint64\n\tMantleElysiumTime *uint64\n}\n",
      "op-batcher/driver.go": "package batcher\nfunc send() { _ = core.FloorDataGas }\n",
      "op-node/derive.go": "package derive\n",
    });

  it("V1-7708: fully fork-gated, no stage-1 dep, fork not activated → fullyForkGated=true (cappable)", () => {
    const c = cleanRepo();
    const r = detectForkGate(DIFF_7708, { cloneDir: c.dir, stage1CloneStates: { mantleV2: trustedState(c) } });
    expect(r.fork).toBe("Amsterdam");
    expect(r.stage1OperationalDependency).toBe(false);
    expect(r.targetActivated).toBe(false);
    expect(r.fullyForkGated).toBe(true);
  });

  it("V7-7976: identical plumbing but FloorDataGas is a stage-1 dependency → fullyForkGated=false (still alerts)", () => {
    const c = cleanRepo();
    const r = detectForkGate(DIFF_7976, { cloneDir: c.dir, stage1CloneStates: { mantleV2: trustedState(c) } });
    expect(r.stage1OperationalDependency).toBe(true); // allowlist hit on FloorDataGas
    expect(r.fullyForkGated).toBe(false);
  });

  it("header field add → no fork guard → fullyForkGated=false (left to the stale-mirror path)", () => {
    const r = detectForkGate(DIFF_HEADER, {});
    expect(r.fork).toBeNull();
    expect(r.fullyForkGated).toBe(false);
  });

  it("no trusted clone → stage-1 dep unknown → fullyForkGated=false (fail-safe, no cap)", () => {
    const c = makeClone({ "params/config.go": "package params\ntype ChainConfig struct { AmsterdamTime *uint64 }\n" });
    const r = detectForkGate(DIFF_7708, { cloneDir: c.dir });
    expect(r.stage1OperationalDependency).toBeNull();
    expect(r.fullyForkGated).toBe(false);
  });
});
