import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptDirectory = fileURLToPath(new URL(
  "../../../plugins/azure-skills/skills/azure-deploy/references/recipes/azd/scripts/",
  import.meta.url,
));

for (const shell of ["bash", process.platform === "win32" ? "powershell" : "pwsh"]) {
  const isBash = shell === "bash";
  const available = !spawnSync(shell, isBash ? ["--version"] : ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).error;

  describe.skipIf(!available)(`grant-and-migrate (${shell})`, () => {
    function run(
      values: Record<string, string>,
      options: { grantOnly?: boolean; azdExit?: number; sqlExit?: number; efExit?: number } = {},
    ) {
      const directory = mkdtempSync(join(tmpdir(), "grant-and-migrate-"));
      try {
        mkdirSync(join(directory, "src", "api"), { recursive: true });
        const capture = join(directory, "sql-args");
        const script = join(scriptDirectory, `grant-and-migrate.${isBash ? "sh" : "ps1"}`);
        const env = { ...process.env };
        for (const key of Object.keys(env)) {
          if (["SERVICE_WEB_NAME", "SERVICE_API_NAME"].includes(key.toUpperCase())) delete env[key];
        }
        Object.assign(env, {
          GRANT_TEST_SCRIPT: isBash
            ? script.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
            : script,
          GRANT_TEST_ENV: Object.entries({ SQL_SERVER: "test-server", SQL_DATABASE: "test-db", ...values })
            .map(([key, value]) => `${key}="${value}"`).join("\r\n"),
          GRANT_TEST_ONLY: options.grantOnly ? "1" : "0",
          GRANT_TEST_AZD_EXIT: String(options.azdExit ?? 0),
          GRANT_TEST_SQL_EXIT: String(options.sqlExit ?? 0),
          GRANT_TEST_EF_EXIT: String(options.efExit ?? 0),
        });

        const harness = isBash ? `
az() { return 1; }
azd() {
  printf '%s\\n' "$GRANT_TEST_ENV"
  return "$GRANT_TEST_AZD_EXIT"
}
sqlcmd() {
  printf '%s\\0' "$@" > sql-args
  return "$GRANT_TEST_SQL_EXIT"
}
dotnet() {
  if [ "$1" = tool ]; then printf 'dotnet-ef 10.0.0\\n'; return 0; fi
  printf 'dotnet %s %s %s\\n' "$1" "$2" "$3"
  return "$GRANT_TEST_EF_EXIT"
}
if [ "$GRANT_TEST_ONLY" = 1 ]; then set -- --grant-only; fi
source "$GRANT_TEST_SCRIPT" "$@"
` : `
function az { $global:LASTEXITCODE = 1 }
function azd {
  $env:GRANT_TEST_ENV -split '\\r?\\n'
  $global:LASTEXITCODE = [int]$env:GRANT_TEST_AZD_EXIT
}
function sqlcmd {
  ConvertTo-Json -InputObject @($args) | Set-Content -LiteralPath 'sql-args' -Encoding UTF8
  $global:LASTEXITCODE = [int]$env:GRANT_TEST_SQL_EXIT
}
function dotnet {
  if ($args[0] -eq 'tool') {
    'dotnet-ef 10.0.0'
    $global:LASTEXITCODE = 0
  } else {
    "dotnet $($args[0]) $($args[1]) $($args[2])"
    $global:LASTEXITCODE = [int]$env:GRANT_TEST_EF_EXIT
  }
}
$flags = if ($env:GRANT_TEST_ONLY -eq '1') { @{ GrantOnly = $true } } else { @{} }
& $env:GRANT_TEST_SCRIPT @flags
exit $LASTEXITCODE
`;
        const result = spawnSync(shell, isBash
          ? ["--noprofile", "--norc", "-c", harness]
          : ["-NoProfile", "-NonInteractive", "-Command", harness], {
          cwd: directory, env, encoding: "utf8", timeout: 15_000,
        });
        if (result.error) throw result.error;
        const captured = existsSync(capture) ? readFileSync(capture, "utf8") : undefined;
        const sqlArgs: string[] | undefined = captured === undefined ? undefined : isBash
          ? captured.split("\0").slice(0, -1)
          : JSON.parse(captured.replace(/^\uFEFF/, ""));
        return { ...result, sqlArgs };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }

    it("grants the same roles to the selected web identity and then migrates", () => {
      const result = run({ SERVICE_WEB_NAME: "Web-App", SERVICE_API_NAME: "api-app" });
      expect(result.status).toBe(0);
      expect(result.sqlArgs?.slice(0, -1)).toEqual([
        "-S", "test-server.database.windows.net", "-d", "test-db",
        "--authentication-method", "ActiveDirectoryDefault", "-x", "-b", "-Q",
      ]);
      const query = result.sqlArgs?.at(-1);
      expect(query).toContain("WHERE name = N'Web-App'");
      expect(query).toContain("CREATE USER [Web-App] FROM EXTERNAL PROVIDER;");
      for (const role of ["db_datareader", "db_datawriter", "db_ddladmin"]) {
        expect(query).toContain(`ALTER ROLE ${role} ADD MEMBER [Web-App];`);
      }
      expect(result.stdout).toContain("dotnet ef database update");
    });

    it("can grant access to the fallback API identity without migrating", () => {
      const result = run({ SERVICE_WEB_NAME: "", SERVICE_API_NAME: "a".repeat(60) }, { grantOnly: true });
      expect(result.status).toBe(0);
      expect(result.sqlArgs?.at(-1)).toContain(`CREATE USER [${"a".repeat(60)}]`);
      expect(result.stdout).not.toContain("Applying EF Core migrations");
    });

    it.each(["web'name", "web]name", "-web", "web-", "w", "a".repeat(61)])(
      "rejects invalid web identity %j without falling back or calling SQL",
      (name) => {
        const result = run({ SERVICE_WEB_NAME: name, SERVICE_API_NAME: "api-app" });
        expect(result.status).toBe(1);
        expect(result.stderr.replace(/\s+/g, " ")).toContain("App name must be");
        expect(result.sqlArgs).toBeUndefined();
        expect(result.stdout).not.toContain("Applying EF Core migrations");
      },
    );

    it("does not grant access when azd returns values and fails", () => {
      const result = run({ SERVICE_API_NAME: "api-app" }, { azdExit: 9 });
      expect(result.status).toBe(1);
      expect(result.stderr.replace(/\s+/g, " ")).toContain("Failed to read azd environment values");
      expect(result.sqlArgs).toBeUndefined();
    });

    it("stops before migrations when the SQL grant fails", () => {
      const result = run({ SERVICE_API_NAME: "api-app" }, { sqlExit: 9 });
      expect(result.status).toBe(1);
      expect(result.stderr.replace(/\s+/g, " ")).toContain("sqlcmd failed");
      expect(result.stdout).not.toContain("Applying EF Core migrations");
    });

    it("does not report migration success when dotnet fails", () => {
      const result = run({ SERVICE_API_NAME: "api-app" }, { efExit: 9 });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("dotnet ef database update");
      expect(result.stdout).not.toContain("Migrations applied successfully");
    });
  });
}
