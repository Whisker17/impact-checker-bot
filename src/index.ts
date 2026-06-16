import { validateEnv } from "./config/settings.ts";
import { getDb } from "./storage/db";
import { registerScheduler } from "./scheduler/cron";
import { startReadinessHeartbeat } from "./pipeline/runner";
import { exportAnalyses } from "./utils/audit-export";

async function runExportAudit(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== "--export-audit" && a !== "export-audit");

  function getArg(flag: string): string | undefined {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  }

  const sinceArg = getArg("--since");
  const untilArg = getArg("--until");
  const outputArg = getArg("--output");

  if (!sinceArg || !untilArg || !outputArg) {
    console.error("Usage: bun run src/index.ts --export-audit --since <date> --until <date> --output <path>");
    process.exit(1);
  }

  const since = new Date(sinceArg);
  const until = new Date(untilArg);

  if (isNaN(since.getTime()) || isNaN(until.getTime())) {
    console.error("Invalid date format. Use ISO 8601 (e.g. 2026-06-10).");
    process.exit(1);
  }

  getDb();
  const count = await exportAnalyses(since, until, outputArg);
  console.log(`Exported ${count} record(s) to ${outputArg}`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--export-audit") || argv[0] === "export-audit") {
    return runExportAudit();
  }

  validateEnv();
  getDb();

  await startReadinessHeartbeat();
  registerScheduler();

  console.log("Service started: SQLite initialized, scheduler registered, readiness heartbeat active.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
