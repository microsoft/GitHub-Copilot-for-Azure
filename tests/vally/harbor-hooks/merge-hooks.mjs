#!/usr/bin/env node
/**
 * Merges Harbor early-terminate hooks into a built plugin's hook manifests.
 *
 * Appends the test-only hook registrations after the production registrations in the
 * plugin's Copilot and Claude manifests, backing up each original as *.pre-vally-hooks.
 *   --hooks-dir: merge hooks already installed in place, e.g. /opt/vally/hooks in a task image.
 *   --task:      local testing; copies <task>/environment/vally-hooks/ into the plugin and
 *                rewrites the /opt/vally/hooks paths to that copy.
 *
 * Usage (from the repository root):
 *   node tests/vally/harbor-hooks/merge-hooks.mjs --hooks-dir /opt/vally/hooks --plugin-output <plugin-dir>
 *   node tests/vally/harbor-hooks/merge-hooks.mjs --task <harbor-task-dir> [--plugin-output output/azure-skills]
 *   node tests/vally/harbor-hooks/merge-hooks.mjs --restore [--plugin-output output/azure-skills]
 *
 * Exit codes: 0 = success, 1 = merge/restore failed, 2 = usage error.
 */
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const IMAGE_HOOKS_DIR = "/opt/vally/hooks";
const BACKUP_SUFFIX = ".pre-vally-hooks";
// Built-plugin manifests per hook format; see docs/hooks.md.
const TARGETS = [
  { source: "copilot-hooks.json", target: "hooks/copilot-hooks.json" },
  { source: "copilot-hooks.json", target: "com.github.copilot/hooks/hooks.json" },
  { source: "copilot-hooks.json", target: "hooks.json" },
  { source: "claude-hooks.json", target: "hooks/claude-hooks.json" },
];

function usage(message) {
  if (message) {
    console.error(message);
  }
  console.error("Usage: merge-hooks.mjs (--hooks-dir <dir> | --task <harbor-task-dir> | --restore) [--plugin-output <dir>]");
  process.exit(2);
}

function parseArgs(argv) {
  const options = { pluginOutput: "output/azure-skills", restore: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--restore") {
      options.restore = true;
    } else if (arg === "--task" || arg === "--hooks-dir" || arg === "--plugin-output") {
      const value = argv[++i];
      if (!value) {
        usage(`Missing value for ${arg}`);
      }
      options[{ "--task": "task", "--hooks-dir": "hooksDir", "--plugin-output": "pluginOutput" }[arg]] = path.resolve(value);
    } else {
      usage(`Unknown argument: ${arg}`);
    }
  }
  if ([options.restore, Boolean(options.task), Boolean(options.hooksDir)].filter(Boolean).length !== 1) {
    usage("Pass exactly one of --hooks-dir, --task or --restore");
  }
  options.pluginOutput = path.resolve(options.pluginOutput);
  return options;
}

function restore(pluginOutput) {
  for (const { target } of TARGETS) {
    const targetPath = path.join(pluginOutput, target);
    if (existsSync(targetPath + BACKUP_SUFFIX)) {
      renameSync(targetPath + BACKUP_SUFFIX, targetPath);
      console.log(`restored ${targetPath}`);
    }
  }
  rmSync(path.join(pluginOutput, "vally-hooks"), { recursive: true, force: true });
}

/** POSIX single-quoting; hook commands run in a shell. */
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const IMAGE_PATH_PATTERN = new RegExp(`${IMAGE_HOOKS_DIR.replaceAll("/", "\\/")}(?:/[^\\s'"]*)?`, "g");

/** Rewrites /opt/vally/hooks paths in parsed command fields to quoted paths under localHooks. */
function relocateCommands(manifest, localHooks) {
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (typeof value === "string" && ["command", "bash", "linux", "osx"].includes(key)) {
          node[key] = value.replace(IMAGE_PATH_PATTERN, match =>
            shellQuote(path.join(localHooks, match.slice(IMAGE_HOOKS_DIR.length)).replaceAll(path.sep, "/")));
        } else {
          visit(value);
        }
      }
    }
  };
  visit(manifest);
}

function merge(pluginOutput, { taskDir, hooksDir }) {
  const sourceHooks = hooksDir ?? path.join(taskDir, "environment", "vally-hooks");
  if (!existsSync(sourceHooks)) {
    throw new Error(`No early-terminate hooks found: ${sourceHooks}`);
  }
  // Start from the production manifests so repeated merges never stack.
  restore(pluginOutput);
  let localHooks = sourceHooks;
  if (!hooksDir) {
    localHooks = path.join(pluginOutput, "vally-hooks");
    cpSync(sourceHooks, localHooks, { recursive: true });
  }

  for (const { source, target } of TARGETS) {
    const targetPath = path.join(pluginOutput, target);
    if (!existsSync(targetPath)) {
      continue;
    }
    const production = JSON.parse(readFileSync(targetPath, "utf8"));
    const extra = JSON.parse(readFileSync(path.join(localHooks, source), "utf8"));
    if (localHooks !== IMAGE_HOOKS_DIR) {
      relocateCommands(extra, localHooks);
    }
    production.hooks ??= {};
    for (const [event, registrations] of Object.entries(extra.hooks ?? {})) {
      production.hooks[event] = [...(production.hooks[event] ?? []), ...registrations];
    }
    renameSync(targetPath, targetPath + BACKUP_SUFFIX);
    writeFileSync(targetPath, `${JSON.stringify(production, null, 2)}\n`);
    console.log(`merged ${Object.keys(extra.hooks ?? {}).join(", ")} into ${targetPath}`);
  }
}

const options = parseArgs(process.argv.slice(2));
try {
  if (options.restore) {
    restore(options.pluginOutput);
  } else {
    merge(options.pluginOutput, { taskDir: options.task, hooksDir: options.hooksDir });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
