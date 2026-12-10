import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

const reference = fs.readFileSync(new URL(
  "../../../plugins/azure-skills/skills/azure-appservice-deploy/references/normalize-scripts.md", import.meta.url,
), "utf8");
const snippet = reference.match(/```powershell\n([\s\S]*?)```/)?.[1];
const ps = process.platform === "win32" ? "powershell" : "pwsh";

test.each(["normal", "locked", "binary"])("PowerShell normalization handles %s startup files", (scenario) => {
  expect(snippet).toBeDefined();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "appservice-normalize-"));
  const input = scenario === "binary" ? Buffer.from([35, 0, 13, 10]) : Buffer.from("#!/bin/sh\r\necho ok\r");
  fs.writeFileSync(path.join(root, "startup.sh"), input);
  const lock = scenario === "locked"
    ? "$lock = [IO.File]::Open((Join-Path (Get-Location) 'startup.sh'), 'Open', 'ReadWrite', 'None')"
    : "";
  try {
    const result = spawnSync(ps, ["-NoProfile", "-Command",
      `${lock}\n${snippet}\nSet-Content -LiteralPath 'packaged' -Value 'packaged'`,
    ], { cwd: root, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    if (scenario === "normal") {
      expect(result.status).toBe(0);
      expect(fs.readFileSync(path.join(root, "startup.sh"), "utf8")).toBe("#!/bin/sh\necho ok\n");
      expect(fs.existsSync(path.join(root, "packaged"))).toBe(true);
    } else {
      expect(result.status).not.toBe(0);
      expect(fs.existsSync(path.join(root, "packaged"))).toBe(false);
      expect(fs.readFileSync(path.join(root, "startup.sh"))).toEqual(input);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
