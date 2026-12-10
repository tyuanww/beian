import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decidePdf,
  interpretQpdfExit,
  pdfRoundPlan,
  pdfUnderTarget,
  qpdfCheckArgs,
  qpdfLosslessArgs,
  type CompressionFileStatus,
  type PdfInspection,
  type PdfCompressionLevel,
} from "./compressionModel.js";
import {
  COMPRESSION_POLICY,
  effectiveCompressionPolicy,
  compressionFileBlocker,
  type CompressionPolicySnapshot,
  type CompressionMediaType,
} from "./compressionPolicy.js";
import { isFile, pdfboxJar, qpdfVersionMatches, resolveExecutable, type CompressionCapability } from "./compressionProbe.js";
import { hashFile, type CompressionFileRecord } from "./compressionStore.js";
import { PDF_COMPRESSION_IMAGE_OPTIONS } from "./compressionLevels.js";
import type { CompressionExecuteResult } from "./compressionExecute.js";

const TOOL_DIR = join(dirname(fileURLToPath(import.meta.url)), "../tools/compression");
const CONTAIN = join(TOOL_DIR, "contain.py");
const WORKER = join(TOOL_DIR, "image-worker.mjs");
const JAVA_SOURCE = join(TOOL_DIR, "PdfCompress.java");
const FORBIDDEN_ARGS = ["--no-warn", "--warning-exit-0", "--optimize-images"];
const STDOUT_LIMIT = 1024 * 1024;

type CompressionJobResult = CompressionExecuteResult;

export type CompressionProcessObserver = {
  begin(): { token: string; closePath: string };
  spawned(pid: number): void;
  notSpawned(): void;
  closed(): boolean;
};

type JobRequest = {
  file: CompressionFileRecord;
  sourcePath: string;
  outputPath: string;
  signal: AbortSignal;
  capability: CompressionCapability;
  processObserver?: CompressionProcessObserver;
};

type ResolvedJob = JobRequest & {
  policy: CompressionPolicySnapshot;
  python: string;
};

type ToolStop = { stop: CompressionJobResult };
type ToolOk = { status: number; stdout: string; stderr: string };

export function imageWorkerCommand(input: string, output: string, media: CompressionMediaType, policy: CompressionPolicySnapshot = COMPRESSION_POLICY): string[] {
  return [process.execPath, WORKER, "--input", input, "--output", output, "--media", media, "--max-pixels", String(policy.max_image_pixels), "--max-decode-bytes", String(policy.max_image_decode_bytes)];
}

export function javaHelperCommand(java: string, jar: string, mode: string, args: string[], policy: CompressionPolicySnapshot = COMPRESSION_POLICY): string[] {
  const heap = Math.max(1, Math.floor(policy.java_xmx_bytes / (1024 * 1024)));
  const limits = [policy.max_pdf_pages, policy.max_pdf_objects, policy.max_form_depth, policy.max_image_pixels, policy.max_image_decode_bytes, policy.max_decode_stream_bytes].join(",");
  return [java, `-Xmx${heap}m`, "-cp", jar, "--source", "17", JAVA_SOURCE, mode, ...args, limits];
}

function stirlingCommand(tools: NonNullable<CompressionCapability["stirling"]>, level: PdfCompressionLevel, request: ResolvedJob, candidate: string): string[] {
  const heap = Math.floor(request.policy.java_xmx_bytes / (1024 * 1024));
  const image = PDF_COMPRESSION_IMAGE_OPTIONS[level];
  return [tools.java, `-Xmx${heap}m`, `-Djava.io.tmpdir=${dirname(candidate)}`, "-jar", tools.jar,
    request.sourcePath, "--optimize", "--keep-private-data",
    ...(image ? ["--image-dpi", String(image[0]), "--image-quality", image[1]] : []),
    "-o", candidate, "--timeout", String(Math.ceil(request.policy.pdf_max_ms / 1000))];
}

export function containArgs(command: string[], workDir?: string, policy: CompressionPolicySnapshot = COMPRESSION_POLICY): string[] {
  return [
    CONTAIN,
    "--as",
    String(policy.rss_bytes),
    "--group-memory",
    String(policy.group_rss_bytes),
    "--fsize",
    String(policy.candidate_bytes),
    "--disk",
    String(policy.attempt_disk_bytes),
    ...(workDir ? ["--work-dir", workDir] : []),
    "--cpu",
    String(Math.ceil(policy.pdf_max_ms / 1000)),
    "--",
    ...command,
  ];
}

