import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { makeTestTempDir } from "./testTemp.js";

process.env.VITEST = "1";
process.env.WB_DATA_DIR = makeTestTempDir("beian-compression-http-");
process.env.WB_HOST = "127.0.0.1";
process.env.WB_PORT = "0";

const { app } = await import("./index.js");
const { issueSessionForTest } = await import("./auth.js");
const { RELEASE_CONTROL_TEST_TOKEN } = await import("./releaseAdmission.js");
const { compressionPolicyFingerprint } = await import("./compressionPolicy.js");
const { assessCapabilityNow, setCompressionCapabilityForTest } = await import("./compressionProbe.js");
const { setCompressionExecutorForTest } = await import("./compressionExecute.js");
const { compressionActiveLeases, compressionSettled, setCompressionAttemptTimeoutForTest, setCompressionClockForTest } = await import("./compressionRuntime.js");
const { compressionOutputPath, compressionSourcePath, readCompressionBatch } = await import("./compressionStore.js");
const { loadReceipt, stageBuffers } = await import("./uploads.js");
const { setCompressionStartFaultForTest } = await import("./compressionApi.js");

function ready(toolGeneration = "test-gen") {
  return {
    budget: "enforced" as const,
    mechanism: "test",
    python: process.execPath,
    toolsReady: true,
    missing: [],
    diskFreeBytes: 8 * 1024 * 1024 * 1024,
    toolGeneration,
    policyFingerprint: compressionPolicyFingerprint(),
    versions: { sharp: "0-test", qpdf: "qpdf-test", java: "java-test", pdfbox: "pdfbox-test" },
  };
}

function auth(openId = "ou_compress", name = "魏炜", role: "admin" | "reviewer" | "viewer" = "reviewer") {
  return { authorization: `Bearer ${issueSessionForTest(name, role, openId).token}` };
}

function jpeg(text = "jpg"): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(text)]);
}

function pdf(text = "pdf"): Buffer {
  return Buffer.from(`%PDF-1.4\n${text}\n%%EOF`);
}

function passthrough() {
  return Promise.resolve({ status: "passthrough" as const, reason: null, publish: "copy_source" as const });
}

beforeEach(() => {
  setCompressionCapabilityForTest(ready());
  setCompressionExecutorForTest(passthrough);
  setCompressionAttemptTimeoutForTest(null);
  setCompressionClockForTest(null);
  setCompressionStartFaultForTest(null);
});

async function stage(owner: string, parts: { field: string; name: string; buf: Buffer }[]) {
  return stageBuffers(owner, parts);
}

type PublicBatch = {
  id: string;
  status: string;
  revision: number;
  creator_id: string;
  files: Array<{
    id: string;
    status: string;
    output_bytes: number | null;
    key: string | null;
    target_bytes: number | null;
    reason: string | null;
    message: string | null;
    can_retry: boolean;
    pdf_level?: number;
    can_adjust_pdf?: true;
    filing_action?: "check" | "generate";
    output_variant?: "filing";
    smallest_candidate_bytes?: number;
  }>;
};

async function start(owner: string, receipt: string, headers = auth(owner)) {
  const response = await app.request("/api/compressions/start", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ receipt }),
  });
  const body = await response.json() as PublicBatch;
  await compressionSettled();
  return { response, body };
}

async function fetchBatch(id: string, owner: string): Promise<PublicBatch> {
  const response = await app.request(`/api/compressions/${id}`, { headers: auth(owner) });
  assert.equal(response.status, 200);
  return await response.json() as PublicBatch;
}

