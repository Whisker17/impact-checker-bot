// End-to-end: Glamsterdam EIPs → impact-checker (WITH the fork-gate cap) → real Lark cards.
// Reads references/tests/glamsterdam-eip-regression.json, evaluates each testable EIP at its alerting
// scenario pin, pushes a 🚨 alert card for gate-passing verdicts and one 📋 digest card for the rest.
//
// The fork-gate cap only fires with a TRUSTED mantle-v2 stage-1 clone, so we syncTarget(mantle-v2) once
// up front and run the op-geth fork_of cases FIRST (mantle-v2 still at its synced tip = trusted); the
// mantle-v2 depends_on cases run LAST (they pin the mantle-v2 clone, but take the stale-mirror path, not
// fork-gate). Pass --send to actually POST to Lark.
//
//   bun run scripts/glamsterdam-e2e.ts --send
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Octokit } from "octokit";
import { getSettings } from "../src/config/settings";
import { getMantleConfig } from "../src/config/projects";
import { syncTarget } from "../src/extensions/impact-checker/clone-manager";
import { runImpactCheck, type CheckerInput } from "../src/extensions/impact-checker/checker";
import { renderAlertCardZh } from "../src/extensions/impact-checker/alert-card";
import { translateToZh } from "../src/extensions/impact-checker/translate";
import { sendCard } from "../src/extensions/lark-dispatcher/webhook";
import type { Stage1CloneState } from "../src/extensions/impact-checker/fork-gate";

const SEND = process.argv.includes("--send");
const MAX_DIFF_BYTES = 2_000_000;
const settings = getSettings();
const mc = getMantleConfig();
const octokit = new Octokit({ auth: settings.github.token ?? process.env.GITHUB_TOKEN });
const webhook = settings.lark.webhookUrl;
const cloneOpts = { clonesDir: settings.impactCheck!.clonesDir, maxCloneDiskGB: settings.impactCheck!.maxCloneDiskGB };

