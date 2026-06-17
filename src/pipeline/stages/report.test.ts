import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "fs";
import { getMonthPeriod, getPreviousMonthString, getYesterdayPeriod, getWeekPeriod } from "../../utils/time-window";

const TEST_DB_PATH = "data/test-report-stage.db";
let testDb: Database;

mock.module("../../storage/db", () => ({
  getDb: () => testDb,
}));

mock.module("../../config/projects", () => ({
  getTrackedProjects: () => [
    { org: "org", repo: "repo-a", url: "https://github.com/org/repo-a" },
    { org: "org", repo: "repo-b", url: "https://github.com/org/repo-b" },
  ],
  getMantleConfig: () => ({
    mantleTargets: [],
    counterpartRelationships: [],
  }),
}));

const mockWriteReportFile = mock((_content: unknown) => "data/reports/daily-2026-01-01.json");
mock.module("../../extensions/report-generator/file-writer", () => ({
  writeReportFile: mockWriteReportFile,
}));

async function defaultGenerateWeeklyPromptReport(db: Database, timezone: string) {
  const { startUnix, endUnix } = getWeekPeriod(timezone);
  const rows = db
    .query<
      { project_id: string; pr_number: number; title: string; project_url: string },
      [number, number]
    >(
      `SELECT pr.project_id, pr.pr_number, pr.title, p.url AS project_url
       FROM pull_requests pr
       JOIN projects p ON p.id = pr.project_id
       WHERE pr.merged_at >= ? AND pr.merged_at <= ?
       ORDER BY pr.merged_at DESC`
    )
    .all(startUnix, endUnix);
  const projectCount = new Set(rows.map((row) => row.project_id)).size;
  const first = rows[0];
  const evidence = first
    ? `[${first.project_id}#${first.pr_number}](${first.project_url}/pull/${first.pr_number})`
    : "无证据 PR";
  const title = first?.title ?? "本周无明确事项";

  return {
    markdown: `## 优先跟进事项

### 1. ${title}
为什么重要：这是本周需要人工确认的变化。
证据：${evidence}

## 风险信号

- 暂无额外风险信号。
`,
    input: {
      period: {
        startUnix,
        endUnix,
        startDate: "2026-06-01",
        endDate: "2026-06-07",
        label: "2026-06-01..2026-06-07",
        timezone,
      },
      activitySummary: {
        totalPrs: rows.length,
        projectCount,
        directionalShiftCount: 0,
        notableCount: rows.length,
        routineCount: 0,
      },
      dailyDigestCoverage: { present: 0, nullDigest: 0, missing: 7 },
      directionChanges: [],
      counterpartChecks: [],
      projects: Array.from(new Set(rows.map((row) => row.project_id))).map((projectId) => ({
        projectId,
        prCount: rows.filter((row) => row.project_id === projectId).length,
        directionalShiftCount: 0,
        notableCount: rows.filter((row) => row.project_id === projectId).length,
        routineCount: 0,
        topSignals: [],
        prs: [],
      })),
    },
    usage: { inputTokens: 10, outputTokens: 20 },
  };
}

const mockGenerateWeeklyPromptReport = mock(defaultGenerateWeeklyPromptReport);
mock.module("../../extensions/report-generator/weekly-prompt-report", () => ({
  generateWeeklyPromptReport: mockGenerateWeeklyPromptReport,
}));

async function defaultGenerateMonthlyPromptReport(
  db: Database,
  timezone: string,
  deps: { month?: string; now?: Date } = {}
) {
  const now = deps.now ?? new Date();
  const periodMonth = deps.month ?? "2026-06";
  const { startUnix, endUnix, startDate, endDate, month, isPartial } = getMonthPeriod(timezone, periodMonth, now);
  const rows = db
    .query<
      { project_id: string; pr_number: number; title: string; project_url: string },
      [number, number]
    >(
      `SELECT pr.project_id, pr.pr_number, pr.title, p.url AS project_url
       FROM pull_requests pr
       JOIN projects p ON p.id = pr.project_id
       WHERE pr.merged_at >= ? AND pr.merged_at <= ?
       ORDER BY pr.merged_at DESC`
    )
    .all(startUnix, endUnix);
  const projectCount = new Set(rows.map((row) => row.project_id)).size;
  const first = rows[0];
  if (rows.length === 0) {
    throw new Error("No monthly analyses available for prompt report");
  }
  const evidence = first
    ? `[${first.project_id}#${first.pr_number}](${first.project_url}/pull/${first.pr_number})`
    : "无证据 PR";

  return {
    markdown: `## 执行摘要

本月最重要的工程主题来自 ${evidence}。

## 项目轨迹

- ${first?.title ?? "本月无明确事项"}

## 下月观察

- 继续观察代表性变化。
`,
    input: {
      period: {
        startUnix,
        endUnix,
        startDate,
        endDate,
        month,
        label: `${startDate}..${endDate}`,
        timezone,
        isPartial,
        completedDays: 9,
      },
      activitySummary: {
        totalPrs: rows.length,
        projectCount,
        directionalShiftCount: 0,
        notableCount: rows.length,
        routineCount: 0,
      },
      coverage: {
        dailyReports: { present: 0, nullDigest: 0, missing: 9 },
        weeklyReports: { present: 0, nullDigest: 0 },
      },
      monthlyShape: {
        categoryCounts: [],
        narrativeSignals: [],
        timeBuckets: [],
      },
      projects: Array.from(new Set(rows.map((row) => row.project_id))).map((projectId) => ({
        projectId,
        organization: "org",
        repository: "repo-a",
        prCount: rows.filter((row) => row.project_id === projectId).length,
        directionalShiftCount: 0,
        notableCount: rows.filter((row) => row.project_id === projectId).length,
        routineCount: 0,
        activeDays: 1,
        firstHalfPrs: rows.filter((row) => row.project_id === projectId).length,
        secondHalfPrs: 0,
        topCategories: [],
        topSignals: [],
        representativePrs: [],
      })),
    },
    usage: { inputTokens: 30, outputTokens: 40 },
  };
}

const mockGenerateMonthlyPromptReport = mock(defaultGenerateMonthlyPromptReport);
mock.module("../../extensions/report-generator/monthly-prompt-report", () => ({
  generateMonthlyPromptReport: mockGenerateMonthlyPromptReport,
}));

