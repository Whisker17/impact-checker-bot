import { describe, it, expect, beforeAll, afterAll, mock } from "bun:test";
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from "fs";
import { join } from "path";
import { execFileSync } from "child_process";
import type { CheckerInput } from "./checker";

const TMP_DIR = join(import.meta.dir, "__test-tmp-checker__");
const CLONE_DIR = join(TMP_DIR, "clone");

// Injected settings object — avoids module-level settings state contamination
// from mock.module("../../config/settings") in analyze.test.ts which persists
// for the lifetime of the Bun process.
const FAKE_SETTINGS = {
  llm: {
    model: "claude-sonnet-4-6",
    baseUrl: "http://localhost:4999",
    apiKey: "test-key",
    maxTokensPerCall: 4096,
    diffTokenBudget: 10000,
    maxManifestEntries: 50,
  },
  impactCheck: {
    enabled: true,
    maxChecksPerDay: 5,
    maxStepsPerCheck: 3,
    maxCostPerCheck: 1.0,
    monthlySubCap: 50,
    maxAgeDays: 30,
    clonesDir: "data/mantle-repos",
    maxCloneDiskGB: 10,
    codegraphEnabled: false,
  },
};

const LOW_COST_SETTINGS = {
  ...FAKE_SETTINGS,
  impactCheck: { ...FAKE_SETTINGS.impactCheck, maxCostPerCheck: 0.000001 },
};

function makeInput(overrides: Partial<CheckerInput> = {}): CheckerInput {
  return {
    checkId: "test-check-001",
    target: {
      projectId: "test-org/test-fork",
      tags: [],
      repoUrl: "https://github.com/test-org/test-fork",
      architectureNotes: "A fork of upstream for Mantle usage.",
    },
    relationship: {
      source: "upstream/lib",
      targets: ["test-org/test-fork"],
      relationship: "fork_of",
      reason: "Direct fork",
    },
    cloneState: {
      cloneDir: CLONE_DIR,
      commitHash: "abc123def456",
      lastFetchAt: "2026-06-13T00:00:00Z",
    },
    upstreamPR: {
      title: "Fix buffer overflow in parser",
      body: "This fixes a critical buffer overflow in the parser module.",
      diffRaw: "diff --git a/src/parser.ts b/src/parser.ts\n--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -10,5 +10,5 @@\n-vulnerable_function()\n+safe_function()",
      diffStatus: "available",
    },
    analyzerSummary: {
      summary: "Critical security fix in parser module.",
      technicalDetail: "Fixes buffer overflow via bounds checking.",
    },
    ...overrides,
  };
}

function makeFakeGenerateText(steps = 1) {
  return mock(async (_opts: any) => {
    const stepResults: any[] = [];
    for (let i = 0; i < steps; i++) {
      stepResults.push({ stepNumber: i, toolCalls: [], toolResults: [], usage: { inputTokens: 100, outputTokens: 50 } });
    }
    if (_opts.onStepFinish) {
      for (const step of stepResults) {
        await _opts.onStepFinish(step);
      }
    }
    return {
      text: "Investigation complete.",
      steps: stepResults,
      usage: { inputTokens: steps * 100, outputTokens: steps * 50 },
    };
  });
}

function makeFakeGenerateObject(verdict: object) {
  return mock(async (_opts: any) => ({
    object: verdict,
    usage: { inputTokens: 200, outputTokens: 100 },
  }));
}

const GOOD_VERDICT = {
  affected: "yes",
  impactType: "bug_also_present",
  evidenceKind: "code_evidence",
  evidence: [
    {
      file: "src/parser.ts",
      lines: "10-15",
      snippet: "vulnerable_function_content",
      note: "Same vulnerable code present in fork",
    },
  ],
  confidence: "high",
  summary: "Fork contains the same buffer overflow.",
  recommendedAction: "Apply upstream patch.",
};

