import { globSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

type Registration = { name: string; evalFile: string };

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const mapFile = "tests/vally/harbor-ready-map.yaml";
const state: Record<string, Record<string, Registration[]>> = Object.create(null);
const evalFiles = globSync("evals/*/*/*.{yaml,yml}", { cwd: repoRoot }).sort();
let count = 0;

for (const relativePath of evalFiles) {
  const file = join(repoRoot, relativePath);
  if (!statSync(file).isFile()) continue;

  const parts = relativePath.split(sep);
  const [, plugin, skill] = parts;
  const evalFile = parts.join("/");
  let spec: unknown;
  try {
    spec = parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${evalFile}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!spec || typeof spec !== "object" || !("stimuli" in spec) || !Array.isArray(spec.stimuli)) {
    throw new Error(`${evalFile}: expected a stimuli list`);
  }

  const stimuli: unknown[] = spec.stimuli;
  const seen = new Set<string>();
  for (const [index, stimulus] of stimuli.entries()) {
    if (!stimulus || typeof stimulus !== "object" || !("name" in stimulus) ||
        typeof stimulus.name !== "string" || !stimulus.name.trim()) {
      throw new Error(`${evalFile}: stimulus ${index + 1} needs a non-empty name`);
    }

    // Match the Harbor exporter's task directory name.
    const name = stimulus.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "unnamed";
    if (seen.has(name)) {
      throw new Error(`${evalFile}: duplicate Harbor task name "${name}"`);
    }
    seen.add(name);

    const skills = state[plugin] ??= Object.create(null);
    (skills[skill] ??= []).push({ name, evalFile });
    count++;
  }
}

if (count === 0) {
  throw new Error("No eval stimuli found; leaving the Harbor-ready map unchanged");
}
writeFileSync(join(repoRoot, mapFile), stringify({ state }, { lineWidth: 0 }));
console.log(`Registered ${count} tests in ${mapFile}`);
