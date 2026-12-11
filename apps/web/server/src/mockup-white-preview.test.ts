import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import sharp from "sharp";
import { makeTestTempDir } from "./testTemp.js";

process.env.VITEST = "1";
process.env.WB_DATA_DIR = makeTestTempDir("beian-white-preview-");
process.env.WB_HOST = "127.0.0.1";
process.env.WB_PORT = "0";
process.env.BLENDER_EXECUTABLE = process.execPath;
const { app } = await import("./index.js");
const { issueSessionForTest } = await import("./auth.js");
const { DATA_DIR } = await import("./config.js");
const { queueSnapshot, reclaimOnBoot, resetJobsTestHooks, setJobsTestHooks } = await import("./jobs.js");
const { loadMockup, saveMockup } = await import("./mockup.js");

const CODE = "structure_snap_lock_fold_order_required";
const HASH = "c".repeat(64);
const STRUCTURE_HASH = `sha256:${"b".repeat(64)}`;
const FACES = [0, 1, 2, 3].map(n => ({
  id: `rect-face-${String(n).repeat(16)}`,
  points_mm: [[n * 20, 20], [n * 20 + 20, 20], [n * 20 + 20, 65], [n * 20, 65]],
}));

function fixture(id: string, owner: string, legacy = false, originalPlacement = false) {
  const root = join(DATA_DIR, "mockups", id);
  mkdirSync(root, { recursive: true });
  const source = join(root, "source.ai");
  const manifest = join(root, "manifest.json");
  const project = originalPlacement ? join(root, id.slice(0, 8)) : root;
  const artwork = join(project, ...(originalPlacement ? ["illustrator_semantic", "artwork.pdf"] : ["artwork.pdf"]));
  const resolution = join(project, "structure_resolution.json");
  const sidecar = join(project, "illustrator_semantic", "structure.json");
  const preview = join(project, "structure_preview", "artwork.png");
  if (originalPlacement) {
    mkdirSync(dirname(artwork), { recursive: true });
    mkdirSync(dirname(preview), { recursive: true });
    writeFileSync(sidecar, "{}");
    writeFileSync(preview, "synthetic published preview");
  }
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const sourceHash = sha256("synthetic original");
  writeFileSync(source, "synthetic original");
  writeFileSync(artwork, "synthetic artwork");
  writeFileSync(manifest, "{}");
  const body = {
    status: "unsupported", code: CODE,
    structure: { structure_hash: STRUCTURE_HASH, source: { sha256: sourceHash } },
  };
  const candidate = {
    schema: "packaging-white-preview/1", id: HASH,
    source_sha256: sourceHash, structure_hash: STRUCTURE_HASH, artwork_sha256: sha256("synthetic artwork"),
    page_size_mm: [80, 65], faces: FACES, top_points_mm: [[0, 0], [20, 0], [20, 20], [0, 20]],
    choices: Object.fromEntries(FACES.map(face => [face.id, {}])),
  };
  writeFileSync(resolution, JSON.stringify(legacy ? body : { ...body, white_preview_checked: true, white_preview: candidate }));
  saveMockup({
    id, owner, status: "unsupported", job_kind: "mockup", job_status: "waiting_input", structure_status: "unsupported",
    structure_engine: "v2", structure_code: CODE, created_at: "2026-09-01T00:00:00Z", files: [],
    manifest_path: manifest, source_path: source, structure_source_sha256: sourceHash,
    structure_artwork_path: artwork, structure_resolution_path: resolution,
    ...(originalPlacement ? { structure_sidecar_path: sidecar, structure_artwork_preview_path: preview } : {}),
  });
  return { source, artwork, resolution, manifest, body };
}

