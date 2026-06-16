// Faithfully simulate what Lark RECEIVES after impact-check evaluates every ground-truth case.
// Production semantics: only verdicts passing the gate (affected=yes & confidence=high &
// severity ∈ {critical,high}) push a 🚨 alert card; everything else (uncertain / medium / low / no)
// is summarized into ONE digest card (matching the design's sub-threshold "low-priority" digest).
//
// For each case we evaluate the ALERTING SCENARIO: the positive pin (downstream not yet adapted)
// when present, else the negative pin. Runs SEQUENTIALLY (shared clones; --ref does reset --hard).
//
//   bun run scripts/simulate-lark-output.ts            # evaluate + PRINT only (no send)
//   bun run scripts/simulate-lark-output.ts --send     # also POST alert + digest cards to Lark
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Octokit } from "octokit";
import { getSettings } from "../src/config/settings";
import { getMantleConfig } from "../src/config/projects";
import { syncTarget } from "../src/extensions/impact-checker/clone-manager";
import { runImpactCheck, type CheckerInput } from "../src/extensions/impact-checker/checker";
import { renderAlertCardZh } from "../src/extensions/impact-checker/alert-card";
import { sendCard } from "../src/extensions/lark-dispatcher/webhook";

const SEND = process.argv.includes("--send");
const MAX_DIFF_BYTES = 2_000_000;
const settings = getSettings();
const mc = getMantleConfig();
const octokit = new Octokit({ auth: settings.github.token ?? process.env.GITHUB_TOKEN });
const webhook = settings.lark.webhookUrl;