beforeAll(() => {
  mkdirSync(CLONE_DIR, { recursive: true });
  mkdirSync(join(CLONE_DIR, "src"), { recursive: true });
  writeFileSync(
    join(CLONE_DIR, "src/parser.ts"),
    "// parser.ts\nfunction parse() {\n  vulnerable_function_content\n  return null;\n}\n"
  );
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

// ─── Confidence cap: non-code_evidence → max medium ────────────────────────

describe("runImpactCheck — confidence cap enforcement", () => {
  it("demotes high confidence to medium when evidenceKind is reasoning_based", async () => {
    const { runImpactCheck } = await import("./checker");
    const reasoningVerdict = {
      ...GOOD_VERDICT,
      evidenceKind: "reasoning_based",
      evidence: [],
      confidence: "high",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(reasoningVerdict) as any,
    });

    expect(verdict.confidence).toBe("medium");
  });

  it("demotes high confidence to medium when evidenceKind is manifest_evidence", async () => {
    const { runImpactCheck } = await import("./checker");
    const manifestVerdict = {
      ...GOOD_VERDICT,
      evidenceKind: "manifest_evidence",
      evidence: [],
      confidence: "high",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(manifestVerdict) as any,
    });

    expect(verdict.confidence).toBe("medium");
  });

  it("allows high confidence when evidenceKind is code_evidence with valid evidence", async () => {
    const { runImpactCheck } = await import("./checker");

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(GOOD_VERDICT) as any,
    });

    expect(verdict.confidence).toBe("high");
    expect(verdict.evidenceVerificationFailed).toBe(false);
  });

  it("demotes high confidence when the recommendation says no target action is needed", async () => {
    const { runImpactCheck } = await import("./checker");
    const noActionVerdict = {
      ...GOOD_VERDICT,
      impactType: "behavior_change",
      confidence: "high",
      summary:
        "The fork intentionally keeps the current default because the upstream default does not apply.",
      recommendedAction:
        "Do NOT cherry-pick this upstream change. The current default must remain unchanged, and operators should not need to change their configurations.",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(noActionVerdict) as any,
    });

    expect(verdict.confidence).toBe("medium");
  });

  it("keeps high confidence when the recommendation says to manually port a fix", async () => {
    const { runImpactCheck } = await import("./checker");
    const manualPortVerdict = {
      ...GOOD_VERDICT,
      confidence: "high",
      summary: "The current default still exposes the fork to the upstream bug.",
      recommendedAction:
        "Do NOT cherry-pick directly. Manually port the upstream fix to the fork-specific implementation.",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(manualPortVerdict) as any,
    });

    expect(verdict.confidence).toBe("high");
  });
});

// ─── Evidence verification failure ────────────────────────────────────────────

describe("runImpactCheck — evidence verification", () => {
  it("sets confidence to low when evidence file does not exist in clone", async () => {
    const { runImpactCheck } = await import("./checker");
    const phantomVerdict = {
      ...GOOD_VERDICT,
      evidence: [
        {
          file: "src/phantom_does_not_exist.ts",
          lines: "1-5",
          snippet: "some code here",
          note: "phantom file",
        },
      ],
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(phantomVerdict) as any,
    });

    expect(verdict.confidence).toBe("low");
    expect(verdict.evidenceVerificationFailed).toBe(true);
  });

  it("sets confidence to low when snippet not found in file", async () => {
    const { runImpactCheck } = await import("./checker");
    const badSnippetVerdict = {
      ...GOOD_VERDICT,
      evidence: [
        {
          file: "src/parser.ts",
          lines: "1-5",
          snippet: "this snippet definitely does not appear in the file anywhere ever",
          note: "bad snippet",
        },
      ],
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(badSnippetVerdict) as any,
    });

    expect(verdict.confidence).toBe("low");
    expect(verdict.evidenceVerificationFailed).toBe(true);
  });

  it("sets confidence to low when evidence file path escapes clone dir", async () => {
    const { runImpactCheck } = await import("./checker");
    const escapingPathVerdict = {
      ...GOOD_VERDICT,
      evidence: [
        {
          file: "../../etc/passwd",
          lines: "1",
          snippet: "root",
          note: "path traversal evidence",
        },
      ],
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(escapingPathVerdict) as any,
    });

    expect(verdict.confidence).toBe("low");
    expect(verdict.evidenceVerificationFailed).toBe(true);
  });

  it("sets confidence to low when code evidence contains an empty file or snippet", async () => {
    const { runImpactCheck } = await import("./checker");
    const emptyEvidenceVerdict = {
      ...GOOD_VERDICT,
      evidence: [
        {
          file: "",
          lines: "",
          snippet: "",
          note: "negative grep result, not code evidence",
        },
      ],
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(emptyEvidenceVerdict) as any,
    });

    expect(verdict.confidence).toBe("low");
    expect(verdict.evidenceVerificationFailed).toBe(true);
  });

  it("sets confidence to low when code evidence has no entries", async () => {
    const { runImpactCheck } = await import("./checker");
    const noEvidenceVerdict = {
      ...GOOD_VERDICT,
      evidenceKind: "code_evidence",
      evidence: [],
      confidence: "high",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(noEvidenceVerdict) as any,
    });

    expect(verdict.confidence).toBe("low");
    expect(verdict.evidenceVerificationFailed).toBe(true);
  });
});

