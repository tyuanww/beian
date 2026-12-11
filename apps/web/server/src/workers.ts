import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { DATA_DIR, PACKAGING, PYTHON, PYTHON_APP } from "./config.js";
import { pythonBin } from "./settings.js";

const MEMORY_SIGNALS = new Set(["SIGKILL", "SIGSEGV", "SIGBUS"]);

/** 只有内存类信号记超内存。SIGTERM 这类手动停止不改写成 oom。 */
export function verbatimMemoryFailure(signal: string | undefined): string | null {
  if (!signal || !MEMORY_SIGNALS.has(signal)) return null;
  return "这一单认字超出内存，没有结果";
}

export type RunPythonResult = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  signal?: string;
  pid?: number;
};

export type RunPythonOpts = {
  args: string[];
  cwd?: string;
  timeoutMs?: number;
  preserveOnTimeout?: boolean;
  onStderrLine?: (line: string) => void;
  onSpawn?: (pid: number) => void;
};

export type WorkerProcessIdentity = {
  kind: "compare" | "rework" | "mockup";
  id: string;
} | { kind: "print_faces"; id: string; executionId: string }
  | { kind: "unfolded_print"; id: string; executionId: string; mode: "publish_existing" | "native_export" }
  | { kind: "native_text"; id: string; executionId: string }
  | { kind: "white_preview"; id: string; executionId: string }
  | { kind: "render_generation"; id: string; mutationId: string; executionId: string;
  container?: "windows-job-object/1" };

export type WorkerProcessState = "owned" | "missing" | "other" | "unknown";

export const WORKER_OUTPUT_LIMIT_BYTES = 1024 * 1024;
const WORKER_LINE_REST_LIMIT_CHARS = 64 * 1024;

class ByteTail {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;

  append(value: unknown): void {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    if (chunk.length >= WORKER_OUTPUT_LIMIT_BYTES) {
      this.chunks.length = 0;
      this.chunks.push(Buffer.from(chunk.subarray(chunk.length - WORKER_OUTPUT_LIMIT_BYTES)));
      this.bytes = WORKER_OUTPUT_LIMIT_BYTES;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > WORKER_OUTPUT_LIMIT_BYTES) {
      const first = this.chunks[0];
      const trim = this.bytes - WORKER_OUTPUT_LIMIT_BYTES;
      if (trim >= first.length) {
        this.chunks.shift();
        this.bytes -= first.length;
        continue;
      }
      this.chunks[0] = Buffer.from(first.subarray(trim));
      this.bytes -= trim;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks, this.bytes).toString("utf8");
  }
}

export function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processPresence(pid: number): "alive" | "missing" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "missing";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code || "") : "";
    return code === "ESRCH" ? "missing" : "unknown";
  }
}

function commandTokens(commandLine: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(commandLine))) tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  return tokens.filter(Boolean);
}

