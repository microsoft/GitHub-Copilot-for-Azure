import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Finding = { code: string; severity: string; detail: string };
type Report = { target: string; status: string; image: { format: string; byteLength: number; width?: number; height?: number }; findings: Finding[] };

const script = process.env.IMAGE_INSPECTOR_PATH ?? fileURLToPath(new URL(
  "../../../output/azure-skills/skills/azure-ai/scripts/inspect-image-input.mjs", import.meta.url,
));
const { sniff, evaluateImage } = (await import(pathToFileURL(script).href)) as {
  sniff: (header: Buffer) => { format: string; width?: number; height?: number };
  evaluateImage: (opts: { byteLength: number; header: Buffer; target: string }) => Report;
};
const isWindows = process.platform === "win32";
const codes = (r: Report) => r.findings.map((f) => f.code);

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
function gif(width: number, height: number): Buffer {
  const b = Buffer.alloc(13);
  b.write("GIF89a", 0, "latin1");
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}
function bmp(width: number, height: number): Buffer {
  const b = Buffer.alloc(54);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(-height, 22);
  return b;
}
function bmpCore(width: number, height: number): Buffer {
  const b = Buffer.alloc(26);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(12, 14);
  b.writeUInt16LE(width, 18);
  b.writeUInt16LE(height, 20);
  return b;
}
function ico(entries: Array<[number, number]>): Buffer {
  const b = Buffer.alloc(6 + entries.length * 16);
  b.writeUInt16LE(0, 0);
  b.writeUInt16LE(1, 2);
  b.writeUInt16LE(entries.length, 4);
  entries.forEach(([w, h], idx) => {
    const off = 6 + idx * 16;
    b[off] = w === 256 ? 0 : w;
    b[off + 1] = h === 256 ? 0 : h;
  });
  return b;
}
function jpeg(width: number, height: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);
}
function webpVp8x(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.write("WEBP", 8, "latin1");
  b.write("VP8X", 12, "latin1");
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

describe("sniff", () => {
  it("reads format and dimensions from headers", () => {
    expect(sniff(png(640, 480))).toEqual({ format: "png", width: 640, height: 480 });
    expect(sniff(gif(300, 200))).toEqual({ format: "gif", width: 300, height: 200 });
    expect(sniff(bmp(120, 90))).toEqual({ format: "bmp", width: 120, height: 90 });
    expect(sniff(bmpCore(64, 48))).toEqual({ format: "bmp", width: 64, height: 48 });
    expect(sniff(ico([[16, 16], [256, 256]]))).toEqual({ format: "ico", width: 256, height: 256 });
    expect(sniff(jpeg(1024, 768))).toEqual({ format: "jpeg", width: 1024, height: 768 });
    const paddedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x58, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);
    expect(sniff(paddedJpeg)).toEqual({ format: "jpeg", width: 600, height: 400 });
    expect(sniff(webpVp8x(2000, 1000))).toEqual({ format: "webp", width: 2000, height: 1000 });
    expect(sniff(Buffer.from("%PDF-1.7")).format).toBe("pdf");
    expect(sniff(Buffer.from("hello world")).format).toBe("unrecognized");
  });
});