// ─── Diff unavailable → cap confidence at medium ──────────────────────────────

describe("runImpactCheck — diff unavailable confidence cap", () => {
  it("caps confidence at medium when diffStatus is unavailable", async () => {
    const { runImpactCheck } = await import("./checker");
    const input = makeInput({
      upstreamPR: {
        title: "Some change",
        body: null,
        diffRaw: null,
        diffStatus: "unavailable",
      },
    });

    const highConfidenceCodeVerdict = { ...GOOD_VERDICT, confidence: "high" };

    const verdict = await runImpactCheck(input, {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(highConfidenceCodeVerdict) as any,
    });

    expect(verdict.confidence).not.toBe("high");
  });
});

// ─── maxCostPerCheck triggers uncertain verdict ──────────────────────────────

describe("runImpactCheck — maxCostPerCheck enforcement", () => {
  it("produces uncertain verdict and terminates loop early when cost limit is exceeded", async () => {
    const { runImpactCheck } = await import("./checker");

    const uncertainVerdict = {
      affected: "uncertain",
      impactType: "not_affected",
      evidenceKind: "reasoning_based",
      evidence: [],
      confidence: "low",
      summary: "Cost limit reached.",
      recommendedAction: "Manual review.",
    };

    // Use a multi-step mock to verify the loop actually exits after the first
    // step instead of running all MAX_POSSIBLE_STEPS.
    let stepsCompletedAfterOnStepFinish = 0;
    const MAX_POSSIBLE_STEPS = 5;
    const multiStepGenerateText = mock(async (_opts: any) => {
      for (let i = 0; i < MAX_POSSIBLE_STEPS; i++) {
        const step = {
          stepNumber: i,
          toolCalls: [],
          toolResults: [],
          usage: { inputTokens: 100, outputTokens: 50 },
        };
        if (_opts.onStepFinish) {
          // With LOW_COST_SETTINGS (cap = 0.000001), first step cost
          // (0.00105) already exceeds cap — sentinel throw aborts here.
          await _opts.onStepFinish(step);
        }
        stepsCompletedAfterOnStepFinish++;
      }
      return {
        text: "",
        steps: [],
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    });

    const verdict = await runImpactCheck(makeInput(), {
      settings: LOW_COST_SETTINGS as any,
      generateTextFn: multiStepGenerateText as any,
      generateObjectFn: makeFakeGenerateObject(uncertainVerdict) as any,
    });

    // Loop threw after step 0's onStepFinish — counter was never incremented
    expect(stepsCompletedAfterOnStepFinish).toBe(0);
    expect(verdict.truncatedByCost).toBe(true);
    expect(verdict.affected).toBe("uncertain");
  });
});

// ─── stepCountIs produces verdict (may be uncertain) ─────────────────────────

describe("runImpactCheck — step count limit", () => {
  it("marks truncatedByStepCount when maxSteps is reached", async () => {
    const { runImpactCheck } = await import("./checker");

    // Simulate 3 steps = maxStepsPerCheck in FAKE_SETTINGS
    const stepLimitedGenerateText = mock(async (_opts: any) => {
      const steps = Array.from({ length: 3 }, (_, i) => ({
        stepNumber: i,
        toolCalls: [],
        toolResults: [],
        usage: { inputTokens: 100, outputTokens: 50 },
      }));
      if (_opts.onStepFinish) {
        for (const s of steps) await _opts.onStepFinish(s);
      }
      return {
        text: "Investigation cut short.",
        steps,
        usage: { inputTokens: 300, outputTokens: 150 },
      };
    });

    const uncertainVerdict = {
      affected: "uncertain",
      impactType: "not_affected",
      evidenceKind: "reasoning_based",
      evidence: [],
      confidence: "low",
      summary: "Step limit reached.",
      recommendedAction: "Manual review.",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: stepLimitedGenerateText as any,
      generateObjectFn: makeFakeGenerateObject(uncertainVerdict) as any,
    });

    expect(verdict.truncatedByStepCount).toBe(true);
    expect(verdict.affected).toBe("uncertain");
  });

  it("forces low confidence when maxSteps is reached", async () => {
    const { runImpactCheck } = await import("./checker");

    const stepLimitedGenerateText = mock(async (_opts: any) => {
      const steps = Array.from({ length: 3 }, (_, i) => ({
        stepNumber: i,
        toolCalls: [],
        toolResults: [],
        usage: { inputTokens: 100, outputTokens: 50 },
      }));
      if (_opts.onStepFinish) {
        for (const s of steps) await _opts.onStepFinish(s);
      }
      return {
        text: "Investigation cut short with partial evidence.",
        steps,
        usage: { inputTokens: 300, outputTokens: 150 },
      };
    });

    const mediumConfidenceVerdict = {
      ...GOOD_VERDICT,
      affected: "no",
      confidence: "medium",
    };

    const verdict = await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: stepLimitedGenerateText as any,
      generateObjectFn: makeFakeGenerateObject(mediumConfidenceVerdict) as any,
    });

    expect(verdict.truncatedByStepCount).toBe(true);
    expect(verdict.affected).toBe("uncertain");
    expect(verdict.confidence).toBe("low");
  });
});