export function assertCompressionArgv(args: readonly string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_ARGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) {
      throw new Error("压缩命令包含被禁止的参数");
    }
  }
}

function resolvePinnedQpdf(): string | null {
  const path = resolveExecutable("qpdf");
  if (!path) return null;
  const run = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
  const version = `${run.stdout || ""}\n${run.stderr || ""}`.trim().split(/\r?\n/).find((line) => line.trim()) || "";
  return run.status === 0 && qpdfVersionMatches(version) ? path : null;
}

function none(status: CompressionFileStatus, reason: string): CompressionJobResult {
  return { status, reason, publish: "none" };
}

function runContained(command: string[], request: Pick<ResolvedJob, "signal" | "processObserver" | "policy" | "python">, workDir?: string): Promise<ToolStop | ToolOk> {
  const { signal, processObserver, python } = request;
  if (signal.aborted) return Promise.resolve({ stop: none("failed", "timed_out") });
  assertCompressionArgv(command);
  const args = containArgs(command, workDir, request.policy);
  const execution = processObserver?.begin();
  if (execution) args.splice(args.indexOf("--"), 0, "--compression-token", execution.token, "--closed-file", execution.closePath);
  assertCompressionArgv(args.filter((arg) => arg !== "--"));
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const notSpawned = () => {
      try { processObserver?.notSpawned(); }
      catch { console.warn("compression spawn record failed; executor remains fenced"); }
    };
    const finish = (value: ToolStop | ToolOk): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = spawn(python, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // Windows child.kill would bypass the supervisor's tree-close receipt.
        ...(execution ? {} : { signal }),
      });
    } catch {
      notSpawned();
      finish({ stop: none("failed", signal.aborted ? "timed_out" : "platform_budget_unavailable") });
      return;
    }
    const requestStop = () => {
      if (execution) {
        try { writeFileSync(`${execution.closePath}.cancel`, execution.token); }
        catch { console.warn("compression cancel record failed; waiting for supervisor deadline"); }
      } else child.kill();
    };
    signal.addEventListener("abort", requestStop, { once: true });
    if (signal.aborted) requestStop();
    let identityFailed = false;
    try { if (child.pid) processObserver?.spawned(child.pid); }
    catch { identityFailed = true; requestStop(); }
    const take = (chunk: Buffer, into: "out" | "err"): void => {
      if (stdout.length + stderr.length > STDOUT_LIMIT) return;
      const text = chunk.toString("utf8");
      if (into === "out") stdout += text;
      else stderr += text;
      if (stdout.length + stderr.length > STDOUT_LIMIT) requestStop();
    };
    child.stdout?.on("data", (chunk: Buffer) => take(chunk, "out"));
    child.stderr?.on("data", (chunk: Buffer) => take(chunk, "err"));
    child.once("error", () => {
      // Abort waits for close: the supervisor must release its owned tree first.
      if (child.pid) return;
      notSpawned();
      finish({ stop: none("failed", signal.aborted ? "timed_out" : "dependency_missing") });
    });
    child.once("close", (status) => {
      signal.removeEventListener("abort", requestStop);
      if (processObserver && !processObserver.closed()) {
        // Do not let callers clean up candidate files while a writer is unconfirmed.
        if (!settled) { settled = true; reject(new Error("压缩进程树尚未确认关闭")); }
        return;
      }
      if (identityFailed) { finish({ stop: none("failed", "interrupted") }); return; }
      if (signal.aborted) { finish({ stop: none("failed", "timed_out") }); return; }
      if (stdout.length + stderr.length > STDOUT_LIMIT) { finish({ stop: none("failed", "resource_limit") }); return; }
      if (stderr.includes("containment=resource_limit")) {
        finish({ stop: none("failed", "resource_limit") });
        return;
      }
      if (/unable to locate a java runtime/i.test(stderr)) {
        finish({ stop: none("failed", "dependency_missing") });
        return;
      }
      if (stderr.includes("containment=unavailable") || (status === 3 && !stderr.includes("containment=ok"))) {
        finish({ stop: none("failed", "platform_budget_unavailable") });
        return;
      }
      finish({ status: status ?? 1, stdout, stderr });
    });
  });
}

function isStop(value: ToolStop | ToolOk): value is ToolStop {
  return "stop" in value;
}