function pinClone(cloneDir: string, ref: string): string {
  const git = (args: string[]) => execFileSync("git", args, { cwd: cloneDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  git(["fetch", "--depth", "1000", "origin", ref]);
  git(["reset", "--hard", "FETCH_HEAD"]);
  return git(["rev-parse", "HEAD"]).trim();
}

const doc = JSON.parse(readFileSync("references/tests/glamsterdam-eip-regression.json", "utf-8"));
// Testable cases with a pin; run fork_of (op-geth) FIRST so the trusted mantle-v2 stage-1 clone is intact.
const cases = (doc.cases as any[])
  .filter((c) => c.test && (c.test.positive || c.test.negative))
  .sort((a, b) => (a.downstreamTarget.relationship === "fork_of" ? 0 : 1) - (b.downstreamTarget.relationship === "fork_of" ? 0 : 1));

// 1) Sync mantle-v2 once → trusted stage-1 context (so the fork-gate cap can establish a safe negative).
let stage1CloneStates: { mantleV2?: Stage1CloneState } | undefined;
const mv2 = mc.mantleTargets.find((t) => t.projectId === "mantle-xyz/mantle-v2");
if (mv2) {
  const st = await syncTarget(mv2, cloneOpts);
  if (st.available) {
    stage1CloneStates = {
      mantleV2: { cloneDir: st.cloneDir, configuredBranch: mv2.branch, commitHash: st.commitHash, lastFetchAt: st.lastFetchAt, syncedThisRun: true },
    };
    console.log(`stage-1 trusted clone: mantle-v2 @ ${st.commitHash.slice(0, 10)} (${mv2.branch})`);
  } else {
    console.log("stage-1 trusted clone: mantle-v2 unavailable → fork-gate B will be UNKNOWN (no cap)");
  }
}

type Digest = { eip: string; pr: string; target: string; affected: string; severity: string; confidence: string; summary: string; recommendedAction: string };
const digest: Digest[] = [];
let alertsSent = 0;

for (const c of cases) {
  const scenario = c.test.positive ? "positive" : "negative";
  const item = c.test[scenario];
  const t = c.downstreamTarget;
  const sourceId = c.upstream.repo as string;
  const prNumber = c.upstream.pr as number;
  const [owner, repo] = sourceId.split("/");
  console.log(`\n=== ${c.eip} [${scenario}] ${sourceId}#${prNumber} -> ${t.projectId} [${t.relationship}] | human: ${c.humanEval.impact} (${c.humanEval.alertWorthy ? "ALERT" : "no-alert"}) ===`);

  const targetCfg = mc.mantleTargets.find((m) => m.projectId === t.projectId);
  if (!targetCfg) { console.log("  SKIP: target not configured"); continue; }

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

  const clone = await syncTarget(targetCfg, cloneOpts);
  if (!clone.available) { console.log("  SKIP: clone unavailable"); continue; }
  const commitHash = pinClone(clone.cloneDir, item.pinRef);

  const rel = mc.counterpartRelationships.find((r) => r.source === sourceId && r.relationship === t.relationship && r.targets.includes(t.projectId))
    ?? { source: sourceId, targets: [t.projectId], relationship: t.relationship, reason: `(override) ${sourceId} ${t.relationship} ${t.projectId}` };

  const input: CheckerInput = {
    checkId: `glam-e2e-${c.eip}`,
    target: targetCfg,
    relationship: rel as any,
    cloneState: { cloneDir: clone.cloneDir, commitHash, lastFetchAt: clone.lastFetchAt },
    upstreamPR: { title, body, diffRaw, diffStatus, getFile },
    analyzerSummary: null,
    // Only trustworthy for fork_of (op-geth) cases — they run before any mantle-v2 pin. For the mantle-v2
    // depends_on cases the clone is pinned, but they take the stale-mirror path (fork-gate not consulted).
    stage1CloneStates,
  };

  const v = await runImpactCheck(input);
  const cardJson = await renderAlertCardZh(
    { checkId: 0, verdict: v, prNumber, prTitle: title, sourceProjectId: sourceId, targetProjectId: t.projectId, targetCommit: commitHash, checkedAt: "2026-06-16" },
    settings
  );
  console.log(`  verdict: affected=${v.affected} severity=${v.severity} confidence=${v.confidence} | ${cardJson ? "🚨 ALERT" : "↓ digest"} ($${v.cost.toFixed(3)})`);

  if (cardJson) {
    if (SEND && webhook) {
      const res = await sendCard(webhook, JSON.parse(cardJson));
      console.log(`     sendCard: code=${res.code} msg=${res.msg}`);
    }
    alertsSent++;
  } else {
    digest.push({ eip: c.eip, pr: `${sourceId}#${prNumber}`, target: t.projectId, affected: v.affected, severity: v.severity, confidence: v.confidence, summary: v.summary, recommendedAction: v.recommendedAction });
  }
}

const CARD_SIZE_LIMIT = 28_000; // Lark card hard limit ~30KB; leave headroom.

// Digest card for everything that did not alert. Renders each entry's FULL summary; only trims per-entry
// (generously) if the assembled card would exceed Lark's size limit.
function buildDigestCard(rows: Digest[], summaryCap = Infinity) {
  const SEV: Record<string, string> = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪", uncertain: "❓" };
  const cap = (s: string) => (s.length > summaryCap ? s.slice(0, summaryCap - 1) + "…" : s);
  const lines = rows.map((r) => {
    const aff = r.affected === "yes" ? "需关注(yes)" : r.affected === "uncertain" ? "待确认(uncertain)" : "未受影响(no)";
    return `${SEV[r.severity] ?? "·"} **${r.pr}** → \`${r.target}\`\n　${aff} · 严重性 ${r.severity} · 置信 ${r.confidence}\n　**影响方式**：${cap(r.summary)}\n　**建议**：${cap(r.recommendedAction)}`;
  });
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: "📋　Glamsterdam · 低优先 digest（未达告警门槛，不单独推送）" }, template: "blue" },
    elements: [
      { tag: "markdown", content: `Glamsterdam EIP 影响巡检:**${rows.length}** 条未达 🚨 门槛(需 affected=yes & 置信=high & 严重性 critical/high)。其中 fork-gated EVM 特性(如 EIP-7708)已被 fork-gate 规则降级进 digest——阶段一未激活 fork,不影响 Mantle 运行。` },
      { tag: "hr" },
      ...lines.flatMap((l, i) => (i === 0 ? [{ tag: "markdown", content: l }] : [{ tag: "hr" }, { tag: "markdown", content: l }])),
      { tag: "hr" },
      { tag: "markdown", content: `<font color="grey">Glamsterdam e2e · 2026-06-16 · ${rows.length} 条 digest / ${alertsSent} 条告警</font>` },
    ],
  };
}

// Full summaries by default; if that overflows Lark's ~30KB card limit, step the per-entry cap down.
function buildDigestCardWithinLimit(rows: Digest[]) {
  for (const cap of [Infinity, 800, 400, 200]) {
    const card = buildDigestCard(rows, cap);
    if (Buffer.byteLength(JSON.stringify(card), "utf-8") <= CARD_SIZE_LIMIT) return card;
  }
  return buildDigestCard(rows, 200);
}

console.log(`\n\n================ E2E SUMMARY ================`);
console.log(`  🚨 alert cards: ${alertsSent}`);
console.log(`  📋 digest entries: ${digest.length}`);
for (const r of digest) console.log(`     - ${r.eip}: affected=${r.affected} sev=${r.severity} conf=${r.confidence}`);
if (digest.length) {
  // Translate digest text to Chinese via the LLM gateway (same path as the alert cards). fork_of verdicts
  // come back in English; translateToZh skips already-Chinese (e.g. stale-mirror override) text.
  const toZh = digest.flatMap((r) => [r.summary, r.recommendedAction]);
  const zh = await translateToZh(toZh, settings);
  digest.forEach((r, i) => {
    r.summary = zh[i * 2] ?? r.summary;
    r.recommendedAction = zh[i * 2 + 1] ?? r.recommendedAction;
  });
  const card = buildDigestCardWithinLimit(digest);
  if (SEND && webhook) {
    const res = await sendCard(webhook, card);
    console.log(`\n  digest card sendCard: code=${res.code} msg=${res.msg}`);
  } else {
    console.log(`\n  (digest card built; pass --send to POST)`);
  }
}
