/**
 * Merge AzureBench datasets from this repository and external repositories into one release.
 *
 * Usage: npm --prefix scripts run azurebench:combine -- <sources.json> <artifacts-dir> <output-dir>
 * Paths are relative to the repository root. This repository's tasks are pinned to its HEAD. An external
 * source is read from the folder <artifacts-dir>/<artifact> its export wrote: dataset.jsonl plus source.json
 * ({"repository", "commit"}), so no checkout of it is needed. External sources publish Harbor task ZIPs in
 * their task_storage Azure Blob container: rows must already name the container, a .zip task_path and the
 * reader identity, and are not pinned to a commit.
 * Writes dataset.jsonl, splits/<split>.txt (one per source) and sources.lock.json, which records
 * the commit used for each source, to <output-dir>.
 * Exit codes: 0 success, 1 a check failed, 2 usage error.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getRepoRoot } from "../shared/skill-helper.js";

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CONTAINER = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net\/[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Source {
  split?: string;
  repository?: string;
  branch?: string;
  artifact?: string;
  dataset?: string;
  task_storage?: string;
}

export interface SourceLock {
  split: string;
  repository: string;
  branch: string | null;
  commit: string;
  dataset: string;
  count: number;
  artifact: string | null;
  task_storage: string | null;
}

type Row = Record<string, unknown>;

export function canonical(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  return trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
}

function relative(value: string): boolean {
  return Boolean(value) && !path.posix.isAbsolute(value) && !/[:\\]/.test(value) && !value.split("/").includes("..");
}

function head(root: string): string | undefined {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** Checks an MSBench Harbor task row stored as an exact ZIP in an Azure Blob container. */
function blobRowProblem(row: Row, storage: string): string | undefined {
  if (row.task_repo !== storage) return `needs task_repo ${storage}`;
  if (row.task_repo_type !== "azureblob") return "needs task_repo_type azureblob";
  if (typeof row.task_path !== "string" || !relative(row.task_path) || !row.task_path.endsWith(".zip")) {
    return "needs a relative task_path ending in .zip";
  }
  if (row.task_repo_commit !== undefined) return "must not set task_repo_commit for an azureblob task";
  if (typeof row.task_repo_client_id !== "string" || !GUID.test(row.task_repo_client_id)) return "needs task_repo_client_id";
  if (typeof row.task_repo_tenant_id !== "string" || !GUID.test(row.task_repo_tenant_id)) return "needs task_repo_tenant_id";
  if (typeof row.task_repo_auth_type !== "string" || !row.task_repo_auth_type) return "needs task_repo_auth_type";
  return undefined;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function loadSource(source: Source, benchmark: string, artifacts: string, errors: string[]): { rows: Row[]; lock: SourceLock } | undefined {
  const before = errors.length;
  const split = source.split ?? "";
  const where = `source ${split || "?"}`;
  const repo = source.repository ?? "";
  // A source without an artifact is this repository, at the commit being built.
  const external = source.artifact !== undefined || source.branch !== undefined;
  const dataset = external ? `${source.artifact ?? ""}/dataset.jsonl` : source.dataset ?? "";
  if (!NAME.test(split)) errors.push(`${where}: split must be lowercase letters, digits and hyphens`);
  if (!REPO.test(repo)) errors.push(`${where}: repository must be https://github.com/<owner>/<repo>`);
  const storage = source.task_storage;
  if (storage !== undefined && !CONTAINER.test(storage)) {
    errors.push(`${where}: task_storage must be https://<account>.blob.core.windows.net/<container>`);
  }
  if (external) {
    if (!source.branch) errors.push(`${where}: branch is required`);
    if (!NAME.test(source.artifact ?? "")) errors.push(`${where}: artifact must be a simple folder name`);
    if (source.dataset !== undefined) errors.push(`${where}: an artifact source always reads dataset.jsonl; remove dataset`);
    if (storage === undefined) errors.push(`${where}: an artifact source needs task_storage`);
  } else if (!relative(dataset)) {
    errors.push(`${where}: dataset must be a relative path inside the source`);
  }
  if (errors.length > before) return undefined;

  const root = path.resolve(external ? path.join(artifacts, source.artifact!) : getRepoRoot());
  let commit: string | undefined;
  if (external) {
    const exported = readJson(path.join(root, "source.json"));
    if (!exported) {
      errors.push(`${where}: ${path.join(root, "source.json")} is missing or not JSON`);
      return undefined;
    }
    if (typeof exported.repository !== "string" || canonical(exported.repository) !== canonical(repo)) {
      errors.push(`${where}: artifact was exported from ${String(exported.repository)}, expected ${repo}`);
      return undefined;
    }
    commit = typeof exported.commit === "string" ? exported.commit : undefined;
  } else {
    commit = head(root);
  }
  if (!commit || !SHA.test(commit)) {
    errors.push(`${where}: ${external ? "source.json needs a full commit SHA" : `${root} is not a git checkout`}`);
    return undefined;
  }
  const file = external ? path.join(root, "dataset.jsonl") : path.join(root, dataset);
  if (!existsSync(file)) {
    errors.push(`${where}: ${file} not found`);
    return undefined;
  }

  const rows: Row[] = [];
  const lines = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const at = `${where}: ${dataset}:${index + 1}`;
    const row = JSON.parse(line) as Row;
    const id = row.instance_id;
    if (typeof id !== "string" || !id || !row.image_tag) {
      errors.push(`${at} needs instance_id and image_tag`);
      return;
    }
    if (storage !== undefined) {
      const problem = blobRowProblem(row, storage);
      if (problem) {
        errors.push(`${at}: ${id} ${problem}`);
        return;
      }
      Object.assign(row, { benchmark });
      rows.push(row);
      return;
    }
    if (typeof row.task_repo !== "string" || canonical(row.task_repo) !== canonical(repo)) {
      errors.push(`${at}: ${id} needs task_repo ${repo}`);
      return;
    }
    if ((row.task_repo_type ?? "github") !== "github") {
      errors.push(`${at}: ${id} needs task_repo_type github`);
      return;
    }
    if (typeof row.task_path !== "string" || !relative(row.task_path)) {
      errors.push(`${at}: ${id} needs a relative task_path`);
      return;
    }
    if (row.task_repo_commit && row.task_repo_commit !== commit) {
      errors.push(`${at}: ${id} pins ${String(row.task_repo_commit)}, expected source commit ${commit}`);
      return;
    }
    Object.assign(row, { benchmark, task_repo: canonical(repo), task_repo_type: "github", task_repo_commit: commit });
    rows.push(row);
  });
  if (rows.length === 0 && errors.length === before) errors.push(`${where}: ${dataset} has no tasks`);
  const lock: SourceLock = {
    split, repository: canonical(repo), branch: external ? source.branch! : null, commit, dataset, count: rows.length,
    artifact: external ? source.artifact! : null, task_storage: storage ?? null,
  };
  return { rows, lock };
}