// ─── Structured verdict receives investigation context ───────────────────────

describe("runImpactCheck — verdict synthesis context", () => {
  it("passes the agent investigation text and tool trace into generateObject", async () => {
    const { runImpactCheck } = await import("./checker");
    const seenPrompts: string[] = [];

    const generateTextWithEvidence = mock(async (_opts: any) => {
      const step = {
        stepNumber: 0,
        toolCalls: [
          { toolName: "grep_repo", input: { pattern: "operator_fee" } },
        ],
        toolResults: [
          {
            toolName: "grep_repo",
            output: {
              matches:
                "mantle-reth/crates/rpc-ext/src/lib.rs:442: // Operator fee: gas * scalar * 100 + constant",
            },
          },
        ],
        usage: { inputTokens: 100, outputTokens: 50 },
      };
      if (_opts.onStepFinish) await _opts.onStepFinish(step);
      return {
        text:
          "Found Mantle Rust operator fee formula in mantle-reth/crates/rpc-ext/src/lib.rs.",
        steps: [step],
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    });

    const generateObjectCapturingPrompt = mock(async (_opts: any) => {
      seenPrompts.push(String(_opts.prompt));
      return {
        object: {
          affected: "yes",
          impactType: "bug_also_present",
          evidenceKind: "code_evidence",
          evidence: [
            {
              file: "src/parser.ts",
              lines: "10-15",
              snippet: "vulnerable_function_content",
              note: "valid fixture evidence",
            },
          ],
          confidence: "high",
          summary: "Valid fixture verdict.",
          recommendedAction: "Apply upstream patch.",
        },
        usage: { inputTokens: 200, outputTokens: 100 },
      };
    });

    await runImpactCheck(makeInput(), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: generateTextWithEvidence as any,
      generateObjectFn: generateObjectCapturingPrompt as any,
    });

    expect(seenPrompts[0]).toContain("Found Mantle Rust operator fee formula");
    expect(seenPrompts[0]).toContain("grep_repo");
    expect(seenPrompts[0]).toContain("operator_fee");
    expect(seenPrompts[0]).toContain("Operator fee: gas * scalar * 100 + constant");
  });
});

// ─── Audit trace written ──────────────────────────────────────────────────────

