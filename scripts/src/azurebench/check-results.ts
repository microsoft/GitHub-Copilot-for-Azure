/**
 * Print the run ID and pass only if msbench-cli succeeded and every requested task is resolved.
 *
 * Usage: npm --prefix scripts run azurebench:check-results -- <results-dir> <msbench-cli-exit-code>
 * Paths are relative to the repository root.
 * Exit codes: 0 all tasks resolved, 1 the run failed or a task is not resolved, 2 usage error.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getRepoRoot } from "../shared/skill-helper.js";

interface Report {
  requested_instance_count: number;
  summary: { benchmarks_overview: Record<string, { totals: { num_passed_cases: number } }> };
}

function main(args: string[]): number {
  if (args.length !== 2) {
    console.error("Usage: npm --prefix scripts run azurebench:check-results -- <results-dir> <msbench-cli-exit-code>");
    return 2;
  }
  const [resultsDir, statusText] = args;
  const folder = path.resolve(getRepoRoot(), resultsDir);
  const status = Number(statusText);

  const events = path.join(folder, "events.jsonl");
  let runId: string | undefined;
  if (existsSync(events)) {
    for (const line of readFileSync(events, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { event?: string; data?: { run_id?: string } };
      if (event.event === "run_started") runId = event.data?.run_id;
    }
  }
  console.log("Run ID:", runId || "not started");
  if (runId && process.env.TF_BUILD) {
    console.log(`##vso[task.setvariable variable=RUN_ID;isOutput=true]${runId}`);
    console.log(`##vso[build.addbuildtag]msbench-run-${runId}`);
  }

  const reportPath = path.join(folder, "report.json");
  if (!existsSync(reportPath)) {
    console.log(`No results (msbench-cli exit code ${status}).`);
    return 1;
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as Report;
  const passed = Object.values(report.summary.benchmarks_overview).reduce((sum, b) => sum + b.totals.num_passed_cases, 0);
  const requested = report.requested_instance_count;
  console.log(`Resolved ${passed}/${requested}`);
  return status === 0 && requested > 0 && passed === requested ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
