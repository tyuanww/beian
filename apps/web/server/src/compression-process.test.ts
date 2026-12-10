import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { it, mock } from "node:test";
import { makeTestTempDir } from "./testTemp.js";
process.env.VITEST = "1";
process.env.WB_DATA_DIR = makeTestTempDir("beian-compression-process-");
const { executeCompressionFile } = await import("./compressionExecute.js");
const { COMPRESSION_GROUP_RSS_BYTES, COMPRESSION_RSS_BYTES, compressionPolicySnapshot } = await import("./compressionPolicy.js");
const { assessCapability, assessCapabilityNow } = await import("./compressionProbe.js");
const { compressionProcessClosePath, compressionProcessClosed } = await import("./compressionStore.js");

const batchId = "abcdefabcdef";
const token = "a".repeat(32);
const file = {
  id: "asset1",
  name: "synthetic.jpg",
  media_type: "image/jpeg",
  status: "running",
  input_bytes: 100,
  output_bytes: null,
  reason: null,
  sha256: "a".repeat(64),
  manual_retries: 0,
  last_retry_at: null,
  policy_fingerprint: "synthetic",
  tool_generation: "synthetic",
  policy_snapshot: compressionPolicySnapshot(),
} as const;

it("publishes only after the direct Python supervisor closes with its own PID", async () => {
  const spawnSyncOriginal = childProcess.spawnSync;
  const spawnOriginal = childProcess.spawn;
  const dir = makeTestTempDir("beian-compression-forwarder-");
  const launcher = join(dir, "python-launcher");
  const outputPath = join(dir, "image-output.jpg");
  const closePath = compressionProcessClosePath(batchId);
  mkdirSync(dirname(closePath), { recursive: true });
  writeFileSync(launcher, "");
  const commands = new Set([process.env.WB_PYTHON || "python3", "python3", "python"]);
  const python = Array.from(commands, (command) =>
    spawnSyncOriginal(command, ["-c", "import sys; print(sys._base_executable)"], { encoding: "utf8" }),
  ).find((run) => run.status === 0)?.stdout.trim();
  assert.ok(python, "a local CPython interpreter is required");

  const forward = [
    "const { spawnSync } = require('node:child_process');",
    "const child = spawnSync(process.argv[1], process.argv.slice(2), { stdio: 'inherit', windowsHide: true });",
    "process.exit(child.status ?? 1);",
  ].join("\n");
  const receiptWriter = [
    "import sys",
    "from pathlib import Path",
    "from runpy import run_path",
    "contain = run_path(sys.argv[1])",
    "def value(flag): return sys.argv[sys.argv.index(flag) + 1]",
    "Path(value('--output')).write_bytes(b'compressed')",
    "contain['write_close'](value('--closed-file'), value('--compression-token'))",
  ].join("\n");
  const previous = process.env.WB_PYTHON;
  let probes = 0;
  let spawnedPid = 0;
  let forwardBudgetProbe = false;
  let now = Date.now();
  mock.method(Date, "now", () => now);
  process.env.WB_PYTHON = launcher;
  mock.method(childProcess, "spawnSync", (command: string, args: string[], options: childProcess.SpawnSyncOptionsWithStringEncoding) => {
    const identity = args.includes("--identify");
    if (!identity && !args.includes("--probe")) return spawnSyncOriginal(command, args, options);
    if (command !== launcher && command !== python) return { status: 1, stdout: "" };
    if (!identity && command === launcher) {
      return { status: null, stdout: "", error: new Error("launcher container probe timed out") };
    }
    probes += 1;
    const observed = command === launcher || (!identity && forwardBudgetProbe)
      ? spawnSyncOriginal(process.execPath, ["-e", forward, python, ...args], options)
      : spawnSyncOriginal(command, args, options);
    assert.equal(observed.status, 0, observed.stderr);
    if (identity) return observed;
    // Keep the real process identity and supply a successful budget on hosts without a delegated container.
    return { ...observed, stdout: JSON.stringify({
      ...JSON.parse(observed.stdout),
      enforced: true,
      mechanism: "windows-job-commit+tree-rss-monitor",
      tree_bytes: COMPRESSION_RSS_BYTES,
      group_bytes: COMPRESSION_GROUP_RSS_BYTES,
    }) };
  });
  mock.method(childProcess, "spawn", (command: string, args: string[], options: childProcess.SpawnOptions) => {
    const receiptArgs = ["-c", receiptWriter, ...args];
    return command === launcher
      ? spawnOriginal(process.execPath, ["-e", forward, python, ...receiptArgs], options)
      : spawnOriginal(command, receiptArgs, options);
  });
  syncBuiltinESMExports();
  try {
    const capability = assessCapabilityNow();
    const probesBeforeExecution = probes;
    const result = await executeCompressionFile({
      batchId, token, sourcePath: "synthetic.jpg", file, outputPath, capability: { ...capability },
      signal: new AbortController().signal,
      processObserver: {
        begin() { return { token, closePath }; },
        spawned(pid) { spawnedPid = pid; },
        notSpawned() { assert.fail("process did not spawn"); },
        closed() { return compressionProcessClosed(batchId, token, spawnedPid); },
      },
    });
    assert.equal(result.publish, "output");
    assert.equal(readFileSync(outputPath, "utf8"), "compressed");
    assert.equal(compressionProcessClosed(batchId, token, spawnedPid + 1), false);
    assert.equal(probes, probesBeforeExecution, "a copied capability uses the already verified interpreter");

    forwardBudgetProbe = true;
    now += 5_001;
    assert.equal(assessCapability().budget, "unavailable");
    forwardBudgetProbe = false;
    now += 5_001;
    assert.equal(assessCapability().budget, "enforced");
  } finally {
    if (previous === undefined) delete process.env.WB_PYTHON;
    else process.env.WB_PYTHON = previous;
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

it("continues past a PID match without containment and pins the healthy executable from PATH", async () => {
  const dir = makeTestTempDir("beian-compression-candidates-");
  const weak = join(dir, "uncontained-python");
  const healthy = join(dir, "contained-python");
  for (const path of [weak, healthy]) writeFileSync(path, "");
  const originalSpawnSync = childProcess.spawnSync;
  const previous = process.env.WB_PYTHON;
  process.env.WB_PYTHON = weak;
  mock.method(childProcess, "spawnSync", (command: string, args: string[], options: childProcess.SpawnSyncOptionsWithStringEncoding) => {
    if (command === "which" || command === "where") {
      return args[0] === "python3" ? { status: 0, stdout: relative(process.cwd(), healthy) } : { status: 1, stdout: "" };
    }
    const identity = args.includes("--identify");
    if (!identity && !args.includes("--probe")) return originalSpawnSync(command, args, options);
    if (command !== weak && command !== healthy) return { status: 1, stdout: "" };
    const pid = 12345;
    return { status: 0, pid, stdout: JSON.stringify(identity ? { pid, base_executable: command } : {
      pid,
      enforced: command === healthy,
      mechanism: "windows-job-commit+tree-rss-monitor",
      tree_bytes: COMPRESSION_RSS_BYTES,
      group_bytes: COMPRESSION_GROUP_RSS_BYTES,
    }) };
  });
  syncBuiltinESMExports();
  try {
    const capability = assessCapabilityNow();
    assert.equal(capability.budget, "enforced");
    assert.equal(capability.python, healthy);
  } finally {
    if (previous === undefined) delete process.env.WB_PYTHON;
    else process.env.WB_PYTHON = previous;
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const receipt of ["valid", "unconfirmed", "stale token"]) it(`tool cancellation requires observed tree close; receipt=${receipt}`, async () => {
  const events: string[] = [];
  const abort = new AbortController();
  const path = compressionProcessClosePath(batchId);
  mkdirSync(dirname(path), { recursive: true });
  let spawnedPid: number | null = null;
  mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal?: AbortSignal }) => {
    assert.equal(command, process.execPath);
    events.push("spawn"); assert.deepEqual(events, ["begin", "spawn"]);
    assert.equal(args[args.indexOf("--compression-token") + 1], token);
    assert.equal(args[args.indexOf("--closed-file") + 1], path);
    assert.equal(options.signal, undefined);
    const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(), stderr: new PassThrough(), kill() { assert.fail("must not kill supervisor on Windows cancellation"); } });
    queueMicrotask(() => {
      abort.abort();
      assert.equal(readFileSync(path + ".cancel", "utf8"), token);
      events.push("tree-closed");
      writeFileSync(path, JSON.stringify({
        schema: "compression-close/1", token: receipt === "stale token" ? "b".repeat(32) : token,
        pid: spawnedPid, closed: receipt !== "unconfirmed",
      }));
      child.emit("close", 2);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const pending = executeCompressionFile({ batchId, token, sourcePath: "synthetic.jpg", file, outputPath: join(dirname(path), "out.jpg"), signal: abort.signal,
      capability: { budget: "enforced", mechanism: "synthetic", python: process.execPath, toolsReady: true, missing: [], diskFreeBytes: 8e9, toolGeneration: "synthetic", policyFingerprint: "synthetic", versions: { sharp: "test", qpdf: null, java: null, pdfbox: null } },
      processObserver: {
        begin() { events.push("begin"); return { token, closePath: path }; },
        spawned(pid) { events.push("persist-pid"); assert.equal(pid, 12345); spawnedPid = pid; },
        notSpawned() { assert.fail("process spawned"); },
        closed() { events.push("verify-close"); return compressionProcessClosed(batchId, token, spawnedPid); },
      },
    });
    if (receipt === "valid") { const result = await pending; assert.equal(result.reason, "timed_out"); assert.equal(result.publish, "none"); }
    else await assert.rejects(pending, /压缩进程树尚未确认关闭/);
    assert.deepEqual(events, ["begin", "spawn", "persist-pid", "tree-closed", "verify-close"]);
  } finally { mock.restoreAll(); syncBuiltinESMExports(); }
});
