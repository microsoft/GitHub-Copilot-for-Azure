import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptDirectory = new URL(
  "../../../plugins/azure-skills/skills/microsoft-foundry/models/deploy-model/capacity/scripts/",
  import.meta.url,
);
const script = fileURLToPath(new URL("discover_and_rank.sh", scriptDirectory)).replaceAll("\\", "/");

const mockCli = String.raw`
az() {
  printf '%s\0' "$@" >> azure-calls
  case "$1 $2" in
    'account show') printf '%s\n' 'test-subscription' ;;
    'rest --method')
      case "$5" in
        */modelCapacities) printf '%s\n' "$TEST_CAPACITY" ;;
        */accounts) printf '%s\n' "$TEST_PROJECTS" ;;
        *) return 99 ;;
      esac ;;
    'cognitiveservices usage')
      case "$5" in
        eastus|westus|centralus) printf '%s\n' "$TEST_USAGE" ;;
        *) printf '%s\n' '[]' ;;
      esac ;;
    *) return 99 ;;
  esac
}
source "$@"
`;

const sampleProject = 'Research "North" \\ Lab';

function capacity(location: string, availableCapacity: number, skuName = "GlobalStandard") {
  return { location, properties: { skuName, availableCapacity } };
}

function runRanker(minimum?: string, model = "o3-mini", version = "2025-01-31") {
  const cwd = mkdtempSync(join(tmpdir(), "foundry-capacity-"));
  const callLog = join(cwd, "azure-calls");
  const minimumArgs = minimum === undefined ? [] : [minimum];
  try {
    const result = spawnSync("bash", [
      "--noprofile", "--norc", "-c", mockCli, "ranker-test", script, model, version, ...minimumArgs,
    ], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        BASH_ENV: "",
        TEST_CAPACITY: JSON.stringify({ value: [
          capacity("northcentralus", 900),
          capacity("westus", 350),
          capacity("eastus", 200),
          capacity("eastus", 100),
          capacity("eastus", 999, "Standard"),
          capacity("centralus", 50),
          capacity("southcentralus", 0),
        ] }),
        TEST_PROJECTS: JSON.stringify([
          { location: "eastus", name: sampleProject },
          { location: "eastus", name: "Second project" },
        ]),
        TEST_USAGE: JSON.stringify([{
          name: { value: `OpenAI.GlobalStandard.${model}` },
          limit: 150,
          currentValue: 50,
        }]),
      },
    });
    if (result.error) throw result.error;
    const calls = existsSync(callLog) ? readFileSync(callLog, "utf8").split("\0").slice(0, -1) : [];
    return { ...result, calls };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("discover_and_rank.sh", () => {
  it("ranks regions and displays literal input data", () => {
    const model = 'demo "preview"';
    const version = "editor's edition";
    const result = runRanker("0200", model, version);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    const lines = result.stdout.trimEnd().split(/\r?\n/);
    expect(lines[0]).toBe(`Model: ${model} v${version} | SKU: GlobalStandard | Min Capacity: 200K TPM`);
    expect(lines[1]).toBe("Regions with capacity: 4 | Meets target: 3 | With quota: 2 | With projects: 1");
    expect(lines.slice(5).map(row => row.split(/\s+/)[0])).toEqual([
      "eastus", "westus", "northcentralus", "centralus",
    ]);
    expect(lines[5]).toMatch(/^eastus\s+200K\.{10}\s+YES\s+100K\s+2\s+/);
    expect(lines[5].endsWith(sampleProject)).toBe(true);
    expect(result.calls).toEqual(expect.arrayContaining([`modelName=${model}`, `modelVersion=${version}`]));
  });

  it("defaults to zero when minimum capacity is omitted", () => {
    const result = runRanker();
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(result.stdout).toContain("Min Capacity: 0K TPM");
    expect(result.stdout).toContain("Meets target: 4");
  });

  it.each(["-1", "1.5", "invalid", ""])("rejects minimum %j before invoking Azure CLI", minimum => {
    const result = runRanker(minimum);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("min-capacity must be a nonnegative integer");
    expect(result.calls).toEqual([]);
  });
});

const powershell = process.platform === "win32" ? "powershell" : "pwsh";
const powershellAvailable = spawnSync(powershell, [
  "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()",
], { timeout: 10_000 }).status === 0;

describe.skipIf(!powershellAvailable)("discover_and_rank.ps1", () => {
  it("rejects negative minimum capacity before invoking Azure CLI", () => {
    const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
function az { throw 'Unexpected Azure CLI call' }
& $env:TEST_RANKER_SCRIPT -ModelName o3-mini -ModelVersion 2025-01-31 -MinCapacity -1
exit $LASTEXITCODE
`], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        TEST_RANKER_SCRIPT: fileURLToPath(new URL("discover_and_rank.ps1", scriptDirectory)),
      },
    });
    if (result.error) throw result.error;
    const errorOutput = result.stderr.replace(/\s+/g, " ");
    expect(result.status).toBe(2);
    expect(errorOutput).toContain("MinCapacity must be a nonnegative integer");
    expect(errorOutput).not.toContain("Unexpected Azure CLI call");
  });
});
