// Replay ground-truth cases from references/tests/impact-check-cases.json and compare the live
// impact-check verdict to each test item's `expected`. Runs SEQUENTIALLY because all op-geth cases
// share one clone (--ref does fetch + reset --hard).
//
//   bun run scripts/validate-cases.ts                 # all cases
//   bun run scripts/validate-cases.ts --filter opgeth # only case ids containing "opgeth"
//   bun run scripts/validate-cases.ts --filter eip7708-eth-transfer-log-opgeth
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FILTER = (() => {
  const i = process.argv.indexOf("--filter");
  return i >= 0 ? process.argv[i + 1] : undefined;
})();

const doc = JSON.parse(readFileSync("references/tests/impact-check-cases.json", "utf-8"));
const cases = (doc.cases as any[]).filter((c) => !FILTER || c.id.includes(FILTER));

type Run = { caseId: string; kind: string; url: string; target: string; rel: string; ref: string; expected: any };
const runs: Run[] = [];
for (const c of cases) {
  const url = `https://github.com/${c.upstream.repo}/pull/${c.upstream.pr}`;
  const t = c.downstreamTarget;
  for (const kind of ["positive", "negative"] as const) {
    const item = c.test[kind];
    if (!item) continue;
    runs.push({ caseId: c.id, kind, url, target: t.projectId, rel: t.relationship, ref: item.pinRef, expected: item.expected });
  }
}

console.log(`Running ${runs.length} pin(s) across ${cases.length} case(s)${FILTER ? ` (filter: ${FILTER})` : ""}\n`);

const results: Array<{ id: string; kind: string; expAff: string; gotAff: string; expAlert: any; gotAlert: boolean; pass: boolean; sev: string; conf: string; cost: string }> = [];

for (const r of runs) {
  const label = `${r.caseId} [${r.kind}] ref=${r.ref.slice(0, 10)} -> expect affected=${r.expected.affected}`;
  console.log(`\n========== ${label} ==========`);
  let out = "";
  try {
    out = execFileSync(
      "bun",
      ["run", "scripts/analyze-pr.ts", r.url, "--target", r.target, "--relationship", r.rel, "--ref", r.ref],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "inherit"], timeout: 300_000 }
    );
    process.stdout.write(out);
  } catch (e: any) {
    out = (e.stdout as string) ?? "";
    process.stdout.write(out);
    console.log(`  (subprocess error: ${e.message})`);
  }
  const aff = out.match(/affected=(\w+)/)?.[1] ?? "ERR";
  const sev = out.match(/severity=(\w+)/)?.[1] ?? "?";
  const conf = out.match(/confidence=(\w+)/)?.[1] ?? "?";
  const cost = out.match(/cost=\$([\d.]+)/)?.[1] ?? "?";
  const gotAlert = /WOULD ALERT \(push 🚨\): YES/.test(out);
  const affPass = aff === r.expected.affected;
  const alertPass = r.expected.wouldAlert === undefined || r.expected.wouldAlert === gotAlert;
  const pass = affPass && alertPass;
  results.push({ id: r.caseId, kind: r.kind, expAff: r.expected.affected, gotAff: aff, expAlert: r.expected.wouldAlert, gotAlert, pass, sev, conf, cost });
}

console.log(`\n\n================ SUMMARY ================`);
let passed = 0;
for (const r of results) {
  const mark = r.pass ? "PASS" : "FAIL";
  const alertStr = r.expAlert === undefined ? `alert=${r.gotAlert}` : `alert ${r.gotAlert}${r.expAlert === r.gotAlert ? "==" : "!="}exp ${r.expAlert}`;
  console.log(`  [${mark}] ${r.id} [${r.kind}]: affected ${r.gotAff} (exp ${r.expAff}) | sev=${r.sev} conf=${r.conf} | ${alertStr} | $${r.cost}`);
  if (r.pass) passed++;
}
console.log(`\n  ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