function postRetry(id: string, owner: string, body: { expected_revision: number; file_ids?: string[]; mode?: string; pdf_level?: number }) {
  return app.request(`/api/compressions/${id}/retry`, {
    method: "POST",
    headers: { ...auth(owner), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("compression http", () => {
  it("uploads a compression purpose and starts an idempotent batch", async () => {
    const owner = "ou_purpose";
    const created = await app.request("/api/uploads/sessions", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({
        client_upload_id: "compress-purpose-1",
        purpose: "compression",
        files: [{ field: "asset1", name: "盒.jpg", bytes: jpeg().length }],
      }),
    });
    assert.equal(created.status, 200);
    const upload = (await created.json() as { upload: { id: string; kind: string } }).upload;
    assert.equal(upload.kind, "compression");
    const put = await app.request(`/api/uploads/sessions/${upload.id}/files/asset1`, {
      method: "PUT",
      headers: {
        ...auth(owner),
        "content-type": "application/octet-stream",
        "x-upload-offset": "0",
        "x-upload-sha256": createHash("sha256").update(jpeg()).digest("hex"),
      },
      body: Uint8Array.from(jpeg()).buffer,
    });
    assert.equal(put.status, 200);
    const completed = await app.request(`/api/uploads/sessions/${upload.id}/complete`, {
      method: "POST",
      headers: auth(owner),
    });
    assert.equal(completed.status, 200);
    const first = await start(owner, upload.id);
    assert.equal(first.response.status, 202);
    assert.equal(first.body.status, "queued");
    const done = await fetchBatch(first.body.id, owner);
    assert.equal(done.status, "done");
    assert.equal(done.files[0].target_bytes, null);
    const again = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: upload.id }),
    });
    assert.equal(again.status, 200);
    assert.equal((await again.json() as { id: string }).id, first.body.id);
    const listed = await app.request("/api/compressions", { headers: auth("ou_other", "其他人", "reviewer") });
    assert.equal(listed.status, 200);
    const items = (await listed.json() as { items: Array<{ id: string; creator_id: string }> }).items;
    assert.equal(items.some((item) => item.id === first.body.id && item.creator_id === owner), true);
  });

  it("rejects viewers, compare receipts, and same-name non-owners", async () => {
    const owner = "ou_owner_retry";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.pdf", buf: pdf() }]);
    setCompressionExecutorForTest(async () => ({ status: "unmet_target", reason: "unmet_target", publish: "none" }));
    const viewer = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner, "魏炜", "viewer"), "content-type": "application/json" },
      body: JSON.stringify({ receipt: receipt.id }),
    });
    assert.equal(viewer.status, 403);
    const started = await start(owner, receipt.id);
    assert.equal(started.response.status, 202);
    const settled = await fetchBatch(started.body.id, owner);
    const file = settled.files[0];
    assert.equal(file.output_bytes, null);
    assert.equal(file.target_bytes, 10_000_000);
    assert.equal(file.can_retry, false);
    const stranger = await app.request(`/api/compressions/${started.body.id}/retry`, {
      method: "POST",
      headers: { ...auth("ou_same_name", "魏炜", "reviewer"), "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: settled.revision }),
    });
    assert.equal(stranger.status, 403);
    assert.equal((await stranger.json() as { code: string }).code, "compression_forbidden");
    const compare = await stage(owner, [
      { field: "excel", name: "a.xlsx", buf: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
      { field: "pdf", name: "a.pdf", buf: pdf() },
    ]);
    const wrong = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: compare.id }),
    });
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json() as { code: string }).code, "compression_receipt_invalid");
    assert.ok(loadReceipt(compare.id, owner));
  });

  it("retries only after capability changes and replays the same request", async () => {
    const owner = "ou_retry";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.pdf", buf: pdf("retry") }]);
    setCompressionExecutorForTest(async () => ({ status: "unmet_target", reason: "unmet_target", publish: "none" }));
    const started = await start(owner, receipt.id);
    const settled = await fetchBatch(started.body.id, owner);
    const denied = await app.request(`/api/compressions/${started.body.id}/retry`, {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: settled.revision }),
    });
    assert.equal(denied.status, 409);
    assert.equal((await denied.json() as { code: string; reason: string }).reason, "capability_unchanged");
    setCompressionCapabilityForTest(ready("test-gen-2"));
    const accepted = await app.request(`/api/compressions/${started.body.id}/retry`, {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: settled.revision }),
    });
    assert.equal(accepted.status, 202);
    await accepted.json();
    await compressionSettled();
    const replay = await app.request(`/api/compressions/${started.body.id}/retry`, {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: settled.revision }),
    });
    assert.equal(replay.status, 200);
    const stored = readCompressionBatch(started.body.id);
    assert.equal(stored?.retry_log.length, 1);
    assert.equal(stored?.attempt, 2);
    assert.equal(stored?.files[0].tool_generation, "test-gen-2");
    assert.equal(stored?.files[0].policy_snapshot?.pdf_target_bytes, 10_000_000);
    setCompressionClockForTest(() => Date.parse(stored?.files[0].last_retry_at || "") + 31_000);
    const admin = await app.request(`/api/compressions/${started.body.id}/retry`, {
      method: "POST",
      headers: { ...auth("ou_admin", "管理员", "admin"), "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: stored?.revision, file_ids: ["asset1"] }),
    });
    assert.equal(admin.status, 409);
    assert.equal((await admin.json() as { reason: string }).reason, "capability_unchanged");
    setCompressionCapabilityForTest(ready("test-gen-3"));
    const changed = await app.request(`/api/compressions/${started.body.id}/retry`, {
      method: "POST",
      headers: { ...auth("ou_admin", "管理员", "admin"), "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: stored?.revision, file_ids: ["asset1"] }),
    });
    assert.equal(changed.status, 202);
    await compressionSettled();
  });

  it("checks an old failed PDF and publishes one labeled filing copy through the queue", async () => {
    const owner = "ou_filing_old";
    const source = pdf("frozen original");
    const output = pdf("simulated filing output");
    const calls: Array<string | undefined> = [];
    setCompressionExecutorForTest(async (request) => {
      const mode = request.file.pdf_action;
      calls.push(mode);
      if (!mode) return { status: "unmet_target", reason: "unmet_target", publish: "none", smallest_candidate_bytes: 12_735_000 };
      if (mode === "check_filing") {
        return { status: "unmet_target", reason: "unmet_target", publish: "none", has_illustrator_edit_data: true };
      }
      mkdirSync(dirname(request.outputPath), { recursive: true });
      writeFileSync(request.outputPath, output);
      return { status: "succeeded", reason: null, publish: "output" };
    });
    const receipt = await stage(owner, [{ field: "asset1", name: "花盒.pdf", buf: source }]);
    const { body: { id } } = await start(owner, receipt.id);
    const old = await fetchBatch(id, owner);
    assert.equal(old.files[0].filing_action, "check");
    assert.equal(old.files[0].can_retry, false);
    assert.equal(old.files[0].output_bytes, null);
    assert.equal((await fetchBatch(id, "ou_other")).files[0].filing_action, undefined);

    const check = { expected_revision: old.revision, file_ids: ["asset1"], mode: "check_filing" };
    assert.equal((await postRetry(id, "ou_other", check)).status, 403);
    assert.equal((await postRetry(id, owner, { ...check, mode: "filing" })).status, 409);
    assert.equal((await postRetry(id, owner, { ...check, mode: "other" })).status, 400);
    assert.equal((await postRetry(id, owner, { ...check, file_ids: undefined })).status, 400);
    assert.equal((await postRetry(id, owner, { ...check, file_ids: ["asset1", "asset1"] })).status, 400);
    setCompressionCapabilityForTest({ ...ready(), diskFreeBytes: 1, toolsReady: false });
    const disk = await postRetry(id, owner, check);
    assert.equal(disk.status, 507);
    assert.equal((await disk.json() as { code: string }).code, "disk_space");
    assert.equal((await fetchBatch(id, owner)).revision, old.revision);
    assert.deepEqual(calls, [undefined]);
    setCompressionCapabilityForTest(ready());
    assert.equal((await postRetry(id, owner, check)).status, 202);
    await compressionSettled();
    assert.equal((await postRetry(id, owner, check)).status, 200);
    const checked = await fetchBatch(id, owner);
    assert.equal(checked.files[0].filing_action, "generate");
    assert.equal(checked.files[0].smallest_candidate_bytes, 12_735_000);
    assert.equal(checked.files[0].key, null);
    assert.equal((await postRetry(id, owner, { ...check, mode: "filing" })).status, 409);

    const generate = { ...check, expected_revision: checked.revision, mode: "filing" };
    assert.equal((await postRetry(id, owner, generate)).status, 202);
    await compressionSettled();
    assert.equal((await postRetry(id, owner, generate)).status, 200);
    const done = await fetchBatch(id, owner);
    assert.equal(done.status, "done");
    assert.equal(done.files[0].filing_action, undefined);
    assert.equal(done.files[0].output_variant, "filing");
    assert.equal(done.files[0].output_bytes, output.length);
    assert.deepEqual(calls, [undefined, "check_filing", "filing"]);
    assert.equal(readCompressionBatch(id)?.files[0].manual_retries, 0);
    assert.deepEqual(readFileSync(compressionSourcePath(id, "asset1")), source);

    const file = await app.request(`/api/compressions/${id}/files/${done.files[0].key}`, { headers: auth(owner) });
    assert.equal(file.status, 200);
    assert.match(decodeURIComponent(file.headers.get("content-disposition") || ""), /花盒-备案版\.pdf$/);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), output);
    const zip = await app.request(`/api/compressions/${id}/zip`, { headers: auth(owner) });
    assert.equal(zip.status, 200);
    assert.ok(Buffer.from(await zip.arrayBuffer()).includes(Buffer.from("花盒-备案版.pdf")));
  });

  it("does not expose or accept filing actions for inspected plain or protected PDFs", async () => {
    const owner = "ou_filing_ineligible";
    setCompressionExecutorForTest(async ({ file }) => file.id === "asset1"
      ? { status: "unmet_target", reason: "unmet_target", publish: "none",
        has_illustrator_edit_data: file.pdf_action === "check_filing" ? false : undefined }
      : { status: "unsupported", reason: "signature_over_limit", publish: "none", has_illustrator_edit_data: true });
    const receipt = await stage(owner, [
      { field: "asset1", name: "plain.pdf", buf: pdf() },
      { field: "asset2", name: "protected.pdf", buf: pdf() },
    ]);
    const { body: { id } } = await start(owner, receipt.id);
    setCompressionCapabilityForTest({ ...ready("updated-tools"), policyFingerprint: "updated-policy" });
    const old = await fetchBatch(id, owner);
    assert.equal(old.files[0].filing_action, "check");
    assert.equal(old.files[0].can_retry, true);
    assert.equal((await postRetry(id, owner, {
      expected_revision: old.revision, file_ids: ["asset1"], mode: "check_filing",
    })).status, 202);
    await compressionSettled();
    const done = await fetchBatch(id, owner);
    assert.match(done.files[0].message ?? "", /未检测到可移除的 Illustrator 编辑数据/);
    assert.equal(done.files[0].can_retry, true);
    assert.equal(readCompressionBatch(id)?.files[0].policy_fingerprint, compressionPolicyFingerprint());
    assert.equal(readCompressionBatch(id)?.files[0].tool_generation, ready().toolGeneration);
    for (const file of done.files) {
      assert.equal(file.filing_action, undefined);
      const request = { expected_revision: done.revision, file_ids: [file.id] };
      assert.equal((await postRetry(id, owner, { ...request, mode: "filing" })).status, 409);
      assert.equal((await postRetry(id, owner, { ...request, mode: "check_filing" })).status, 409);
    }
    assert.equal((await postRetry(id, owner, { expected_revision: done.revision, file_ids: ["asset1"] })).status, 202);
    await compressionSettled();
  });

  it("retries an interrupted filing job in its original mode and reports an oversized result without a download", async () => {
    const owner = "ou_filing_resume";
    const calls: Array<string | undefined> = [];
    setCompressionExecutorForTest(async ({ file }) => {
      calls.push(file.pdf_action);
      if (calls.length === 1) {
        return { status: "unmet_target", reason: "unmet_target", publish: "none", has_illustrator_edit_data: true, smallest_candidate_bytes: 10_222_000 };
      }
      if (calls.length === 2) return { status: "failed", reason: "interrupted", publish: "none" };
      return { status: "unmet_target", reason: "unmet_target", publish: "none", smallest_candidate_bytes: 10_333_000 };
    });
    const receipt = await stage(owner, [{ field: "asset1", name: "稿件.pdf", buf: pdf() }]);
    const { body: { id } } = await start(owner, receipt.id);
    const original = await fetchBatch(id, owner);
    assert.equal(original.files[0].filing_action, "generate");
    const generate = { expected_revision: original.revision, file_ids: ["asset1"], mode: "filing" };
    setCompressionCapabilityForTest({ ...ready(), missing: ["java"], toolsReady: false });
    assert.equal((await fetchBatch(id, owner)).files[0].filing_action, undefined);
    assert.equal((await postRetry(id, owner, generate)).status, 409);
    setCompressionCapabilityForTest(ready());
    assert.equal((await postRetry(id, owner, generate)).status, 202);
    await compressionSettled();
    const interrupted = await fetchBatch(id, owner);
    assert.equal(interrupted.files[0].can_retry, true);
    assert.equal((await postRetry(id, owner, { expected_revision: interrupted.revision, file_ids: ["asset1"] })).status, 202);
    await compressionSettled();
    const done = await fetchBatch(id, owner);
    assert.deepEqual(calls, [undefined, "filing", "filing"]);
    assert.equal(done.files[0].smallest_candidate_bytes, 10_222_000);
    assert.equal(done.files[0].output_bytes, null);
    assert.equal(done.files[0].filing_action, undefined);
    assert.equal(done.files[0].output_variant, undefined);
    assert.equal(done.files[0].key, null);
    assert.equal((await postRetry(id, owner, { ...generate, expected_revision: done.revision })).status, 409);
  });

  it("applies the requested PDF level to a frozen original and changes it only on an eligible retry", async () => {
    const owner = "ou_manual_pdf";
    const source = pdf("original");
    const receipt = await stage(owner, [
      { field: "asset1", name: "稿件.pdf", buf: source },
      { field: "asset2", name: "图.jpg", buf: jpeg() },
    ]);
    const options = () => app.request("/api/compressions/options", { headers: auth(owner) });
    const submit = (pdf_level: unknown) => app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: receipt.id, pdf_level }),
    });
    assert.deepEqual(await (await options()).json(), { manual_pdf_available: false });
    assert.equal((await submit(5)).status, 503);
    setCompressionCapabilityForTest({ ...ready(), stirling: { jar: "/test.jar", java: "/java" } });
    assert.deepEqual(await (await options()).json(), { manual_pdf_available: true });
    assert.equal((await submit("5")).status, 400);
    assert.equal((await submit(10)).status, 400);
    const calls: Array<number | undefined> = [];
    setCompressionExecutorForTest(async (request) => {
      if (request.file.media_type !== "application/pdf") return passthrough();
      assert.deepEqual(readFileSync(request.sourcePath), source);
      calls.push(request.file.pdf_level);
      if (request.file.pdf_level === 1) {
        return { status: "unmet_target", reason: "unmet_target", publish: "none", smallest_candidate_bytes: 12_345_678 };
      }
      mkdirSync(dirname(request.outputPath), { recursive: true });
      writeFileSync(request.outputPath, pdf("compressed"));
      return { status: "succeeded", reason: null, publish: "output" };
    });
    const start = await submit(1);
    assert.equal(start.status, 202);
    const { id } = await start.json() as PublicBatch;
    await compressionSettled();
    const oversized = await fetchBatch(id, owner);
    assert.equal(oversized.files[0].can_retry, false);
    assert.equal(oversized.files[0].can_adjust_pdf, true);
    assert.equal(oversized.files[0].smallest_candidate_bytes, 12_345_678);
    assert.equal(oversized.files[0].key, null);
    assert.equal(oversized.files[1].pdf_level, undefined);
    const change = { expected_revision: oversized.revision, file_ids: ["asset1"], pdf_level: 9 };
    for (const pdf_level of [1, 2, 3]) {
      const same = await postRetry(id, owner, { ...change, pdf_level });
      assert.equal(same.status, 409);
      assert.equal((await same.json() as { reason?: string }).reason, "pdf_level_unchanged");
    }
    assert.equal((await fetchBatch(id, owner)).revision, oversized.revision);
    assert.equal(readCompressionBatch(id)?.files[0].manual_retries, 0);
    assert.equal((await postRetry(id, "ou_other_manual", change)).status, 403);
    assert.equal((await postRetry(id, owner, change)).status, 202);
    await compressionSettled();
    assert.equal((await postRetry(id, owner, change)).status, 200);
    const done = await fetchBatch(id, owner);
    assert.equal(done.files[0].pdf_level, 9);
    assert.equal(done.files[0].can_adjust_pdf, undefined);
    const result = await app.request(`/api/compressions/${id}/files/${done.files[0].key}`, { headers: auth(owner) });
    assert.equal(result.status, 200);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), pdf("compressed"));
    assert.deepEqual(calls, [1, 9]);
  });

  it("downloads a published file, zips only successes, and drains a lease before delete", async () => {
    const owner = "ou_zip";
    const source = jpeg("keep");
    const receipt = await stage(owner, [
      { field: "asset1", name: "keep.jpg", buf: source },
      { field: "asset2", name: "big.pdf", buf: pdf("big") },
    ]);
    setCompressionExecutorForTest(async (request) => {
      if (request.file.media_type === "application/pdf") {
        mkdirSync(dirname(request.outputPath), { recursive: true });
        writeFileSync(request.outputPath, Buffer.alloc(10_000_000, 9));
        return { status: "succeeded", reason: null, publish: "output" };
      }
      mkdirSync(dirname(request.outputPath), { recursive: true });
      writeFileSync(request.outputPath, Buffer.concat([source, Buffer.from("extra")]));
      return { status: "succeeded", reason: null, publish: "output" };
    });
    const started = await start(owner, receipt.id);
    const settled = await fetchBatch(started.body.id, owner);
    assert.equal(settled.status, "partial");
    const files = settled.files;
    const image = files.find((file) => file.id === "asset1");
    const document = files.find((file) => file.id === "asset2");
    assert.equal(image?.status, "passthrough");
    assert.equal(image?.output_bytes, source.length);
    assert.equal(document?.status, "unmet_target");
    assert.equal(document?.output_bytes, null);
    assert.equal(document?.key, null);
    const downloaded = await app.request(`/api/compressions/${started.body.id}/files/${image?.key}`, { headers: auth(owner) });
    assert.equal(downloaded.status, 200);
    assert.equal(compressionActiveLeases().length, 1);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), source);
    assert.equal(compressionActiveLeases().length, 0);
    const zip = await app.request(`/api/compressions/${started.body.id}/zip`, { headers: auth(owner) });
    assert.equal(zip.status, 200);
    const zipBytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(zipBytes.includes(Buffer.from("keep.jpg")), true);
    assert.equal(zipBytes.includes(Buffer.from("big.pdf")), false);
    const held = await app.request(`/api/compressions/${started.body.id}/files/${image?.key}`, { headers: auth(owner) });
    assert.equal(held.status, 200);
    const deleting = await app.request(`/api/compressions/${started.body.id}`, { method: "DELETE", headers: auth(owner) });
    assert.equal(deleting.status, 202);
    assert.equal((await deleting.json() as { status: string }).status, "deleting");
    await held.arrayBuffer();
    const gone = await app.request(`/api/compressions/${started.body.id}`, { headers: auth(owner) });
    assert.equal(gone.status, 404);
    const again = await app.request(`/api/compressions/${started.body.id}`, { method: "DELETE", headers: auth(owner) });
    assert.equal(again.status, 200);
    assert.equal((await again.json() as { already_deleted: boolean }).already_deleted, true);
  });

  it("refuses a missing or size-mismatched durable output before streaming", async () => {
    const owner = "ou_missing_output";
    const receipt = await stage(owner, [{ field: "asset1", name: "missing.jpg", buf: jpeg("missing") }]);
    const started = await start(owner, receipt.id);
    const file = (await fetchBatch(started.body.id, owner)).files[0];
    rmSync(compressionOutputPath(started.body.id, "asset1"), { force: true });
    const single = await app.request(`/api/compressions/${started.body.id}/files/${file.key}`, { headers: auth(owner) });
    assert.equal(single.status, 404);
    assert.equal((await single.json() as { code: string }).code, "compression_file_missing");
    const zip = await app.request(`/api/compressions/${started.body.id}/zip`, { headers: auth(owner) });
    assert.equal(zip.status, 404);
    assert.equal((await zip.json() as { code: string }).code, "compression_file_missing");
  });

  it("does not publish an empty zip or delete a running batch", async () => {
    const owner = "ou_empty";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.pdf", buf: pdf("none") }]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setCompressionExecutorForTest(async () => {
      await gate;
      return { status: "unmet_target", reason: "unmet_target", publish: "none" };
    });
    const pending = start(owner, receipt.id);
    let item: { id: string; status: string } | undefined;
    for (let attempt = 0; attempt < 50 && !item; attempt += 1) {
      const running = await app.request("/api/compressions", { headers: auth(owner) });
      item = (await running.json() as { items: Array<{ id: string; status: string; creator_id: string }> }).items.find((row) => row.creator_id === owner && (row.status === "queued" || row.status === "running"));
      if (!item) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(item);
    const removing = await app.request(`/api/compressions/${item.id}`, { method: "DELETE", headers: auth(owner) });
    assert.equal(removing.status, 409);
    assert.equal((await removing.json() as { code: string }).code, "compression_not_terminal");
    release();
    const started = await pending;
    const settled = await fetchBatch(started.body.id, owner);
    assert.equal(settled.status, "failed");
    const zip = await app.request(`/api/compressions/${started.body.id}/zip`, { headers: auth(owner) });
    assert.equal(zip.status, 409);
    assert.equal((await zip.json() as { code: string }).code, "compression_zip_empty");
  });

  it("fails closed before claiming a receipt", async () => {
    const owner = "ou_preflight";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.jpg", buf: jpeg("budget") }]);
    setCompressionCapabilityForTest({ ...ready(), budget: "unavailable", mechanism: "platform-budget-unavailable", python: null, toolsReady: false });
    const blocked = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: receipt.id }),
    });
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json() as { code: string }).code, "platform_budget_unavailable");
    assert.ok(loadReceipt(receipt.id, owner));
    setCompressionCapabilityForTest({ ...ready(), diskFreeBytes: 1 });
    const disk = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: receipt.id }),
    });
    assert.equal(disk.status, 507);
    assert.equal((await disk.json() as { code: string }).code, "disk_space");
    assert.ok(loadReceipt(receipt.id, owner));
    if (process.platform === "darwin") {
      setCompressionCapabilityForTest(null);
      const probed = assessCapabilityNow();
      assert.equal(probed.budget, "unavailable");
      assert.equal(probed.mechanism, "platform-budget-unavailable");
    }
  });

  it("keeps eight receipts startable and rejects work that would exceed the source quota", async () => {
    const owner = "ou_quota";
    const receipts = [];
    for (let index = 0; index < 8; index += 1) {
      receipts.push(await stage(`${owner}`, [{ field: "asset1", name: `q${index}.jpg`, buf: jpeg(String(index)) }]));
    }
    const first = await start(owner, receipts[0].id);
    assert.equal(first.response.status, 202);
    const { createQueuedCompression, newCompressionId, freezeCompressionSources } = await import("./compressionStore.js");
    for (let index = 0; index < 8; index += 1) {
      const id = newCompressionId();
      const frozen = freezeCompressionSources(id, [{
        id: "asset1",
        name: "held.jpg",
        media_type: "image/jpeg",
        path: receipts[1].files[0].path,
      }]);
      const batch = createQueuedCompression({
        id,
        title: `held-${index}`,
        ownerId: owner,
        createdBy: "魏炜",
        receiptId: receipts[1].id,
        files: frozen,
        policyFingerprint: compressionPolicyFingerprint(),
        toolGeneration: "test-gen",
      });
      batch.files[0].input_bytes = 50 * 1024 * 1024;
      const { saveCompressionBatch } = await import("./compressionStore.js");
      saveCompressionBatch(batch);
    }
    const crowded = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: receipts[2].id }),
    });
    assert.equal(crowded.status, 429);
    assert.equal((await crowded.json() as { code: string }).code, "compression_source_quota");
    assert.ok(loadReceipt(receipts[2].id, owner));
  });

  it("refuses new compression while the release drain is open", async () => {
    const owner = "ou_drain";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.jpg", buf: jpeg("drain") }]);
    const entered = await app.request("/api/internal/release/drain", {
      method: "POST",
      headers: {
        "x-beian-release-token": RELEASE_CONTROL_TEST_TOKEN,
        "x-beian-release-lease": "compression-drain-lease-0001",
      },
    });
    assert.equal(entered.status, 200);
    try {
      const blocked = await app.request("/api/compressions/start", {
        method: "POST",
        headers: { ...auth(owner), "content-type": "application/json" },
        body: JSON.stringify({ receipt: receipt.id }),
      });
      assert.equal(blocked.status, 503);
      assert.equal((await blocked.json() as { code: string }).code, "compression_draining");
      assert.ok(loadReceipt(receipt.id, owner));
    } finally {
      await app.request("/api/internal/release/drain", {
        method: "DELETE",
        headers: {
          "x-beian-release-token": RELEASE_CONTROL_TEST_TOKEN,
          "x-beian-release-lease": "compression-drain-lease-0001",
        },
      });
    }
  });

  it("rolls back a receipt when the manifest is not published", async () => {
    const owner = "ou_fault";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.jpg", buf: jpeg("fault") }]);
    setCompressionStartFaultForTest("after-pointer");
    const failed = await app.request("/api/compressions/start", {
      method: "POST",
      headers: { ...auth(owner), "content-type": "application/json" },
      body: JSON.stringify({ receipt: receipt.id }),
    });
    assert.equal(failed.status, 500);
    assert.ok(loadReceipt(receipt.id, owner));
  });

  it("marks an aborted attempt timed out without a byte count", async () => {
    const owner = "ou_timeout";
    const receipt = await stage(owner, [{ field: "asset1", name: "a.jpg", buf: jpeg("time") }]);
    setCompressionAttemptTimeoutForTest(20);
    setCompressionExecutorForTest(async (request) => {
      await new Promise<void>((resolve) => {
        if (request.signal.aborted) resolve();
        else request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { status: "running", reason: null, publish: "none" };
    });
    const started = await start(owner, receipt.id);
    const file = (await fetchBatch(started.body.id, owner)).files[0];
    assert.equal(file.status, "failed");
    assert.equal(file.reason, "timed_out");
    assert.equal(file.output_bytes, null);
  });
});