async function executeImage(request: ResolvedJob): Promise<CompressionJobResult> {
  mkdirSync(dirname(request.outputPath), { recursive: true });
  const run = await runContained(
    imageWorkerCommand(request.sourcePath, request.outputPath, request.file.media_type, request.policy),
    request,
    dirname(request.outputPath),
  );
  if (isStop(run)) return run.stop;
  if (run.status === 4) return none("unsupported", "multi_frame");
  if (run.status === 3) return none("failed", "resource_limit");
  if (run.status !== 0) return none("unsupported", "corrupt");
  let size = 0;
  try {
    size = statSync(request.outputPath).size;
  } catch {
    return none("failed", "content_invalid");
  }
  if (size <= 0) return none("failed", "content_invalid");
  if (size >= request.file.input_bytes) return { status: "passthrough", reason: null, publish: "copy_source" };
  return { status: "succeeded", reason: null, publish: "output" };
}

async function qpdfCode(qpdf: string, args: string[], request: ResolvedJob): Promise<ToolStop | ToolOk> {
  return runContained([qpdf, ...args], request);
}

async function pageCount(qpdf: string, path: string, request: ResolvedJob): Promise<number | CompressionJobResult> {
  const run = await qpdfCode(qpdf, ["--show-npages", path], request);
  if (isStop(run)) return run.stop;
  const checked = interpretQpdfExit("check", run.status);
  if (!checked.ok) return none(checked.reason === "qpdf_error" ? "unsupported" : "failed", checked.reason === "qpdf_error" ? "corrupt" : checked.reason);
  const pages = Number(run.stdout.trim());
  if (!Number.isInteger(pages) || pages < 1) return none("unsupported", "corrupt");
  return pages;
}

function javaStop(status: number): CompressionJobResult | null {
  if (status === 0) return null;
  if (status === 3) return none("failed", "resource_limit");
  if (status === 4) return none("failed", "filter_unsupported");
  if (status === 2) return none("failed", "content_invalid");
  return none("failed", "interrupted");
}

function stirlingStop(result: ToolOk): CompressionJobResult | null {
  if (result.status === 0) return null;
  const ranOutOfMemory = /needs more memory to optimize than is available|OutOfMemoryError/i.test(result.stderr);
  return none("failed", ranOutOfMemory ? "resource_limit" : "content_invalid");
}

function finishPdfCandidate(candidate: string, request: ResolvedJob): CompressionJobResult {
  renameSync(candidate, request.outputPath);
  return { status: "succeeded", reason: null, publish: "output" };
}

async function executeFilingPdf(
  request: ResolvedJob,
  tools: { java: string; jar: string; qpdf: string },
): Promise<CompressionJobResult> {
  mkdirSync(dirname(request.outputPath), { recursive: true });
  const candidate = request.outputPath + ".filing";
  rmSync(candidate, { force: true });
  const created = await runContained(
    javaHelperCommand(tools.java, tools.jar, "filing", [request.sourcePath, candidate], request.policy),
    request,
    dirname(candidate),
  );
  const stop = isStop(created) ? created.stop : javaStop(created.status);
  if (stop) {
    rmSync(candidate, { force: true });
    return stop;
  }
  const check = await qpdfCode(tools.qpdf, qpdfCheckArgs(candidate), request);
  if (isStop(check) || check.status !== 0 || !isFile(candidate)) {
    rmSync(candidate, { force: true });
    return isStop(check) ? check.stop : none("failed", "content_invalid");
  }
  const size = statSync(candidate).size;
  if (!pdfUnderTarget(size) || size <= 0) {
    rmSync(candidate, { force: true });
    return size > 0 ? { ...none("unmet_target", "unmet_target"), smallest_candidate_bytes: size }
      : none("failed", "content_invalid");
  }
  return finishPdfCandidate(candidate, request);
}