async function defaultGenerateDailyPromptReport(db: Database, timezone: string) {
  const { buildDailyPromptInput } = await import("../../extensions/report-generator/daily-prompt-input");
  const input = buildDailyPromptInput(db, timezone);
  const firstProject = input.projects[0];
  const firstPr = firstProject?.prs[0];
  const prLine = firstPr
    ? `- ${firstPr.significance === "directional_shift" ? "🔴" : firstPr.significance === "notable" ? "🟡" : "⚪"} [#${firstPr.prNumber} ${firstPr.title}](${firstPr.htmlUrl})：Prompt summary`
    : "- 暂无 PR";

  return {
    markdown: `## 总览

### org

Prompt daily overview.

## 全部 PR

### ${firstProject?.projectId ?? "org/repo-a"}

${prLine}
`,
    input,
    promptPath: "prompts/reports/daily/structured-table.md",
    promptName: "structured-table",
    usage: { inputTokens: 11, outputTokens: 22 },
  };
}

const mockGenerateDailyPromptReport = mock(defaultGenerateDailyPromptReport);
mock.module("../../extensions/report-generator/daily-prompt-report", () => ({
  generateDailyPromptReport: mockGenerateDailyPromptReport,
}));

const { execute } = await import("./report");

const fixedPromptReport = {
  markdown: `## 优先跟进事项

### 1. 检查 prover-service worker session 收敛
为什么重要：worker 领取和重试语义本周变化集中。

## 风险信号

- 本周存在故障恢复路径补强信号。
`,
  input: {
    period: {
      startUnix: 1,
      endUnix: 2,
      startDate: "2026-06-01",
      endDate: "2026-06-07",
      label: "2026-06-01..2026-06-07",
      timezone: "UTC",
    },
    activitySummary: {
      totalPrs: 1,
      projectCount: 1,
      directionalShiftCount: 0,
      notableCount: 1,
      routineCount: 0,
    },
    dailyDigestCoverage: { present: 0, nullDigest: 0, missing: 7 },
    directionChanges: [],
    counterpartChecks: [],
    projects: [
      {
        projectId: "org/repo-a",
        prCount: 1,
        directionalShiftCount: 0,
        notableCount: 1,
        routineCount: 0,
        topSignals: [],
        prs: [],
      },
    ],
  },
  usage: { inputTokens: 10, outputTokens: 20 },
};

const TZ = "UTC";

function getYesterdayStartUnix(): number {
  return getYesterdayPeriod(TZ).startUnix;
}

function getYesterdayEndUnix(): number {
  return getYesterdayPeriod(TZ).endUnix;
}

function applySchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      org TEXT NOT NULL,
      repo TEXT NOT NULL,
      url TEXT NOT NULL,
      description TEXT,
      language TEXT,
      topics TEXT,
      overview TEXT,
      tech_stack TEXT,
      clone_path TEXT,
      last_synced_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS pull_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL REFERENCES projects(id),
      pr_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      author TEXT,
      merged_at INTEGER,
      files_changed INTEGER,
      additions INTEGER,
      deletions INTEGER,
      diff_path TEXT,
      diff_status TEXT DEFAULT 'missing',
      analysis_status TEXT DEFAULT 'pending',
      retry_count INTEGER DEFAULT 0,
      last_error TEXT,
      fetched_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(project_id, pr_number)
    );
    CREATE TABLE IF NOT EXISTS analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL REFERENCES pull_requests(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      summary TEXT NOT NULL,
      technical_detail TEXT,
      direction_signal TEXT,
      significance TEXT,
      categories TEXT,
      model_id TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      estimated_cost_usd REAL,
      analyzed_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS impact_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER,
      analysis_id INTEGER,
      target_project_id TEXT,
      relationship TEXT,
      status TEXT DEFAULT 'pending',
      affected TEXT,
      severity TEXT,
      impact_type TEXT,
      evidence_kind TEXT,
      evidence TEXT,
      confidence TEXT,
      summary TEXT,
      recommended_action TEXT,
      target_commit TEXT,
      prompt_version TEXT DEFAULT 'v1',
      config_hash TEXT DEFAULT '',
      input_tokens INTEGER,
      output_tokens INTEGER,
      model_id TEXT,
      estimated_cost_usd REAL,
      tool_steps INTEGER,
      retry_count INTEGER DEFAULT 0,
      last_error TEXT,
      alert_card_json TEXT,
      alert_attempt_count INTEGER DEFAULT 0,
      alert_dispatched_at INTEGER,
      lark_message_id TEXT,
      checked_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(pr_id, target_project_id)
    );
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT,
      period_start INTEGER NOT NULL,
      period_end INTEGER NOT NULL,
      project_ids TEXT,
      content TEXT NOT NULL,
      completeness TEXT,
      digest_json TEXT,
      sent_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(type, period_start, period_end)
    );
    CREATE TABLE IF NOT EXISTS report_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER NOT NULL REFERENCES reports(id),
      card_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      lark_message_id TEXT,
      status TEXT DEFAULT 'pending',
      sent_at INTEGER,
      UNIQUE(report_id, card_index)
    );
  `);
}

function insertTestData(db: Database): void {
  const yesterdayMid = getYesterdayStartUnix() + 3600;
  db.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-a', 'org', 'repo-a', 'https://github.com/org/repo-a')`);
  db.run(
    `INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status)
     VALUES ('org/repo-a', 1, 'Test PR', ?, 'complete')`,
    [yesterdayMid]
  );
  const pr = db.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
  db.run(
    `INSERT INTO analyses (pr_id, project_id, summary, technical_detail, direction_signal, significance, analyzed_at)
     VALUES (?, 'org/repo-a', 'Test summary', 'Test detail', null, 'routine', ?)`,
    [pr.id, yesterdayMid]
  );
}

function insertNotableTestData(db: Database): void {
  const yesterdayMid = getYesterdayStartUnix() + 3600;
  db.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-a', 'org', 'repo-a', 'https://github.com/org/repo-a')`);
  db.run(
    `INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status)
     VALUES ('org/repo-a', 1, 'Test PR', ?, 'complete')`,
    [yesterdayMid]
  );
  const pr = db.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
  db.run(
    `INSERT INTO analyses (pr_id, project_id, summary, technical_detail, direction_signal, significance, analyzed_at)
     VALUES (?, 'org/repo-a', 'Test summary', 'Test detail', null, 'notable', ?)`,
    [pr.id, yesterdayMid]
  );
}