/** Persisted PIDs are only hints. A command must prove both the worker kind and exact task id. */
export function workerCommandMatches(commandLine: string, expected: WorkerProcessIdentity): boolean {
  const tokens = commandTokens(commandLine);
  if (expected.kind === "render_generation") {
    const prefix = `${expected.id}:${expected.mutationId}:`;
    if (!expected.executionId.startsWith(prefix) || !/^[a-f0-9]{32}$/.test(expected.executionId.slice(prefix.length))) return false;
    if (expected.container === "windows-job-object/1") {
      const script = tokens.findIndex(token => /(^|[\\/])windows_render_supervisor\.py$/i.test(token));
      return script >= 0 && tokens[script + 1] === "--execution-id"
        && tokens[script + 2] === expected.executionId && tokens.length === script + 3;
    }
    const script = tokens.findIndex(token => /(^|[\\/])render_generation\.py$/i.test(token));
    return script >= 0 && tokens[script + 1] === "-" && tokens[script + 2] === "--execution-id"
      && tokens[script + 3] === expected.executionId && tokens.length === script + 4;
  }
  if (expected.kind === "print_faces") {
    const script = tokens.findIndex(token => /(^|[\\/])repair_print_faces\.py$/i.test(token));
    const execution = tokens.indexOf("--execution-id", script + 1);
    const job = tokens.indexOf("--job-dir", script + 1);
    return script >= 0 && execution > script && tokens[execution + 1] === expected.executionId
      && job > script && String(tokens[job + 1] || "").replace(/\\/g, "/").split("/").pop() === expected.id;
  }
  if (expected.kind === "unfolded_print") {
    if (expected.mode === "publish_existing") {
      const script = tokens.findIndex(token => /(^|[\\/])export_unfolded_print\.py$/i.test(token));
      const execution = tokens.indexOf("--execution-id", script + 1);
      const job = tokens.indexOf("--job-dir", script + 1);
      return script >= 0 && execution > script && tokens[execution + 1] === expected.executionId
        && job > script && String(tokens[job + 1] || "").replace(/\\/g, "/").split("/").pop() === expected.id;
    }
    const script = tokens.findIndex(token => /(^|[\\/])illustrator_worker\.py$/i.test(token));
    const config = String(tokens[script + 1] || "").replace(/\\/g, "/");
    return script >= 0 && config.includes(`/${expected.id}/`) && config.includes(expected.executionId);
  }
  if (expected.kind === "native_text") {
    const script = tokens.findIndex(token => /(^|[\\/])illustrator_worker\.py$/i.test(token));
    const config = String(tokens[script + 1] || "").replace(/\\/g, "/");
    return script >= 0 && config.includes(`/${expected.id}/`) && config.includes(expected.executionId);
  }
  if (expected.kind === "white_preview") {
    const script = tokens.findIndex(token => /(^|[\\/])pipeline\.py$/i.test(token));
    const request = tokens.slice(script + 1, -1).join(" ").replaceAll("\\", "/");
    return script >= 0 && tokens.at(-1) === "--white-preview"
      && request.endsWith(`/${expected.id}/.white-preview-${expected.executionId}/request.json`);
  }
  if (expected.kind === "mockup") {
    const pipeline = tokens.findIndex((token) => /(^|[\\/])pipeline\.py$/i.test(token));
    if (pipeline < 0 || tokens.at(-1) === "--white-preview") return false;
    const manifest = String(tokens[pipeline + 1] || "").replace(/\\/g, "/");
    return manifest.split("/").some((part) => part === expected.id);
  }
  const module = tokens.findIndex((token, index) => token === "app.cli" && tokens[index - 1] === "-m");
  if (module < 0 || tokens[module + 1] !== expected.kind) return false;
  const tidFlag = tokens.indexOf("--tid", module + 2);
  return tidFlag >= 0 && tokens[tidFlag + 1] === expected.id;
}

