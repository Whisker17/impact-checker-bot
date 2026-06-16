// Run the impact-checker on the Glamsterdam regression cases and compare its ALERT decision to the
// human eval (references/tests/glamsterdam-eip-regression.json). For each testable EIP we evaluate the
// "alerting scenario" pin: the positive (pre-adaptation) pin when present, else the negative (tip) pin.
// Sequential — shared clones, --ref does reset --hard.
//
//   bun run scripts/glamsterdam-align.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Octokit } from "octokit";
import { getSettings } from "../src/config/settings";
import { getMantleConfig } from "../src/config/projects";
import { syncTarget } from "../src/extensions/impact-checker/clone-manager";
import { runImpactCheck, type CheckerInput } from "../src/extensions/impact-checker/checker";

const MAX_DIFF_BYTES = 2_000_000;
const settings = getSettings();
const mc = getMantleConfig();
const octokit = new Octokit({ auth: settings.github.token ?? process.env.GITHUB_TOKEN });

function pinClone(cloneDir: string, ref: string): string {
  const git = (args: string[]) => execFileSync("git", args, { cwd: cloneDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  git(["fetch", "--depth", "1000", "origin", ref]);
  git(["reset", "--hard", "FETCH_HEAD"]);
  return git(["rev-parse", "HEAD"]).trim();
}

const doc = JSON.parse(readFileSync("references/tests/glamsterdam-eip-regression.json", "utf-8"));
const cases = (doc.cases as any[]).filter((c) => c.test && (c.test.positive || c.test.negative));

type Row = { eip: string; humanAlert: boolean; scenario: string; affected: string; severity: string; confidence: string; gotAlert: boolean; aligned: boolean };
const rows: Row[] = [];

for (const c of cases) {
  const scenario = c.test.positive ? "positive" : "negative";
  const item = c.test[scenario];
  const t = c.downstreamTarget;
  const sourceId = c.upstream.repo as string;
  const prNumber = c.upstream.pr as number;
  console.log(`\n=== ${c.eip} [${scenario} @ ${item.pinRef.slice(0, 10)}] ${sourceId}#${prNumber} -> ${t.projectId} [${t.relationship}] ===`);
  console.log(`    human: ${c.humanEval.impact} (${c.humanEval.alertWorthy ? "ALERT-worthy" : "no-alert"})`);

  const targetCfg = mc.mantleTargets.find((m) => m.projectId === t.projectId);
  if (!targetCfg) { console.log("  SKIP: target not configured"); continue; }

  const [owner, repo] = sourceId.split("/");
  const prRes = await octokit.rest.pulls.get({ owner: owner!, repo: repo!, pull_number: prNumber });
  const title = prRes.data.title;
  const body = prRes.data.body ?? null;
  let diffRaw: string | null = null;
  let diffStatus: "available" | "unavailable" | "too_large" = "unavailable";
  try {
    const d = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { owner: owner!, repo: repo!, pull_number: prNumber, mediaType: { format: "diff" } });
    const raw = d.data as unknown as string;
    if (Buffer.byteLength(raw, "utf-8") > MAX_DIFF_BYTES) diffStatus = "too_large";
    else { diffRaw = raw; diffStatus = "available"; }
  } catch { /* unavailable */ }
  const headSha = prRes.data.head.sha;
  const getFile = async (path: string): Promise<string | null> => {
    try {
      const r = await octokit.rest.repos.getContent({ owner: owner!, repo: repo!, path, ref: headSha });
      const data = r.data as { content?: string; encoding?: string };
      return data.content && data.encoding === "base64" ? Buffer.from(data.content, "base64").toString("utf-8") : null;
    } catch { return null; }
  };

  const clone = await syncTarget(targetCfg, { clonesDir: settings.impactCheck!.clonesDir, maxCloneDiskGB: settings.impactCheck!.maxCloneDiskGB });
  if (!clone.available) { console.log("  SKIP: clone unavailable"); continue; }
  const commitHash = pinClone(clone.cloneDir, item.pinRef);

  const rel = mc.counterpartRelationships.find((r) => r.source === sourceId && r.relationship === t.relationship && r.targets.includes(t.projectId))
    ?? { source: sourceId, targets: [t.projectId], relationship: t.relationship, reason: `(override) ${sourceId} ${t.relationship} ${t.projectId}` };

  const input: CheckerInput = {
    checkId: `glam-${c.eip}`,
    target: targetCfg,
    relationship: rel as any,
    cloneState: { cloneDir: clone.cloneDir, commitHash, lastFetchAt: clone.lastFetchAt },
    upstreamPR: { title, body, diffRaw, diffStatus, getFile },
    analyzerSummary: null,
  };
  const v = await runImpactCheck(input);
  const gotAlert = v.affected === "yes" && v.confidence === "high" && (v.severity === "critical" || v.severity === "high");
  const aligned = gotAlert === c.humanEval.alertWorthy;
  console.log(`    impact-checker: affected=${v.affected} severity=${v.severity} confidence=${v.confidence} -> ${gotAlert ? "🚨 ALERT" : "no-alert"}  ${aligned ? "✅ ALIGNED" : "❌ DIVERGES"}  ($${v.cost.toFixed(3)})`);
  rows.push({ eip: c.eip, humanAlert: c.humanEval.alertWorthy, scenario, affected: v.affected, severity: v.severity, confidence: v.confidence, gotAlert, aligned });
}

console.log(`\n\n================ ALIGNMENT: impact-checker vs human eval ================`);
console.log(`  EIP        scenario  human       impact-checker            verdict`);
for (const r of rows) {
  console.log(
    `  ${r.eip.padEnd(10)} ${r.scenario.padEnd(9)} ${(r.humanAlert ? "ALERT" : "no-alert").padEnd(11)} ${`${r.affected}/${r.severity}/${r.confidence}`.padEnd(22)} ${r.gotAlert ? "🚨" : "·"} ${r.aligned ? "✅ aligned" : "❌ DIVERGES"}`
  );
}
const diverge = rows.filter((r) => !r.aligned);
console.log(`\n  ${rows.length - diverge.length}/${rows.length} aligned${diverge.length ? `; DIVERGENCES: ${diverge.map((d) => d.eip).join(", ")}` : ""}`);