async function executePdf(request: ResolvedJob): Promise<CompressionJobResult> {
  const policy = request.policy;
  const manualLevel = request.file.pdf_level;
  if (manualLevel !== undefined && !request.capability.stirling) return none("failed", "dependency_missing");
  if (request.file.pdf_action || manualLevel !== undefined) {
    try {
      if (hashFile(request.sourcePath) !== request.file.sha256) return none("failed", "content_invalid");
    } catch {
      return none("failed", "content_invalid");
    }
  }
  const qpdf = resolvePinnedQpdf();
  const java = resolveExecutable("java");
  const jar = pdfboxJar();
  if (!qpdf || !java || !jar || !isFile(JAVA_SOURCE)) return none("failed", "dependency_missing");
  const password = await qpdfCode(qpdf, ["--requires-password", request.sourcePath], request);
  if (isStop(password)) return password.stop;
  const passwordResult = interpretQpdfExit("requires_password", password.status);
  if (!passwordResult.ok) {
    return none("failed", passwordResult.reason === "qpdf_warning_unapproved" ? "qpdf_warning_unapproved" : "corrupt");
  }
  if (passwordResult.passwordRequired) return none("unsupported", "password_required");
  const encrypted = await qpdfCode(qpdf, ["--is-encrypted", request.sourcePath], request);
  if (isStop(encrypted)) return encrypted.stop;
  const encryptedResult = interpretQpdfExit("is_encrypted", encrypted.status);
  if (!encryptedResult.ok) {
    return none("failed", encryptedResult.reason === "qpdf_warning_unapproved" ? "qpdf_warning_unapproved" : "corrupt");
  }
  const check = await qpdfCode(qpdf, qpdfCheckArgs(request.sourcePath), request);
  if (isStop(check)) return check.stop;
  const checked = interpretQpdfExit("check", check.status);
  if (!checked.ok) {
    return none(checked.reason === "qpdf_error" ? "unsupported" : "failed", checked.reason === "qpdf_error" ? "corrupt" : checked.reason);
  }
  const pages = await pageCount(qpdf, request.sourcePath, request);
  if (typeof pages !== "number") return pages;
  if (pages > policy.max_pdf_pages) return none("failed", "resource_limit");
  const inputBytes = statSync(request.sourcePath).size;
  const belowTarget = pdfUnderTarget(inputBytes);
  if (belowTarget && (manualLevel === undefined || encryptedResult.encrypted)) {
    return { status: "passthrough", reason: null, publish: "copy_source" };
  }
  if (encryptedResult.encrypted) return none("unsupported", "password_required");

  const javaBin = java;
  const inspect = await runContained(javaHelperCommand(javaBin, jar, "inspect", [request.sourcePath], policy), request);
  if (isStop(inspect)) return inspect.stop;
  const inspectStop = javaStop(inspect.status);
  if (inspectStop) return inspectStop;
  let info: Partial<PdfInspection> & {
    pages?: number; objects?: number; formDepth?: number; incremental?: boolean; hasIllustratorEditData?: boolean;
  };
  try {
    info = JSON.parse(inspect.stdout) as typeof info;
  } catch {
    return none("failed", "content_invalid");
  }
  if (info.readable !== true || info.pages !== pages ||
      ![info.objects, info.formDepth, info.filledSignatures, info.emptySignatureFields, info.stampAnnotations]
        .every((count) => Number.isSafeInteger(count) && Number(count) >= 0) ||
      ![info.docMdp, info.signatureUnknown, info.incremental, info.hasIllustratorEditData].every((flag) => typeof flag === "boolean")) {
    return none("failed", "content_invalid");
  }
  if ((info.objects || 0) > policy.max_pdf_objects || (info.formDepth || 0) > policy.max_form_depth) {
    return none("failed", "resource_limit");
  }
  const decision = decidePdf({
    readable: info.readable,
    bytes: inputBytes,
    passwordRequired: false,
    filledSignatures: info.filledSignatures || 0,
    emptySignatureFields: info.emptySignatureFields || 0,
    docMdp: info.docMdp === true,
    signatureUnknown: info.signatureUnknown === true || info.incremental === true,
    stampAnnotations: info.stampAnnotations || 0,
    checkWarning: false,
    checkError: false,
  }, manualLevel !== undefined);
  if (decision.status === "passthrough") return { status: "passthrough", reason: null, publish: "copy_source" };
  if (!decision.rewrite) return none(decision.status, decision.reason || "content_invalid");
  const hasIllustratorEditData = info.hasIllustratorEditData === true;
  if (request.file.pdf_action === "check_filing") {
    return { ...none("unmet_target", "unmet_target"), has_illustrator_edit_data: hasIllustratorEditData };
  }
  if (request.file.pdf_action === "filing") {
    if (!hasIllustratorEditData) return { ...none("unmet_target", "unmet_target"), has_illustrator_edit_data: false };
    return executeFilingPdf(request, { java, qpdf, jar });
  }

  const sourceBoxes = await runContained(javaHelperCommand(javaBin, jar, "boxes", [request.sourcePath], policy), request);
  if (isStop(sourceBoxes)) return sourceBoxes.stop;
  const sourceStop = javaStop(sourceBoxes.status);
  if (sourceStop) return sourceStop;
  const started = Date.now();
  let smallestCandidate: number | undefined;
  let roundIndex = 0;
  mkdirSync(dirname(request.outputPath), { recursive: true });
  const rounds = manualLevel === undefined
    ? pdfRoundPlan(policy)
    : [{ kind: "stirling" as const, level: manualLevel }];
  for (const round of rounds) {
    if (request.signal.aborted) return none("failed", "timed_out");
    if (Date.now() - started >= policy.pdf_max_ms) return none("failed", "attempt_budget");
    const candidate = `${request.outputPath}.r${roundIndex}${round.kind === "stirling" ? ".pdf" : ""}`;
    if (round.kind === "stirling") rmSync(candidate, { force: true });
    roundIndex += 1;
    let command: string[];
    if (round.kind === "stirling") {
      const stirling = request.capability.stirling;
      if (!stirling) return none("failed", "dependency_missing");
      command = stirlingCommand(stirling, round.level, request, candidate);
    } else if (round.kind === "lossless") {
      command = [qpdf, ...qpdfLosslessArgs(request.sourcePath, candidate)];
    } else {
      command = javaHelperCommand(javaBin, jar, "recompress", [request.sourcePath, candidate, String(round.quality)], policy);
    }
    const ran = await runContained(command, request, dirname(request.outputPath));
    if (isStop(ran)) {
      rmSync(candidate, { force: true });
      return ran.stop;
    }
    if (round.kind === "lossless") {
      const lossless = interpretQpdfExit("transform", ran.status);
      if (!lossless.ok) {
        rmSync(candidate, { force: true });
        continue;
      }
    } else {
      const helperStop = round.kind === "stirling" ? stirlingStop(ran) : javaStop(ran.status);
      if (helperStop) {
        rmSync(candidate, { force: true });
        return helperStop;
      }
    }
    let size = 0;
    try {
      size = statSync(candidate).size;
    } catch {
      continue;
    }
    if (size <= 0 || size > policy.candidate_bytes) {
      rmSync(candidate, { force: true });
      continue;
    }
    const oversize = !pdfUnderTarget(size);
    if (oversize && smallestCandidate !== undefined && size >= smallestCandidate) {
      rmSync(candidate, { force: true });
      continue;
    }
    const again = await qpdfCode(qpdf, qpdfCheckArgs(candidate), request);
    if (isStop(again)) {
      rmSync(candidate, { force: true });
      return again.stop;
    }
    const clean = again.status === 0;
    if (oversize && !clean) {
      rmSync(candidate, { force: true });
      continue;
    }
    const candidatePages = await pageCount(qpdf, candidate, request);
    if (typeof candidatePages !== "number") {
      rmSync(candidate, { force: true });
      if (candidatePages.reason === "platform_budget_unavailable" || candidatePages.reason === "timed_out") return candidatePages;
      continue;
    }
    const boxes = await runContained(javaHelperCommand(javaBin, jar, "boxes", [candidate], policy), request);
    if (isStop(boxes)) {
      rmSync(candidate, { force: true });
      return boxes.stop;
    }
    const sameBoxes = boxes.status === 0 && boxes.stdout.trim() === sourceBoxes.stdout.trim();
    if (!clean || candidatePages !== pages || !sameBoxes) {
      rmSync(candidate, { force: true });
      if (!oversize && round.kind === "quality" && (candidatePages !== pages || !sameBoxes)) return none("failed", "content_invalid");
      continue;
    }
    if (!oversize) {
      if (round.kind === "stirling" && size >= inputBytes) {
        rmSync(candidate, { force: true });
        return { status: "passthrough", reason: null, publish: "copy_source" };
      }
      return finishPdfCandidate(candidate, request);
    }
    smallestCandidate = size;
    rmSync(candidate, { force: true });
  }
  return smallestCandidate === undefined ? none("failed", "content_invalid") : {
    ...none("unmet_target", "unmet_target"),
    has_illustrator_edit_data: hasIllustratorEditData,
    smallest_candidate_bytes: smallestCandidate,
  };
}

export async function runCompressionJob(request: JobRequest): Promise<CompressionJobResult> {
  if (request.capability.budget !== "enforced") return none("failed", "platform_budget_unavailable");
  const policy = effectiveCompressionPolicy(request.file);
  if (!policy) return none("failed", "policy_unavailable");
  const blocker = compressionFileBlocker(request.file.media_type, request.capability, policy);
  if (blocker) return none("failed", blocker);
  if (request.signal.aborted) return none("failed", "timed_out");
  const resolved = { ...request, policy, python: request.capability.python };
  if (request.file.media_type === "application/pdf") return executePdf(resolved);
  return executeImage(resolved);
}