function processCommandLine(pid: number): string {
  if (process.platform === "win32") {
    const script = [
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop`,
      "if ($null -eq $p) { exit 3 }",
      "[Console]::Out.Write($p.CommandLine)",
    ].join("; ");
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
      windowsHide: true,
    });
  }
  return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
}

/** Query failures are unknown, never ownership. Callers may only kill the explicit owned state. */
export function inspectWorkerProcess(pid: number, expected: WorkerProcessIdentity): WorkerProcessState {
  const before = processPresence(pid);
  if (before === "missing") return "missing";
  try {
    const commandLine = processCommandLine(pid).trim();
    if (!commandLine) return processPresence(pid) === "missing" ? "missing" : "unknown";
    return workerCommandMatches(commandLine, expected) ? "owned" : "other";
  } catch {
    return processPresence(pid) === "missing" ? "missing" : "unknown";
  }
}

export function killTree(pid: number, force = false): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    const args = force ? ["/T", "/F", "/PID", String(pid)] : ["/T", "/PID", String(pid)];
    try {
      execFileSync("taskkill", args, { stdio: "ignore" });
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
  } catch {
    try {
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

/**
 * 登记强制结束。调用方必须先拿到取消函数，再 killTree。
 * 子进程若在第一次信号里退出，取消函数清掉这次定时器，避免打到后来被系统重用的 pid。
 * 请求已经返回不能取消它，只有进程退出才取消。
 */
export function scheduleForcedStop(pid: number | undefined, hasExited: () => boolean, forceDelayMs = 5_000): () => void {
  if (!pid || pid <= 0) return () => {};
  const force = setTimeout(() => {
    if (hasExited()) return;
    killTree(pid, true);
  }, forceDelayMs);
  if (typeof force.unref === "function") force.unref();
  return () => clearTimeout(force);
}

const VERBATIM_PROBE_FALLBACK = "认字出了问题，请联系管理员";
const VERBATIM_PROBE = `
from pathlib import Path
import os, sys
from app.verbatim_check import VerbatimFail, prepare
try:
    prepare(Path(os.environ.get("VERBATIM_MODEL_DIR") or ""))
except VerbatimFail as exc:
    sys.stderr.write(exc.error)
    raise SystemExit(2)
`;

/** 子进程退出码 → 审稿员可见句。细节只进日志。成功返回 null。 */
export function verbatimProbeSentence(code: number, stderr: string): string | null {
  if (code === 0) return null;
  const line = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || "";
  if (line) console.warn("verbatim probe detail", { code, detail: line.slice(0, 240) });
  return VERBATIM_PROBE_FALLBACK;
}

type VerbatimProbe = (modelDir: string) => Promise<string | null>;
let verbatimProbeOverride: VerbatimProbe | null = null;

/** 测试替换预检。生产路径不设这个钩子，仍跑 prepare()。 */
export function setVerbatimProbeForTest(probe: VerbatimProbe | null): void {
  if (process.env.VITEST !== "1") throw new Error("认字预检测试钩子只能在 VITEST 使用");
  verbatimProbeOverride = probe;
}

const VERBATIM_PROBE_CACHE_MS = 15_000;
type VerbatimProbeCache = { modelDir: string; at: number; result: string | null };
let verbatimProbeCache: VerbatimProbeCache | null = null;
let verbatimProbeInflight: { modelDir: string; promise: Promise<string | null> } | null = null;

function runVerbatimProbe(modelDir: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelForce: (() => void) | undefined;
    const finish = (sentence: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(sentence);
    };
    const markExited = () => {
      exited = true;
      cancelForce?.();
      cancelForce = undefined;
    };
    const child = spawn(pythonExecutable(), ["-c", VERBATIM_PROBE], {
      cwd: PYTHON_APP,
      env: {
        ...process.env,
        PYTHONPATH: PYTHON_APP,
        VERBATIM_MODEL_DIR: modelDir,
        PYTHONUTF8: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      },
      // 与 runPython 一样另开进程组，超时才能结束整棵进程，而不是只打到这一个 pid。
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    timer = setTimeout(() => {
      const pid = child.pid;
      if (pid) {
        cancelForce = scheduleForcedStop(pid, () => exited || child.exitCode !== null || child.signalCode != null);
        killTree(pid, false);
      } else {
        child.kill();
      }
      finish(VERBATIM_PROBE_FALLBACK);
    }, 60_000);
    child.stderr?.on("data", (buf: Buffer) => {
      if (stderr.length < 400) stderr += buf.toString("utf8");
    });
    child.on("error", () => {
      markExited();
      finish(VERBATIM_PROBE_FALLBACK);
    });
    child.on("close", (code) => {
      markExited();
      finish(verbatimProbeSentence(code ?? 1, stderr));
    });
  });
}

/** claim 之后跑 prepare()。短时缓存；并发合并成一次。缺依赖返回统一审稿员可见句。 */
export function probeVerbatimReady(modelDir: string): Promise<string | null> {
  if (verbatimProbeOverride) return verbatimProbeOverride(modelDir);
  const now = Date.now();
  if (
    verbatimProbeCache
    && verbatimProbeCache.modelDir === modelDir
    && now - verbatimProbeCache.at < VERBATIM_PROBE_CACHE_MS
  ) {
    return Promise.resolve(verbatimProbeCache.result);
  }
  if (verbatimProbeInflight && verbatimProbeInflight.modelDir === modelDir) {
    return verbatimProbeInflight.promise;
  }
  const promise = runVerbatimProbe(modelDir).then((result) => {
    verbatimProbeCache = { modelDir, at: Date.now(), result };
    return result;
  }).finally(() => {
    if (verbatimProbeInflight?.promise === promise) verbatimProbeInflight = null;
  });
  verbatimProbeInflight = { modelDir, promise };
  return promise;
}

function pythonExecutable(): string {
  const configured = pythonBin();
  if (existsSync(configured)) return configured;
  if (existsSync(PYTHON)) return PYTHON;
  return "python3";
}

function feedLines(chunk: string, rest: string, onLine?: (line: string) => void): string {
  const text = rest + chunk;
  const parts = text.split(/\r?\n/);
  const keep = parts.pop() ?? "";
  if (onLine) {
    for (const line of parts) {
      const trimmed = line.trim();
      if (trimmed) onLine(trimmed);
    }
  }
  return keep.length > WORKER_LINE_REST_LIMIT_CHARS ? keep.slice(-WORKER_LINE_REST_LIMIT_CHARS) : keep;
}

export function runPython(opts: RunPythonOpts): Promise<RunPythonResult> {
  const cwd = opts.cwd ?? PYTHON_APP;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExecutable(), opts.args, {
      cwd,
      env: { ...process.env, PYTHONPATH: PYTHON_APP, WB_DATA_DIR: DATA_DIR, PYTHONUTF8: "1" },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    let spawnError: unknown;
    const stdout = new ByteTail();
    const stderr = new ByteTail();
    let stderrRest = "";
    let timedOut = false;
    let exitSignal = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (spawnError) reject(spawnError);
      else resolve({ code, stdout: stdout.text(), stderr: stderr.text(), timedOut, signal: exitSignal || undefined, pid });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (opts.preserveOnTimeout) { finish(8); return; }
      if (pid) killTree(pid, false);
      setTimeout(() => {
        if (settled) return;
        if (pid) killTree(pid, true);
      }, 5_000);
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout.append(d);
    });
    child.stderr?.on("data", (d) => {
      const chunk = String(d);
      stderr.append(d);
      stderrRest = feedLines(chunk, stderrRest, opts.onStderrLine);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      exitSignal = signal || "";
      if (stderrRest.trim() && opts.onStderrLine) opts.onStderrLine(stderrRest.trim());
      finish(code ?? 1);
    });
    try { if (pid) opts.onSpawn?.(pid); }
    catch (error) {
      spawnError = error;
      if (opts.preserveOnTimeout) finish(8);
      else if (pid) killTree(pid, true);
    }
  });
}

export function compareArgs(opts: {
  nativeDir?: string;
  nativeAttempted?: boolean;
  tid: string;
  excel: string;
  pdf: string;
  productName: string;
  title: string;
  surface: string;
  actor: string;
}, verbatim?: { modelDir: string }): string[] {
  const args = [
    "-m",
    "app.cli",
    "compare",
    "--tid",
    opts.tid,
    "--excel",
    opts.excel,
    "--pdf",
    opts.pdf,
    "--product-name",
    opts.productName,
    "--title",
    opts.title,
    "--surface",
    opts.surface,
    "--actor",
    opts.actor,
    "--data-dir",
    DATA_DIR,
    ...(opts.nativeDir ? ["--native-dir", opts.nativeDir] : []),
    ...(opts.nativeAttempted ? ["--native-attempted"] : []),
  ];
  if (verbatim) args.push("--verbatim-check", "--max-pages", "1", "--model-dir", verbatim.modelDir);
  return args;
}

export async function compareTask(opts: {
  nativeDir?: string;
  nativeAttempted?: boolean;
  verbatimCheck?: boolean;
  modelDir?: string;
  tid: string;
  excel: string;
  pdf: string;
  productName: string;
  title: string;
  surface: string;
  actor: string;
  onStderrLine?: (line: string) => void;
  onSpawn?: (pid: number) => void;
}): Promise<RunPythonResult> {
  return runPython({
    args: compareArgs(opts, opts.verbatimCheck ? { modelDir: opts.modelDir || "" } : undefined),
    timeoutMs: 180_000,
    onStderrLine: opts.onStderrLine,
    onSpawn: opts.onSpawn,
  });
}

export function reworkArgs(opts: {
  nativeDir?: string;
  nativeAttempted?: boolean;
  tid: string;
  pdf: string;
  actor: string;
}, verbatim?: { modelDir: string }): string[] {
  const args = [
    "-m",
    "app.cli",
    "rework",
    "--tid",
    opts.tid,
    "--pdf",
    opts.pdf,
    "--actor",
    opts.actor,
    "--data-dir",
    DATA_DIR,
    ...(opts.nativeDir ? ["--native-dir", opts.nativeDir] : []),
    ...(opts.nativeAttempted ? ["--native-attempted"] : []),
  ];
  if (verbatim) args.push("--verbatim-check", "--max-pages", "1", "--model-dir", verbatim.modelDir);
  return args;
}

export async function reworkTask(opts: {
  nativeDir?: string;
  nativeAttempted?: boolean;
  verbatimCheck?: boolean;
  modelDir?: string;
  tid: string;
  pdf: string;
  actor: string;
  onStderrLine?: (line: string) => void;
  onSpawn?: (pid: number) => void;
}): Promise<RunPythonResult> {
  return runPython({
    args: reworkArgs(opts, opts.verbatimCheck ? { modelDir: opts.modelDir || "" } : undefined),
    timeoutMs: 180_000,
    onStderrLine: opts.onStderrLine,
    onSpawn: opts.onSpawn,
  });
}

export async function runPackaging(
  manifestPath: string,
  hooks?: { onStderrLine?: (line: string) => void; onSpawn?: (pid: number) => void },
): Promise<RunPythonResult> {
  return runPython({
    args: ["pipeline.py", manifestPath, "--workers", "1"],
    cwd: PACKAGING,
    timeoutMs: 1_260_000,
    onStderrLine: hooks?.onStderrLine,
    onSpawn: hooks?.onSpawn,
  });
}

export function runPackagingWhitePreview(
  requestPath: string, onSpawn: (pid: number) => void,
): Promise<RunPythonResult> {
  return runPython({
    args: ["pipeline.py", requestPath, "--white-preview"],
    cwd: PACKAGING,
    timeoutMs: 1_260_000,
    onSpawn,
  });
}

export async function runPackagingBlenderOnly(
  manifestPath: string,
  hooks?: { onStderrLine?: (line: string) => void; onSpawn?: (pid: number) => void },
): Promise<RunPythonResult> {
  return runPython({
    args: ["pipeline.py", manifestPath, "--workers", "1", "--blender-only", "--no-ppt"],
    cwd: PACKAGING,
    timeoutMs: 1_260_000,
    onStderrLine: hooks?.onStderrLine,
    onSpawn: hooks?.onSpawn,
  });
}

export async function preflightPackaging(
  manifestPath: string,
  hooks?: {
    reuseLegacyWhitePreview?: boolean;
    onStderrLine?: (line: string) => void;
    onSpawn?: (pid: number) => void;
  },
): Promise<RunPythonResult> {
  return runPython({
    args: ["pipeline.py", manifestPath, "--workers", "1", "--preflight-only",
      ...(hooks?.reuseLegacyWhitePreview ? ["--reuse-legacy-white-preview"] : [])],
    cwd: PACKAGING,
    timeoutMs: 1_260_000,
    onStderrLine: hooks?.onStderrLine,
    onSpawn: hooks?.onSpawn,
  });
}

export type ConfirmPackagingStructureOptions = {
  source: string;
  resolution: string;
  decisions: string;
  output: string;
};

let confirmPackagingStructureTestHook:
  | ((opts: ConfirmPackagingStructureOptions) => Promise<RunPythonResult>)
  | undefined;

export function setConfirmPackagingStructureTestHook(
  hook: (opts: ConfirmPackagingStructureOptions) => Promise<RunPythonResult>,
): void {
  if (process.env.VITEST !== "1") throw new Error("结构确认测试钩子只能在 VITEST 使用");
  confirmPackagingStructureTestHook = hook;
}

export function resetConfirmPackagingStructureTestHook(): void {
  if (process.env.VITEST !== "1") throw new Error("结构确认测试钩子只能在 VITEST 使用");
  confirmPackagingStructureTestHook = undefined;
}

export async function confirmPackagingStructure(opts: ConfirmPackagingStructureOptions): Promise<RunPythonResult> {
  if (confirmPackagingStructureTestHook) return confirmPackagingStructureTestHook(opts);
  return runPython({
    args: [
      "-m",
      "structure_v2.confirmation",
      "--source",
      opts.source,
      "--resolution",
      opts.resolution,
      "--decisions",
      opts.decisions,
      "--output",
      opts.output,
    ],
    cwd: PACKAGING,
    timeoutMs: 30_000,
  });
}

export type PrintFaceRepairOpts = {
  executionId: string;
  onSpawn?: (pid: number) => void;
  jobDir: string;
  artwork: string;
  resolved: string;
  assets: string;
};

export type UnfoldedPublishOpts = {
  executionId: string;
  jobDir: string;
  source: string;
  output: string;
  artwork?: string;
  expectSha256: string;
  artworkSha256?: string;
  onSpawn?: (pid: number) => void;
};

export async function runUnfoldedPublish(opts: UnfoldedPublishOpts): Promise<RunPythonResult> {
  const args = [
    "export_unfolded_print.py",
    "--source", opts.source,
    "--output", opts.output,
    "--expect-sha256", opts.expectSha256,
    "--execution-id", opts.executionId,
    "--job-dir", opts.jobDir,
  ];
  if (opts.artwork) args.push("--artwork", opts.artwork, "--artwork-sha256", opts.artworkSha256 || "");
  return runPython({
    args,
    cwd: PACKAGING,
    timeoutMs: 60_000,
    onSpawn: opts.onSpawn,
  });
}

export function runUnfoldedSourceRecovery(opts: {
  source: string; resolution: string; output: string; jobDir: string; executionId: string;
}): Promise<RunPythonResult> {
  return runPython({
    args: ["export_unfolded_print.py", "--source", opts.source, "--from-resolution", opts.resolution,
      "--output", opts.output, "--job-dir", opts.jobDir, "--execution-id", opts.executionId],
    cwd: PACKAGING,
    timeoutMs: 15_000,
  });
}

export type UnfoldedNativeOpts = {
  executionId: string;
  configPath: string;
  onSpawn?: (pid: number) => void;
};

/** Same Illustrator worker and single slot. Tests substitute this; production does not invent a host. */
export async function runUnfoldedNative(opts: UnfoldedNativeOpts): Promise<RunPythonResult> {
  return runPython({
    args: ["illustrator/illustrator_worker.py", opts.configPath, "--timeout", "1260"],
    cwd: PACKAGING,
    timeoutMs: 1_260_000,
    // Illustrator is a shared host. A deadline only establishes the close
    // fence; it must not kill the bridge or the host process tree.
    preserveOnTimeout: true,
    onSpawn: opts.onSpawn,
  });
}

export async function runPrintFaceRepair(opts: PrintFaceRepairOpts): Promise<RunPythonResult> {
  return runPython({
    args: [
      "repair_print_faces.py",
      "--execution-id", opts.executionId,
      "--job-dir",
      opts.jobDir,
      "--artwork",
      opts.artwork,
      "--resolved",
      opts.resolved,
      "--assets",
      opts.assets,
    ],
    cwd: PACKAGING,
    timeoutMs: 60_000,
    onSpawn: opts.onSpawn,
  });
}

/** Native review uses the existing host; deadline expiry fences rather than kills it. */
export async function runNativeText(opts: UnfoldedNativeOpts): Promise<RunPythonResult> {
  return runPython({ args: ["illustrator/illustrator_worker.py", opts.configPath, "--timeout", "1260"],
    cwd: PACKAGING, timeoutMs: 1_260_000, preserveOnTimeout: true, onSpawn: opts.onSpawn });
}
