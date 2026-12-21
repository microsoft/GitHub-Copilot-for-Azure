/**
 * Writes eval specs that contain only the routing stimuli used to verify the
 * Azure skill gate (plugins/azure-skills/hooks/scripts/skill-gate.sh). Vally
 * can't select stimuli by name, so each source suite is copied with only the
 * selected stimuli and with scoring weights trimmed to the graders still used.
 *
 * Usage (from tests/):
 *   npx tsx scripts/make-skill-gate-verify-specs.ts --out <dir>
 * Then run the specs with AZURE_SKILL_GATE=off and =strict and compare.
 * See docs/azure-skill-gate-hook.md.
 */
import * as fs from "fs";
import * as path from "path";
import YAML from "yaml";

// Routing tests where, in a 5-run baseline, the agent called a gated
// Azure MCP namespace before loading the expected skill.
export const GATE_VERIFY_TESTS: Array<{ file: string; stimulus: string; namespace: string }> = [
  { file: "azure-enterprise-infra-planner/eval.yaml", stimulus: "Skill - Azure Backup Long-Term Retention", namespace: "azurebackup" },
  { file: "azure-compliance/description-routing.eval.yaml", stimulus: "positive: policy non-compliance report", namespace: "policy" },
  { file: "azure-storage/description-routing.eval.yaml", stimulus: "positive: list and download live blobs", namespace: "storage" },
  { file: "azure-resource-lookup/eval.yaml", stimulus: "Find unhealthy or degraded resources", namespace: "resourcehealth" },
  { file: "microsoft-foundry/description-routing.eval.yaml", stimulus: "positive: region capacity for model deployment", namespace: "quota" },
  { file: "microsoft-foundry/invocation.eval.yaml", stimulus: "Discover model capacity across regions", namespace: "quota" },
  { file: "microsoft-foundry/invocation.eval.yaml", stimulus: "Compare regional TPM capacity", namespace: "quota" },
  { file: "azure-kubernetes/description-routing.eval.yaml", stimulus: "positive: turn on cluster monitoring", namespace: "aks" },
];

type Suite = {
  name: string;
  scoring?: { weights?: Record<string, number> };
  stimuli: Array<{ name: string; graders?: Array<{ type: string }> }>;
};

function main(): void {
  const outIndex = process.argv.indexOf("--out");
  const outDir = outIndex > 0 ? process.argv[outIndex + 1] : undefined;
  if (!outDir) {
    console.error("Usage: npx tsx scripts/make-skill-gate-verify-specs.ts --out <dir>");
    process.exit(2);
  }
  const evalsRoot = path.resolve(import.meta.dirname, "../../evals/azure-skills");
  fs.mkdirSync(outDir, { recursive: true });

  const byFile = new Map<string, string[]>();
  for (const t of GATE_VERIFY_TESTS) {
    byFile.set(t.file, [...(byFile.get(t.file) ?? []), t.stimulus]);
  }

  for (const [file, names] of byFile) {
    const suite = YAML.parse(fs.readFileSync(path.join(evalsRoot, file), "utf8")) as Suite;
    suite.stimuli = suite.stimuli.filter(s => names.includes(s.name));
    const missing = names.filter(n => !suite.stimuli.some(s => s.name === n));
    if (missing.length > 0) {
      throw new Error(`${file}: stimuli not found: ${missing.join(", ")}`);
    }
    suite.name = `${suite.name}-gate-verify`;

    const weights = suite.scoring?.weights;
    if (weights) {
      const used = new Set(suite.stimuli.flatMap(s => (s.graders ?? []).map(g => g.type)));
      const kept = Object.entries(weights).filter(([k]) => used.has(k));
      const sum = kept.reduce((acc, [, w]) => acc + w, 0);
      suite.scoring!.weights = Object.fromEntries(kept.map(([k, w]) => [k, Math.round((w / sum) * 1000) / 1000]));
      const rounded = Object.values(suite.scoring!.weights).reduce((a, b) => a + b, 0);
      const [firstKey] = Object.keys(suite.scoring!.weights);
      suite.scoring!.weights[firstKey] = Math.round((suite.scoring!.weights[firstKey] + 1 - rounded) * 1000) / 1000;
    }

    const outFile = path.join(outDir, file.replace("/", "-"));
    fs.writeFileSync(outFile, YAML.stringify(suite));
    console.log(outFile);
  }
}

main();