async function readJob(id: string, token: string) {
  const response = await app.request(`/api/mockups/${id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  return response.json();
}

async function waitFor(id: string, condition: (job: NonNullable<ReturnType<typeof loadMockup>>) => boolean) {
  for (let i = 0; i < 100; i++) {
    const job = loadMockup(id);
    if (job && condition(job)) return job;
    await delay(10);
  }
  assert.fail("白底任务未到达预期状态");
}

function submit(id: string, token: string, body: unknown) {
  return app.request(`/api/mockups/${id}/white-preview`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("same order can queue one white render and publish only its two current downloads", async () => {
  const id = "cafe0123cafe";
  const session = issueSessionForTest("经办人", "reviewer", "ou_white_preview_owner");
  const stranger = issueSessionForTest("其他人", "reviewer", "ou_white_preview_stranger");
  const { source } = fixture(id, "ou_white_preview_owner");
  let launches = 0;
  let release = () => {};
  const workerGate = new Promise<void>(resolve => { release = resolve; });
  setJobsTestHooks({
    runWhitePreview: async (path) => {
      launches++;
      const request = JSON.parse(readFileSync(path, "utf8"));
      await workerGate;
      const bytes = await sharp({ create: { width: 3000, height: 3600, channels: 4, background: "rgba(228,100,78,0.4)" } })
        .png().toBuffer();
      writeFileSync(join(dirname(path), "front_right_white.png"), bytes);
      writeFileSync(join(dirname(path), "back_left_white.png"), bytes);
      return { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ white_preview: {
        schema: "packaging-white-preview/1", candidate_id: request.candidate_id, front_face_id: request.front_face_id,
      } }) };
    },
  });

  const selection = { kind: "render", candidate_id: HASH, front_face_id: FACES[2].id };
  const auth = { headers: { authorization: `Bearer ${session.token}` } };
  try {
    assert.equal((await submit(id, stranger.token, selection)).status, 403);
    assert.equal((await submit(id, session.token, { ...selection, front_face_id: `rect-face-${"f".repeat(16)}` })).status, 409);
    const first = await submit(id, session.token, selection);
    const second = await submit(id, session.token, selection);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const queued = await second.json();
    assert.equal(queued.white_preview.status, "running");
    assert.equal(queued.white_preview.urls, undefined);
    assert.equal(launches, 1);
    assert.equal(queueSnapshot().blender.running, 1);
    assert.equal((await app.request(`/api/mockups/${id}`, { ...auth, method: "DELETE" })).status, 409);

    release();
    await waitFor(id, job => job.white_preview_request?.status === "ready");
    const job = await readJob(id, session.token);
    assert.equal(job.status, "unsupported");
    assert.equal(job.structure_status, "unsupported");
    assert.equal(job.structure_code, CODE);
    assert.equal(job.job_status, "waiting_input");
    assert.equal(job.white_preview.status, "ready");
    assert.deepEqual(job.files, []);
    assert.equal(job.print_faces_zip.status, "unavailable");
    assert.equal(job.unfolded_print.status, "unavailable");
    assert.ok(!JSON.stringify(job).includes(DATA_DIR));
    assert.equal((await submit(id, session.token, selection)).status, 200);
    assert.equal(launches, 1);
    assert.equal(queueSnapshot().blender.running, 0);

    for (const [shot, url] of Object.entries(job.white_preview.urls)) {
      assert.equal(typeof url, "string");
      const download = await app.request(`${url}?download=1`, auth);
      assert.equal(download.status, 200);
      assert.match(download.headers.get("content-disposition") ?? "", new RegExp(`attachment.*${shot}-white\\.png`));
      const image = await sharp(Buffer.from(await download.arrayBuffer())).metadata();
      assert.deepEqual([image.width, image.height, image.hasAlpha], [3000, 3600, false]);
    }
    for (const key of ["glb", "read_front", "unfolded_print", "print_faces_zip", "white_a"]) {
      assert.equal((await app.request(`/api/mockups/${id}/files/${key}`, auth)).status, 404, key);
    }
    writeFileSync(source, "synthetic original replaced");
    const replaced = await readJob(id, session.token);
    assert.equal(replaced.white_preview.status, "blocked");
    assert.equal(replaced.white_preview.urls, undefined);
    assert.equal((await app.request(job.white_preview.urls.front, auth)).status, 404);
  } finally {
    release();
    resetJobsTestHooks();
  }
});

async function runLegacyCheckTest(id: string, originalPlacement: boolean) {
  const session = issueSessionForTest("经办人", "reviewer", "ou_white_preview_owner");
  const { source, artwork, resolution, manifest, body } = fixture(id, "ou_white_preview_owner", true, originalPlacement);
  let checks = 0;
  setJobsTestHooks({
    runStructure: async (path, options) => {
      assert.equal(path, manifest);
      assert.equal(options?.reuseLegacyWhitePreview, originalPlacement);
      checks++;
      writeFileSync(resolution, JSON.stringify({ ...body, white_preview_checked: true, white_preview_problem: "印刷来源待核对" }));
      return { code: 3, timedOut: false, stdout: "", stderr: JSON.stringify({
        kind: "structure_resolution", structure_status: "unsupported", code: CODE,
        message: "确认底片叠放", resolution_path: resolution,
        details: { artwork_pdf: artwork, source_sha256: createHash("sha256").update(readFileSync(source)).digest("hex") },
      }) };
    },
  });
  try {
    assert.equal((await readJob(id, session.token)).white_preview.status, "check_required");
    assert.equal((await submit(id, session.token, { kind: "check" })).status, 200);
    const held = await waitFor(id, job => job.job_status === "waiting_input");
    assert.equal(held.white_preview_check_pending, undefined);
    assert.equal((await readJob(id, session.token)).white_preview.status, "blocked");
    assert.equal((await submit(id, session.token, { kind: "check" })).status, 409);
    assert.equal(checks, 1);
  } finally {
    resetJobsTestHooks();
  }
}

test("legacy check can try reusing artifacts at the original project placement", () => runLegacyCheckTest("cafe0123beef", true));
test("legacy check with missing original placement runs ordinary preflight", () => runLegacyCheckTest("cafe0257beef", false));

test("restart cancels an unclaimed attempt and only releases an existing claim after its worker exits", () => {
  const requestId = "a".repeat(32);

  function runningFixture(id: string, workerPid?: number) {
    const { source } = fixture(id, "ou_white_preview_owner");
    const beforeRestart = loadMockup(id);
    assert.ok(beforeRestart);
    saveMockup({
      ...beforeRestart, white_preview_request: {
        status: "running", id: requestId, candidate_id: HASH, front_face_id: FACES[0].id,
        created_at: new Date().toISOString(), worker_pid: workerPid,
      },
    });
    const attempt = join(dirname(source), `.white-preview-${requestId}`);
    mkdirSync(attempt);
    return join(attempt, "worker-claim.json");
  }

  const unclaimed = "cafe0123feed";
  const lateClaim = runningFixture(unclaimed);
  const claimed = "cafe0123fa11";
  const activeClaim = runningFixture(claimed, 43210);
  writeFileSync(activeClaim, '{"status":"running","pid":43210}');
  const reusedPid = "cafe0123fa12";
  const reusedClaim = runningFixture(reusedPid, 43211);
  writeFileSync(reusedClaim, '{"status":"running","pid":43211}');
  let workerPresent = true;
  let killed = 0;
  setJobsTestHooks({
    inspectWorker: (pid, identity) => {
      if (pid === 43211) {
        assert.deepEqual(identity, { kind: "white_preview", id: reusedPid, executionId: requestId });
        return "other";
      }
      assert.equal(pid, 43210);
      assert.deepEqual(identity, { kind: "white_preview", id: claimed, executionId: requestId });
      return workerPresent ? "owned" : "missing";
    },
    killTree: pid => {
      assert.equal(pid, 43210);
      killed++;
    },
  });
  try {
    reclaimOnBoot();
    assert.deepEqual(JSON.parse(readFileSync(lateClaim, "utf8")), { status: "cancelled" });
    assert.equal(loadMockup(unclaimed)?.white_preview_request?.status, "failed");
    assert.equal(loadMockup(reusedPid)?.white_preview_request?.status, "failed");
    assert.equal(loadMockup(claimed)?.white_preview_request?.status, "running");
    assert.equal(queueSnapshot().blender.running, 1);
    assert.equal(killed, 1);

    workerPresent = false;
    reclaimOnBoot();
    assert.equal(loadMockup(claimed)?.white_preview_request?.status, "failed");
    assert.equal(queueSnapshot().blender.running, 0);
    assert.equal(killed, 1);
  } finally {
    resetJobsTestHooks();
  }
});
