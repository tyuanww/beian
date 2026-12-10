import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pythonBin } from "./settings.js";
import { DATA_DIR } from "./config.js";
import {
  COMPRESSION_REQUIRED_FREE_BYTES,
  COMPRESSION_RSS_BYTES,
  COMPRESSION_GROUP_RSS_BYTES,
  compressionPolicyFingerprint,
} from "./compressionPolicy.js";

const require = createRequire(import.meta.url);
const CONTAIN = join(dirname(fileURLToPath(import.meta.url)), "../tools/compression/contain.py");

type EnforcedBudget = { budget: "enforced"; mechanism: string };
const UNAVAILABLE_BUDGET = { budget: "unavailable", mechanism: "platform-budget-unavailable" } as const;
type BudgetDecision = EnforcedBudget | typeof UNAVAILABLE_BUDGET;

type CompressionSupervisor =
  | (EnforcedBudget & { python: string })
  | (typeof UNAVAILABLE_BUDGET & { python: null });

export type CompressionCapability = CompressionSupervisor & {
  toolsReady: boolean;
  stirling?: { jar: string; java: string };
  missing: string[];
  diskFreeBytes: number;
  toolGeneration: string;
  policyFingerprint: string;
  versions: {
    sharp: string | null;
    qpdf: string | null;
    java: string | null;
    pdfbox: string | null;
  };
};

/** PDF 结构优化依赖固定的 qpdf 发行版本，避免 PATH 漂移改变产物语义。 */
export const QPDF_REQUIRED_VERSION = "12.4.2";

const STIRLING_JAR_SHA256 = "923209c68e053e64638699d4953ae9647466fd465faaf6050ef49d6a2fc8377e";
let checkedStirling: { key: string; valid: boolean } | undefined;