function main(args: string[]): number {
  if (args.length !== 3) {
    console.error("Usage: npm --prefix scripts run azurebench:combine -- <sources.json> <artifacts-dir> <output-dir>");
    return 2;
  }
  const [configPath, artifacts, output] = args.map(arg => path.resolve(getRepoRoot(), arg));
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { benchmark: string; sources: Source[] };
  const { benchmark, sources } = config;
  const errors: string[] = [];
  const splits = sources.map((s) => s.split);
  if (new Set(splits).size !== splits.length) errors.push(`${configPath}: split names must be unique`);
  if (existsSync(path.join(output, "dataset.jsonl"))) errors.push(`${output}: already contains dataset.jsonl`);

  const merged: { rows: Row[]; lock: SourceLock }[] = [];
  const owner = new Map<string, string>();
  for (const source of sources) {
    const loaded = loadSource(source, benchmark, artifacts, errors);
    if (!loaded) continue;
    for (const row of loaded.rows) {
      const id = row.instance_id as string;
      const first = owner.get(id) ?? loaded.lock.split;
      owner.set(id, first);
      if (first !== loaded.lock.split) errors.push(`instance_id ${id} is in both ${first} and ${loaded.lock.split}`);
    }
    merged.push(loaded);
  }

  if (errors.length) {
    console.log(errors.join("\n"));
    return 1;
  }
  mkdirSync(path.join(output, "splits"), { recursive: true });
  const rows = merged.flatMap((m) => m.rows);
  writeFileSync(path.join(output, "dataset.jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join(""));
  for (const { rows: splitRows, lock } of merged) {
    writeFileSync(path.join(output, "splits", `${lock.split}.txt`), splitRows.map((r) => `${r.instance_id as string}\n`).join(""));
  }
  const locks = merged.map((m) => m.lock);
  writeFileSync(path.join(output, "sources.lock.json"), JSON.stringify({ benchmark, sources: locks }, null, 2) + "\n");
  console.log(`${locks.map((l) => `${l.split}: ${l.count}`).join(", ")} -> ${path.join(output, "dataset.jsonl")}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