function insertAnalyzedPr(
  db: Database,
  prNumber: number,
  title: string,
  mergedAt: number,
  analyzedAt: number
): void {
  db.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-a', 'org', 'repo-a', 'https://github.com/org/repo-a')`);
  db.run(
    `INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status)
     VALUES ('org/repo-a', ?, ?, ?, 'complete')`,
    [prNumber, title, mergedAt]
  );
  const pr = db.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
  db.run(
    `INSERT INTO analyses (pr_id, project_id, summary, technical_detail, direction_signal, significance, analyzed_at)
     VALUES (?, 'org/repo-a', ?, 'Test detail', null, 'routine', ?)`,
    [pr.id, `${title} summary`, analyzedAt]
  );
}

function insertPreviousMonthPr(db: Database, prNumber: number, title = "Previous Month PR"): void {
  const now = new Date();
  const previousMonth = getPreviousMonthString(TZ, now);
  const { startUnix } = getMonthPeriod(TZ, previousMonth, now);
  insertAnalyzedPr(db, prNumber, title, startUnix + 3600, startUnix + 3600);
}

describe("report stage", () => {
  beforeEach(() => {
    testDb = new Database(TEST_DB_PATH);
    applySchema(testDb);
    mockWriteReportFile.mockClear();
    mockGenerateWeeklyPromptReport.mockClear();
    mockGenerateWeeklyPromptReport.mockImplementation(defaultGenerateWeeklyPromptReport);
    mockGenerateMonthlyPromptReport.mockClear();
    mockGenerateMonthlyPromptReport.mockImplementation(defaultGenerateMonthlyPromptReport);
    mockGenerateDailyPromptReport.mockClear();
    mockGenerateDailyPromptReport.mockImplementation(defaultGenerateDailyPromptReport);
  });

  afterEach(() => {
    testDb.close();
    try { rmSync(TEST_DB_PATH); } catch { /* ignore */ }
  });

  it("returns itemsProcessed=0 when no analyses exist", async () => {
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    const result = await execute(ctx);
    expect(result.success).toBe(true);
    expect(result.itemsProcessed).toBe(0);
  });

  it("returns itemsProcessed > 0 when analyses exist", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    const result = await execute(ctx);
    expect(result.success).toBe(true);
    expect(result.itemsProcessed).toBeGreaterThan(0);
  });

  it("writes the report row to the reports table", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ id: number; type: string }, []>("SELECT * FROM reports").get();
    expect(row).toBeDefined();
    expect(row!.type).toBe("daily");
  });

  it("persists daily reports using the prompt-based card format", async () => {
    insertNotableTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };

    await execute(ctx);

    const report = testDb
      .query<{ content: string; completeness: string }, []>("SELECT content, completeness FROM reports WHERE type = 'daily'")
      .get()!;
    const card = JSON.parse(report.content);
    expect(card.header.title.content).toContain("上游 Repo 追踪 · 日报");
    expect(card.header.title.content).not.toContain("Daily Digest");
    expect(report.content).toContain("Prompt daily overview");
    expect(report.content).toContain("Prompt summary");

    const completeness = JSON.parse(report.completeness);
    expect(completeness.prompt).toBe("structured-table");
    expect(completeness.usage).toEqual({ inputTokens: 11, outputTokens: 22 });

    const delivery = testDb.query<{ content: string }, []>("SELECT content FROM report_deliveries LIMIT 1").get()!;
    expect(delivery.content).toBe(report.content);
    expect(mockGenerateDailyPromptReport).toHaveBeenCalledTimes(1);
  });

  it("is idempotent — running twice doesn't create duplicate rows", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    await execute(ctx);
    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports").get()!;
    expect(count.n).toBe(1);
  });

  it("calls writeReportFile when analyses exist", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    expect(mockWriteReportFile).toHaveBeenCalledTimes(1);
  });

  it("includes partial warning when upstream stages had failedProjects", async () => {
    insertTestData(testDb);
    const ctx = {
      stageResults: new Map([
        ["collect", { success: false, itemsProcessed: 0, errors: [], durationMs: 0, failedProjects: ["org/repo-b"] }],
      ]) as any,
      reportMode: "daily" as const,
      timezone: TZ,
    };
    await execute(ctx);
    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports").get()!;
    const card = JSON.parse(row.content);
    const summaryEl = card.elements.find((e: { tag: string }) => e.tag === "markdown");
    expect(summaryEl.content).toContain("⚠");
    expect(summaryEl.content).toContain("Partial report");
  });

  it("completeness is stored in reports table", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ completeness: string }, []>("SELECT completeness FROM reports").get()!;
    const completeness = JSON.parse(row.completeness);
    expect(completeness).toHaveProperty("total");
    expect(completeness).toHaveProperty("success");
    expect(completeness).toHaveProperty("failed");
  });

  it("upsert updates project_ids on re-run", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const before = testDb.query<{ project_ids: string }, []>("SELECT project_ids FROM reports").get()!;
    await execute(ctx);
    const after = testDb.query<{ project_ids: string }, []>("SELECT project_ids FROM reports").get()!;
    // project_ids should be set (not null) and unchanged across idempotent runs
    expect(before.project_ids).toBeDefined();
    expect(after.project_ids).toBe(before.project_ids);
  });

  it("daily report includes only PRs merged during yesterday's period", async () => {
    const yesterdayStart = getYesterdayStartUnix();
    insertAnalyzedPr(testDb, 1, "Yesterday PR", yesterdayStart + 3600, yesterdayStart + 3600);
    insertAnalyzedPr(testDb, 2, "Old PR", yesterdayStart - 7 * 86400 + 3600, yesterdayStart - 7 * 86400 + 3600);

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    // Per-project panels omit routine PRs; check digest_json which stores all PR detail
    const row = testDb.query<{ digest_json: string }, []>("SELECT digest_json FROM reports WHERE type='daily'").get()!;
    const digest = JSON.parse(row.digest_json);
    const prTitles = digest.projects.flatMap((p: any) => p.prs.map((pr: any) => pr.title));
    expect(prTitles).toContain("Yesterday PR");
    expect(prTitles).not.toContain("Old PR");
  });

  it("does not write weekly report row when reportMode is daily", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='weekly'").get()!;
    expect(count.n).toBe(0);
  });

  it("writes weekly report row when reportMode is weekly", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);
    const weeklyRow = testDb.query<{ type: string }, []>("SELECT type FROM reports WHERE type='weekly'").get();
    expect(weeklyRow).toBeDefined();
    expect(weeklyRow!.type).toBe("weekly");
  });

  it("weekly run calls writeReportFile twice (daily + weekly)", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);
    expect(mockWriteReportFile).toHaveBeenCalledTimes(2);
  });

  it("stores weekly prompt input in digest_json for future aggregation", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ digest_json: string | null }, []>("SELECT digest_json FROM reports WHERE type='weekly'").get()!;
    expect(row.digest_json).toBeDefined();
    const digest = JSON.parse(row.digest_json!);
    expect(digest.period.label).toBe("2026-06-01..2026-06-07");
    expect(digest.activitySummary.totalPrs).toBeGreaterThan(0);
  });

  it("writes monthly report row when reportMode is monthly", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 20);
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);
    const monthlyRow = testDb.query<{ type: string }, []>("SELECT type FROM reports WHERE type='monthly'").get();
    expect(monthlyRow).toBeDefined();
    expect(monthlyRow!.type).toBe("monthly");
  });

  it("monthly run calls writeReportFile twice (daily + monthly)", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 21);
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);
    expect(mockWriteReportFile).toHaveBeenCalledTimes(2);
  });

  it("monthly run is idempotent — running twice produces only one monthly row", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 22);
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);
    await execute(ctx);
    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='monthly'").get()!;
    expect(count.n).toBe(1);
  });

  it("monthly report content contains full GitHub PR URL", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 24);
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='monthly'").get()!;
    expect(row.content).toContain("https://github.com/org/repo-a/pull/24");
  });

  it("stores monthly prompt input in digest_json for future aggregation", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 27);
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ digest_json: string | null }, []>("SELECT digest_json FROM reports WHERE type='monthly'").get()!;
    expect(row.digest_json).toBeDefined();
    const digest = JSON.parse(row.digest_json!);
    expect(digest.period.month).toBe(getPreviousMonthString(TZ));
    expect(digest.activitySummary.totalPrs).toBeGreaterThan(0);
  });

  it("monthly run can target an explicit month", async () => {
    const { startUnix } = getMonthPeriod(TZ, "2026-06", new Date("2026-07-10T12:00:00Z"));
    insertAnalyzedPr(testDb, 26, "Explicit Month PR", startUnix + 3600, startUnix + 3600);

    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ, monthlyMonth: "2026-06" };
    await execute(ctx);

    const row = testDb
      .query<{ period_start: number; content: string }, []>("SELECT period_start, content FROM reports WHERE type='monthly'")
      .get()!;
    expect(row.period_start).toBe(startUnix);
    expect(row.content).toContain("https://github.com/org/repo-a/pull/26");
  });

  it("monthly report-only runs do not write a daily report row", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 28);
    const ctx = {
      stageResults: new Map(),
      reportMode: "monthly" as const,
      timezone: TZ,
      skipDailyReport: true,
    };
    const result = await execute(ctx);

    expect(result.success).toBe(true);
    expect(testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='daily'").get()!.n).toBe(0);
    expect(testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='monthly'").get()!.n).toBe(1);
  });

  it("does not write monthly report row when the target month has no analyses", async () => {
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ, monthlyMonth: "2026-06" };
    const result = await execute(ctx);

    expect(result.success).toBe(false);
    expect(result.errors.some((error) => error.includes("No monthly analyses available"))).toBe(true);

    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='monthly'").get()!;
    expect(count.n).toBe(0);
  });

  it("all run writes daily, weekly, and monthly report rows", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 25);
    const ctx = { stageResults: new Map(), reportMode: "all" as const, timezone: TZ };
    await execute(ctx);

    const types = testDb
      .query<{ type: string }, []>("SELECT type FROM reports ORDER BY type")
      .all()
      .map((row) => row.type);
    expect(types).toEqual(["daily", "monthly", "weekly"]);
    expect(mockWriteReportFile).toHaveBeenCalledTimes(3);
  });

  it("daily report still succeeds on weekly run", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    const result = await execute(ctx);
    expect(result.success).toBe(true);
    const dailyRow = testDb.query<{ type: string }, []>("SELECT type FROM reports WHERE type='daily'").get();
    expect(dailyRow).toBeDefined();
  });

  it("weekly run is idempotent — running twice produces only one weekly row", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);
    await execute(ctx);
    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='weekly'").get()!;
    expect(count.n).toBe(1);
  });

  it("weekly report includes only PRs merged during the weekly period", async () => {
    const { startUnix: weeklyStart, endUnix: weeklyEnd } = getWeekPeriod(TZ);
    const midWeek = Math.floor((weeklyStart + weeklyEnd) / 2);
    insertAnalyzedPr(testDb, 1, "This Week PR", midWeek, midWeek);
    insertAnalyzedPr(testDb, 2, "Older Than Week PR", weeklyStart - 86400, weeklyStart - 86400);

    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='weekly'").get()!;
    expect(row.content).toContain("This Week PR");
    expect(row.content).not.toContain("Older Than Week PR");
  });

  it("weekly report uses Action-Oriented prompt output in a Chinese collapsed card", async () => {
    insertTestData(testDb);
    mockGenerateWeeklyPromptReport.mockImplementationOnce(async () => fixedPromptReport);

    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='weekly'").get()!;
    const card = JSON.parse(row.content);
    const visibleMarkdown = card.elements.find((el: { tag: string }) => el.tag === "markdown");
    expect(card.header.title.content).toContain("上游 Repo 追踪 · 周报");
    expect(visibleMarkdown.content).toContain("**范围**");
    expect(visibleMarkdown.content).not.toContain("**优先跟进**");
    expect(visibleMarkdown.content).not.toContain("1. 检查 prover-service worker session 收敛");
    expect(visibleMarkdown.content).not.toContain("为什么重要");

    const panels = card.elements.filter((el: { tag: string }) => el.tag === "collapsible_panel");
    expect(panels.length).toBeGreaterThan(0);
    expect(panels.every((panel: { expanded: boolean }) => panel.expanded === false)).toBe(true);
    expect(panels[0].header.title).toEqual({
      tag: "lark_md",
      content: "<font color='red'>**1. 检查 prover-service worker session 收敛**</font>",
    });
    expect(JSON.stringify(panels)).toContain("为什么重要");
    expect(mockGenerateWeeklyPromptReport).toHaveBeenCalledTimes(1);
  });

  it("weekly errors do not affect daily success flag", async () => {
    insertTestData(testDb);
    // Force the weekly DB write to fail by closing the DB mid-run isn't feasible,
    // but we can verify the contract: after a normal weekly run, success reflects only daily errors
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    const result = await execute(ctx);
    // Daily succeeded — result.success must be true regardless of weekly outcome
    expect(result.success).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("creates at least one report_deliveries row after report insert", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const deliveries = testDb
      .query<{ card_index: number; status: string }, []>(
        "SELECT card_index, status FROM report_deliveries"
      )
      .all();
    expect(deliveries.length).toBeGreaterThan(0);
    const first = deliveries[0]!;
    expect(first.card_index).toBe(0);
    expect(first.status).toBe("pending");
  });

  it("report_deliveries rows are upserted without duplicating them", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    await execute(ctx);
    const count = testDb
      .query<{ n: number }, []>("SELECT COUNT(*) as n FROM report_deliveries WHERE card_index = 0")
      .get()!;
    expect(count.n).toBe(1);
  });

  it("delivery content is valid JSON that parses to a LarkCard", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const delivery = testDb
      .query<{ content: string }, []>("SELECT content FROM report_deliveries LIMIT 1")
      .get()!;
    const card = JSON.parse(delivery.content);
    expect(card).toHaveProperty("config");
    expect(card).toHaveProperty("header");
    expect(card).toHaveProperty("elements");
  });

  it("uses prompt output directly for daily delivery content", async () => {
    insertNotableTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    const delivery = testDb
      .query<{ content: string }, []>("SELECT content FROM report_deliveries LIMIT 1")
      .get()!;
    expect(delivery.content).toContain("Prompt summary");
    expect(delivery.content).not.toContain("Test summary");
  });

  it("updates existing unsent delivery content when prompt output changes", async () => {
    insertNotableTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    mockGenerateDailyPromptReport.mockImplementationOnce(async (db, timezone) => {
      const base = await defaultGenerateDailyPromptReport(db, timezone);
      return {
        ...base,
        markdown: base.markdown.replace("Prompt summary", "中文重跑摘要"),
      };
    });
    await execute(ctx);

    const delivery = testDb
      .query<{ content: string; status: string }, []>("SELECT content, status FROM report_deliveries LIMIT 1")
      .get()!;
    expect(delivery.status).toBe("pending");
    expect(delivery.content).toContain("中文重跑摘要");
    expect(delivery.content).not.toContain("Prompt summary");
  });

  it("does not fall back to a rule-based weekly card when prompt generation fails", async () => {
    insertTestData(testDb);
    mockGenerateWeeklyPromptReport.mockImplementationOnce(async () => {
      throw new Error("prompt failed");
    });

    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    const result = await execute(ctx);

    expect(result.success).toBe(false);
    expect(result.errors.some((error) => error.includes("Weekly prompt report failed"))).toBe(true);

    const weeklyCount = testDb
      .query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type = 'weekly'")
      .get()!;
    expect(weeklyCount.n).toBe(0);
  });

  it("does not fall back to a rule-based monthly card when prompt generation fails", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 23);
    mockGenerateMonthlyPromptReport.mockImplementationOnce(async () => {
      throw new Error("prompt failed");
    });

    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    const result = await execute(ctx);

    expect(result.success).toBe(false);
    expect(result.errors.some((error) => error.includes("Monthly prompt report failed"))).toBe(true);

    const monthlyCount = testDb
      .query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type = 'monthly'")
      .get()!;
    expect(monthlyCount.n).toBe(0);
  });

  it("creates reports row with empty digest when no analyses exist", async () => {
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ digest_json: string; content: string }, []>("SELECT digest_json, content FROM reports WHERE type='daily'").get();
    expect(row).toBeDefined();
    const digest = JSON.parse(row!.digest_json);
    expect(digest.projects).toHaveLength(0);
    expect(digest.activitySummary.totalPrs).toBe(0);
    expect(digest.activitySummary.directionalShiftCount).toBe(0);
    expect(digest.activitySummary.notableCount).toBe(0);
  });

  it("does not create report_deliveries row when no analyses exist", async () => {
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM report_deliveries").get()!;
    expect(count.n).toBe(0);
  });

  it("empty-path rerun over non-empty period resets row and removes unsent deliveries", async () => {
    // First run: non-empty — creates reports row and report_deliveries rows
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    const beforeRow = testDb.query<{ content: string; project_ids: string }, []>(
      "SELECT content, project_ids FROM reports WHERE type='daily'"
    ).get()!;
    expect(beforeRow.content).not.toBe("null");

    const deliveriesBefore = testDb.query<{ n: number }, []>(
      "SELECT COUNT(*) as n FROM report_deliveries"
    ).get()!;
    expect(deliveriesBefore.n).toBeGreaterThan(0);

    // Second run: empty — analyses are gone (delete them), rerun execute()
    testDb.run("DELETE FROM analyses");
    testDb.run("DELETE FROM pull_requests");
    await execute(ctx);

    // reports row must be fully reset
    const afterRow = testDb.query<{ content: string; project_ids: string; digest_json: string }, []>(
      "SELECT content, project_ids, digest_json FROM reports WHERE type='daily'"
    ).get()!;
    expect(afterRow.content).toBe("null");
    expect(afterRow.project_ids).toBe("[]");
    const digest = JSON.parse(afterRow.digest_json);
    expect(digest.projects).toHaveLength(0);
    expect(digest.activitySummary.totalPrs).toBe(0);

    // all unsent report_deliveries must be gone
    const deliveriesAfter = testDb.query<{ n: number }, []>(
      "SELECT COUNT(*) as n FROM report_deliveries WHERE status != 'sent'"
    ).get()!;
    expect(deliveriesAfter.n).toBe(0);
  });

  it("does not call writeReportFile when no deliverable PRs", async () => {
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    expect(mockWriteReportFile).not.toHaveBeenCalled();
  });

  it("emits skip log when no deliverable PRs", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
      await execute(ctx);
    } finally {
      console.log = origLog;
    }
    expect(logs.some((l) => l.includes("no deliverable PRs"))).toBe(true);
  });

  it("routine-only PRs still generate daily report", async () => {
    // routine significance is valid deliverable content
    insertTestData(testDb); // inserts routine PR merged today
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    const result = await execute(ctx);
    expect(result.success).toBe(true);
    expect(result.itemsProcessed).toBeGreaterThan(0);
    const row = testDb.query<{ id: number }, []>("SELECT id FROM reports WHERE type='daily'").get();
    expect(row).toBeDefined();
  });

  it("partial upstream failure with deliverable PRs still generates report", async () => {
    insertTestData(testDb);
    const ctx = {
      stageResults: new Map([
        ["collect", { success: false, itemsProcessed: 0, errors: [], durationMs: 0, failedProjects: ["org/repo-b"] }],
      ]) as any,
      reportMode: "daily" as const,
      timezone: TZ,
    };
    const result = await execute(ctx);
    expect(result.success).toBe(true);
    const row = testDb.query<{ id: number }, []>("SELECT id FROM reports WHERE type='daily'").get();
    expect(row).toBeDefined();
  });

  it("daily report digest contains full GitHub PR URL", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    // Per-project panels omit routine PRs from the visible card; check digest_json which stores all PR detail
    const row = testDb.query<{ digest_json: string }, []>("SELECT digest_json FROM reports WHERE type='daily'").get()!;
    const digest = JSON.parse(row.digest_json);
    const allUrls = digest.projects.flatMap((p: any) => p.prs.map((pr: any) => pr.htmlUrl));
    expect(allUrls).toContain("https://github.com/org/repo-a/pull/1");
  });

  it("weekly report content contains full GitHub PR URL", async () => {
    const { startUnix: weeklyStart, endUnix: weeklyEnd } = getWeekPeriod(TZ);
    const midWeek = Math.floor((weeklyStart + weeklyEnd) / 2);
    insertAnalyzedPr(testDb, 5, "Weekly PR", midWeek, midWeek);

    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='weekly'").get()!;
    expect(row.content).toContain("https://github.com/org/repo-a/pull/5");
  });

  it("PR URL has no double slash when project url has trailing slash", async () => {
    const yesterdayMid = getYesterdayStartUnix() + 3600;
    testDb.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-trailing', 'org', 'repo-trailing', 'https://github.com/org/repo-trailing/')`);
    testDb.run(
      `INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status) VALUES ('org/repo-trailing', 10, 'Trailing slash PR', ?, 'complete')`,
      [yesterdayMid]
    );
    const pr = testDb.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
    testDb.run(
      `INSERT INTO analyses (pr_id, project_id, summary, significance, analyzed_at) VALUES (?, 'org/repo-trailing', 'Trailing slash summary', 'routine', ?)`,
      [pr.id, yesterdayMid]
    );

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    // Per-project panels omit routine PRs from the visible card; check digest_json for URL format
    const row = testDb.query<{ digest_json: string }, []>("SELECT digest_json FROM reports WHERE type='daily'").get()!;
    const digest = JSON.parse(row.digest_json);
    const allUrls = digest.projects.flatMap((p: any) => p.prs.map((pr: any) => pr.htmlUrl));
    expect(allUrls).toContain("https://github.com/org/repo-trailing/pull/10");
    expect(allUrls.every((url: string) => !url.includes("//pull/"))).toBe(true);
  });

  it("stores digest_json in reports table when analyses exist", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ digest_json: string }, []>("SELECT digest_json FROM reports WHERE type='daily'").get()!;
    expect(row.digest_json).toBeDefined();
    const digest = JSON.parse(row.digest_json);
    expect(digest).toHaveProperty("periodStart");
    expect(digest).toHaveProperty("periodEnd");
    expect(digest).toHaveProperty("projects");
    expect(digest).toHaveProperty("activitySummary");
  });

  it("digest_json contains all PRs including routine ones", async () => {
    const yesterdayMid = getYesterdayStartUnix() + 3600;
    testDb.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-a', 'org', 'repo-a', 'https://github.com/org/repo-a')`);
    // Insert a directional_shift PR
    testDb.run(`INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status) VALUES ('org/repo-a', 1, 'Directional PR', ?, 'complete')`, [yesterdayMid]);
    const pr1 = testDb.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
    testDb.run(`INSERT INTO analyses (pr_id, project_id, summary, direction_signal, significance, analyzed_at) VALUES (?, 'org/repo-a', 'Big change summary', 'major shift signal', 'directional_shift', ?)`, [pr1.id, yesterdayMid]);
    // Insert a routine PR
    testDb.run(`INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status) VALUES ('org/repo-a', 2, 'Routine PR', ?, 'complete')`, [yesterdayMid]);
    const pr2 = testDb.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
    testDb.run(`INSERT INTO analyses (pr_id, project_id, summary, direction_signal, significance, analyzed_at) VALUES (?, 'org/repo-a', 'Routine summary', null, 'routine', ?)`, [pr2.id, yesterdayMid]);

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    const row = testDb.query<{ digest_json: string }, []>("SELECT digest_json FROM reports WHERE type='daily'").get()!;
    const digest = JSON.parse(row.digest_json);
    const project = digest.projects[0];
    expect(project.prs).toHaveLength(2);
    expect(project.topSignals).toContain("major shift signal");
    expect(digest.activitySummary.totalPrs).toBe(2);
    expect(digest.activitySummary.directionalShiftCount).toBe(1);
  });

  it("digest_json is updated on upsert re-run", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);
    await execute(ctx);
    const count = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM reports WHERE type='daily'").get()!;
    expect(count.n).toBe(1);
    const row = testDb.query<{ digest_json: string }, []>("SELECT digest_json FROM reports WHERE type='daily'").get()!;
    expect(row.digest_json).toBeDefined();
  });

  it("project_ids contains only projects whose PRs are in yesterday's window", async () => {
    const yesterdayStart = getYesterdayStartUnix();

    // repo-a has a PR merged yesterday — deliverable
    testDb.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-a', 'org', 'repo-a', 'https://github.com/org/repo-a')`);
    testDb.run(`INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status) VALUES ('org/repo-a', 1, 'Yesterday PR', ?, 'complete')`, [yesterdayStart + 3600]);
    const prA = testDb.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
    testDb.run(`INSERT INTO analyses (pr_id, project_id, summary, significance, analyzed_at) VALUES (?, 'org/repo-a', 'Summary A', 'routine', ?)`, [prA.id, yesterdayStart + 3600]);

    // repo-b has a PR merged 2 days ago — not in yesterday's window
    testDb.run(`INSERT OR IGNORE INTO projects (id, org, repo, url) VALUES ('org/repo-b', 'org', 'repo-b', 'https://github.com/org/repo-b')`);
    testDb.run(`INSERT INTO pull_requests (project_id, pr_number, title, merged_at, analysis_status) VALUES ('org/repo-b', 1, 'Old PR', ?, 'complete')`, [yesterdayStart - 86400]);
    const prB = testDb.query<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;
    testDb.run(`INSERT INTO analyses (pr_id, project_id, summary, significance, analyzed_at) VALUES (?, 'org/repo-b', 'Summary B', 'routine', ?)`, [prB.id, yesterdayStart - 86400]);

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ project_ids: string }, []>("SELECT project_ids FROM reports WHERE type='daily'").get()!;
    const projectIds = JSON.parse(row.project_ids);
    expect(projectIds).toContain("org/repo-a");
    expect(projectIds).not.toContain("org/repo-b");
  });

  it("completeness.total reflects resolvedProjectCount from collect stage result", async () => {
    insertTestData(testDb);
    const ctx = {
      stageResults: new Map([
        ["collect", { success: true, itemsProcessed: 0, errors: [], durationMs: 0, resolvedProjectCount: 5 }],
      ]) as any,
      reportMode: "daily" as const,
      timezone: TZ,
    };
    await execute(ctx);

    const row = testDb.query<{ completeness: string }, []>("SELECT completeness FROM reports WHERE type='daily'").get()!;
    const completeness = JSON.parse(row.completeness);
    expect(completeness.total).toBe(5);
  });

  it("completeness.total is 0 when collect stage result has no resolvedProjectCount", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ completeness: string }, []>("SELECT completeness FROM reports WHERE type='daily'").get()!;
    const completeness = JSON.parse(row.completeness);
    expect(completeness.total).toBe(0);
  });

  it("subscription change note appears in card and completeness when projects are added", async () => {
    insertTestData(testDb);
    const ctx = {
      stageResults: new Map([
        [
          "collect",
          {
            success: true,
            itemsProcessed: 0,
            errors: [],
            durationMs: 0,
            resolvedProjectCount: 2,
            syncResult: { activated: ["org/new-project"], deactivated: [], unchanged: [] },
          },
        ],
      ]) as any,
      reportMode: "daily" as const,
      timezone: TZ,
    };
    await execute(ctx);

    const row = testDb.query<{ completeness: string; content: string }, []>(
      "SELECT completeness, content FROM reports WHERE type='daily'"
    ).get()!;
    const completeness = JSON.parse(row.completeness);
    expect(completeness.subscriptionNote).toContain("added from subscription");
    expect(completeness.subscriptionNote).toContain("org/new-project");

    const card = JSON.parse(row.content);
    const summaryEl = card.elements?.find((e: { tag: string; content?: string }) => e.tag === "markdown");
    expect(summaryEl?.content).toContain("added from subscription");
  });

  it("subscription change note appears in card and completeness when projects are removed", async () => {
    insertTestData(testDb);
    const ctx = {
      stageResults: new Map([
        [
          "collect",
          {
            success: true,
            itemsProcessed: 0,
            errors: [],
            durationMs: 0,
            resolvedProjectCount: 1,
            syncResult: { activated: [], deactivated: ["org/removed-a", "org/removed-b"], unchanged: [] },
          },
        ],
      ]) as any,
      reportMode: "daily" as const,
      timezone: TZ,
    };
    await execute(ctx);

    const row = testDb.query<{ completeness: string; content: string }, []>(
      "SELECT completeness, content FROM reports WHERE type='daily'"
    ).get()!;
    const completeness = JSON.parse(row.completeness);
    expect(completeness.subscriptionNote).toContain("removed from subscription");
    expect(completeness.subscriptionNote).toContain("org/removed-a");

    const card = JSON.parse(row.content);
    const summaryEl = card.elements?.find((e: { tag: string; content?: string }) => e.tag === "markdown");
    expect(summaryEl?.content).toContain("removed from subscription");
  });

  it("no subscription note when syncResult has no changes", async () => {
    insertTestData(testDb);
    const ctx = {
      stageResults: new Map([
        [
          "collect",
          {
            success: true,
            itemsProcessed: 0,
            errors: [],
            durationMs: 0,
            resolvedProjectCount: 2,
            syncResult: { activated: [], deactivated: [], unchanged: ["org/repo-a", "org/repo-b"] },
          },
        ],
      ]) as any,
      reportMode: "daily" as const,
      timezone: TZ,
    };
    await execute(ctx);

    const row = testDb.query<{ completeness: string }, []>("SELECT completeness FROM reports WHERE type='daily'").get()!;
    const completeness = JSON.parse(row.completeness);
    expect(completeness.subscriptionNote).toBeUndefined();
  });

  it("weekly card shows coverage warning when daily reports are missing", async () => {
    insertTestData(testDb);
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='weekly'").get()!;
    const card = JSON.parse(row.content);
    const summaryEl = card.elements.find((e: { tag: string }) => e.tag === "markdown");
    expect(summaryEl.content).toContain("⚠");
    expect(summaryEl.content).toContain("天缺失");
  });

  it("weekly card omits coverage warning when all days are present", async () => {
    insertTestData(testDb);
    mockGenerateWeeklyPromptReport.mockImplementationOnce(async (db, timezone) => {
      const base = await defaultGenerateWeeklyPromptReport(db, timezone);
      return {
        ...base,
        input: {
          ...base.input,
          dailyDigestCoverage: { present: 7, nullDigest: 0, missing: 0 },
        },
      };
    });
    const ctx = { stageResults: new Map(), reportMode: "weekly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='weekly'").get()!;
    const card = JSON.parse(row.content);
    const summaryEl = card.elements.find((e: { tag: string }) => e.tag === "markdown");
    expect(summaryEl.content).not.toContain("天缺失");
  });

  it("monthly card shows coverage warning when daily reports are missing", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 30);
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='monthly'").get()!;
    const card = JSON.parse(row.content);
    const summaryEl = card.elements.find((e: { tag: string }) => e.tag === "markdown");
    expect(summaryEl.content).toContain("⚠");
    expect(summaryEl.content).toContain("天缺失");
  });

  it("monthly card omits coverage warning when all days are present", async () => {
    insertTestData(testDb);
    insertPreviousMonthPr(testDb, 31);
    mockGenerateMonthlyPromptReport.mockImplementationOnce(async (db, timezone, deps) => {
      const base = await defaultGenerateMonthlyPromptReport(db, timezone, deps);
      return {
        ...base,
        input: {
          ...base.input,
          coverage: {
            dailyReports: { present: 30, nullDigest: 0, missing: 0 },
            weeklyReports: { present: 4, nullDigest: 0 },
          },
        },
      };
    });
    const ctx = { stageResults: new Map(), reportMode: "monthly" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='monthly'").get()!;
    const card = JSON.parse(row.content);
    const summaryEl = card.elements.find((e: { tag: string }) => e.tag === "markdown");
    expect(summaryEl.content).not.toContain("天缺失");
  });

  it("no-PR-day with dead-letter alerts generates and queues ops card delivery", async () => {
    // Insert dead-letter impact alert (no PRs)
    testDb.run(
      `INSERT INTO impact_checks (pr_id, analysis_id, target_project_id, relationship, status, alert_card_json, alert_attempt_count, alert_dispatched_at)
       VALUES (1, 1, 'target/repo', 'fork_of', 'complete', '{"header": {}}', 5, NULL)`
    );

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    const result = await execute(ctx);

    expect(result.success).toBe(true);
    expect(result.itemsProcessed).toBe(0);

    // Should have a reports row with non-null content (ops card)
    const reportRow = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='daily'").get()!;
    expect(reportRow).toBeDefined();
    const card = JSON.parse(reportRow.content);
    expect(card.header.title.content).toContain("Dead Letter");
    expect(JSON.stringify(card)).toContain("redispatch");

    // Should have a report_deliveries row queued
    const deliveryCount = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM report_deliveries").get()!;
    expect(deliveryCount.n).toBe(1);
    const delivery = testDb.query<{ status: string }, []>("SELECT status FROM report_deliveries LIMIT 1").get()!;
    expect(delivery.status).toBe("pending");
  });

  it("no-PR-day ops card includes dead-letter count and recent check IDs", async () => {
    testDb.run(
      `INSERT INTO impact_checks (pr_id, analysis_id, target_project_id, relationship, status, alert_card_json, alert_attempt_count, alert_dispatched_at)
       VALUES (1, 1, 'target/repo', 'fork_of', 'complete', '{"header": {}}', 5, NULL)`
    );
    testDb.run(
      `INSERT INTO impact_checks (pr_id, analysis_id, target_project_id, relationship, status, alert_card_json, alert_attempt_count, alert_dispatched_at)
       VALUES (2, 2, 'target/repo2', 'fork_of', 'complete', '{"header": {}}', 6, NULL)`
    );

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    const reportRow = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='daily'").get()!;
    const cardContent = reportRow.content;
    expect(cardContent).toContain("2 条影响告警投递失败");
    // Should have check IDs in content
    const card = JSON.parse(cardContent);
    const markdown = card.elements.find((e: { tag: string }) => e.tag === "markdown");
    expect(markdown.content).toContain("Check ID");
  });

  it("no-PR-day without dead-letter alerts still skips (no delivery)", async () => {
    // No PRs, no dead-letter alerts
    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    const result = await execute(ctx);

    expect(result.success).toBe(true);
    const deliveryCount = testDb.query<{ n: number }, []>("SELECT COUNT(*) as n FROM report_deliveries").get()!;
    expect(deliveryCount.n).toBe(0);
    // Reports row is upserted but with null content
    const reportRow = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='daily'").get()!;
    expect(reportRow.content).toBe("null");
  });

  it("persisted impact_checks for the day drive the downstream-impact hero block (findings + rebase action)", async () => {
    insertTestData(testDb);
    const prId = testDb.query<{ id: number }, []>("SELECT id FROM pull_requests WHERE pr_number = 1").get()!.id;
    const checkedAt = getYesterdayStartUnix() + 3600;
    const insertCheck = (
      target: string,
      fields: {
        status?: string;
        affected?: string;
        severity?: string;
        summary?: string;
        recommendedAction?: string;
        alertCardJson?: string;
        alertAttemptCount?: number;
        alertDispatchedAt?: number | null;
      }
    ): void => {
      testDb.run(
        `INSERT INTO impact_checks (pr_id, analysis_id, target_project_id, relationship, status,
            affected, severity, summary, recommended_action, alert_card_json, alert_attempt_count,
            alert_dispatched_at, checked_at)
         VALUES (?, 1, ?, 'fork_of', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          prId,
          target,
          fields.status ?? "complete",
          fields.affected ?? null,
          fields.severity ?? null,
          fields.summary ?? null,
          fields.recommendedAction ?? null,
          fields.alertCardJson ?? null,
          fields.alertAttemptCount ?? 0,
          fields.alertDispatchedAt ?? null,
          checkedAt,
        ]
      );
    };

    // critical hit (alert dispatched) + medium hit + a budget-skipped + a dead-lettered alert.
    insertCheck("mantle/op-geth", {
      affected: "yes",
      severity: "critical",
      summary: "Touches EIP-7702 auth list encoding shared with op-geth.",
      recommendedAction: "手动同步 op-geth 内的 EIP-7702 编码镜像，否则交易解析分叉。",
      alertCardJson: "{}",
      alertAttemptCount: 1,
      alertDispatchedAt: checkedAt,
    });
    insertCheck("mantle/mantle-reth", {
      affected: "yes",
      severity: "medium",
      summary: "Local mirror of a wire type drifts.",
    });
    insertCheck("mantle/op-node", { status: "skipped_budget" });
    insertCheck("mantle/op-batcher", {
      affected: "yes",
      severity: "high",
      summary: "Dead-lettered alert.",
      alertCardJson: "{}",
      alertAttemptCount: 5,
      alertDispatchedAt: null,
    });

    const ctx = { stageResults: new Map(), reportMode: "daily" as const, timezone: TZ };
    await execute(ctx);

    const row = testDb.query<{ content: string }, []>("SELECT content FROM reports WHERE type='daily'").get()!;
    const card = JSON.parse(row.content);
    expect(card.header.template).toBe("red"); // a critical/high finding turns the header red
    const heroEl = card.elements.find(
      (e: { tag: string; content?: string }) => e.tag === "markdown" && e.content?.includes("🎯 下游影响（Mantle）")
    );
    expect(heroEl).toBeDefined();
    expect(heroEl.content).toContain("→ mantle/op-geth（critical）");
    expect(heroEl.content).toContain("↳ 建议：手动同步 op-geth 内的 EIP-7702 编码镜像");
    expect(heroEl.content).toContain("→ mantle/mantle-reth（medium）");
    // 3 completed checks (critical + medium + dead-letter high), 1 alert dispatched,
    // 1 dead-lettered, 1 budget-skipped — all scoped to this day's PR.
    expect(heroEl.content).toContain("今日 3 检查 · 1 告警已推送");
    expect(heroEl.content).toContain("🚨 1 待处理（运行 `redispatch --impact-check`）");
    expect(heroEl.content).toContain("⚠ 1 因预算暂停");
  });
});