describe("runImpactCheck — audit trace", () => {
  it("writes JSONL audit entries for a check", async () => {
    const { runImpactCheck, AUDIT_DIR } = await import("./checker");
    const checkId = "audit-trace-test-" + Date.now();
    const auditPath = join(AUDIT_DIR, `${checkId}.jsonl`);

    await runImpactCheck(makeInput({ checkId }), {
      settings: FAKE_SETTINGS as any,
      generateTextFn: makeFakeGenerateText() as any,
      generateObjectFn: makeFakeGenerateObject(GOOD_VERDICT) as any,
    });

    expect(existsSync(auditPath)).toBe(true);
    const lines = readFileSync(auditPath, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    const types = lines.map((l: any) => l.type);
    expect(types).toContain("check_start");
    expect(types).toContain("verdict");
  });
});

// ─── Deterministic stale-mirror severity/confidence (spec 2026-06-16) ──────────

describe("runImpactCheck — deterministic stale-mirror classification", () => {
  const STALE_DIR = join(TMP_DIR, "stale-clone");
  const SYNCED_DIR = join(TMP_DIR, "synced-clone");

  // Upstream adds Header.SlotNumber with an rlp tag (consensus-encoded).
  const HEADER_SLOTNUM_DIFF =
    "diff --git a/core/types/block.go b/core/types/block.go\n" +
    "--- a/core/types/block.go\n" +
    "+++ b/core/types/block.go\n" +
    "@@ -100,6 +100,7 @@ type Header struct {\n" +
    ' \tParentHash common.Hash `json:"parentHash"`\n' +
    ' \tStateRoot  common.Hash `json:"stateRoot"`\n' +
    '+\tSlotNumber *uint64     `json:"slotNumber" rlp:"optional"`\n' +
    ' \tExtra      []byte      `json:"extraData"`\n';

  const mirror = (withSlot: boolean) =>
    "package sources\n" +
    "type RPCHeader struct {\n" +
    '\tParentHash common.Hash `json:"parentHash"`\n' +
    '\tStateRoot  common.Hash `json:"stateRoot"`\n' +
    (withSlot ? '\tSlotNumber *uint64     `json:"slotNumber" rlp:"optional"`\n' : "") +
    '\tExtra      []byte      `json:"extraData"`\n' +
    "}\n";

  beforeAll(() => {
    mkdirSync(join(STALE_DIR, "op-service/sources"), { recursive: true });
    writeFileSync(join(STALE_DIR, "op-service/sources/types.go"), mirror(false));
    mkdirSync(join(SYNCED_DIR, "op-service/sources"), { recursive: true });
    writeFileSync(join(SYNCED_DIR, "op-service/sources/types.go"), mirror(true));
  });

  // The LLM hedges (uncertain/low) — the deterministic override must WIN.
  const WEAK_VERDICT = {
    affected: "uncertain",
    severity: "low",
    impactType: "not_affected",
    evidenceKind: "reasoning_based",
    evidence: [],
    confidence: "low",
    summary: "Unsure whether the fork is affected.",
    recommendedAction: "Manual review.",
  };

  it("V2: stale consensus-header mirror (missing rlp field) -> critical / high / affected=yes (alerts)", async () => {
    const { runImpactCheck } = await import("./checker");
    const verdict = await runImpactCheck(
      makeInput({
        cloneState: { cloneDir: STALE_DIR, commitHash: "stale", lastFetchAt: "2026-06-16T00:00:00Z" },
        upstreamPR: { title: "add SlotNumber", body: null, diffRaw: HEADER_SLOTNUM_DIFF, diffStatus: "available" },
      }),
      {
        settings: FAKE_SETTINGS as any,
        generateTextFn: makeFakeGenerateText() as any,
        generateObjectFn: makeFakeGenerateObject(WEAK_VERDICT) as any,
      }
    );
    // Override wins over the LLM's hedge; deterministic classifier rates it critical/high.
    expect(verdict.affected).toBe("yes");
    expect(verdict.severity).toBe("critical");
    expect(verdict.confidence).toBe("high");
    expect(verdict.evidenceVerificationFailed).toBe(false); // the injected contractCheck re-verifies
    const passesGate = verdict.affected === "yes" && verdict.confidence === "high" && ["critical", "high"].includes(verdict.severity);
    expect(passesGate).toBe(true);
  });

  it("synced mirror (field already present) -> override does NOT fire, no false critical alert", async () => {
    const { runImpactCheck } = await import("./checker");
    const verdict = await runImpactCheck(
      makeInput({
        cloneState: { cloneDir: SYNCED_DIR, commitHash: "synced", lastFetchAt: "2026-06-16T00:00:00Z" },
        upstreamPR: { title: "add SlotNumber", body: null, diffRaw: HEADER_SLOTNUM_DIFF, diffStatus: "available" },
      }),
      {
        settings: FAKE_SETTINGS as any,
        generateTextFn: makeFakeGenerateText() as any,
        generateObjectFn: makeFakeGenerateObject(WEAK_VERDICT) as any,
      }
    );
    const wouldAlert = verdict.affected === "yes" && verdict.confidence === "high" && ["critical", "high"].includes(verdict.severity);
    expect(wouldAlert).toBe(false); // synced mirror must not produce a 🚨
  });

  it("V5: override pins confidence=high, but a failed evidence re-verification drops it to low (no alert)", async () => {
    const { runImpactCheck } = await import("./checker");
    const V5_DIR = join(TMP_DIR, "v5-clone");
    mkdirSync(join(V5_DIR, "op-service/sources"), { recursive: true });
    // Pre-pass reads the STALE mirror (missing SlotNumber) -> stalePrimary fires, override will pin high.
    writeFileSync(join(V5_DIR, "op-service/sources/types.go"), mirror(false));

    // The verdict step runs AFTER the pre-pass but BEFORE evidence verification. Mutate the clone here so
    // the field is actually PRESENT by verify time -> the deterministic "missing" contractCheck fails to
    // re-verify, and confidence must be dropped to low regardless of the override's high.
    const mutatingGenerateObject = mock(async (_opts: any) => {
      writeFileSync(join(V5_DIR, "op-service/sources/types.go"), mirror(true));
      return { object: WEAK_VERDICT, usage: { inputTokens: 200, outputTokens: 100 } };
    });

    const verdict = await runImpactCheck(
      makeInput({
        cloneState: { cloneDir: V5_DIR, commitHash: "v5", lastFetchAt: "2026-06-16T00:00:00Z" },
        upstreamPR: { title: "add SlotNumber", body: null, diffRaw: HEADER_SLOTNUM_DIFF, diffStatus: "available" },
      }),
      {
        settings: FAKE_SETTINGS as any,
        generateTextFn: makeFakeGenerateText() as any,
        generateObjectFn: mutatingGenerateObject as any,
      }
    );

    expect(verdict.affected).toBe("yes"); // override still asserts the divergence it observed
    expect(verdict.evidenceVerificationFailed).toBe(true);
    expect(verdict.confidence).toBe("low"); // pinned high is SUBORDINATE to verification
    const wouldAlert = verdict.confidence === "high" && ["critical", "high"].includes(verdict.severity);
    expect(wouldAlert).toBe(false);
  });

  it("rlp-only tag drift: summary shows the rlp difference (not misleadingly-equal json tags)", async () => {
    const { runImpactCheck } = await import("./checker");
    const RLP_DIR = join(TMP_DIR, "rlp-drift-clone");
    mkdirSync(join(RLP_DIR, "op-service/sources"), { recursive: true });
    // mirror carries the OLD rlp tag (rlp:"-"); json matches upstream.
    writeFileSync(
      join(RLP_DIR, "op-service/sources/types.go"),
      "package sources\n" +
        "type RPCHeader struct {\n" +
        '\tParentHash common.Hash `json:"parentHash"`\n' +
        '\tStateRoot  common.Hash `json:"stateRoot"`\n' +
        '\tSlotNumber *uint64     `json:"slotNumber" rlp:"-"`\n' +
        '\tExtra      []byte      `json:"extraData"`\n' +
        "}\n"
    );
    // Upstream changes ONLY the rlp tag (json:"slotNumber" stays the same).
    const RLP_ONLY_DIFF =
      "diff --git a/core/types/block.go b/core/types/block.go\n" +
      "--- a/core/types/block.go\n+++ b/core/types/block.go\n" +
      "@@ -100,7 +100,7 @@ type Header struct {\n" +
      ' \tParentHash common.Hash `json:"parentHash"`\n' +
      ' \tStateRoot  common.Hash `json:"stateRoot"`\n' +
      '-\tSlotNumber *uint64     `json:"slotNumber" rlp:"-"`\n' +
      '+\tSlotNumber *uint64     `json:"slotNumber" rlp:"optional"`\n' +
      ' \tExtra      []byte      `json:"extraData"`\n';

    const verdict = await runImpactCheck(
      makeInput({
        cloneState: { cloneDir: RLP_DIR, commitHash: "rlp", lastFetchAt: "2026-06-16T00:00:00Z" },
        upstreamPR: { title: "make SlotNumber rlp optional", body: null, diffRaw: RLP_ONLY_DIFF, diffStatus: "available" },
      }),
      {
        settings: FAKE_SETTINGS as any,
        generateTextFn: makeFakeGenerateText() as any,
        generateObjectFn: makeFakeGenerateObject(WEAK_VERDICT) as any,
      }
    );

    expect(verdict.affected).toBe("yes");
    // The summary must surface the actual rlp divergence, not a misleading "json == json".
    expect(verdict.summary).toContain('rlp:"-"');
    expect(verdict.summary).toContain('rlp:"optional"');
  });
});

// ─── Fork-gate severity cap on the fork_of path (spec 2026-06-16) ──────────────

describe("runImpactCheck — fork-gate cap", () => {
  // A fully fork-gated additive EVM feature (no struct mirror, new specific symbol, IsAmsterdam-guarded).
  const DIFF_7708 =
    "diff --git a/core/evm.go b/core/evm.go\n--- a/core/evm.go\n+++ b/core/evm.go\n" +
    "@@ -10,4 +10,8 @@ func Transfer() {\n" +
    "-func Transfer(db vm.StateDB, amount *uint256.Int) {\n" +
    "+func Transfer(db vm.StateDB, amount *uint256.Int, rules *params.Rules) {\n" +
    "+\tif rules.IsAmsterdam && !amount.IsZero() {\n" +
    "+\t\tdb.EmitLogsForBurnAccounts()\n" +
    "+\t}\n" +
    " \tdb.SubBalance(amount)\n" +
    "diff --git a/params/protocol_params.go b/params/protocol_params.go\n" +
    "--- a/params/protocol_params.go\n+++ b/params/protocol_params.go\n@@ -1,1 +1,2 @@\n" +
    '+\tEthTransferLogEvent = common.HexToHash("0xddf252ad")\n';

  const FORK_VERDICT = {
    affected: "yes",
    severity: "critical",
    impactType: "behavior_change",
    evidenceKind: "reasoning_based",
    evidence: [],
    confidence: "high",
    summary: "Fork lacks the upstream EVM change.",
    recommendedAction: "Merge upstream.",
  };

  const forkRel = { source: "ethereum/go-ethereum", targets: ["test-org/test-fork"], relationship: "fork_of" as const, reason: "fork" };

  // git clone with params/config.go (for targetActivated) + op-batcher (for the stage-1 grep).
  function gitClone(sub: string, files: Record<string, string>): { dir: string; branch: string; head: string } {
    const dir = join(TMP_DIR, sub);
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
    const g = (args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    g(["init", "-q"]);
    g(["config", "user.email", "t@t.t"]);
    g(["config", "user.name", "t"]);
    g(["add", "."]);
    g(["commit", "-q", "-m", "x"]);
    return { dir, branch: g(["rev-parse", "--abbrev-ref", "HEAD"]).trim(), head: g(["rev-parse", "HEAD"]).trim() };
  }
  const trusted = (c: { dir: string; branch: string; head: string }) => ({
    mantleV2: { cloneDir: c.dir, configuredBranch: c.branch, commitHash: c.head, lastFetchAt: "x", syncedThisRun: true as const },
  });

  const CONFIG_INACTIVE = "package params\ntype ChainConfig struct {\n\tAmsterdamTime *uint64\n\tMantleElysiumTime *uint64\n}\n";
  const CONFIG_ACTIVE = "package params\nfunc apply(cfg *ChainConfig) {\n\tcfg.AmsterdamTime = newUint64(100)\n}\n";
  const BATCHER_CLEAN = "package batcher\nfunc send() { _ = core.FloorDataGas }\n"; // no EthTransferLogEvent

  async function run(cloneFiles: Record<string, string>) {
    const { runImpactCheck } = await import("./checker");
    const c = gitClone("fg-" + Math.random().toString(36).slice(2), { ...cloneFiles, "op-batcher/driver.go": BATCHER_CLEAN });
    return runImpactCheck(
      {
        ...makeInput({
          relationship: forkRel,
          cloneState: { cloneDir: c.dir, commitHash: c.head, lastFetchAt: "x" },
          upstreamPR: { title: "EVM feature", body: null, diffRaw: DIFF_7708, diffStatus: "available" },
        }),
        stage1CloneStates: trusted(c),
      } as any,
      // Clone the verdict per call: runImpactCheck mutates rawVerdict in place (fine in prod — each
      // gateway call returns a fresh object — but the shared test fixture must not leak between tests).
      { settings: FAKE_SETTINGS as any, generateTextFn: makeFakeGenerateText() as any, generateObjectFn: makeFakeGenerateObject(structuredClone(FORK_VERDICT)) as any }
    );
  }

  it("V3: fully fork-gated + not-activated + no stage-1 dep → severity capped critical→medium (no alert)", async () => {
    const v = await run({ "params/config.go": CONFIG_INACTIVE });
    expect(v.affected).toBe("yes");
    expect(v.severity).toBe("medium"); // capped down from the LLM's critical
    const wouldAlert = v.affected === "yes" && v.confidence === "high" && ["critical", "high"].includes(v.severity);
    expect(wouldAlert).toBe(false);
  });

  it("V5: fork ALREADY activated in the clone → NOT capped (severity stays critical)", async () => {
    const v = await run({ "params/config.go": CONFIG_ACTIVE });
    expect(v.severity).toBe("critical");
  });

  it("V6: activation UNKNOWN (no config in clone) → NOT capped (severity stays critical)", async () => {
    const v = await run({ "README.md": "x" });
    expect(v.severity).toBe("critical");
  });

  it("V4: header-mirror drift takes the stale-mirror path (stalePrimary set) → fork-gate cap skipped, stays critical", async () => {
    const { runImpactCheck } = await import("./checker");
    // header field-add diff → contract-drift pre-pass finds a stale mirror in the clone → critical.
    const HEADER_DIFF =
      "diff --git a/core/types/block.go b/core/types/block.go\n--- a/core/types/block.go\n+++ b/core/types/block.go\n" +
      "@@ -100,3 +100,4 @@ type Header struct {\n" +
      ' \tParentHash common.Hash `json:"parentHash"`\n' +
      ' \tStateRoot  common.Hash `json:"stateRoot"`\n' +
      '+\tSlotNumber *uint64     `json:"slotNumber" rlp:"optional"`\n' +
      ' \tExtra      []byte      `json:"extraData"`\n';
    const c = gitClone("fg-hdr-" + Math.random().toString(36).slice(2), {
      "params/config.go": CONFIG_INACTIVE,
      "op-service/sources/types.go":
        "package sources\ntype RPCHeader struct {\n\tParentHash common.Hash `json:\"parentHash\"`\n\tStateRoot  common.Hash `json:\"stateRoot\"`\n\tExtra      []byte      `json:\"extraData\"`\n}\n",
    });
    const v = await runImpactCheck(
      {
        ...makeInput({
          relationship: forkRel,
          cloneState: { cloneDir: c.dir, commitHash: c.head, lastFetchAt: "x" },
          upstreamPR: { title: "EIP-7843 header", body: null, diffRaw: HEADER_DIFF, diffStatus: "available" },
        }),
        stage1CloneStates: trusted(c),
      } as any,
      { settings: FAKE_SETTINGS as any, generateTextFn: makeFakeGenerateText() as any, generateObjectFn: makeFakeGenerateObject(structuredClone(FORK_VERDICT)) as any }
    );
    expect(v.affected).toBe("yes");
    expect(v.severity).toBe("critical"); // stale-mirror header path, not fork-gate-capped
  });
});
