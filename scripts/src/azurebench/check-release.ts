/**
 * Check that a benchmark release's metadata and dataset agree and every task pin exists.
 *
 * Usage: npm --prefix scripts run azurebench:check-release -- [--offline] <benchmark> <registry.json> <dataset.jsonl> [sources.lock.json]
 * Paths are relative to the repository root, with full git history. With the lock written by combine.ts, a task
 * from a source is checked in that source's checkout; a task from this repository must also be
 * pushed. Azure Blob (azureblob) tasks are checked for shape only. --offline skips the git checks (for a release whose sources were already checked).
 * Exit codes: 0 all checks passed, 1 a check failed, 2 usage error.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getRepoRoot } from "../shared/skill-helper.js";

const SHA = /^[0-9a-f]{40}$/;

function git(args: string[], cwd = getRepoRoot()): { ok: boolean; stdout: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

function main(argv: string[]): number {
  const offline = argv[0] === "--offline";
  const args = offline ? argv.slice(1) : argv;
  if (args.length !== 3 && args.length !== 4) {
    console.error("Usage: npm --prefix scripts run azurebench:check-release -- [--offline] <benchmark> <registry.json> <dataset.jsonl> [sources.lock.json]");
    return 2;
  }
  const [name, metadata, dataset, lockPath] = args;
  const sources = new Map<string, { checkout: string; branch: string | null }>();
  if (lockPath) {
    const lock = JSON.parse(readFileSync(path.resolve(getRepoRoot(), lockPath), "utf8")) as { sources: { repository: string; checkout: string; branch: string | null }[] };
    for (const s of lock.sources) sources.set(s.repository, s);
  }
  const meta = JSON.parse(readFileSync(path.resolve(getRepoRoot(), metadata), "utf8")) as { id: string; contactEmail?: string };
  const rows = readFileSync(path.resolve(getRepoRoot(), dataset), "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, string>);
  const errors: string[] = [];

  if (meta.id !== name) errors.push(`${metadata}: id is ${meta.id}, expected ${name}`);
  if ((meta.contactEmail ?? "").includes("REPLACE")) errors.push(`${metadata}: set contactEmail to the owner mailbox`);
  if (new Set(rows.map((r) => r.instance_id)).size !== rows.length) errors.push(`${dataset}: duplicate instance_id`);

  for (const r of rows) {
    const where = `${dataset}: ${r.instance_id}`;
    const commit = r.task_repo_commit ?? "";
    const task = `${commit}:${r.task_path ?? ""}/task.toml`;
    const source = sources.get(r.task_repo);
    if (r.benchmark !== name) errors.push(`${where}: benchmark is ${r.benchmark}, expected ${name}`);
    // Azure Blob tasks are content-addressed ZIPs uploaded before the release; combine.ts checked their source.
    if (r.task_repo_type === "azureblob") {
      if (r.task_repo_commit !== undefined) errors.push(`${where}: azureblob tasks must not set task_repo_commit`);
      if (!(r.task_path ?? "").endsWith(".zip")) errors.push(`${where}: azureblob task_path must name a .zip`);
      if (!r.task_repo_client_id || !r.task_repo_tenant_id || !r.task_repo_auth_type) {
        errors.push(`${where}: azureblob tasks need task_repo_client_id, task_repo_tenant_id and task_repo_auth_type`);
      }
      continue;
    }
    if (!SHA.test(commit)) {
      errors.push(`${where}: task_repo_commit must be a full commit SHA`);
    } else if (offline) {
      continue;
    } else if (source) {
      if (source.branch === null && !git(["branch", "-r", "--contains", commit], source.checkout).stdout.trim()) {
        errors.push(`${where}: commit ${commit} is not pushed to ${r.task_repo}`);
      } else if (!git(["cat-file", "-e", task], source.checkout).ok) {
        errors.push(`${where}: ${r.task_path}/task.toml not found at ${commit} in ${r.task_repo}`);
      }
    } else if (!git(["branch", "-r", "--contains", commit]).stdout.trim()) {
      errors.push(`${where}: commit ${commit} is not pushed to this repo`);
    } else if (!git(["cat-file", "-e", task]).ok) {
      errors.push(`${where}: ${r.task_path}/task.toml not found at ${commit}`);
    }
  }

  console.log(errors.join("\n") || `${rows.length} task(s) OK`);
  return errors.length ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
