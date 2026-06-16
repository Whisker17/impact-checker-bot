import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractContractDeltas,
  findLocalContractMirror,
  findLocalContractMirrors,
  verifyContractDrift,
  deriveStaleMirrorClassification,
  isConsensusEncoded,
  parseGoStructs,
  parseRustStructs,
  type ContractDelta,
  type MirrorMatch,
  type SemanticDomain,
  type DriftActual,
  type Severity,
} from "./contract-drift";

function tmpRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cdrift-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

const dirs: string[] = [];
function repo(files: Record<string, string>): string {
  const d = tmpRepo(files);
  dirs.push(d);
  return d;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// ---------------------------------------------------------------------------
// Step A — diff extraction
// ---------------------------------------------------------------------------

const GO_FIELD_ADD_DIFF = `diff --git a/core/types/block.go b/core/types/block.go
--- a/core/types/block.go
+++ b/core/types/block.go
@@ -100,6 +100,7 @@ type Header struct {
 \tParentHash common.Hash \`json:"parentHash"\`
 \tRoot       common.Hash \`json:"stateRoot"\`
+\tSlotNumber *uint64     \`json:"slotNumber" rlp:"optional"\`
 \tExtra      []byte      \`json:"extraData"\`
`;

const GO_TAG_CHANGE_DIFF = `diff --git a/core/types/block.go b/core/types/block.go
--- a/core/types/block.go
+++ b/core/types/block.go
@@ -40,7 +40,7 @@ type Header struct {
 \tParentHash common.Hash \`json:"parentHash"\`
 \tStateRoot  common.Hash \`json:"stateRoot"\`
-\tSlotNumber *uint64     \`json:"slotNumber"\`
+\tSlotNumber *uint64     \`json:"slotNumber,omitempty"\`
 \tExtra      []byte      \`json:"extraData"\`
`;

const RUST_FIELD_ADD_DIFF = `diff --git a/crates/types/src/header.rs b/crates/types/src/header.rs
--- a/crates/types/src/header.rs
+++ b/crates/types/src/header.rs
@@ -10,6 +10,7 @@ pub struct Header {
     pub parent_hash: B256,
     pub state_root: B256,
+    pub slot_number: Option<u64>,
     pub extra_data: Bytes,
`;

describe("extractContractDeltas", () => {
  it("Go: field addition with siblings + serialized key", () => {
    const d = extractContractDeltas(GO_FIELD_ADD_DIFF);
    expect(d).toHaveLength(1);
    expect(d[0]!.kind).toBe("field-added");
    expect(d[0]!.member).toBe("SlotNumber");
    expect(d[0]!.serializedKey).toBe("slotNumber");
    expect(d[0]!.enclosingContract).toBe("Header");
    expect(d[0]!.siblingMembers).toEqual(expect.arrayContaining(["ParentHash", "Root", "Extra"]));
    expect(d[0]!.siblingMembers).not.toContain("SlotNumber");
  });

  it("Go: tag change is detected as tag-changed with expected/old tag", () => {
    const d = extractContractDeltas(GO_TAG_CHANGE_DIFF);
    expect(d).toHaveLength(1);
    expect(d[0]!.kind).toBe("tag-changed");
    expect(d[0]!.member).toBe("SlotNumber");
    expect(d[0]!.expectedTag).toBe('json:"slotNumber,omitempty"');
    expect(d[0]!.oldTag).toBe('json:"slotNumber"');
  });

  it("Rust: field addition with siblings", () => {
    const d = extractContractDeltas(RUST_FIELD_ADD_DIFF);
    expect(d).toHaveLength(1);
    expect(d[0]!.language).toBe("rust");
    expect(d[0]!.member).toBe("slot_number");
    expect(d[0]!.siblingMembers).toEqual(expect.arrayContaining(["parent_hash", "state_root", "extra_data"]));
  });
});

// ---------------------------------------------------------------------------
// Fixture 1 — stale-mirror detection (the P1 regression): finds the mirror even
// though the new identifier is ENTIRELY ABSENT from the target.
// ---------------------------------------------------------------------------

describe("findLocalContractMirror — stale-mirror detection", () => {
  const [delta] = extractContractDeltas(GO_FIELD_ADD_DIFF);

  it("Go: locates mirror by siblings and reports missing (pre-adaptation)", () => {
    const dir = repo({
      "op-service/sources/types.go": `package sources
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tRoot       common.Hash \`json:"stateRoot"\`
\tExtra      []byte      \`json:"extraData"\`
}
`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m).not.toBeNull();
    expect(m!.mirror).toBe("RPCHeader");
    expect(m!.actual).toBe("missing");
    expect(m!.siblingOverlap).toBeGreaterThanOrEqual(2);
  });

  it("Go: reports present when the field exists (post-adaptation)", () => {
    const dir = repo({
      "op-service/sources/types.go": `package sources
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tRoot       common.Hash \`json:"stateRoot"\`
\tSlotNumber *uint64     \`json:"slotNumber" rlp:"optional"\`
\tExtra      []byte      \`json:"extraData"\`
}
`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m).not.toBeNull();
    expect(m!.actual).toBe("present");
  });

  it("Rust: locates mirror by siblings and reports missing", () => {
    const [rdelta] = extractContractDeltas(RUST_FIELD_ADD_DIFF);
    const dir = repo({
      "crates/node/src/rpc_header.rs": `pub struct RpcHeader {
    pub parent_hash: B256,
    pub state_root: B256,
    pub extra_data: Bytes,
}
`,
    });
    const m = findLocalContractMirror(dir, rdelta!);
    expect(m).not.toBeNull();
    expect(m!.actual).toBe("missing");
  });
});

// ---------------------------------------------------------------------------
// Fixture 2 — tag-divergence detection
// ---------------------------------------------------------------------------

describe("findLocalContractMirror — tag divergence", () => {
  it("Go: field present with OLD tag -> tag-diverged + observedTag captured", () => {
    const [delta] = extractContractDeltas(GO_TAG_CHANGE_DIFF);
    const dir = repo({
      "op-service/sources/types.go": `package sources
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tStateRoot  common.Hash \`json:"stateRoot"\`
\tSlotNumber *uint64     \`json:"slotNumber"\`
\tExtra      []byte      \`json:"extraData"\`
}
`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m).not.toBeNull();
    expect(m!.actual).toBe("tag-diverged");
    expect(m!.observedTag).toBe('json:"slotNumber"');
    expect(m!.expectedTag).toBe('json:"slotNumber,omitempty"');
  });

  it("Go: field present with NEW tag -> present", () => {
    const [delta] = extractContractDeltas(GO_TAG_CHANGE_DIFF);
    const dir = repo({
      "op-service/sources/types.go": `package sources
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tStateRoot  common.Hash \`json:"stateRoot"\`
\tSlotNumber *uint64     \`json:"slotNumber,omitempty"\`
\tExtra      []byte      \`json:"extraData"\`
}
`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m!.actual).toBe("present");
  });

  it("Rust serde: field present with OLD rename -> tag-diverged (classifier path)", () => {
    const rdelta: ContractDelta = {
      language: "rust",
      file: "crates/types/src/header.rs",
      enclosingContract: "Header",
      kind: "tag-changed",
      member: "slot_number",
      serializedKey: "slotNumber",
      expectedTag: 'serde(rename = "slotNumber", skip_serializing_if = "Option::is_none")',
      oldTag: 'serde(rename = "slotNumber")',
      upstreamRawTag: 'serde(rename = "slotNumber", skip_serializing_if = "Option::is_none")',
      siblingMembers: ["parent_hash", "state_root", "extra_data"],
      siblingKeys: [],
      semanticDomain: "header",
    };
    const dir = repo({
      "crates/node/src/rpc_header.rs": `pub struct RpcHeader {
    pub parent_hash: B256,
    pub state_root: B256,
    #[serde(rename = "slotNumber")]
    pub slot_number: Option<u64>,
    pub extra_data: Bytes,
}
`,
    });
    const m = findLocalContractMirror(dir, rdelta);
    expect(m).not.toBeNull();
    expect(m!.actual).toBe("tag-diverged");
  });
});

// ---------------------------------------------------------------------------
// Fixture 3 — false-positive guard: a lone shared field name with no sibling
// overlap must NOT be matched as a mirror (the >=2 sibling-overlap v1 rule).
// ---------------------------------------------------------------------------

describe("findLocalContractMirror — false-positive guard", () => {
  it("Go: unrelated struct sharing only the field name is NOT a mirror", () => {
    const [delta] = extractContractDeltas(GO_FIELD_ADD_DIFF);
    const dir = repo({
      "metrics/collector.go": `package metrics
type SlotMetrics struct {
\tslotNumber uint64
\tlatencyMs  uint64
\tcacheHits  uint64
}
`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m).toBeNull();
  });
});

// A genuinely-stale smaller mirror must NOT be hidden behind a larger already-synced one.
describe("findLocalContractMirrors — does not hide a stale mirror behind a synced one", () => {
  it("Go: returns BOTH the synced full mirror and the smaller stale mirror", () => {
    const [delta] = extractContractDeltas(GO_FIELD_ADD_DIFF);
    const dir = repo({
      "full/header.go": `package full
type FullHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tRoot       common.Hash \`json:"stateRoot"\`
\tExtra      []byte      \`json:"extraData"\`
\tSlotNumber *uint64     \`json:"slotNumber"\`
}
`,
      "rpc/header.go": `package rpc
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tRoot       common.Hash \`json:"stateRoot"\`
\tExtra      []byte      \`json:"extraData"\`
}
`,
    });
    const all = findLocalContractMirrors(dir, delta!);
    const byName = Object.fromEntries(all.map((m) => [m.mirror, m]));
    expect(byName["FullHeader"]!.actual).toBe("present");
    expect(byName["RPCHeader"]!.actual).toBe("missing"); // the smaller stale mirror is still surfaced
  });
});

// verifyContractDrift re-parses the REAL struct from the file — it must NOT be foolable by a partial
// snippet that omits the member to fake a "missing".
describe("verifyContractDrift — validates against the real file, not a snippet", () => {
  it("Go: 'missing' claim is REJECTED when the real struct actually has the field", () => {
    const dir = repo({
      "rpc/header.go": `package rpc
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tSlotNumber *uint64     \`json:"slotNumber"\`
}
`,
    });
    const res = verifyContractDrift(join(dir, "rpc/header.go"), "go", {
      mirror: "RPCHeader",
      member: "SlotNumber",
      expectedTag: 'json:"slotNumber"',
      actual: "missing",
    });
    expect(res.ok).toBe(false); // real struct HAS SlotNumber -> the "missing" claim must fail
  });

  it("Go: 'present' claim with a WRONG expectedTag is REJECTED", () => {
    const dir = repo({
      "rpc/header.go": `package rpc
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tSlotNumber *uint64     \`json:"slotNumber"\`
}
`,
    });
    const res = verifyContractDrift(join(dir, "rpc/header.go"), "go", {
      mirror: "RPCHeader",
      member: "SlotNumber",
      expectedTag: 'json:"slotNumber,omitempty"', // real has json:"slotNumber" (no omitempty)
      actual: "present",
    });
    expect(res.ok).toBe(false);
  });

  it("Go: 'tag-diverged' claim is REJECTED when the real field has NO tag", () => {
    const dir = repo({
      "rpc/header.go": `package rpc
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tSlotNumber *uint64
}
`,
    });
    const res = verifyContractDrift(join(dir, "rpc/header.go"), "go", {
      mirror: "RPCHeader",
      member: "SlotNumber",
      expectedTag: 'json:"slotNumber,omitempty"',
      observedTag: 'json:"slotNumber"',
      actual: "tag-diverged",
    });
    expect(res.ok).toBe(false); // real field has no tag -> not a tag-divergence
  });

  it("Go: 'missing' claim is ACCEPTED when the real struct lacks the field", () => {
    const dir = repo({
      "rpc/header.go": `package rpc
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
}
`,
    });
    const res = verifyContractDrift(join(dir, "rpc/header.go"), "go", {
      mirror: "RPCHeader",
      member: "SlotNumber",
      expectedTag: null,
      actual: "missing",
    });
    expect(res.ok).toBe(true);
  });
});

// Domain guardrail (#3): a header-domain change must NOT match a payload-domain struct that merely
// shares a couple of generic field names.
describe("findLocalContractMirror — semantic-domain guardrail", () => {
  it("Go: header-domain delta does NOT match a payload-domain struct (cross-domain collision)", () => {
    const [delta] = extractContractDeltas(GO_FIELD_ADD_DIFF); // enclosingContract Header -> domain header
    const dir = repo({
      "engine/payload.go": `package engine
type ExecutionPayload struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tStateRoot  common.Hash \`json:"stateRoot"\`
\tGasUsed    uint64      \`json:"gasUsed"\`
}
`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m).toBeNull(); // payload-domain struct rejected for a header-domain delta
  });
});

// Rust serde-only tag change must be extracted from a diff where the attr moved on its own line.
describe("extractContractDeltas — Rust serde tag change", () => {
  it("detects a serde attribute change as tag-changed", () => {
    const diff = `diff --git a/crates/types/src/header.rs b/crates/types/src/header.rs
--- a/crates/types/src/header.rs
+++ b/crates/types/src/header.rs
@@ -10,7 +10,7 @@ pub struct Header {
     pub parent_hash: B256,
     pub state_root: B256,
-    #[serde(rename = "slotNumber")]
+    #[serde(rename = "slotNumber", skip_serializing_if = "Option::is_none")]
     pub slot_number: Option<u64>,
     pub extra_data: Bytes,
`;
    const deltas = extractContractDeltas(diff);
    const tc = deltas.find((d) => d.member === "slot_number" && d.kind === "tag-changed");
    expect(tc).toBeDefined();
    expect(tc!.oldTag).toContain('rename = "slotNumber"');
    expect(tc!.expectedTag).toContain("skip_serializing_if");
    expect(tc!.expectedTag).not.toBe(tc!.oldTag);
  });
});

// ---------------------------------------------------------------------------
// Struct parsers
// ---------------------------------------------------------------------------

describe("struct parsers", () => {
  it("parseGoStructs extracts fields + tags", () => {
    const s = parseGoStructs(`type X struct {
\tA int \`json:"a"\`
\tB string
}`);
    expect(s).toHaveLength(1);
    expect(s[0]!.fields.map((f) => f.ident)).toEqual(["A", "B"]);
    expect(s[0]!.fields[0]!.rawTag).toContain('json:"a"');
  });

  it("parseRustStructs extracts fields + serde", () => {
    const s = parseRustStructs(`pub struct X {
    #[serde(rename = "a")]
    pub a: u64,
    pub b: String,
}`);
    expect(s).toHaveLength(1);
    expect(s[0]!.fields.map((f) => f.ident)).toEqual(["a", "b"]);
    expect(s[0]!.fields[0]!.rawTag).toContain("rename");
  });
});

// ---------------------------------------------------------------------------
// Deterministic stale-mirror severity/confidence (spec 2026-06-16)
// ---------------------------------------------------------------------------

function makeDelta(over: Partial<ContractDelta> = {}): ContractDelta {
  return {
    language: "go",
    file: "core/types/block.go",
    enclosingContract: "Header",
    kind: "field-added",
    member: "SomeField",
    serializedKey: "someField",
    expectedTag: 'json:"someField"',
    oldTag: null,
    upstreamRawTag: 'json:"someField"',
    siblingMembers: [],
    siblingKeys: [],
    semanticDomain: "header",
    ...over,
  };
}
function makeMirror(actual: DriftActual): MirrorMatch {
  return {
    mirror: "RPCHeader",
    file: "op-service/sources/types.go",
    lines: "1-9",
    snippet: "",
    member: "SomeField",
    serializedKey: "someField",
    expectedTag: 'json:"someField"',
    observedTag: null,
    observedRawTag: null,
    actual,
    matchedBy: "sibling-overlap",
    siblingOverlap: 9,
  };
}
const RLP = 'json:"someField,omitempty" rlp:"optional"';
const JSON_ONLY = 'json:"someField,omitempty"';

describe("deriveStaleMirrorClassification — V1 deterministic mapping (no LLM)", () => {
  const cases: Array<{ name: string; domain: SemanticDomain; actual: DriftActual; tag: string; sev: Severity }> = [
    { name: "header + missing + rlp", domain: "header", actual: "missing", tag: RLP, sev: "critical" },
    { name: "header + missing + json-only", domain: "header", actual: "missing", tag: JSON_ONLY, sev: "medium" },
    { name: "header + tag-diverged + rlp", domain: "header", actual: "tag-diverged", tag: RLP, sev: "high" },
    { name: "header + tag-diverged + json-only", domain: "header", actual: "tag-diverged", tag: JSON_ONLY, sev: "medium" },
    { name: "consensus + missing + rlp", domain: "consensus", actual: "missing", tag: RLP, sev: "critical" },
    { name: "payload + missing + serialized", domain: "payload", actual: "missing", tag: JSON_ONLY, sev: "high" },
    { name: "engine-api + missing + serialized", domain: "engine-api", actual: "missing", tag: JSON_ONLY, sev: "high" },
    { name: "payload + tag-diverged + rlp (apiBoundary escalates missing only)", domain: "payload", actual: "tag-diverged", tag: RLP, sev: "medium" },
    { name: "config + missing + rlp", domain: "config", actual: "missing", tag: RLP, sev: "medium" },
    { name: "unknown + missing + rlp", domain: "unknown", actual: "missing", tag: RLP, sev: "medium" },
  ];
  for (const c of cases) {
    it(`${c.name} -> ${c.sev}`, () => {
      const delta = makeDelta({ semanticDomain: c.domain, upstreamRawTag: c.tag, serializedKey: "someField" });
      const cls = deriveStaleMirrorClassification(delta, makeMirror(c.actual));
      expect(cls.severity).toBe(c.sev);
      expect(cls.confidence).toBe("high"); // verified divergence is always high-confidence
    });
  }

  it("payload + missing + NON-serialized field -> medium (not high)", () => {
    const delta = makeDelta({ semanticDomain: "payload", serializedKey: null, upstreamRawTag: null, expectedTag: null });
    expect(deriveStaleMirrorClassification(delta, makeMirror("missing")).severity).toBe("medium");
  });

  it("payload + missing + RLP-ONLY tag (no json/serde) -> medium (rlp is consensus encoding, NOT an API field)", () => {
    const delta = makeDelta({
      semanticDomain: "payload",
      serializedKey: null, // no json/serde key
      expectedTag: null,
      upstreamRawTag: 'rlp:"optional"', // rlp-only -> consensusEncoded, but NOT an apiBoundary field
    });
    expect(deriveStaleMirrorClassification(delta, makeMirror("missing")).severity).toBe("medium");
  });

  it("header + missing + json-only but on the consensus allowlist -> critical", () => {
    const delta = makeDelta({
      file: "core/types/block.go",
      enclosingContract: "Header",
      member: "SlotNumber",
      upstreamRawTag: 'json:"slotNumber"', // no rlp tag — allowlist must carry it
    });
    expect(isConsensusEncoded(delta)).toBe(true);
    expect(deriveStaleMirrorClassification(delta, makeMirror("missing")).severity).toBe("critical");
  });

  it("same struct/member name in a DIFFERENT file is NOT on the allowlist (file-keyed)", () => {
    const delta = makeDelta({
      file: "some/other/pkg/types.go",
      enclosingContract: "Header",
      member: "SlotNumber",
      upstreamRawTag: 'json:"slotNumber"',
    });
    expect(isConsensusEncoded(delta)).toBe(false);
    expect(deriveStaleMirrorClassification(delta, makeMirror("missing")).severity).toBe("medium");
  });
});

// ---------------------------------------------------------------------------
// V1b — rlp-ONLY tag drift must be detectable (json unchanged)
// ---------------------------------------------------------------------------

const GO_RLP_ONLY_TAG_CHANGE_DIFF = `diff --git a/core/types/block.go b/core/types/block.go
--- a/core/types/block.go
+++ b/core/types/block.go
@@ -40,7 +40,7 @@ type Header struct {
 \tParentHash common.Hash \`json:"parentHash"\`
 \tStateRoot  common.Hash \`json:"stateRoot"\`
-\tSlotNumber *uint64     \`json:"slotNumber" rlp:"-"\`
+\tSlotNumber *uint64     \`json:"slotNumber" rlp:"optional"\`
 \tExtra      []byte      \`json:"extraData"\`
`;

describe("extractContractDeltas — V1b rlp-only tag drift", () => {
  it("detects an rlp-ONLY tag change as tag-changed (json token unchanged) with consensusEncoded", () => {
    const d = extractContractDeltas(GO_RLP_ONLY_TAG_CHANGE_DIFF);
    expect(d).toHaveLength(1);
    expect(d[0]!.kind).toBe("tag-changed");
    expect(d[0]!.member).toBe("SlotNumber");
    // json token is unchanged — a json-only comparison would have MISSED this divergence.
    expect(d[0]!.expectedTag).toBe('json:"slotNumber"');
    expect(d[0]!.oldTag).toBe('json:"slotNumber"');
    // the rlp tag is captured on the raw tag, so consensusEncoded fires.
    expect(d[0]!.upstreamRawTag).toContain('rlp:"optional"');
    expect(isConsensusEncoded(d[0]!)).toBe(true);
    expect(deriveStaleMirrorClassification(d[0]!, makeMirror("tag-diverged")).severity).toBe("high");
  });

  it("findLocalContractMirrors classifies an rlp-only divergence as tag-diverged", () => {
    const [delta] = extractContractDeltas(GO_RLP_ONLY_TAG_CHANGE_DIFF);
    // mirror still carries the OLD rlp tag (rlp:"-"); json matches upstream.
    const dir = repo({
      "op-service/sources/types.go": `package x
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tStateRoot  common.Hash \`json:"stateRoot"\`
\tSlotNumber *uint64     \`json:"slotNumber" rlp:"-"\`
\tExtra      []byte      \`json:"extraData"\`
}`,
    });
    const m = findLocalContractMirror(dir, delta!);
    expect(m).not.toBeNull();
    expect(m!.mirror).toBe("RPCHeader");
    expect(m!.actual).toBe("tag-diverged");
  });
});

// ---------------------------------------------------------------------------
// verifyContractDrift — rlp-aware tag divergence (expectedRawTag path)
// ---------------------------------------------------------------------------

describe("verifyContractDrift — rlp-aware tag divergence", () => {
  const goFile = (rlp: string) => `package x
type RPCHeader struct {
\tParentHash common.Hash \`json:"parentHash"\`
\tSlotNumber *uint64     \`json:"slotNumber" ${rlp}\`
}`;

  it("ACCEPTS when the real mirror rlp tag differs from the expected upstream rlp tag", () => {
    const dir = repo({ "types.go": goFile('rlp:"-"') });
    const res = verifyContractDrift(join(dir, "types.go"), "go", {
      mirror: "RPCHeader",
      member: "SlotNumber",
      expectedTag: 'json:"slotNumber"',
      observedTag: 'json:"slotNumber"',
      expectedRawTag: 'json:"slotNumber" rlp:"optional"',
      actual: "tag-diverged",
    });
    expect(res.ok).toBe(true);
  });

  it("REJECTS when the real mirror already matches the expected rlp tag (not diverged)", () => {
    const dir = repo({ "types.go": goFile('rlp:"optional"') });
    const res = verifyContractDrift(join(dir, "types.go"), "go", {
      mirror: "RPCHeader",
      member: "SlotNumber",
      expectedTag: 'json:"slotNumber"',
      observedTag: 'json:"slotNumber"',
      expectedRawTag: 'json:"slotNumber" rlp:"optional"',
      actual: "tag-diverged",
    });
    expect(res.ok).toBe(false);
  });
});
