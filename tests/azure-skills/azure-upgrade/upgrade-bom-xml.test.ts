import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

const script = fileURLToPath(new URL(
  "../../../plugins/azure-skills/skills/azure-upgrade/references/languages/java/scripts/upgrade_bom.py",
  import.meta.url,
));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

// Loads upgrade_bom.py, blocks all sockets, and serves the file at argv[3] as the BOM download.
const driver = String.raw`
import importlib.util, io, json, socket, sys
def no_network(*a, **k): raise RuntimeError("network access attempted")
socket.socket.connect = no_network
socket.create_connection = no_network
spec = importlib.util.spec_from_file_location("upgrade_bom", sys.argv[1])
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
mode, path = sys.argv[2], sys.argv[3]
if mode == "pom":
    try: print(json.dumps({"ok": mod._has_maven_bom_entry(path)}))
    except mod.UnsafeXmlError as e: print(json.dumps({"unsafe": str(e)}))
else:
    data = open(path, "rb").read()
    class Resp(io.BytesIO):
        def __enter__(self): return self
        def __exit__(self, *a): self.close()
    mod.urllib.request.urlopen = lambda *a, **k: Resp(data)
    try: print(json.dumps({"ok": mod._get_latest_bom_version()}))
    except SystemExit as e: print(json.dumps({"exit": str(e.code)}))
`;

function findPython(): string | undefined {
  for (const cmd of ["python3", "python"]) {
    const r = spawnSync(cmd, ["-c", "import sys; print(sys.version_info >= (3, 10))"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "True") return cmd;
  }
  return undefined;
}

const python = findPython();
const work = mkdtempSync(join(tmpdir(), "upgrade-bom-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function run(mode: "pom" | "bom", path: string): Record<string, unknown> {
  const r = spawnSync(python as string, ["-B", "-c", driver, script, mode, path], { encoding: "utf8" });
  expect(r.stderr).not.toMatch(/Traceback|network access attempted/);
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout.trim().split(/\r?\n/).pop() as string);
}

describe.skipIf(!python)("upgrade_bom.py XML hardening", () => {
  test("normal POMs parse as before", () => {
    expect(run("pom", fixture("pom-with-bom.xml"))).toEqual({ ok: true });
    expect(run("pom", fixture("bom-pom.xml"))).toEqual({ ok: false });
    expect(run("bom", fixture("bom-pom.xml"))).toEqual({ ok: "9.8.7" });
  });

  test("malformed local pom.xml still returns false", () => {
    const path = join(work, "malformed.xml");
    writeFileSync(path, "<project><unclosed></project>");
    expect(run("pom", path)).toEqual({ ok: false });
  });

  test("DOCTYPE-bearing documents are rejected", () => {
    expect(run("pom", fixture("pom-doctype.xml")).unsafe).toMatch(/DOCTYPE or entity declaration/);
    expect(run("bom", fixture("pom-doctype.xml")).exit).toMatch(/^Refusing to parse BOM pom\.xml .*DOCTYPE/);

    const utf16 = join(work, "doctype-utf16.xml");
    const text = readFileSync(fixture("pom-doctype.xml"), "utf8").replace('encoding="UTF-8"', 'encoding="UTF-16"');
    writeFileSync(utf16, Buffer.from("\ufeff" + text, "utf16le"));
    expect(run("pom", utf16).unsafe).toMatch(/DOCTYPE/);
  });

  test("oversized documents are rejected", () => {
    const path = join(work, "oversized.xml");
    writeFileSync(path, readFileSync(fixture("bom-pom.xml"), "utf8") + " ".repeat(5 * 1024 * 1024));
    expect(run("pom", path).unsafe).toMatch(/exceeds the 5242880 byte limit/);
    expect(run("bom", path).exit).toMatch(/^Refusing to parse BOM pom\.xml .*byte limit/);
  });
});