function stirlingTools(): CompressionCapability["stirling"] {
  const configured = process.env.BEIAN_STIRLING_OPTIMIZER_JAR;
  if (!configured || !isAbsolute(configured)) return undefined;
  const java = resolveExecutable(process.env.BEIAN_STIRLING_JAVA || "java");
  if (!java) return undefined;
  try {
    const stat = statSync(configured);
    if (!stat.isFile() || stat.size !== 40_360_434) return undefined;
    const key = JSON.stringify([configured, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);
    if (checkedStirling?.key !== key) {
      const hash = createHash("sha256").update(readFileSync(configured)).digest("hex");
      checkedStirling = { key, valid: hash === STIRLING_JAR_SHA256 };
    }
    if (!checkedStirling.valid) return undefined;
    const run = spawnSync(java, ["-version"], { encoding: "utf8", timeout: 3_000, windowsHide: true });
    const version = /version\s+"(\d+)/.exec(run.stderr || run.stdout || "");
    if (run.status !== 0 || !version || Number(version[1]) < 25) return undefined;
    return { java, jar: configured };
  } catch {
    return undefined;
  }
}

let override: CompressionCapability | null = null;
let cached: { at: number; value: CompressionCapability } | null = null;

export function setCompressionCapabilityForTest(next: CompressionCapability | null): void {
  if (process.env.VITEST !== "1") throw new Error("压缩能力测试钩子只能在 VITEST 使用");
  override = next;
  cached = null;
}

function diskFreeBytes(path = DATA_DIR): number {
  mkdirSync(path, { recursive: true });
  const stats = statfsSync(path);
  return Number(stats.bavail) * Number(stats.bsize);
}

function pythonCandidates(): string[] {
  const home = process.env.HOME || "";
  return [
    pythonBin(),
    process.env.BEIAN_PYTHON || "",
    "python3",
    "/usr/bin/python3",
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    home ? join(home, "homebrew/bin/python3") : "",
  ].filter((item) => item.length > 0);
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutable(name: string): string | null {
  if (!name) return null;
  if (name.includes("/") || name.includes("\\")) return isFile(name) ? resolve(name) : null;
  const finder = process.platform === "win32" ? "where" : "which";
  const run = spawnSync(finder, [name], { encoding: "utf8", timeout: 3_000, windowsHide: true });
  if (run.error || run.status !== 0) return null;
  const found = (run.stdout || "").split(/\r?\n/).map((item) => item.trim()).find((item) => item && isFile(item));
  return found ? resolve(found) : null;
}

function pythonReport(python: string, flag: "--identify" | "--probe") {
  try {
    const run = spawnSync(python, [CONTAIN, flag], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    if (run.error || run.status !== 0 || !run.stdout) return null;
    const parsed: unknown = JSON.parse(run.stdout);
    if (!parsed || typeof parsed !== "object" || !("pid" in parsed) ||
        typeof parsed.pid !== "number" || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null;
    return {
      matchesPid: parsed.pid === run.pid,
      report: parsed as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

function directPython(candidate: string, checked: Set<string>): string | null {
  const python = resolveExecutable(candidate);
  if (!python || checked.has(python)) return null;
  checked.add(python);
  const identity = pythonReport(python, "--identify");
  if (!identity) return null;
  if (identity.matchesPid) return python;
  // Windows venv redirectors launch CPython in a separate process.
  const base = identity.report.base_executable;
  if (typeof base !== "string" || !isAbsolute(base)) return null;
  const direct = resolve(base);
  if (checked.has(direct)) return null;
  checked.add(direct);
  return pythonReport(direct, "--identify")?.matchesPid ? direct : null;
}

function probeResourceLimits(): CompressionSupervisor {
  const unavailable = { ...UNAVAILABLE_BUDGET, python: null };
  if (!existsSync(CONTAIN)) return unavailable;
  const checked = new Set<string>();
  for (const candidate of new Set(pythonCandidates())) {
    const python = directPython(candidate, checked);
    if (!python) continue;
    const proof = pythonReport(python, "--probe");
    if (!proof?.matchesPid) continue;
    const decision = budgetFromProbe(proof.report);
    if (decision.budget === "enforced") return { ...decision, python };
  }
  return unavailable;
}

export function budgetFromProbe(report: Record<string, unknown> | null): BudgetDecision {
  if (report?.enforced === true && report.tree_bytes === COMPRESSION_RSS_BYTES && report.group_bytes === COMPRESSION_GROUP_RSS_BYTES
      && (report.mechanism === "windows-job-commit+tree-rss-monitor" || report.mechanism === "cgroup-v2-memory.max")) {
    return { budget: "enforced", mechanism: report.mechanism };
  }
  return UNAVAILABLE_BUDGET;
}

function commandVersion(command: string, args: string[]): string | null {
  const run = spawnSync(command, args, { encoding: "utf8", timeout: 5_000, windowsHide: true });
  const text = `${run.stdout || ""}\n${run.stderr || ""}`.trim();
  if (!text || /unable to locate a java runtime/i.test(text)) return null;
  if (run.error || (run.status !== 0 && command !== "java")) return null;
  if (command === "java" && run.status !== 0) return null;
  const line = text.split(/\r?\n/).find((item) => item.trim()) || "";
  return line.trim().slice(0, 160) || null;
}

export function qpdfVersionMatches(version: string | null): boolean {
  return version?.trim().match(/^qpdf\s+version\s+(\d+\.\d+\.\d+)(?:\s|$)/i)?.[1] === QPDF_REQUIRED_VERSION;
}

function sharpVersion(): string | null {
  try {
    const packageJson = require.resolve("sharp/package.json");
    const parsed = JSON.parse(readFileSync(packageJson, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

export function pdfboxJar(): string | null {
  const configured = process.env.BEIAN_PDFBOX_JAR || "";
  if (configured && existsSync(configured)) return configured;
  const bundled = join(dirname(CONTAIN), "pdfbox.jar");
  return existsSync(bundled) ? bundled : null;
}

export function toolGenerationOf(input: {
  mechanism: string;
  sharp: string | null;
  qpdf: string | null;
  java: string | null;
  pdfbox: string | null;
}): string {
  const present = (["sharp", "qpdf", "java", "pdfbox"] as const).filter((name) => {
    const version = input[name];
    return typeof version === "string" && version.length > 0;
  });
  return createHash("sha256")
    .update(JSON.stringify({
      mechanism: input.mechanism,
      tools: present.map((name) => ({
        name,
        // qpdf semantics are part of the PDF output contract; a PATH upgrade
        // must create a new generation instead of reusing an old attempt.
        version: name === "qpdf" ? input.qpdf : null,
      })),
    }))
    .digest("hex");
}

export function assessCapabilityNow(): CompressionCapability {
  if (override) return override;
  const decision = probeResourceLimits();
  const versions = {
    sharp: sharpVersion(),
    qpdf: commandVersion("qpdf", ["--version"]),
    java: commandVersion("java", ["-version"]),
    pdfbox: pdfboxJar(),
  };
  const missing = [
    versions.sharp ? "" : "sharp",
    qpdfVersionMatches(versions.qpdf) ? "" : "qpdf",
    versions.java ? "" : "java",
    versions.pdfbox ? "" : "pdfbox",
  ].filter((item) => item.length > 0);
  const disk = diskFreeBytes();
  const value: CompressionCapability = {
    ...decision,
    toolsReady: decision.budget === "enforced" && missing.length === 0 && disk >= COMPRESSION_REQUIRED_FREE_BYTES,
    missing,
    diskFreeBytes: disk,
    stirling: decision.budget === "enforced" ? stirlingTools() : undefined,
    toolGeneration: toolGenerationOf({ mechanism: decision.mechanism, ...versions }),
    policyFingerprint: compressionPolicyFingerprint(),
    versions,
  };
  cached = { at: Date.now(), value };
  return value;
}

export function assessCapability(): CompressionCapability {
  if (override) return override;
  if (cached && Date.now() - cached.at < 5_000) return cached.value;
  return assessCapabilityNow();
}
