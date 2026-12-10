import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { uniqueNetResolution } from "./mockupStructureTestFixture.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import type { MockupDisplayStatus } from "./jobDisplayStatus.js";
import type { MockupJob } from "./mockup.js";
import { makeTestTempDir } from "./testTemp.js";

process.env.VITEST = "1";
process.env.WB_DATA_DIR = makeTestTempDir("beian-history-mockup-status-");

const { app } = await import("./index.js");
const { DATA_DIR } = await import("./config.js");
const { issueSessionForTest } = await import("./auth.js");
const { saveMockup } = await import("./mockup.js");

function seedCarton(job: MockupJob, selectable: boolean) {
  const dir = join(DATA_DIR, "mockups", job.id);
  mkdirSync(dir, { recursive: true });
  const source = Buffer.from("local synthetic carton");
  const hash = createHash("sha256").update(source).digest("hex");
  const resolution = uniqueNetResolution(hash);
  if (!selectable) {
    resolution.topology.face_proposal = resolution.topology.face_proposal.slice(0, 6);
    resolution.topology.net_proposals = [];
  }
  job.structure_source_sha256 = hash;
  job.source_path = join(dir, "source.ai");
  job.structure_resolution_path = join(dir, "resolution.json");
  job.structure_artwork_preview_path = join(dir, "preview.png");
  job.structure_artwork_path = join(dir, "artwork.pdf");
  job.manifest_path = join(dir, "manifest.json");
  writeFileSync(job.source_path, source);
  writeFileSync(job.structure_resolution_path, JSON.stringify(resolution));
  writeFileSync(job.structure_artwork_preview_path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGMwdgn9D8IMMAYAO7QHLXLeR4wAAAAASUVORK5CYII=", "base64"));
  writeFileSync(job.structure_artwork_path, "%PDF-1.4");
  writeFileSync(job.manifest_path, JSON.stringify({ products: [{ source_ai: job.source_path }] }));
}

const owner = "ou_mockup";
const headers = { authorization: `Bearer ${issueSessionForTest("打样员", "reviewer", owner).token}` };

it("keeps precise display states in sync across the board, detail and rebuilt history", async () => {
  const cases: Array<[MockupDisplayStatus, Pick<MockupJob, "status"> & Partial<MockupJob>]> = [
    ["mockup_queued", { status: "queued", job_status: "queued", structure_status: "analyzing" }],
    ["mockup_queued", { status: "queued", job_status: "queued", structure_status: "ready" }],
    ["mockup_recognizing", { status: "running", job_status: "running", structure_status: "analyzing", job_stage: "illustrator_inventory" }],
    ["mockup_awaiting_front", { status: "review_required", job_status: "waiting_input", structure_status: "review_required", structure_code: "structure_face_mapping_incomplete" }],
    ["mockup_failed", { status: "review_required", job_status: "waiting_input", structure_status: "review_required", structure_code: "structure_face_mapping_incomplete" }],
    ["mockup_awaiting_front", { status: "queued", job_status: "running", job_stage: "structure", structure_status: "review_required", structure_code: "structure_face_mapping_incomplete" }],
    ["mockup_generating", { status: "running", job_status: "running", structure_status: "ready", job_stage: "blender", job_eta_s: 95 }],
    ["mockup_failed", { status: "failed", job_status: "failed", error: "没有输出文件" }],
    ["mockup_interrupted", { status: "failed", job_status: "failed", job_error: "打样中断" }],
    ["mockup_unsupported", { status: "unsupported", job_status: "waiting_input" }],
    ["mockup_done", { status: "done", job_status: "succeeded" }],
  ];
  const fixtures = cases.map(([displayStatus, fields], i) => {
    const job: MockupJob = {
      ...fields,
      id: String(i + 1).padStart(12, "0"),
      files: [],
      job_kind: "mockup",
      owner,
      created_at: new Date(Date.UTC(2026, 9, 1, 0, 0, i)).toISOString(),
      title: `打样 ${i + 1}`,
    };
    if (job.structure_code) seedCarton(job, displayStatus === "mockup_awaiting_front");
    const legacy = job.status === "queued" && job.job_status === "running";
    if (legacy) {
      writeFileSync(join(DATA_DIR, "mockups", job.id, "job.json"), JSON.stringify(job));
    } else {
      saveMockup(job);
    }
    return { job, displayStatus, legacy };
  });

  const compression = { id: "ffffffffffff", title: "压缩失败", status: "failed", owner_id: owner, created_at: fixtures[0].job.created_at, files: [] };
  const dir = join(DATA_DIR, "compressions", compression.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "batch.json"), JSON.stringify(compression));

  const legacyRecords = fixtures.map(({ job }) => ({
    id: job.id, type: "mockup", title: job.title, product_name: "", status: job.status, created_at: job.created_at,
    creator_id: owner, creator_name: "", names: [], visibility: "team", access_owner: owner, expires_at: null,
  }));
  mkdirSync(join(DATA_DIR, "history"), { recursive: true });
  writeFileSync(join(DATA_DIR, "history", "index.json"), JSON.stringify({
    schema_version: 1, trusted: true, records: legacyRecords, overlay: [], scan: null,
  }));

  const rebuilt = await app.request("/api/history?type=mockup", { headers });
  assert.equal(rebuilt.status, 503);

  const readHistory = async (query: string) => {
    const response = await app.request(`/api/history?${query}`, { headers });
    assert.equal(response.status, 200);
    return await response.json();
  };
  const baseline = await readHistory("type=mockup");
  assert.equal(baseline.total, fixtures.length);
  const listing = await app.request("/api/mockups", { headers });
  assert.equal(listing.status, 200);
  const list = await listing.json();
  assert.equal(list.length, fixtures.length);

  for (const { job, displayStatus, legacy } of fixtures) {
    const row = baseline.items.find((item: { id: string }) => item.id === job.id);
    const board = list.find((item: { id: string }) => item.id === job.id);
    const response = await app.request(`/api/mockups/${job.id}`, { headers });
    assert.equal(response.status, 200);
    const detail = await response.json();
    const status = legacy ? "review_required" : job.status;
    assert.deepEqual([row.status, board.status, detail.status], [status, status, status]);
    if (legacy) {
      assert.equal(board.job_status, "waiting_input");
      assert.equal(detail.job_stage, undefined);
      assert.equal(row.job_progress, undefined);
      assert.equal(JSON.parse(readFileSync(join(DATA_DIR, "mockups", job.id, "job.json"), "utf8")).status, "queued");
    }
    if (job.structure_code) {
      if (displayStatus === "mockup_awaiting_front") assert.ok(detail.structure_preview.net_proposals[0].valid_anchors.length);
      else {
        assert.equal(detail.structure_preview.faces.length, 6);
        assert.deepEqual(detail.structure_preview.net_proposals, []);
      }
    }
    assert.deepEqual([row.display_status, board.display_status, detail.display_status], [displayStatus, displayStatus, displayStatus]);
    const filtered = await readHistory(`type=mockup&display_status=${displayStatus}`);
    assert.equal(filtered.total, baseline.facets.status[displayStatus]);
    assert.ok(filtered.items.every((item: { display_status: string }) => item.display_status === displayStatus));
  }

  assert.deepEqual(baseline.items.find((item: { display_status: string }) => item.display_status === "mockup_recognizing").job_progress,
    { kind: "mockup", job_status: "running", job_stage_label: "盘点图层" });
  assert.deepEqual(baseline.items.filter((item: { display_status: string }) => item.display_status === "mockup_queued")
    .map((item: { job_progress: { queue_ahead: number } }) => item.job_progress.queue_ahead), [1, 0]);

  const selectable = fixtures.find(item => item.displayStatus === "mockup_awaiting_front" && !item.legacy)!.job;
  const previewPath = selectable.structure_artwork_preview_path!;
  const image = readFileSync(previewPath);
  writeFileSync(previewPath, image.subarray(0, 8));
  saveMockup(selectable);
  const damaged = await readHistory("type=mockup&display_status=mockup_failed");
  assert.ok(damaged.items.some((item: { id: string }) => item.id === selectable.id));
  assert.equal((await (await app.request(`/api/mockups/${selectable.id}`, { headers })).json()).display_status, "mockup_failed");
  writeFileSync(previewPath, image);
  saveMockup(selectable);

  const existing = await readHistory("type=mockup&status=running&limit=1");
  assert.equal(existing.total, 2);
  assert.ok(existing.next_cursor);
  const next = await readHistory(`type=mockup&status=running&limit=1&cursor=${existing.next_cursor}`);
  assert.equal(next.total, 2);
  assert.notEqual(next.items[0].id, existing.items[0].id);

  assert.equal((await app.request("/api/history?type=mockup&display_status=review_required", { headers })).status, 400);
  const displayFailures = await readHistory("display_status=failed");
  assert.deepEqual(displayFailures.items.map((item: { id: string }) => item.id), [compression.id]);
  assert.equal(displayFailures.total, displayFailures.facets.status.failed);
  const rawFailures = await readHistory("status=failed&limit=1");
  assert.equal(rawFailures.total, 3);
  assert.equal((await app.request(`/api/history?display_status=failed&limit=1&cursor=${rawFailures.next_cursor}`, { headers })).status, 400);
  const filtered = await readHistory("display_status=mockup_awaiting_front&limit=1");
  const nextFront = await readHistory(`display_status=mockup_awaiting_front&limit=1&cursor=${filtered.next_cursor}`);
  assert.notEqual(nextFront.items[0].id, filtered.items[0].id);
  const firstJob = fixtures[0].job;
  assert.equal((await app.request(`/api/mockups/${firstJob.id}`, { headers, method: "DELETE" })).status, 409);
  saveMockup({ ...firstJob, status: "running", job_status: "running", job_stage: "illustrator_opening" });
  const updated = await readHistory("type=mockup&status=mockup_recognizing");
  assert.equal(updated.total, 2);
  assert.equal(updated.items.find((item: { id: string }) => item.id === firstJob.id).job_progress.job_stage_label, "打开稿件");
});