function git(cloneDir: string, args: string[]) {
  return execFileSync("git", args, { cwd: cloneDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}
function pinClone(cloneDir: string, ref: string): string {
  git(cloneDir, ["fetch", "--depth", "1000", "origin", ref]);
  git(cloneDir, ["reset", "--hard", "FETCH_HEAD"]);
  return git(cloneDir, ["rev-parse", "HEAD"]).trim();
}

const doc = JSON.parse(readFileSync("references/tests/impact-check-cases.json", "utf-8"));
const cases = doc.cases as any[];

type DigestRow = { caseId: string; pr: string; target: string; affected: string; severity: string; confidence: string; summary: string };
const digest: DigestRow[] = [];
let alertsSent = 0;

for (const c of cases) {
  // Pick the alerting scenario pin.
  const scenario = c.test.positive ? "positive" : "negative";
  const item = c.test[scenario];
  const t = c.downstreamTarget;
  const prNumber = c.upstream.pr as number;
  const sourceId = c.upstream.repo as string;
  const prUrl = `https://github.com/${sourceId}/pull/${prNumber}`;
  console.log(`\n=== ${c.id} [${scenario} @ ${item.pinRef.slice(0, 10)}] ${sourceId}#${prNumber} -> ${t.projectId} [${t.relationship}] ===`);

  const targetCfg = mc.mantleTargets.find((m) => m.projectId === t.projectId);
  if (!targetCfg) { console.log("  SKIP: target not configured"); continue; }

  // PR metadata + diff + head-file fetcher.
  const prRes = await octokit.rest.pulls.get({ owner: sourceId.split("/")[0]!, repo: sourceId.split("/")[1]!, pull_number: prNumber });
  const title = prRes.data.title;
  const body = prRes.data.body ?? null;
  let diffRaw: string | null = null;
  let diffStatus: "available" | "unavailable" | "too_large" = "unavailable";
  try {
    const d = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: sourceId.split("/")[0]!, repo: sourceId.split("/")[1]!, pull_number: prNumber, mediaType: { format: "diff" },
    });
    const raw = d.data as unknown as string;
    if (Buffer.byteLength(raw, "utf-8") > MAX_DIFF_BYTES) diffStatus = "too_large";
    else { diffRaw = raw; diffStatus = "available"; }
  } catch { /* diff unavailable */ }
  const headSha = prRes.data.head.sha;
  const getFile = async (path: string): Promise<string | null> => {
    try {
      const r = await octokit.rest.repos.getContent({ owner: sourceId.split("/")[0]!, repo: sourceId.split("/")[1]!, path, ref: headSha });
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
    checkId: `sim-${c.id}`,
    target: targetCfg,
    relationship: rel as any,
    cloneState: { cloneDir: clone.cloneDir, commitHash, lastFetchAt: clone.lastFetchAt },
    upstreamPR: { title, body, diffRaw, diffStatus, getFile },
    analyzerSummary: null,
  };

  const v = await runImpactCheck(input);
  console.log(`  VERDICT: affected=${v.affected} severity=${v.severity} confidence=${v.confidence} cost=$${v.cost.toFixed(3)}`);

  const cardJson = await renderAlertCardZh(
    { checkId: 0, verdict: v, prNumber, prTitle: title, sourceProjectId: sourceId, targetProjectId: t.projectId, targetCommit: commitHash, checkedAt: doc._asOf ?? "2026-06-16" },
    settings
  );

  if (cardJson) {
    console.log(`  🚨 GATE PASS -> alert card${SEND ? " (sending)" : ""}`);
    if (SEND && webhook) {
      const res = await sendCard(webhook, JSON.parse(cardJson));
      console.log(`     sendCard: code=${res.code} msg=${res.msg}`);
    }
    alertsSent++;
  } else {
    console.log(`  ↓ sub-threshold -> digest`);
    digest.push({ caseId: c.id, pr: `${sourceId}#${prNumber}`, target: t.projectId, affected: v.affected, severity: v.severity, confidence: v.confidence, summary: v.summary });
  }
}

// One consolidated digest card for everything that did NOT alert.
function buildDigestCard(rows: DigestRow[]) {
  const SEV_EMOJI: Record<string, string> = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪", uncertain: "❓" };
  const lines = rows.map((r) => {
    const aff = r.affected === "yes" ? "需关注(yes)" : r.affected === "uncertain" ? "待确认(uncertain)" : "未受影响(no)";
    const emoji = SEV_EMOJI[r.severity] ?? "·";
    const sum = r.summary.length > 160 ? r.summary.slice(0, 157) + "…" : r.summary;
    return `${emoji} **${r.pr}** → \`${r.target}\`\n　${aff} · 严重性 ${r.severity} · 置信 ${r.confidence}\n　${sum}`;
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: `📋　Mantle 上游影响 · 低优先 digest（未达告警门槛，不单独推送）` },
      template: "blue",
    },
    elements: [
      { tag: "markdown", content: `共 **${rows.length}** 条评估结果未达 🚨 告警门槛（需 affected=yes 且 置信=high 且 严重性 critical/high）。按设计仅进 digest，不单独推送告警卡：` },
      { tag: "hr" },
      ...lines.flatMap((l, i) => i === 0 ? [{ tag: "markdown", content: l }] : [{ tag: "hr" }, { tag: "markdown", content: l }]),
      { tag: "hr" },
      { tag: "markdown", content: `<font color="grey">模拟批次 · 2026-06-16 · ${rows.length} 条 digest / ${alertsSent} 条告警</font>` },
    ],
  };
}

console.log(`\n\n================ SIMULATION SUMMARY ================`);
console.log(`  🚨 alert cards (gate pass): ${alertsSent}`);
console.log(`  📋 digest entries (sub-threshold): ${digest.length}`);
for (const r of digest) console.log(`     - ${r.caseId}: affected=${r.affected} sev=${r.severity} conf=${r.confidence}`);

if (digest.length) {
  const card = buildDigestCard(digest);
  if (SEND && webhook) {
    const res = await sendCard(webhook, card);
    console.log(`\n  digest card sendCard: code=${res.code} msg=${res.msg}`);
  } else {
    console.log(`\n  (digest card built; pass --send to POST. ${Buffer.byteLength(JSON.stringify(card), "utf-8")} bytes)`);
  }
}