describe("evaluateImage", () => {
  it("applies Image Analysis 4.0 dimension and size limits (exclusive bounds)", () => {
    expect(codes(evaluateImage({ byteLength: 79, header: png(10, 10), target: "image-analysis-4.0" }))).toContain("DIMENSIONS_TOO_SMALL");
    expect(codes(evaluateImage({ byteLength: 500, header: png(50, 60), target: "image-analysis-4.0" }))).toContain("DIMENSIONS_TOO_SMALL");
    expect(evaluateImage({ byteLength: 500, header: png(51, 51), target: "image-analysis-4.0" }).status).toBe("passed_local_checks");
    expect(codes(evaluateImage({ byteLength: 500, header: png(16000, 100), target: "image-analysis-4.0" }))).toContain("DIMENSIONS_TOO_LARGE");
    expect(codes(evaluateImage({ byteLength: 20 * 1024 * 1024, header: png(800, 600), target: "image-analysis-4.0" }))).toContain("FILE_TOO_LARGE");
    expect(evaluateImage({ byteLength: 500, header: webpVp8x(800, 600), target: "image-analysis-4.0" }).status).toBe("passed_local_checks");
    expect((evaluateImage({ byteLength: 79, header: png(10, 10), target: "image-analysis-4.0" }) as Report & { checked: Record<string, unknown> }).checked).toEqual({
      formats: ["jpeg", "png", "gif", "bmp", "webp", "ico", "tiff", "mpo"], sidePixels: "more than 50 and less than 16000 per side", fileSize: "less than 20 MB",
    });
  });

  it("applies Image Analysis 3.2 formats and its 4 MB limit", () => {
    expect(codes(evaluateImage({ byteLength: 500, header: webpVp8x(800, 600), target: "image-analysis-3.2" }))).toContain("FORMAT_NOT_SUPPORTED");
    expect(codes(evaluateImage({ byteLength: 4 * 1024 * 1024, header: jpeg(800, 600), target: "image-analysis-3.2" }))).toContain("FILE_TOO_LARGE");
  });

  it("applies Face detection size bounds and explains the minimum face size", () => {
    expect(codes(evaluateImage({ byteLength: 79, header: png(200, 200), target: "face-detect" }))).toContain("FILE_TOO_SMALL");
    expect(codes(evaluateImage({ byteLength: 6 * 1024 * 1024 + 1, header: jpeg(800, 600), target: "face-detect" }))).toContain("FILE_TOO_LARGE");
    const big = evaluateImage({ byteLength: 4096, header: jpeg(3840, 2160), target: "face-detect" });
    expect(big.findings.find((f) => f.code === "FACE_MIN_SIZE")?.detail).toContain("72 x 72");
    expect(codes(evaluateImage({ byteLength: 4096, header: Buffer.from("hello"), target: "face-detect" }))).toContain("FORMAT_NOT_SUPPORTED");
  });

  it("rejects zero dimensions and reserves DIMENSIONS_UNKNOWN for unreadable headers", () => {
    const zeroPng = png(0, 0);
    for (const target of ["image-analysis-4.0", "face-detect"] as const) {
      const zero = evaluateImage({ byteLength: 4096, header: zeroPng, target });
      expect(zero.status).toBe("failed_preflight");
      expect(codes(zero)).toContain("INVALID_DIMENSIONS");
      expect(codes(zero)).not.toContain("DIMENSIONS_UNKNOWN");
    }
    const truncatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const r = evaluateImage({ byteLength: 4096, header: truncatedPng, target: "image-analysis-4.0" });
    expect(r.status).toBe("passed_with_warnings");
    expect(codes(r)).toContain("DIMENSIONS_UNKNOWN");
    expect(codes(r)).not.toContain("INVALID_DIMENSIONS");
    expect(codes(r)).not.toContain("DIMENSIONS_TOO_SMALL");
    const face = evaluateImage({ byteLength: 4096, header: truncatedPng, target: "face-detect" });
    expect(face.status).toBe("passed_local_checks");
    expect(codes(face)).toContain("DIMENSIONS_UNKNOWN");
  });

  it("CLI checks arguments and missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "image-input-"));
    try {
      expect(spawnSync(process.execPath, [script, "--file", "x.png", "--target", "read-9"], { encoding: "utf8" }).status).toBe(2);
      const missing = spawnSync(process.execPath, [script, "--file", join(dir, "nope.png"), "--target", "face-detect"], { encoding: "utf8" });
      expect(missing.status).toBe(1);
      expect(JSON.parse(missing.stderr).error).toBe("FILE_NOT_FOUND");
      const file = join(dir, "tiny.png");
      await writeFile(file, png(10, 10));
      const r = spawnSync(process.execPath, [script, "--file", file, "--target", "image-analysis-4.0"], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).status).toBe("failed_preflight");
      expect(JSON.parse(r.stdout).verify).toContain("rerun this check");
      const psStyle = spawnSync(process.execPath, [script, "-File", file, "-Target", "image-analysis-4.0"], { encoding: "utf8" });
      expect(psStyle.status).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function resolveExecutable(command: string): string | undefined {
  try {
    return execFileSync(isWindows ? "where.exe" : "which", [command], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/)[0] || undefined;
  } catch {
    return undefined;
  }
}

const launchers = [
  { name: "Bash", executable: isWindows ? undefined : resolveExecutable("bash"), file: "inspect-image-input.sh", args: (file: string, ...rest: string[]) => [file, ...rest] },
  { name: "PowerShell", executable: resolveExecutable(isWindows ? "powershell" : "pwsh"), file: "inspect-image-input.ps1", args: (file: string, ...rest: string[]) => ["-NoProfile", "-File", file, ...rest] },
];

for (const launcher of launchers) {
  it.skipIf(!launcher.executable)(`${launcher.name} launcher enforces Node.js 22+ preflight`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "image-launcher-"));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== "path"));
      const noNodePath = isWindows ? [dir, join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(delimiter) : dir;
      const missing = spawnSync(launcher.executable as string, launcher.args(join(dirname(script), launcher.file), "--help"), { encoding: "utf8", env: { ...env, PATH: noNodePath } });
      expect(missing.status).toBe(3);
      expect(JSON.parse(missing.stderr).error).toBe("NODE_REQUIRED");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
