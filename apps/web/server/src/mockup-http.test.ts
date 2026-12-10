import assert from "node:assert/strict";
import { uniqueNetResolution } from "./mockupStructureTestFixture.js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { makeTestTempDir } from "./testTemp.js";

process.env.VITEST = "1";
process.env.WB_DATA_DIR = makeTestTempDir("beian-mockup-http-");
process.env.WB_HOST = "127.0.0.1";
process.env.WB_PORT = "0";

const { app } = await import("./index.js");
const { issueSessionForTest } = await import("./auth.js");
const { DATA_DIR } = await import("./config.js");
const { publicMockup, readMockupFromDisk, saveMockup } = await import("./mockup.js");
const {
  ILLUSTRATOR_AGENT_HEARTBEAT,
  ILLUSTRATOR_AGENT_PIPE,
  ILLUSTRATOR_AGENT_PROTOCOL,
  ILLUSTRATOR_AGENT_RELEASE_VERSION,
  ILLUSTRATOR_AGENT_SCRIPT_SHA256,
} = await import("./illustratorAgent.js");

const STRUCTURE_TEST_SOURCE = "%PDF-1.4\n";
const STRUCTURE_TEST_SHA = createHash("sha256").update(STRUCTURE_TEST_SOURCE).digest("hex");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const flatFront = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGMwdgn9D8IMMAYAO7QHLXLeR4wAAAAASUVORK5CYII=", "base64");
const flatBack = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGMITSv/D8IMMAYAStgIxR2AMBwAAAAASUVORK5CYII=", "base64");

const platePaths = [{
  closed: false,
  points: [[10, 20, 10, 20, 10, 20], [40, 60, 40, 60, 40, 60]],
}];

function processCandidates(sourceHash: string, pageSize: [number, number]) {
  const plates = ["击凹版", "印刷层", "未知内部层", "哑油残片"].map(name => ({
    id: `preview-plate-${createHash("sha256").update(`${sourceHash}\0${name}`).digest("hex").slice(0, 16)}`,
    name,
  }));
  return {
    schema: "packaging-structure-input-candidates/2",
    source_sha256: sourceHash,
    proposal_layers: [],
    truncated: false,
    preview_plates: plates,
    preview: {
      schema: "illustrator-layer-preview/1",
      page_size_points: pageSize.map(mm => mm * 72 / 25.4),
      layers: plates.map(plate => ({
        candidate_id: plate.id, paths: platePaths, truncated: plate.name === "哑油残片",
      })),
    },
  };
}

function flatPouchOutline(centerX: number) {
  const points = Array.from({ length: 160 }, (_, i) => {
    const angle = i * Math.PI / 80;
    return [centerX + 40 * Math.cos(angle), 75 + 60 * Math.sin(angle)];
  });
  return [...points, points[0]];
}

function flatPouchPreflight(manifest: string, faces: unknown, back?: Buffer, preview = flatFront) {
  const root = dirname(manifest);
  const code = basename(root).slice(0, 8);
  const project = join(root, code);
  const assets = join(project, "assets");
  const prepared = join(root, "prepared_manifest.json");
  const resolution = join(project, "structure_resolution.json");
  const artwork = join(project, "artwork.pdf");
  const previewPath = join(project, "artwork.png");
  const original = readFileSync(manifest);
  const { products } = JSON.parse(original.toString("utf8")) as { products: [{ source_ai: string }] };
  const sourceHash = createHash("sha256").update(readFileSync(products[0].source_ai)).digest("hex");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, "panel_front.png"), flatFront);
  if (back) writeFileSync(join(assets, "panel_back.png"), back);
  writeFileSync(prepared, original);
  writeFileSync(artwork, "%PDF-1.4\n");
  if (faces === 2) writeFileSync(previewPath, preview);
  writeFileSync(resolution, JSON.stringify({
    status: "ready",
    structure: { source: { page_size: [200, 200], sha256: sourceHash } },
    flat_pouch: faces === 1 ? [flatPouchOutline(50)] : [flatPouchOutline(50), flatPouchOutline(150)],
    input_candidates: processCandidates(sourceHash, [200, 200]),
  }));
  return {
    code: 0, timedOut: false, stderr: "",
    stdout: JSON.stringify({
      mode: "preflight",
      success: true,
      prepared_manifest: prepared,
      products: [{
        code,
        flat_pouch_faces: faces,
        structure_resolution_path: resolution,
        structure_source_sha256: sourceHash,
        normalized_print_pdf: artwork,
        ...(faces === 2 ? { structure_artwork_preview_path: previewPath } : {}),
      }],
    }),
  };
}

async function waitMockup(id: string, waitingForInput = false) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = readMockupFromDisk(id);
    if (job?.status === "done" || job?.status === "failed"
      || (waitingForInput && job?.job_status === "waiting_input")) return job;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("打样未结束");
}

async function stageAi(token: string, name = "art.ai"): Promise<string> {
  const fd = new FormData();
  fd.set("file", new File([Buffer.from("%PDF-1.4\n")], name, { type: "application/postscript" }));
  const res = await app.request("/api/uploads", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: fd,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { receipt?: string };
  assert.ok(body.receipt);
  return body.receipt;
}

function startMockup(token: string, receipt: string, title = "打样") {
  return app.request("/api/mockups/start", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ receipt, title }),
  });
}

function pendingWorkerStop() {
  let release: (value: { code: number; stdout: string; stderr: string; timedOut: boolean }) => void = () => {};
  const promise = new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    release = resolve;
  });
  return {
    wait: () => promise,
    stop: () => release({ code: 1, stdout: "", stderr: "test stop", timedOut: false }),
  };
}

function seedOwnedFile(id: string, key: string, name: string, buf: Buffer, owner = "籽烨") {
  const dir = join(DATA_DIR, "mockups", id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, buf);
  saveMockup({
    id,
    status: "done",
    created_at: "2026-08-20T00:00:04Z",
    files: [{ key, path, name }],
    owner,
    job_kind: "mockup",
    job_status: "succeeded",
  });
}

function seedStructurePreviewJob(id: string, owner: string) {
  const dir = join(DATA_DIR, "mockups", id);
  mkdirSync(dir, { recursive: true });
  const resolution = join(dir, "structure_resolution.json");
  const sourceHash = "d".repeat(64);
  writeFileSync(resolution, JSON.stringify({
    structure: {
      structure_hash: `sha256:${"e".repeat(64)}`,
      source: { page_size: [210, 297], sha256: sourceHash },
    },
    topology: {
      face_proposal: [{
        id: "proposal-face-0001",
        bounds_mm: [0, 0, 30, 50],
        centroid_mm: [15, 25],
        rectangular: true,
      }],
      net_proposals: [],
    },
  }));
  saveMockup({
    id,
    status: "review_required",
    created_at: "2026-08-20T00:00:01Z",
    files: [],
    owner,
    job_kind: "mockup",
    job_status: "waiting_input",
    structure_engine: "v2",
    structure_status: "review_required",
    structure_resolution_path: resolution,
    structure_source_sha256: sourceHash,
  });
}

function seedStructureInputJob(
  id: string,
  owner: string,
  names = ["结构线", "折线"],
  sourceHash = STRUCTURE_TEST_SHA,
) {
  const dir = join(DATA_DIR, "mockups", id);
  mkdirSync(dir, { recursive: true });
  const source = join(dir, "source.ai");
  const resolution = join(dir, "structure_resolution.json");
  const manifest = join(dir, "manifest.json");
  const artworkPreview = join(dir, "structure_preview.png");
  const candidateIds = names.map((name) => `proposal-layer-${createHash("sha256")
    .update(`${sourceHash}\0${name}`)
    .digest("hex")
    .slice(0, 16)}`);
  writeFileSync(source, STRUCTURE_TEST_SOURCE);
  writeFileSync(artworkPreview, PNG_MAGIC);
  writeFileSync(resolution, JSON.stringify({
    structure: { source: { sha256: sourceHash } },
    input_candidates: {
      schema: "packaging-structure-input-candidates/2",
      source_sha256: sourceHash,
      proposal_layers: names.map((name, index) => ({
        id: candidateIds[index],
        name,
        stroke_only_path_count: index === 0 ? 36 : 12,
      })),
      truncated: false,
    },
  }));
  writeFileSync(manifest, JSON.stringify({
    output_root: dir,
    products: [{ code: id.slice(0, 8), source_ai: source, structure_engine: "v2" }],
  }));
  saveMockup({
    id,
    status: "review_required",
    created_at: "2026-09-01T00:00:00Z",
    files: [],
    owner,
    source_path: source,
    manifest_path: manifest,
    job_kind: "mockup",
    job_status: "waiting_input",
    structure_engine: "v2",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    structure_resolution_path: resolution,
    structure_artwork_preview_path: artworkPreview,
    structure_source_sha256: sourceHash,
  });
  return { artworkPreview, candidateId: candidateIds[0], candidateIds, dir };
}


describe("mockup http", () => {
  it("rejects unauthenticated list", async () => {
    const res = await app.request("/api/mockups");
    assert.equal(res.status, 401);
    const body = (await res.json()) as { detail?: string };
    assert.match(String(body.detail || ""), /未登录/);
  });

  it("returns an empty list for a logged-in reviewer", async () => {
    const sess = issueSessionForTest("审稿", "reviewer", "ou_mockup_list_xx");
    const res = await app.request("/api/mockups", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as unknown[];
    assert.ok(Array.isArray(body));
    assert.equal(body.length, 0);
  });
});

describe("mockup get", () => {
  it("lets a reviewer read a legacy ownerless team mockup", async () => {
    saveMockup({
      id: "121212121212",
      status: "done",
      created_at: "2026-08-20T00:00:00Z",
      files: [],
      job_kind: "mockup",
      job_status: "succeeded",
    });
    const reviewer = issueSessionForTest("路人", "reviewer", "ou_mockup_ownerless");
    const allowed = await app.request("/api/mockups/121212121212", {
      headers: { authorization: `Bearer ${reviewer.token}` },
    });
    assert.equal(allowed.status, 200);
  });

  it("lets every logged-in role read and list another owner's mockup without leaking worker paths", async () => {
    saveMockup({
      id: "aaaaaaaaaaaa",
      status: "done",
      created_at: "2026-08-20T00:00:00Z",
      files: [{ key: "glb", path: "/secret/box.glb", name: "box.glb" }],
      owner: "籽烨",
      error: String.raw`找不到AI文件：C:\supply\data\客户新品.ai`,
      job_error: "包装源文件不存在：/Users/operator/Desktop/客户新品.ai",
      job_kind: "mockup",
      job_status: "succeeded",
    });
    for (const [index, role] of (["admin", "reviewer", "viewer"] as const).entries()) {
      const sess = issueSessionForTest("路人", role, `ou_mockup_acl_${index}`);
      const res = await app.request("/api/mockups/aaaaaaaaaaaa", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(res.status, 200);
      const detailText = await res.text();
      assert.doesNotMatch(detailText, /C:\\|\/Users\/|客户新品\.ai/);

      const list = await app.request("/api/mockups", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(list.status, 200);
      const listText = await list.text();
      assert.match(listText, /aaaaaaaaaaaa/);
      assert.doesNotMatch(listText, /C:\\|\/Users\/|客户新品\.ai/);
    }
  });

  it("keeps structure previews out of the list while returning them from the detail endpoint", async () => {
    const id = "abababababab";
    seedStructurePreviewJob(id, "ou_preview_summary_owner");
    for (const [index, role] of (["admin", "reviewer", "viewer"] as const).entries()) {
      const sess = issueSessionForTest("路人", role, `ou_preview_summary_reader_${index}`);
      const list = await app.request("/api/mockups", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(list.status, 200);
      const rows = (await list.json()) as Array<Record<string, unknown>>;
      const row = rows.find((item) => item.id === id);
      assert.ok(row);
      assert.equal(Object.hasOwn(row, "structure_preview"), false);

      const detail = await app.request(`/api/mockups/${id}`, {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(detail.status, 200);
      const body = (await detail.json()) as Record<string, unknown>;
      assert.equal(Object.hasOwn(body, "structure_preview"), true);
      assert.deepEqual(body.structure_preview, {
        faces: [{
          id: "proposal-face-0001",
          bounds_mm: [0, 0, 30, 50],
          centroid_mm: [15, 25],
          rectangular: true,
        }],
        net_proposals: [],
        page_size_mm: [210, 297],
      });
    }
  });

  it("lets every logged-in role read another owner's mockup result file", async () => {
    seedOwnedFile("bbbbbbbbbbbb", "glb", "box.glb", Buffer.from("glTF"), "ou_mockup_file_owner");
    for (const [index, role] of (["admin", "reviewer", "viewer"] as const).entries()) {
      const sess = issueSessionForTest("路人", role, `ou_mockup_file_acl_${index}`);
      const res = await app.request("/api/mockups/bbbbbbbbbbbb/files/glb", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(res.status, 200);
      assert.equal(Buffer.from(await res.arrayBuffer()).toString(), "glTF");
    }
  });

  it("GET mockup id that is not a tid is 400", async () => {
    const sess = issueSessionForTest("审稿", "reviewer", "ou_mockup_bad_id");
    const res = await app.request("/api/mockups/..%2fsecret", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 400);
  });

  it("GET missing mockup is 404", async () => {
    const sess = issueSessionForTest("审稿", "reviewer", "ou_mockup_get_xx");
    const res = await app.request("/api/mockups/ffffffffffff", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 404);
  });

  it("owner can delete a mockup; stranger cannot", async () => {
    saveMockup({
      id: "dddddddddddd",
      status: "failed",
      title: "喷雾",
      created_at: "2026-08-20T00:00:02Z",
      files: [],
      owner: "魏炜",
      job_kind: "mockup",
      job_status: "failed",
    });
    const stranger = issueSessionForTest("路人", "reviewer", "ou_mockup_del_no");
    const denied = await app.request("/api/mockups/dddddddddddd", {
      method: "DELETE",
      headers: { authorization: `Bearer ${stranger.token}` },
    });
    assert.equal(denied.status, 403);
    const owner = issueSessionForTest("魏炜", "admin", "ou_mockup_del_ok");
    const ok = await app.request("/api/mockups/dddddddddddd", {
      method: "DELETE",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(ok.status, 200);
    const retried = await app.request("/api/mockups/dddddddddddd", {
      method: "DELETE",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(retried.status, 200);
    assert.equal(((await retried.json()) as { already_deleted?: boolean }).already_deleted, true);
    const gone = await app.request("/api/mockups/dddddddddddd", {
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(gone.status, 404);
  });

  it("refuses to delete a running mockup", async () => {
    saveMockup({
      id: "eeeeeeeeeeee",
      status: "running",
      title: "跑着",
      created_at: "2026-08-20T00:00:03Z",
      files: [],
      owner: "魏炜",
      job_kind: "mockup",
      job_status: "running",
    });
    const owner = issueSessionForTest("魏炜", "admin", "ou_mockup_del_run");
    const res = await app.request("/api/mockups/eeeeeeeeeeee", {
      method: "DELETE",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(res.status, 409);
  });
});

describe("mockup structure artwork preview", () => {
  it("serves the preview to another logged-in worker without granting confirmation", async () => {
    const id = "facefeed0001";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(dir, { recursive: true });
    const preview = join(dir, "structure_preview.png");
    writeFileSync(preview, PNG_MAGIC);
    saveMockup({
      id,
      status: "review_required",
      created_at: "2026-08-27T00:00:00Z",
      files: [],
      owner: "ou_preview_owner",
      job_kind: "mockup",
      job_status: "waiting_input",
      structure_engine: "v2",
      structure_status: "review_required",
      structure_artwork_preview_path: preview,
    });
    const owner = issueSessionForTest("管理员", "admin", "ou_preview_owner");
    const own = await app.request(`/api/mockups/${id}/structure-preview`, {
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get("content-type"), "image/png");
    assert.equal(own.headers.get("cache-control"), "private, no-cache");
    assert.match(own.headers.get("etag") || "", /^W\/"/);
    assert.deepEqual(Buffer.from(await own.arrayBuffer()), PNG_MAGIC);
    const cached = await app.request(`/api/mockups/${id}/structure-preview`, {
      headers: { authorization: `Bearer ${owner.token}`, "if-none-match": own.headers.get("etag") || "" },
    });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get("etag"), own.headers.get("etag"));

    const stranger = issueSessionForTest("其他审核员", "reviewer", "ou_preview_other");
    const shared = await app.request(`/api/mockups/${id}/structure-preview`, {
      headers: { authorization: `Bearer ${stranger.token}` },
    });
    assert.equal(shared.status, 200);
    assert.deepEqual(Buffer.from(await shared.arrayBuffer()), PNG_MAGIC);
  });

  it("keeps the pre-selection artwork available after a selected layer is hidden", async () => {
    const id = "facefeed0002";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(dir, { recursive: true });
    const currentPreview = join(dir, "structure_preview.png");
    const inputPreview = join(dir, "structure-input-preview.png");
    const currentBytes = Buffer.concat([PNG_MAGIC, Buffer.from("current")]);
    const inputBytes = Buffer.concat([PNG_MAGIC, Buffer.from("before-selection")]);
    writeFileSync(currentPreview, currentBytes);
    writeFileSync(inputPreview, inputBytes);
    saveMockup({
      id,
      status: "review_required",
      created_at: "2026-09-01T00:00:00Z",
      files: [],
      owner: "ou_input_preview_owner",
      job_kind: "mockup",
      job_status: "waiting_input",
      structure_engine: "v2",
      structure_status: "review_required",
      structure_artwork_preview_path: currentPreview,
      structure_input_preview_path: inputPreview,
    });
    const viewer = issueSessionForTest("审核员", "reviewer", "ou_input_preview_viewer");
    const response = await app.request(`/api/mockups/${id}/structure-input-preview`, {
      headers: { authorization: `Bearer ${viewer.token}` },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("etag") || "", /^W\/"/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), inputBytes);
    const cached = await app.request(`/api/mockups/${id}/structure-input-preview`, {
      headers: { authorization: `Bearer ${viewer.token}`, "if-none-match": response.headers.get("etag") || "" },
    });
    assert.equal(cached.status, 304);
  });
});

describe("publicMockup", () => {
  it("drops disk paths from files", () => {
    const out = publicMockup({
      id: "m1",
      status: "done",
      created_at: "2026-08-20T00:00:00Z",
      files: [{ key: "glb", path: "/secret/data/mockups/m1/box.glb", name: "box.glb" }],
      structure_status: "review_required",
      structure_code: "structure_face_mapping_incomplete",
      structure_message: "请选择完整盒型的正面和朝向。",
      structure_resolution_path: "/secret/data/mockups/m1/structure_resolution.json",
      structure_sidecar_path: "/secret/data/mockups/m1/structure.json",
      structure_artwork_path: "/secret/data/mockups/m1/artwork.pdf",
    });
    assert.equal(out.id, "m1");
    assert.deepEqual(out.files, [{ key: "glb", name: "box.glb" }]);
    assert.equal(JSON.stringify(out).includes("/secret/"), false);
    assert.equal("path" in out.files[0], false);
    assert.equal(out.structure_status, "review_required");
    assert.equal(JSON.stringify(out).includes("structure_resolution.json"), false);
  });
});

describe("mockup structure input http", () => {
  it("inlines sanitized layer preview on GET detail and keeps it off the list", async () => {
    const id = "abababababa1";
    const { candidateIds } = seedStructureInputJob(id, "ou_preview_get");
    const resolutionPath = join(DATA_DIR, "mockups", id, "structure_resolution.json");
    const resolution = JSON.parse(readFileSync(resolutionPath, "utf8"));
    resolution.input_candidates.preview = {
      schema: "illustrator-layer-preview/1",
      page_size_points: [160, 90],
      layers: [{
        candidate_id: candidateIds[0],
        paths: [{
          closed: false,
          points: [[10, 20, 10, 20, 10, 20], [40, 60, 40, 60, 40, 60]],
        }],
        truncated: false,
      }],
    };
    writeFileSync(resolutionPath, JSON.stringify(resolution));

    const reviewer = issueSessionForTest("路人", "reviewer", "ou_preview_get");
    const hidden = await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${reviewer.token}` },
    });
    assert.equal(hidden.status, 200);
    const hiddenBody = (await hidden.json()) as { structure_input?: unknown };
    assert.equal(hiddenBody.structure_input, undefined);

    const sess = issueSessionForTest("管理员", "admin", "ou_preview_get_admin");
    const detail = await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(detail.status, 200);
    const body = (await detail.json()) as {
      structure_input?: { preview?: { schema?: string; layers?: unknown[] } };
    };
    assert.equal(body.structure_input?.preview?.schema, "illustrator-layer-preview/1");
    assert.equal(body.structure_input?.preview?.layers?.length, 1);

    const list = await app.request("/api/mockups", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    const rows = (await list.json()) as Array<Record<string, unknown>>;
    const row = rows.find((item) => item.id === id);
    assert.ok(row);
    assert.equal(Object.hasOwn(row, "structure_input"), false);
  });

  it("lets administrators preview a process plate even when there are no structural layers", async () => {
    const id = "abababababa2";
    const { dir } = seedStructureInputJob(id, "ou_plate_only_owner", []);
    const path = join(dir, "structure_resolution.json");
    const resolution = JSON.parse(readFileSync(path, "utf8"));
    const name = "哑油";
    const plateId = `preview-plate-${createHash("sha256").update(`${STRUCTURE_TEST_SHA}\0${name}`).digest("hex").slice(0, 16)}`;
    const plate = { id: plateId, name };
    resolution.input_candidates.preview_plates = [plate];
    resolution.input_candidates.preview = {
      schema: "illustrator-layer-preview/1", page_size_points: [160, 90],
      layers: [{ candidate_id: plateId, paths: platePaths, truncated: false }],
    };
    writeFileSync(path, JSON.stringify(resolution));

    const admin = issueSessionForTest("管理员", "admin", "ou_plate_only_admin");
    const headers = { authorization: `Bearer ${admin.token}`, "content-type": "application/json" };
    const detail = await app.request(`/api/mockups/${id}`, { headers });
    assert.equal(detail.status, 200);
    const { structure_input: input } = await detail.json();
    assert.deepEqual(input.proposal_layers, []);
    assert.deepEqual(input.preview_plates, [plate]);
    assert.deepEqual(input.preview.layers[0].paths, platePaths);
    assert.equal(input.image_url, `/api/mockups/${id}/structure-input-preview`);
    const submit = await app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST", headers, body: JSON.stringify({ candidate_ids: [plateId] }),
    });
    assert.equal(submit.status, 400);
  });

  it("bounds the small selection body before parsing JSON", async () => {
    const admin = issueSessionForTest("管理员", "admin", "ou_structure_input_limit");
    const oversized = JSON.stringify({
      candidate_ids: ["proposal-layer-0000000000000000"],
      padding: "x".repeat(16 * 1024),
    });
    const response = await app.request("/api/mockups/feed3000feed/structure/input", {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: oversized,
    });

    assert.equal(response.status, 413);
    assert.equal(
      ((await response.json()) as { code?: string }).code,
      "packaging_structure_selection_too_large",
    );
  });

  it("does not expose local paths when preparing the selection fails", async () => {
    const id = "feed4000feed";
    const { artworkPreview, candidateId } = seedStructureInputJob(id, "ou_structure_input_error_owner");
    rmSync(artworkPreview);
    mkdirSync(artworkPreview);
    const admin = issueSessionForTest("管理员", "admin", "ou_structure_input_error_admin");
    const response = await app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({ candidate_ids: [candidateId] }),
    });
    const body = (await response.json()) as { code?: string; detail?: string };

    assert.equal(response.status, 500);
    assert.equal(body.code, "packaging_structure_selection_failed");
    assert.equal(JSON.stringify(body).includes(DATA_DIR), false);
    assert.equal(JSON.stringify(body).includes(artworkPreview), false);
  });

  it("lets an admin submit current candidate ids and resumes the same job", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const id = "feed1000feed";
    const ownerId = "ou_structure_input_owner";
    const readonlyLayers = ["专色印刷", "激凹", "击凹", "击凸", "哑油", "垫白", "丝印", "注塑", "漏银", "烫雅银"];
    const { candidateId, candidateIds, dir } = seedStructureInputJob(id, ownerId, ["结构线", ...readonlyLayers]);
    const denied = await app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ candidate_ids: [candidateId] }),
    });
    assert.equal(denied.status, 401);

    const reviewer = issueSessionForTest("审稿", "reviewer", "ou_structure_input_reviewer");
    const reviewerDenied = await app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${reviewer.token}`, "content-type": "application/json" },
      body: JSON.stringify({ candidate_ids: [candidateId] }),
    });
    assert.equal(reviewerDenied.status, 403);

    const admin = issueSessionForTest("管理员", "admin", "ou_structure_input_admin");
    const detail = await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.deepEqual((await detail.json()).structure_input.proposal_layers.map(({ name }: { name: string }) => name), ["结构线", ...readonlyLayers]);
    for (const readOnlyId of candidateIds.slice(1)) {
      const rejected = await app.request(`/api/mockups/${id}/structure/input`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify({ candidate_ids: [candidateId, readOnlyId] }),
      });
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).code, "packaging_structure_selection_invalid");
    }
    assert.equal(readMockupFromDisk(id)?.job_status, "waiting_input");
    const forged = await app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({ candidate_ids: ["proposal-layer-0000000000000000"] }),
    });
    assert.equal(forged.status, 400);
    assert.equal(
      ((await forged.json()) as { code?: string }).code,
      "packaging_structure_selection_invalid",
    );

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    setJobsTestHooks({
      runStructure: async () => {
        await runGate;
        return { code: 1, stdout: "", stderr: "synthetic stop", timedOut: false };
      },
    });
    try {
      const selected = await app.request(`/api/mockups/${id}/structure/input`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify({ candidate_ids: [candidateId] }),
      });
      assert.equal(selected.status, 200);
      const body = (await selected.json()) as {
        id?: string;
        status?: string;
        job_status?: string;
        structure_status?: string;
      };
      assert.equal(body.id, id);
      assert.equal(body.status, "running");
      assert.equal(body.job_status, "running");
      assert.equal(body.structure_status, "analyzing");

      const files = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as { manifest_path?: string };
      const manifest = JSON.parse(readFileSync(files.manifest_path || "", "utf8"));
      assert.deepEqual(manifest.products[0].proposal_layers, ["结构线"]);
      assert.equal(manifest.products[0].proposal_source_sha256, STRUCTURE_TEST_SHA);

      const responseLostRetry = await app.request(`/api/mockups/${id}/structure/input`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify({ candidate_ids: [candidateId] }),
      });
      assert.equal(responseLostRetry.status, 200);
    } finally {
      releaseRun();
      await new Promise<void>((resolve) => setImmediate(resolve));
      resetJobsTestHooks();
    }
  });

  it("retries the visible subset of historical layers and rejects a replay after the next attempt", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const id = "feed6000feed";
    const { candidateId, dir } = seedStructureInputJob(id, "ou_structure_retry_owner", ["刀版", "表格"]);
    const previous = readMockupFromDisk(id);
    assert.ok(previous);
    saveMockup({ ...previous, structure_input_selection_ids: [candidateId] });
    const admin = issueSessionForTest("管理员", "admin", "ou_structure_retry_admin");
    const reviewer = issueSessionForTest("审稿", "reviewer", "ou_structure_retry_reviewer");
    const selection = (token: string, payload: object) => app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const candidate_ids = [candidateId];
    const retry = { candidate_ids, retry_started_at: null };
    const ordinary = await selection(admin.token, { candidate_ids });
    assert.equal((await ordinary.json()).job_status, "waiting_input");
    assert.equal((await selection(reviewer.token, retry)).status, 403);
    assert.equal((await selection(admin.token, { ...retry, retry_started_at: "2026-11-24T09:00:00.000Z" })).status, 409);
    assert.equal((await selection(admin.token, { ...retry, candidate_ids: ["proposal-layer-9999999999999999"] })).status, 400);
    saveMockup({ ...previous, structure_input_selection_ids: [candidateId, "proposal-layer-9999999999999999"] });
    const detail = await app.request("/api/mockups/" + id, {
      headers: { authorization: "Bearer " + admin.token },
    });
    assert.deepEqual((await detail.json()).structure_input.selected_ids, candidate_ids);
    assert.equal(readMockupFromDisk(id)?.job_status, "waiting_input");

    let releaseRun!: () => void;
    const runningGate = new Promise<void>((resolve) => { releaseRun = resolve; });
    let starts = 0;
    setJobsTestHooks({
      runStructure: async () => {
        starts += 1;
        await runningGate;
        return {
          code: 1,
          stdout: "",
          timedOut: false,
          stderr: JSON.stringify({
            kind: "structure_resolution",
            structure_status: "review_required",
            code: "structure_box_net_missing",
            resolution_path: join(dir, "structure_resolution.json"),
            details: { source_sha256: STRUCTURE_TEST_SHA },
          }),
        };
      },
    });
    try {
      const admitted = await selection(admin.token, retry);
      assert.equal(admitted.status, 200);
      const running = await admitted.json();
      assert.equal(running.id, id);
      assert.equal(running.job_status, "running");
      assert.equal(running.structure_status, "analyzing");
      const persisted = readMockupFromDisk(id);
      assert.deepEqual(persisted?.structure_input_selection_ids, candidate_ids);

      const repeat = await selection(admin.token, retry);
      assert.equal(repeat.status, 200);
      assert.equal((await repeat.json()).job_started_at, running.job_started_at);
      assert.equal(starts, 1);

      releaseRun();
      const held = await waitMockup(id, true);
      assert.equal(held.job_status, "waiting_input");
      assert.ok(held.job_started_at);
      assert.equal(held.job_finished_at, undefined);
      assert.equal((await selection(admin.token, retry)).status, 409);
      assert.equal(starts, 1);
      assert.equal((await selection(admin.token, { ...retry, retry_started_at: held.job_started_at })).status, 200);
      assert.equal(starts, 2);
    } finally {
      releaseRun();
      await waitMockup(id, true);
      resetJobsTestHooks();
    }
  });

  it("rescans the bound original without old structure overrides and rejects stale replays", async () => {
    const { enqueue, setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const id = "feed7000feed";
    const sourceBytes = "%PDF-1.4\n";
    const sourceHash = createHash("sha256").update(sourceBytes).digest("hex");
    const { candidateId, dir } = seedStructureInputJob(id, "ou_structure_source_owner", ["刀版"], sourceHash);
    const previous = readMockupFromDisk(id);
    assert.ok(previous?.source_path && previous.manifest_path && previous.structure_resolution_path);
    const startedAt = "2026-11-24T09:00:00.000Z";
    const oldManifest = JSON.parse(readFileSync(previous.manifest_path, "utf8"));
    Object.assign(oldManifest.products[0], {
      proposal_layers: ["刀版"],
      proposal_source_sha256: sourceHash,
      structure_sidecar: join(dir, "stale.structure.json"),
      artwork_pdf: join(dir, "stale.pdf"),
    });
    writeFileSync(previous.manifest_path, JSON.stringify(oldManifest));
    const admin = issueSessionForTest("管理员", "admin", "ou_structure_source_admin");
    const reviewer = issueSessionForTest("审稿", "reviewer", "ou_structure_source_reviewer");
    const submit = (payload: object, token = admin.token) => app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const rescan = { mode: "source", retry_started_at: startedAt };
    const detail = async (token = admin.token) => (await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    const blockerId = "feed7000bee1";
    const { dir: blockerDir } = seedStructureInputJob(blockerId, "ou_structure_source_owner");
    const blocker = readMockupFromDisk(blockerId);
    assert.ok(blocker);
    const blockerGate = pendingWorkerStop();
    const gate = pendingWorkerStop();
    let starts = 0;
    let submittedProduct: unknown;
    setJobsTestHooks({
      runStructure: async (manifest) => {
        if (dirname(manifest) === blockerDir) return blockerGate.wait();
        starts += 1;
        submittedProduct = JSON.parse(readFileSync(manifest, "utf8")).products[0];
        await gate.wait();
        return {
          code: 1, stdout: "", timedOut: false,
          stderr: JSON.stringify({
            kind: "structure_resolution",
            structure_status: "review_required",
            code: "structure_semantics_missing",
            resolution_path: previous.structure_resolution_path,
            details: { source_sha256: sourceHash },
          }),
        };
      },
    });
    try {
      const attempted = { ...previous, job_started_at: startedAt };
      const selected = { ...attempted, structure_input_selection_ids: [candidateId] };
      saveMockup(attempted);
      assert.equal((await submit(rescan)).status, 409);
      for (const code of ["structure_semantics_missing", "structure_box_net_missing", "structure_open_boundary"]) {
        saveMockup({ ...selected, structure_code: code });
        assert.equal((await detail()).structure_input.source_scan, "available", code);
      }
      assert.equal((await detail(reviewer.token)).structure_input, undefined);
      const originalResolution = readFileSync(previous.structure_resolution_path, "utf8");
      const boundResolution = { structure: { source: { sha256: sourceHash } } };
      writeFileSync(previous.structure_resolution_path, JSON.stringify(boundResolution));
      const withoutCandidates = (await detail()).structure_input;
      assert.deepEqual(withoutCandidates.proposal_layers, []);
      assert.equal(withoutCandidates.source_scan, "available");
      writeFileSync(previous.structure_resolution_path, JSON.stringify({
        ...boundResolution, topology: { net_proposals: [{ id: "box-net-0001" }] },
      }));
      assert.equal((await detail()).structure_input, undefined);
      assert.equal((await submit(rescan)).status, 409);
      writeFileSync(previous.structure_resolution_path, originalResolution);
      for (const code of ["structure_limit_exceeded", "structure_face_mapping_incomplete", "illustrator_export_error"]) {
        saveMockup({ ...selected, structure_code: code });
        assert.equal((await detail()).structure_input.source_scan, undefined, code);
        assert.equal((await submit(rescan)).status, 409, code);
      }
      saveMockup({ ...selected, structure_code: "structure_box_net_missing" });
      writeFileSync(previous.source_path, "Changed artwork");
      for (const missing of [false, true]) {
        if (missing) rmSync(previous.source_path);
        assert.equal((await detail()).structure_input.source_scan, "unavailable");
        for (const input of [rescan, { candidate_ids: [candidateId], retry_started_at: startedAt }]) {
          const unavailable = await submit(input);
          assert.equal(unavailable.status, 409);
          assert.equal((await unavailable.json()).code, "packaging_structure_source_unavailable");
        }
        assert.equal(readMockupFromDisk(id)?.job_status, "waiting_input");
      }
      writeFileSync(previous.source_path, sourceBytes);

      saveMockup({ ...blocker, status: "queued", job_status: "queued", structure_status: "analyzing" });
      enqueue({ kind: "mockup", id: blockerId });
      const accepted = await submit(rescan);
      assert.equal(accepted.status, 200);
      const queued = await accepted.json();
      assert.equal(queued.id, id);
      assert.equal(queued.job_status, "queued");
      assert.equal(queued.structure_status, "analyzing");
      assert.equal(Object.hasOwn(queued, "structure_input_retry_started_at"), false);
      const persisted = readMockupFromDisk(id);
      assert.equal(persisted?.job_status, "queued");
      assert.deepEqual(persisted?.structure_input_selection_ids, []);
      const queuedDuplicate = await submit(rescan);
      assert.equal(queuedDuplicate.status, 200);
      assert.equal((await queuedDuplicate.json()).job_status, "queued");
      assert.equal((await submit(rescan, reviewer.token)).status, 403);
      assert.equal((await submit({ ...rescan, candidate_ids: [candidateId] })).status, 400);
      assert.equal((await submit({ mode: "source" })).status, 400);
      assert.equal((await submit({ ...rescan, retry_started_at: null })).status, 409);
      assert.equal((await submit({ candidate_ids: [candidateId] })).status, 409);
      assert.equal(starts, 0);

      blockerGate.stop();
      await waitMockup(blockerId);
      const duplicate = await submit(rescan);
      assert.equal(duplicate.status, 200);
      const running = await duplicate.json();
      assert.equal(running.job_status, "running");
      assert.equal(running.job_started_at, readMockupFromDisk(id)?.job_started_at);
      assert.deepEqual(submittedProduct, {
        code: id.slice(0, 8), source_ai: previous.source_path, structure_engine: "v2",
        structure_source_rescan_sha256: sourceHash,
      });
      assert.equal(starts, 1);

      gate.stop();
      const held = await waitMockup(id, true);
      const viewed = await detail();
      assert.equal(viewed.structure_input.source_scan, "attempted");
      assert.deepEqual(viewed.structure_input.selected_ids, []);
      assert.equal(Object.hasOwn(viewed, "structure_input_retry_started_at"), false);
      assert.equal((await submit(rescan)).status, 409);
      assert.equal((await submit({ ...rescan, retry_started_at: held.job_started_at })).status, 409);
      assert.equal(starts, 1);
    } finally {
      blockerGate.stop();
      gate.stop();
      const blockerStatus = readMockupFromDisk(blockerId)?.job_status;
      if (blockerStatus === "running" || blockerStatus === "queued") await waitMockup(blockerId);
      await waitMockup(id, true);
      resetJobsTestHooks();
    }
  });

  it("rescans the bound original after a legacy default knife export exceeds its budget", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const id = "feed7000bee4";
    const { candidateId, dir } = seedStructureInputJob(id, "ou_factory_knife_owner", ["刀版"]);
    const previous = readMockupFromDisk(id);
    assert.ok(previous?.source_path && previous.structure_resolution_path);
    const sourcePath = previous.source_path;
    const resolutionPath = previous.structure_resolution_path;
    const startedAt = "2026-12-10T09:00:00.000Z";
    const illustratorDir = join(dir, "illustrator_semantic");
    mkdirSync(illustratorDir);
    const sidecar = join(illustratorDir, "structure.json");
    const resultPath = join(illustratorDir, "illustrator_result.json");
    const attemptId = "d".repeat(32);
    writeFileSync(resolutionPath, JSON.stringify({
      status: "review_required",
      cache_hit: false,
      code: "structure_limit_exceeded",
      input_candidates: {
        schema: "packaging-structure-input-candidates/2",
        source_sha256: STRUCTURE_TEST_SHA,
        proposal_layers: [{ id: candidateId, name: "刀版", stroke_only_path_count: 3367 }],
        truncated: false,
      },
    }));
    const raw = {
      schema: "packaging-structure/1",
      source: { adapter: "illustrator-stroke-proposal/1", adapter_version: "1.1.0", sha256: STRUCTURE_TEST_SHA },
      vertices: Array.from({ length: 20_001 }, (_, index) => ({ id: `v-${index}`, x: index, y: 0 })),
      edges: Array.from({ length: 16_001 }, (_, index) => ({ id: `e-${index}`, start: `v-${index}`, end: `v-${index + 1}`, assignment: "crease" })),
      validation: {
        status: "review_required",
        errors: ["structure_proposal_requires_confirmation", "structure_face_mapping_incomplete"],
      },
    };
    const exporterResult = {
      success: true,
      attempt_id: attemptId,
      source_ai: sourcePath,
      structure_json: sidecar,
      layers: ["印刷", "刀版", "哑油"],
      proposal_mode: true,
      proposal_path_count: 4000,
      semantic_edge_count: 16_001,
      semantic_errors: raw.validation.errors,
    };
    writeFileSync(join(illustratorDir, "illustrator_input.json"), JSON.stringify({
      attempt_id: attemptId,
      source_ai: sourcePath,
      source_sha256: STRUCTURE_TEST_SHA,
      structure_json: sidecar,
      proposal_layers: [],
      semantic_assignments: {},
    }));
    writeFileSync(resultPath, JSON.stringify(exporterResult));
    saveMockup({
      ...previous,
      job_started_at: startedAt,
      structure_code: "structure_limit_exceeded",
      structure_sidecar_path: sidecar,
    });
    const admin = issueSessionForTest("管理员", "admin", "ou_factory_knife_admin");
    const reviewer = issueSessionForTest("审稿", "reviewer", "ou_factory_knife_reviewer");
    const request = { mode: "source", retry_started_at: startedAt };
    const submit = (payload = request, token = admin.token) => app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const detail = async (token = admin.token) => (await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    const gate = pendingWorkerStop();
    let starts = 0;
    let retryProduct: unknown;
    setJobsTestHooks({
      runStructure: async (manifest) => {
        starts += 1;
        retryProduct = JSON.parse(readFileSync(manifest, "utf8")).products[0];
        await gate.wait();
        return {
          code: 3,
          stdout: "",
          timedOut: false,
          stderr: JSON.stringify({
            kind: "structure_resolution",
            structure_status: "review_required",
            code: "structure_limit_exceeded",
            resolution_path: resolutionPath,
            details: { source_sha256: STRUCTURE_TEST_SHA, structure_sidecar: sidecar },
          }),
        };
      },
    });
    try {
      writeFileSync(sidecar, JSON.stringify({ ...raw, vertices: raw.vertices.slice(1) }));
      assert.equal((await detail()).structure_input?.source_scan, undefined);
      assert.equal((await submit()).status, 409);
      writeFileSync(sidecar, JSON.stringify({ ...raw, source: { ...raw.source, adapter_version: "1.2.0" } }));
      assert.equal((await detail()).structure_input?.source_scan, undefined);
      assert.equal((await submit()).status, 409);
      writeFileSync(sidecar, JSON.stringify({ ...raw, source: { ...raw.source, sha256: "0".repeat(64) } }));
      assert.equal((await detail()).structure_input?.source_scan, undefined);
      assert.equal((await submit()).status, 409);
      writeFileSync(sidecar, JSON.stringify(raw));
      truncateSync(sidecar, 25 * 1024 * 1024 + 1);
      assert.equal((await detail()).structure_input?.source_scan, undefined);
      writeFileSync(sidecar, JSON.stringify(raw));
      writeFileSync(resultPath, JSON.stringify({ ...exporterResult, layers: ["印刷", "刀版", "刀线", "上刀线"] }));
      assert.equal((await detail()).structure_input?.source_scan, undefined);
      assert.equal((await submit()).status, 409);
      writeFileSync(resultPath, JSON.stringify({ ...exporterResult, attempt_id: "e".repeat(32) }));
      assert.equal((await detail()).structure_input?.source_scan, undefined);
      assert.equal((await submit()).status, 409);
      writeFileSync(resultPath, JSON.stringify(exporterResult));
      assert.equal((await detail()).structure_input?.source_scan, "available");
      assert.equal((await detail(reviewer.token)).structure_input, undefined);
      assert.equal((await submit(request, reviewer.token)).status, 403);
      assert.equal((await submit({ ...request, retry_started_at: "stale" })).status, 409);

      for (const missing of [false, true]) {
        if (missing) rmSync(sourcePath);
        else writeFileSync(sourcePath, "Changed artwork");
        assert.equal((await detail()).structure_input?.source_scan, "unavailable");
        const unavailable = await submit();
        assert.equal(unavailable.status, 409);
        assert.equal((await unavailable.json()).code, "packaging_structure_source_unavailable");
      }
      writeFileSync(sourcePath, STRUCTURE_TEST_SOURCE);
      const accepted = await submit();
      assert.equal(accepted.status, 200);
      assert.equal((await accepted.json()).id, id);
      assert.equal((await submit()).status, 200);
      assert.equal(starts, 1);
      assert.deepEqual(retryProduct, {
        code: id.slice(0, 8),
        source_ai: sourcePath,
        structure_engine: "v2",
        structure_source_rescan_sha256: STRUCTURE_TEST_SHA,
      });
      gate.stop();
      const held = await waitMockup(id, true);
      assert.equal((await detail()).structure_input?.source_scan, "attempted");
      assert.equal((await submit({ ...request, retry_started_at: held.job_started_at ?? "" })).status, 409);
      assert.equal(starts, 1);
    } finally {
      gate.stop();
      await waitMockup(id, true);
      resetJobsTestHooks();
    }
  });

  it("permits only a bound legacy default knife path overflow to rescan from unsupported", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const id = "feed7000bee5";
    const { candidateId, dir } = seedStructureInputJob(id, "ou_factory_knife_owner", ["刀线"]);
    const previous = readMockupFromDisk(id);
    assert.ok(previous?.source_path && previous.structure_resolution_path);
    const source = previous.source_path;
    const resolution = previous.structure_resolution_path;
    const startedAt = "2026-12-10T09:00:00.000Z";
    const illustratorDir = join(dir, "illustrator_semantic");
    mkdirSync(illustratorDir);
    const sidecar = join(illustratorDir, "structure.json");
    const resultPath = join(illustratorDir, "illustrator_result.json");
    const attemptId = "a".repeat(32);
    const structure = {
      schema: "packaging-structure/1",
      units: "pt",
      source: { adapter: "illustrator-stroke-proposal/1", adapter_version: "1.1.0", sha256: STRUCTURE_TEST_SHA },
      vertices: [],
      edges: [],
      faces: [],
      folds: [],
      root_face: null,
      validation: {
        status: "review_required",
        errors: ["structure_proposal_requires_confirmation", "structure_limit_exceeded", "structure_semantics_missing", "structure_face_mapping_incomplete"],
        warnings: [],
      },
    };
    writeFileSync(sidecar, JSON.stringify(structure));
    writeFileSync(resolution, JSON.stringify({
      status: "unsupported",
      code: "structure_limit_exceeded",
      cache_hit: false,
      structure: { ...structure, units: "mm" },
      input_candidates: {
        schema: "packaging-structure-input-candidates/2",
        source_sha256: STRUCTURE_TEST_SHA,
        proposal_layers: [{ id: candidateId, name: "刀线", stroke_only_path_count: 4 }],
        truncated: true,
      },
    }));
    writeFileSync(join(illustratorDir, "illustrator_input.json"), JSON.stringify({
      attempt_id: attemptId,
      source_ai: source,
      source_sha256: STRUCTURE_TEST_SHA,
      structure_json: sidecar,
      proposal_layers: [],
      semantic_assignments: {},
    }));
    const exporterResult = {
      success: true,
      attempt_id: attemptId,
      source_ai: source,
      structure_json: sidecar,
      layers: ["印刷", "刀线"],
      proposal_mode: true,
      proposal_path_count: 5001,
      semantic_path_count: 0,
      semantic_edge_count: 0,
      semantic_errors: structure.validation.errors,
    };
    saveMockup({
      ...previous,
      status: "unsupported",
      structure_status: "unsupported",
      structure_code: "structure_limit_exceeded",
      structure_sidecar_path: sidecar,
      job_started_at: startedAt,
    });
    const admin = issueSessionForTest("管理员", "admin", "ou_factory_knife_admin");
    const submit = (payload: object) => app.request(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({ retry_started_at: startedAt, ...payload }),
    });
    const detail = async () => (await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${admin.token}` },
    })).json();
    const gate = pendingWorkerStop();
    let starts = 0;
    setJobsTestHooks({
      runStructure: async () => {
        starts += 1;
        await gate.wait();
        return {
          code: 3,
          stdout: "",
          timedOut: false,
          stderr: JSON.stringify({
            kind: "structure_resolution",
            structure_status: "unsupported",
            code: "structure_limit_exceeded",
            resolution_path: resolution,
            details: { source_sha256: STRUCTURE_TEST_SHA, structure_sidecar: sidecar },
          }),
        };
      },
    });
    try {
      assert.equal((await detail()).structure_input, undefined);
      assert.equal((await submit({ mode: "source" })).status, 409);
      writeFileSync(resultPath, JSON.stringify({ ...exporterResult, proposal_path_count: 5000 }));
      assert.equal((await detail()).structure_input, undefined);
      assert.equal((await submit({ mode: "source" })).status, 409);
      writeFileSync(resultPath, JSON.stringify(exporterResult));
      writeFileSync(sidecar, JSON.stringify({ ...structure, source: { ...structure.source, adapter_version: "1.2.0" } }));
      assert.equal((await detail()).structure_input, undefined);
      assert.equal((await submit({ mode: "source" })).status, 409);
      writeFileSync(sidecar, "{malformed");
      assert.equal((await detail()).structure_input, undefined);
      assert.equal((await submit({ mode: "source" })).status, 409);
      writeFileSync(sidecar, JSON.stringify(structure));
      const unsupported = await detail();
      assert.equal(unsupported.status, "unsupported");
      assert.equal(unsupported.structure_input?.source_scan, "available");
      assert.deepEqual(unsupported.structure_input.proposal_layers, []);
      assert.equal((await submit({ candidate_ids: [candidateId] })).status, 409);
      assert.equal((await submit({ mode: "source" })).status, 200);
      assert.equal((await submit({ mode: "source" })).status, 200);
      assert.equal(starts, 1);
      gate.stop();
      const held = await waitMockup(id, true);
      assert.equal((await detail()).structure_input?.source_scan, "attempted");
      assert.equal((await submit({ mode: "source", retry_started_at: held.job_started_at })).status, 409);
      assert.equal(starts, 1);
    } finally {
      gate.stop();
      await waitMockup(id, true);
      resetJobsTestHooks();
    }
  });

  for (const autoConfirm of [true, false]) {
    const label = autoConfirm ? "automatic confirmation" : "prepared output";
    it("retires structure input replays when " + label + " reaches Blender", async () => {
      const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
      const id = autoConfirm ? "feed7000bee2" : "feed7000bee3";
      const { candidateId, dir } = seedStructureInputJob(id, "ou_structure_rescan_owner", ["刀版"]);
      const previous = readMockupFromDisk(id);
      assert.ok(previous);
      saveMockup({ ...previous, structure_input_selection_ids: [candidateId] });
      const admin = issueSessionForTest("管理员", "admin", "ou_structure_rescan_admin");
      const submit = () => app.request("/api/mockups/" + id + "/structure/input", {
        method: "POST",
        headers: { authorization: "Bearer " + admin.token, "content-type": "application/json" },
        body: JSON.stringify({ mode: "source", retry_started_at: null }),
      });
      const pack = pendingWorkerStop();
      setJobsTestHooks({
        runStructure: async (manifest) => {
          if (!autoConfirm) {
            const next = join(dir, "prepared_manifest.json");
            writeFileSync(next, readFileSync(manifest));
            return { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ prepared_manifest: next }) };
          }
          const resolution = join(dir, "structure_resolution.json");
          const artwork = join(dir, "artwork.pdf");
          writeFileSync(resolution, JSON.stringify(uniqueNetResolution(STRUCTURE_TEST_SHA)));
          writeFileSync(artwork, "%PDF-1.4");
          return {
            code: 3, timedOut: false, stdout: "",
            stderr: JSON.stringify({
              kind: "structure_resolution", structure_status: "review_required",
              code: "structure_face_mapping_incomplete", resolution_path: resolution,
              details: { artwork_pdf: artwork, source_sha256: STRUCTURE_TEST_SHA },
            }),
          };
        },
        confirmStructure: async ({ output }) => {
          writeFileSync(output, "{}");
          return { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ ok: true, sidecar: output }) };
        },
        runPack: pack.wait,
      });
      try {
        assert.equal((await submit()).status, 200);
        for (let attempt = 0; attempt < 100 && readMockupFromDisk(id)?.job_stage !== "render_pdf"; attempt++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(readMockupFromDisk(id)?.structure_status, "ready");
        assert.equal(readMockupFromDisk(id)?.job_stage, "render_pdf");
        const stale = await submit();
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).code, "packaging_structure_selection_stale");
      } finally {
        pack.stop();
        const latest = readMockupFromDisk(id);
        if (latest?.job_status === "running" || latest?.job_status === "queued") await waitMockup(id);
        resetJobsTestHooks();
      }
    });
  }

  it("rechecks the current job after a slow request body instead of applying a stale selection", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const id = "feed2000feed";
    const { candidateIds } = seedStructureInputJob(id, "ou_structure_input_race_owner");
    const admin = issueSessionForTest("管理员", "admin", "ou_structure_input_race_admin");
    let releaseBody!: () => void;
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller) {
        releaseBody = () => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ candidate_ids: [candidateIds[1]] })));
          controller.close();
        };
      },
    });
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    setJobsTestHooks({
      runStructure: async () => {
        await runGate;
        return { code: 1, stdout: "", stderr: "synthetic stop", timedOut: false };
      },
    });
    try {
      const slowRequest = app.request(new Request(
        `http://localhost/api/mockups/${id}/structure/input`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
          body: slowBody,
          duplex: "half",
        } as RequestInit & { duplex: "half" },
      ));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const selected = await app.request(`/api/mockups/${id}/structure/input`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify({ candidate_ids: [candidateIds[0]] }),
      });
      assert.equal(selected.status, 200);

      releaseBody();
      const stale = await slowRequest;
      assert.equal(stale.status, 409);
      assert.equal(
        ((await stale.json()) as { code?: string }).code,
        "packaging_structure_selection_stale",
      );
    } finally {
      releaseRun();
      await new Promise<void>((resolve) => setImmediate(resolve));
      resetJobsTestHooks();
    }
  });
});

describe("mockup structure confirmation http", () => {
  it("rejects an anonymous structure confirmation before touching the job", async () => {
    const id = "faceac100001";
    saveMockup({
      id,
      status: "review_required",
      created_at: "2026-08-27T00:00:00Z",
      files: [],
      owner: "ou_structure_owner",
      job_kind: "mockup",
      job_status: "waiting_input",
      structure_engine: "v2",
      structure_status: "review_required",
    });
    const res = await app.request(`/api/mockups/${id}/structure`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        anchor: { proposal_id: "box-net-0001", front_face_id: "proposal-face-0001", quarter_turns: 0 },
      }),
    });
    assert.equal(res.status, 401);
  });

  it("rejects every malformed structure anchor before invoking the worker", async () => {
    const id = "faceba000002";
    saveMockup({
      id,
      status: "review_required",
      created_at: "2026-08-27T00:00:01Z",
      files: [],
      owner: "ou_structure_admin",
      job_kind: "mockup",
      job_status: "waiting_input",
      structure_engine: "v2",
      structure_status: "review_required",
    });
    const admin = issueSessionForTest("魏炜", "admin", "ou_structure_admin");
    const invalidBodies = [
      {},
      { faces: Array.from({ length: 6 }, (_, index) => ({ id: `face-${index}`, role: "front", quarter_turns: 0 })) },
      { anchor: { proposal_id: "raw-rectangle-10", front_face_id: "proposal-face-0001", quarter_turns: 0 } },
      { anchor: { proposal_id: "box-net-0001", front_face_id: "", quarter_turns: 0 } },
      { anchor: { proposal_id: "box-net-0001", front_face_id: "../escape", quarter_turns: 0 } },
      { anchor: { proposal_id: "box-net-0001", front_face_id: "proposal-face-0001", quarter_turns: true } },
      { anchor: { proposal_id: "box-net-0001", front_face_id: "proposal-face-0001", quarter_turns: "1" } },
      { anchor: { proposal_id: "box-net-0001", front_face_id: "proposal-face-0001", quarter_turns: 4 } },
    ];
    for (const invalidBody of invalidBodies) {
      const res = await app.request(`/api/mockups/${id}/structure`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify(invalidBody),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { detail?: string };
      assert.match(String(body.detail || ""), /完整盒型.*正面|完整盒型、正面或方向/);
    }
  });

  it("serializes confirmation at the HTTP boundary and releases the lock after worker failure", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const {
      setConfirmPackagingStructureTestHook,
      resetConfirmPackagingStructureTestHook,
    } = await import("./workers.js");
    const id = "facecc000003";
    const ownerId = "ou_structure_serial";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(dir, { recursive: true });
    const source = join(dir, "source.ai");
    const resolution = join(dir, "structure_resolution.json");
    const artwork = join(dir, "artwork.pdf");
    const manifest = join(dir, "manifest.json");
    writeFileSync(source, "%PDF-1.4\n");
    writeFileSync(resolution, "{}");
    writeFileSync(artwork, "%PDF-1.4\n");
    writeFileSync(manifest, JSON.stringify({ products: [{}] }));
    saveMockup({
      id,
      status: "review_required",
      created_at: "2026-08-27T00:00:02Z",
      files: [],
      owner: ownerId,
      job_kind: "mockup",
      job_status: "waiting_input",
      structure_engine: "v2",
      structure_status: "review_required",
      source_path: source,
      manifest_path: manifest,
      structure_resolution_path: resolution,
      structure_artwork_path: artwork,
    });
    const admin = issueSessionForTest("魏炜", "admin", ownerId);
    const request = () => app.request(`/api/mockups/${id}/structure`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        anchor: { proposal_id: "box-net-0123456789abcdef", front_face_id: "proposal-face-0001", quarter_turns: 0 },
      }),
    });
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    setJobsTestHooks({
      runPack: async () => ({ code: 1, stdout: "", stderr: "synthetic stop", timedOut: false }),
    });
    setConfirmPackagingStructureTestHook(async (options) => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
        return {
          code: 1,
          stdout: "",
          stderr: '{"code":"structure_fold_graph_invalid","message":"盒型不能闭合"}',
          timedOut: false,
        };
      }
      if (calls === 2) {
        return {
          code: 1,
          stdout: "",
          stderr: '{"code":"structure_confirmation_stale","message":"完整盒型已失效，请重新识别"}',
          timedOut: false,
        };
      }
      if (calls === 3) {
        return {
          code: 1,
          stdout: "",
          stderr: '{"code":"structure_source_mismatch","message":"源稿已变化，请重新识别结构"}',
          timedOut: false,
        };
      }
      if (calls === 4) {
        return {
          code: 1,
          stdout: "",
          stderr: "synthetic worker crash without result json",
          timedOut: false,
        };
      }
      writeFileSync(options.output, "{}");
      return {
        code: 0,
        stdout: `${JSON.stringify({ ok: true, sidecar: options.output })}\n`,
        stderr: "",
        timedOut: false,
      };
    });
    try {
      const firstPending = request();
      while (calls === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const overlapping = await request();
      assert.equal(overlapping.status, 409);
      assert.match(String(((await overlapping.json()) as { detail?: string }).detail || ""), /正在确认/);
      assert.equal(calls, 1);

      releaseFirst();
      const failed = await firstPending;
      assert.equal(failed.status, 422);
      assert.equal(
        ((await failed.json()) as { code?: string }).code,
        "structure_fold_graph_invalid",
      );
      assert.equal(calls, 1);

      const staleFailure = await request();
      assert.equal(staleFailure.status, 409);
      assert.equal(
        ((await staleFailure.json()) as { code?: string }).code,
        "structure_confirmation_stale",
      );
      assert.equal(calls, 2);

      const sourceMismatch = await request();
      assert.equal(sourceMismatch.status, 409);
      assert.equal(
        ((await sourceMismatch.json()) as { code?: string }).code,
        "structure_source_mismatch",
      );
      assert.equal(calls, 3);

      const operationalFailure = await request();
      assert.equal(operationalFailure.status, 500);
      assert.equal(
        ((await operationalFailure.json()) as { code?: string }).code,
        "worker_exit_1",
      );
      assert.equal(calls, 4);

      const retried = await request();
      assert.equal(retried.status, 200);
      assert.equal(calls, 5);

      const responseLostRetry = await request();
      assert.equal(responseLostRetry.status, 200);
      assert.equal(calls, 5);
      assert.equal(((await responseLostRetry.json()) as { structure_status?: string }).structure_status, "ready");
    } finally {
      releaseFirst();
      resetConfirmPackagingStructureTestHook();
      resetJobsTestHooks();
    }
  });

  it("lets an admin rotate the front on a finished mockup without re-running Illustrator", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const {
      setConfirmPackagingStructureTestHook,
      resetConfirmPackagingStructureTestHook,
    } = await import("./workers.js");
    const id = "facedd000004";
    const ownerId = "ou_structure_rotate";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(dir, { recursive: true });
    const source = join(dir, "source.ai");
    const resolution = join(dir, "structure_resolution.json");
    const artwork = join(dir, "artwork.pdf");
    const preview = join(dir, "structure_preview.png");
    const manifest = join(dir, "manifest.json");
    const sourceBytes = "%PDF-1.4\n";
    const sourceHash = createHash("sha256").update(sourceBytes).digest("hex");
    const currentResolution = uniqueNetResolution(sourceHash);
    currentResolution.structure.source.page_size = [210, 210];
    const withPlates = { ...currentResolution, input_candidates: processCandidates(sourceHash, [210, 210]) };
    writeFileSync(source, sourceBytes);
    writeFileSync(resolution, JSON.stringify(withPlates));
    writeFileSync(artwork, "%PDF-1.4\n");
    writeFileSync(preview, flatFront);
    writeFileSync(manifest, JSON.stringify({ products: [{}] }));
    saveMockup({
      id,
      status: "done",
      created_at: "2026-09-02T00:00:03Z",
      files: [],
      owner: ownerId,
      job_kind: "mockup",
      job_status: "succeeded",
      structure_engine: "v2",
      structure_status: "ready",
      source_path: source,
      manifest_path: manifest,
      structure_resolution_path: resolution,
      structure_artwork_path: artwork,
      structure_artwork_preview_path: preview,
      structure_source_sha256: sourceHash,
    });
    let structureCalls = 0;
    let packCalls = 0;
    let confirmCalls = 0;
    setJobsTestHooks({
      runStructure: async () => {
        structureCalls += 1;
        return { code: 1, stdout: "", stderr: "should not re-identify", timedOut: false };
      },
      runPack: async () => {
        packCalls += 1;
        return { code: 1, stdout: "", stderr: "synthetic blender stop", timedOut: false };
      },
    });
    setConfirmPackagingStructureTestHook(async (options) => {
      confirmCalls += 1;
      writeFileSync(options.output, "{}");
      return {
        code: 0,
        stdout: `${JSON.stringify({ ok: true, sidecar: options.output })}\n`,
        stderr: "",
        timedOut: false,
      };
    });
    try {
      const reviewer = issueSessionForTest("审稿", "reviewer", ownerId);
      const readAsReviewer = async () => (await app.request(`/api/mockups/${id}`, {
        headers: { authorization: `Bearer ${reviewer.token}` },
      })).json();
      const detail = await readAsReviewer();
      assert.equal(detail.structure_input, undefined);
      assert.deepEqual(detail.front_artwork_layers?.process_plates, [{ name: "击凹版", paths: platePaths }]);
      writeFileSync(resolution, JSON.stringify({ ...currentResolution, input_candidates: processCandidates(sourceHash, [210, 297]) }));
      assert.equal((await readAsReviewer()).front_artwork_layers, undefined);
      writeFileSync(resolution, JSON.stringify(withPlates));
      const flatOnCarton = await app.request(`/api/mockups/${id}/structure`, {
        method: "POST",
        headers: { authorization: `Bearer ${reviewer.token}`, "content-type": "application/json" },
        body: JSON.stringify({ flat_face: "front" }),
      });
      assert.equal(flatOnCarton.status, 409);
      const denied = await app.request(`/api/mockups/${id}/structure`, {
        method: "POST",
        headers: { authorization: `Bearer ${reviewer.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          anchor: { proposal_id: "box-net-0123456789abcdef", front_face_id: "proposal-face-0002", quarter_turns: 1 },
        }),
      });
      assert.equal(denied.status, 200);
      assert.equal(confirmCalls, 0);

      const admin = issueSessionForTest("魏炜", "admin", ownerId);
      const rotated = await app.request(`/api/mockups/${id}/structure`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          anchor: { proposal_id: "box-net-0123456789abcdef", front_face_id: "proposal-face-0002", quarter_turns: 1 },
        }),
      });
      assert.equal(rotated.status, 200);
      assert.equal(confirmCalls, 1);
      assert.equal(structureCalls, 0);
      const body = (await rotated.json()) as { structure_status?: string; status?: string };
      assert.equal(body.structure_status, "ready");
      assert.ok(body.status === "queued" || body.status === "running" || body.status === "done");
      for (let index = 0; index < 50 && packCalls === 0; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(packCalls, 1);
    } finally {
      resetConfirmPackagingStructureTestHook();
      resetJobsTestHooks();
    }
  });
});

describe("mockup post", { concurrency: false }, () => {
  it("publishes the six rendered print faces and their ZIP when a new V2 job finishes", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const env = { BLENDER_EXECUTABLE: process.env.BLENDER_EXECUTABLE, ILLUSTRATOR_EXECUTABLE: process.env.ILLUSTRATOR_EXECUTABLE };
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    const faces = ["front", "back", "left", "right", "top", "bottom"];
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGMwdgn9D8IMMAYAO7QHLXLeR4wAAAAASUVORK5CYII=", "base64");
    setJobsTestHooks({
      runStructure: async (manifest) => ({
        code: 0,
        stdout: JSON.stringify({ success: true, prepared_manifest: manifest }),
        stderr: "",
        timedOut: false,
      }),
      runPack: async (manifest) => {
        const { output_root, products } = JSON.parse(readFileSync(manifest, "utf8")) as {
          output_root: string;
          products: [{ code: string }];
        };
        const project = join(output_root, products[0].code);
        const assets = join(project, "assets");
        mkdirSync(assets, { recursive: true });
        for (const face of faces) writeFileSync(join(assets, `panel_${face}.png`), png);
        writeFileSync(join(project, "box_front_right_white.png"), png);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_new");
      const receipt = await stageAi(sess.token);
      const start = await startMockup(sess.token, receipt);
      assert.equal(start.status, 200);
      const { id } = (await start.json()) as { id: string };
      const request = (suffix = "") => app.request(`/api/mockups/${id}${suffix}`, {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      const detail = async () => {
        const response = await request();
        assert.equal(response.status, 200);
        return await response.json() as { status: string; files: Array<{key: string}>; print_faces_zip: { status: string } };
      };
      let done = await detail();
      for (let attempt = 0; done.status !== "done" && attempt < 100; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5));
        done = await detail();
      }
      assert.equal(done.status, "done");
      assert.equal(done.print_faces_zip.status, "ready");
      assert.deepEqual(done.files.map(file => file.key).sort(), [...faces.map(face => `read_${face}`), "white_a"].sort());
      for (const face of faces) {
        const response = await request(`/files/read_${face}`);
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
      }
      const response = await request("/files/print_faces_zip");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/zip");
      const updatedPath = join(DATA_DIR, "mockups", id, "assets", "panel_bottom.png");
      rmSync(updatedPath);
      const zip = Buffer.from(await response.arrayBuffer());
      assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
      assert.equal(zip.readUInt16LE(zip.length - 12), faces.length);
      let localOffset = 0;
      for (const face of faces) {
        assert.equal(zip.readUInt32LE(localOffset), 0x04034b50);
        const nameBytes = zip.readUInt16LE(localOffset + 26);
        const name = zip.subarray(localOffset + 30, localOffset + 30 + nameBytes);
        assert.equal(name.toString("utf8"), `panel_${face}.png`);
        const contentStart = localOffset + 30 + nameBytes;
        assert.deepEqual(zip.subarray(contentStart, contentStart + png.length), png);
        localOffset = contentStart + png.length + 16;
      }
      assert.equal((await request("/files/print_faces_zip")).status, 404);
    } finally {
      resetJobsTestHooks();
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("routes every new web mockup through V2 without a legacy fallback", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    setJobsTestHooks({
      runStructure: async () => ({
        code: 1,
        stdout: "",
        stderr: '{"error":"test stop"}',
        timedOut: false,
      }),
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_v2_only");
      const receipt = await stageAi(sess.token);
      const res = await startMockup(sess.token, receipt);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { id?: string; structure_engine?: string };
      assert.ok(body.id);
      assert.equal(body.structure_engine, "v2");
      const manifest = JSON.parse(
        readFileSync(join(DATA_DIR, "mockups", body.id, "manifest.json"), "utf8"),
      ) as {
        illustrator?: { enabled?: boolean; application?: string };
        products?: Array<{ structure_engine?: string }>;
      };
      assert.deepEqual(manifest.illustrator, {
        enabled: true,
        application: process.execPath,
      });
      assert.equal(manifest.products?.[0]?.structure_engine, "v2");
    } finally {
      resetJobsTestHooks();
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("finishes one face automatically and confirms two-face flat pouches without Blender", async () => {
    const { notificationSnapshot, queueSnapshot, setJobsTestHooks, resetJobsTestHooks, setJobsLiveForTest } = await import("./jobs.js");
    const env = {
      BLENDER_EXECUTABLE: process.env.BLENDER_EXECUTABLE,
      ILLUSTRATOR_EXECUTABLE: process.env.ILLUSTRATOR_EXECUTABLE,
      PATH: process.env.PATH,
    };
    delete process.env.BLENDER_EXECUTABLE;
    process.env.PATH = "/tmp/beian-no-blender-bin";
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    let faceCount = 1;
    let preflightCalls = 0;
    let renderCalls = 0;
    const notified: string[] = [];
    setJobsTestHooks({
      runStructure: async manifest => {
        preflightCalls++;
        return flatPouchPreflight(manifest, faceCount, faceCount === 2 ? flatBack : undefined);
      },
      runPack: async () => {
        renderCalls++;
        return { code: 1, timedOut: false, stdout: "", stderr: "unexpected Blender" };
      },
      notify: async ({ tid, ok }) => {
        if (ok) notified.push(tid);
        return { ok: true };
      },
    });
    setJobsLiveForTest("blender", "other-job");
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_flat_pouch_owner");
      const headers = { authorization: `Bearer ${sess.token}`, "content-type": "application/json" };
      const title = `${"A".repeat(45)}面膜单片`;
      const sourceFilename = "26H11A-单片面膜.ai";
      for (faceCount of [1, 2]) {
        const start = await startMockup(sess.token, await stageAi(sess.token, sourceFilename), title);
        assert.equal(start.status, 200);
        const { id } = await start.json() as { id: string };
        let job = await waitMockup(id, true);
        const request = (suffix = "", body?: object) => app.request(`/api/mockups/${id}${suffix}`, {
          headers,
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
        if (faceCount === 2) {
          assert.equal(job.status, "review_required");
          assert.equal(job.job_status, "waiting_input");
          assert.equal(job.structure_status, "review_required");
          assert.equal(job.structure_code, "structure_face_mapping_incomplete");
          assert.equal(job.job_finished_at, undefined);
          assert.equal(notified.includes(id), false);
          assert.equal(queueSnapshot().illustrator.running, 0);
          assert.equal(queueSnapshot().blender.queued, 0);
          const pending = await (await request()).json();
          assert.equal(pending.display_status, "mockup_awaiting_front");
          assert.equal(pending.structure_input, undefined);
          assert.equal(pending.structure_preview, undefined);
          assert.equal(pending.flat_pouch_front_face, undefined);
          assert.deepEqual(pending.flat_pouch_preview, {
            image_url: `/api/mockups/${id}/structure-preview`,
            page_size_mm: [200, 200],
            faces: [
              { id: "front", points_mm: flatPouchOutline(50) },
              { id: "back", points_mm: flatPouchOutline(150) },
            ],
          });
          assert.deepEqual(pending.front_artwork_layers, {
            page_size_points: [200, 200].map(mm => mm * 72 / 25.4),
            process_plates: [{ name: "击凹版", paths: platePaths }],
          });
          assert.doesNotMatch(JSON.stringify(pending), /preview-plate-|structure_resolution_path|structure_source_sha256|source_path/);
          assert.deepEqual(Buffer.from(await (await request("/structure-preview")).arrayBuffer()), flatFront);
          assert.equal((await request("/structure-input-preview")).status, 404);
          const noSession = await app.request(`/api/mockups/${id}/structure`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ flat_face: "back" }),
          });
          assert.equal(noSession.status, 401);
          const anchor = { proposal_id: "box-net-0001", front_face_id: "proposal-face-0001" };
          assert.equal((await request("/structure", { flat_face: "left" })).status, 400);
          assert.equal((await request("/structure", { flat_face: "back", anchor })).status, 400);
          assert.equal((await request("/structure", { anchor })).status, 409);

          assert.ok(job.structure_artwork_preview_path && job.source_path && job.structure_resolution_path);
          const resolution = JSON.parse(readFileSync(job.structure_resolution_path, "utf8"));
          const damaged = structuredClone(resolution);
          damaged.flat_pouch[1].pop();
          const changedSource = Buffer.concat([readFileSync(job.source_path), Buffer.from("changed")]);
          for (const [path, invalid] of [
            [job.structure_artwork_preview_path, PNG_MAGIC],
            [job.source_path, changedSource],
            [job.structure_resolution_path, Buffer.from(JSON.stringify(damaged))],
          ] as const) {
            const original = readFileSync(path);
            writeFileSync(path, invalid);
            const damagedDetail = await (await request()).json();
            assert.equal(damagedDetail.display_status, "mockup_failed");
            assert.equal(damagedDetail.flat_pouch_preview, undefined);
            assert.equal((await request("/structure-preview")).status, 404);
            assert.equal((await request("/structure", { flat_face: "back" })).status, 409);
            assert.equal(readMockupFromDisk(id)?.job_status, "waiting_input");
            writeFileSync(path, original);
          }
          const confirmed = await request("/structure", { flat_face: "back" });
          assert.equal(confirmed.status, 200);
          const completed = await confirmed.json();
          assert.equal(completed.flat_pouch_front_face, "back");
          assert.equal(completed.flat_pouch_preview, undefined);
          assert.equal((await request("/structure-preview")).status, 404);
          const repeat = await request("/structure", { flat_face: "back" });
          assert.equal(repeat.status, 200);
          assert.equal((await repeat.json()).job_finished_at, completed.job_finished_at);
          assert.equal((await request("/structure", { flat_face: "front" })).status, 409);
          job = await waitMockup(id);
        } else {
          assert.equal((await request("/structure", { flat_face: "front" })).status, 409);
        }
        assert.equal(job.status, "done");
        assert.equal(job.job_status, "succeeded");
        assert.equal(job.structure_status, "ready");
        assert.equal(job.flat_pouch_faces, faceCount);
        assert.ok(job.job_finished_at);
        assert.equal(job.job_stage, undefined);
        assert.equal(queueSnapshot().illustrator.running, 0);
        assert.equal(notified.filter(tid => tid === id).length, 1);
        const root = join(DATA_DIR, "mockups", id);
        const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
        assert.equal(Object.hasOwn(manifest, "blender_executable"), false);
        assert.equal(manifest.products[0].title, title);
        assert.equal(manifest.products[0].display_name, title.slice(0, 40));
        assert.equal(manifest.products[0].source_filename, sourceFilename);
        assert.match(basename(manifest.products[0].source_ai), /^26H11A-_+\.ai$/);
        const expected = faceCount === 1 ? ["read_front"] : ["read_front", "read_back"];
        assert.deepEqual(job.files.map(file => file.key), expected);

        const assets = join(root, "assets");
        for (const face of ["left", "right", "top", "bottom", ...(faceCount === 1 ? ["back"] : [])]) {
          writeFileSync(join(assets, `panel_${face}.png`), flatBack);
        }
        const oldWhite = join(root, "box_front_right_white.png");
        writeFileSync(oldWhite, flatBack);
        saveMockup({ ...job, files: [...job.files, { key: "white_a", name: basename(oldWhite), path: oldWhite }] });
        const detail = await (await request()).json();
        const list = await (await app.request("/api/mockups", { headers })).json() as Array<typeof detail>;
        const summary = list.find(row => row.id === id);
        for (const view of [detail, summary]) {
          assert.equal(view?.flat_pouch_faces, faceCount);
          assert.deepEqual(view?.files.map((file: { key: string }) => file.key), expected);
        }
        assert.equal(detail.print_faces_zip.status, "unavailable");
        assert.equal(detail.flat_pouch_front_face, faceCount === 2 ? "back" : undefined);
        assert.equal(detail.unfolded_print.status, "unavailable");
        assert.equal(detail.can_repair_print_faces, false);
        assert.equal(detail.can_relight_studio, false);
        assert.equal(detail.render_generation_capabilities.history.allowed, false);
        for (const key of expected) {
          const response = await request(`/files/${key}`);
          assert.equal(response.status, 200);
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), key === "read_front" ? flatFront : flatBack);
        }
        for (const key of ["read_left", "white_a", "print_faces_zip", "unfolded_print", ...(faceCount === 1 ? ["read_back"] : [])]) {
          assert.equal((await request(`/files/${key}`)).status, 404);
        }
        for (const route of ["print-faces", "unfolded-print", "relight", "studio-downloads"]) {
          assert.equal((await request(`/${route}`, {})).status, 409);
        }
        assert.equal((await request("/render-generations")).status, 409);
        assert.equal((await request("/render-generations", {
          mode: "legacy_relight",
          client_request_id: "mockup-http-flat",
          source_generation_id: "g0-legacy-original",
          expected_current_generation_id: "g0-legacy-original",
        })).status, 409);
        assert.equal((await request("/render-generations/g0-legacy-original/activate", {
          expected_current_generation_id: "g0-legacy-original",
        })).status, 409);
        assert.equal((await request("/files/read_front?generation_id=g0-legacy-original")).status, 409);
        assert.equal(readMockupFromDisk(id)?.print_faces_request, undefined);
        assert.equal(readMockupFromDisk(id)?.unfolded_print_request, undefined);
      }
      assert.equal(preflightCalls, 2);
      assert.equal(renderCalls, 0);
      assert.equal(queueSnapshot().blender.queued, 0);
      assert.equal(notificationSnapshot().active, 0);
    } finally {
      resetJobsTestHooks();
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("fails incomplete, corrupt or invalid flat preflight output and retries it as preflight", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    const broken = Buffer.from(flatBack);
    broken[broken.length - 5] ^= 1;
    let faces: unknown = 2;
    let back: Buffer | undefined;
    let preview = flatFront;
    let renderCalls = 0;
    setJobsTestHooks({
      runStructure: async manifest => flatPouchPreflight(manifest, faces, back, preview),
      runPack: async () => {
        renderCalls++;
        return { code: 1, timedOut: false, stdout: "", stderr: "unexpected Blender" };
      },
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_flat_pouch_failed");
      for (const failure of ["missing", "corrupt", "invalid count", "preview corrupt"]) {
        faces = failure === "invalid count" ? "2" : 2;
        back = failure === "missing" ? undefined : failure === "corrupt" ? broken : flatBack;
        preview = failure === "preview corrupt" ? broken : flatFront;
        const response = await startMockup(sess.token, await stageAi(sess.token));
        assert.equal(response.status, 200);
        const { id } = await response.json() as { id: string };
        const job = await waitMockup(id);
        assert.equal(job.status, "failed");
        assert.equal(job.flat_pouch_faces, undefined);
        assert.match(job.job_error || "", failure === "invalid count" ? /无效的袋片面数/ : /片装平面图缺失或损坏/);
        assert.equal(job.structure_status, "analyzing");
        assert.deepEqual(publicMockup(job).files, []);

        faces = 2;
        back = flatBack;
        preview = flatFront;
        const retry = await app.request(`/api/mockups/${id}/retry`, {
          method: "POST",
          headers: { authorization: `Bearer ${sess.token}` },
        });
        assert.equal(retry.status, 200);
        const retried = await waitMockup(id, true);
        assert.equal(retried.status, "review_required");
        assert.equal(retried.flat_pouch_faces, 2);
      }
      assert.equal(renderCalls, 0);
    } finally {
      resetJobsTestHooks();
      if (prevAi === undefined) delete process.env.ILLUSTRATOR_EXECUTABLE;
      else process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
    }
  });

  it("returns 412 when Illustrator is missing for .ai", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    delete process.env.ILLUSTRATOR_EXECUTABLE;
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_post_ai412");
      const receipt = await stageAi(sess.token);
      const res = await startMockup(sess.token, receipt);
      assert.equal(res.status, 412);
      const body = (await res.json()) as { detail?: string };
      assert.match(String(body.detail || ""), /Illustrator/);
    } finally {
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("keeps the receipt when the Windows Session 1 Illustrator agent is offline", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_agent_offline");
      const receipt = await stageAi(sess.token);
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });

      const res = await startMockup(sess.token, receipt);
      assert.equal(res.status, 412);
      const body = (await res.json()) as { detail?: string };
      assert.match(String(body.detail || ""), /桌面代理未在线/);

      const pending = await app.request("/api/uploads", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(pending.status, 200);
      const rows = (await pending.json()) as { id?: string; phase?: string }[];
      assert.equal(rows.some((row) => row.id === receipt && row.phase === "ready"), true);
    } finally {
      if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("returns a diagnostic 412 and keeps the receipt when the Windows agent heartbeat is stale", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    mkdirSync(join(DATA_DIR, "runtime"), { recursive: true });
    writeFileSync(ILLUSTRATOR_AGENT_HEARTBEAT, JSON.stringify({
      protocol: ILLUSTRATOR_AGENT_PROTOCOL,
      pid: 24068,
      session_id: 1,
      user: "HANGZHOU\\Administrator",
      user_sid: "S-1-5-21-1000-500",
      pipe: ILLUSTRATOR_AGENT_PIPE,
      state: "idle",
      updated_at: new Date(Date.now() - 30_001).toISOString(),
      last_code: "illustrator_unavailable",
      script_sha256: ILLUSTRATOR_AGENT_SCRIPT_SHA256,
      release_version: ILLUSTRATOR_AGENT_RELEASE_VERSION,
    }));
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_agent_stale");
      const receipt = await stageAi(sess.token, "stale-agent.ai");
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });

      const res = await startMockup(sess.token, receipt);
      assert.equal(res.status, 412);
      const body = (await res.json()) as { detail?: string };
      assert.match(String(body.detail || ""), /心跳已停止/);

      const pending = await app.request("/api/uploads", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(pending.status, 200);
      const rows = (await pending.json()) as { id?: string; phase?: string }[];
      assert.equal(rows.some((row) => row.id === receipt && row.phase === "ready"), true);
    } finally {
      rmSync(ILLUSTRATOR_AGENT_HEARTBEAT, { force: true });
      if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("refuses start without a receipt", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_noreceipt");
      const res = await startMockup(sess.token, "");
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code?: string; detail?: string };
      assert.equal(body.code, "upload_receipt_expired");
      assert.match(String(body.detail || ""), /上传已过期/);
    } finally {
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("does not start mockup from an excel+pdf receipt", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_wrongkind");
      const fd = new FormData();
      fd.append("excel", new File([Buffer.from("PK\x03\x04xxxx")], "a.xlsx"));
      fd.append("pdf", new File([Buffer.from("%PDF-1.4\n%")], "a.pdf"));
      const up = await app.request("/api/uploads", {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
        body: fd,
      });
      const staged = (await up.json()) as { receipt?: string };
      const res = await startMockup(sess.token, String(staged.receipt || ""));
      assert.equal(res.status, 400);
    } finally {
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("uses team read access instead of display-name ownership for mockups", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    const occupied = pendingWorkerStop();
    setJobsTestHooks({
      runStructure: occupied.wait,
      runPack: occupied.wait,
    });
    try {
      const owner = issueSessionForTest("同名", "reviewer", "ou_mock_same_a");
      const receipt = await stageAi(owner.token);
      const start = await startMockup(owner.token, receipt);
      assert.equal(start.status, 200);
      const job = (await start.json()) as { id?: string };
      const other = issueSessionForTest("同名", "reviewer", "ou_mock_same_b");
      const shared = await app.request(`/api/mockups/${job.id}`, {
        headers: { authorization: `Bearer ${other.token}` },
      });
      assert.equal(shared.status, 200);
      const list = await app.request("/api/mockups", {
        headers: { authorization: `Bearer ${other.token}` },
      });
      const rows = (await list.json()) as { id?: string }[];
      assert.equal(rows.some((j) => j.id === job.id), true);
    } finally {
      occupied.stop();
      await new Promise<void>((resolve) => setImmediate(resolve));
      resetJobsTestHooks();
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("rejects a post with no file", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_post_nofile");
      const fd = new FormData();
      fd.set("note", "no-file");
      const res = await app.request("/api/uploads", {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
        body: fd,
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { detail?: string };
      assert.match(String(body.detail || ""), /没有文件/);
    } finally {
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("rejects PDF", async () => {
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_post_pdf");
      const fd = new FormData();
      fd.set("file", new File([Buffer.from("%PDF-1.4\n")], "art.pdf", { type: "application/pdf" }));
      const res = await app.request("/api/uploads", {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
        body: fd,
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { detail?: string };
      assert.match(String(body.detail || ""), /\.ai/);
    } finally {
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });

  it("returns queued or running before the pack worker finishes", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const prevBin = process.env.BLENDER_EXECUTABLE;
    const prevAi = process.env.ILLUSTRATOR_EXECUTABLE;
    process.env.BLENDER_EXECUTABLE = process.execPath;
    process.env.ILLUSTRATOR_EXECUTABLE = process.execPath;
    const occupied = pendingWorkerStop();
    setJobsTestHooks({
      runStructure: occupied.wait,
      runPack: occupied.wait,
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_post_ok");
      const receipt = await stageAi(sess.token);
      const started = Date.now();
      const res = await startMockup(sess.token, receipt);
      const elapsed = Date.now() - started;
      assert.equal(res.status, 200);
      assert.ok(elapsed < 2000, `mockup POST waited ${elapsed}ms`);
      const body = (await res.json()) as {
        id?: string;
        status?: string;
        job_status?: string;
        job_pid?: number;
      };
      assert.ok(body.job_status === "queued" || body.job_status === "running");
      assert.ok(body.status === "queued" || body.status === "running");
      assert.equal("job_pid" in body, false);
      assert.ok(body.id);
      const manifest = JSON.parse(
        readFileSync(join(DATA_DIR, "mockups", body.id, "manifest.json"), "utf8"),
      ) as { illustrator?: { enabled?: boolean; application?: string } };
      assert.deepEqual(manifest.illustrator, {
        enabled: true,
        application: process.execPath,
      });

      // The upload receipt is the idempotency token. Even two near-simultaneous
      // start requests must converge on one mockup rather than turning the
      // second click into a misleading "upload expired" failure.
      const concurrentReceipt = await stageAi(sess.token, "concurrent.ai");
      const [firstConcurrent, secondConcurrent] = await Promise.all([
        startMockup(sess.token, concurrentReceipt),
        startMockup(sess.token, concurrentReceipt),
      ]);
      assert.equal(firstConcurrent.status, 200);
      assert.equal(secondConcurrent.status, 200);
      const firstConcurrentBody = (await firstConcurrent.json()) as { id?: string };
      const secondConcurrentBody = (await secondConcurrent.json()) as { id?: string };
      assert.ok(firstConcurrentBody.id);
      assert.equal(secondConcurrentBody.id, firstConcurrentBody.id);

      // 服务端若已建单但响应丢了，重试同一回执应命中原单；恢复不再依赖此刻的本机工具探测。
      delete process.env.BLENDER_EXECUTABLE;
      delete process.env.ILLUSTRATOR_EXECUTABLE;
      const retry = await startMockup(sess.token, receipt);
      assert.equal(retry.status, 200);
      const retried = (await retry.json()) as { id?: string; source_receipt?: string };
      assert.equal(retried.id, (body as { id?: string }).id);
      assert.equal("source_receipt" in retried, false);
    } finally {
      occupied.stop();
      await new Promise<void>((resolve) => setImmediate(resolve));
      resetJobsTestHooks();
      if (prevBin !== undefined) process.env.BLENDER_EXECUTABLE = prevBin;
      else delete process.env.BLENDER_EXECUTABLE;
      if (prevAi !== undefined) process.env.ILLUSTRATOR_EXECUTABLE = prevAi;
      else delete process.env.ILLUSTRATOR_EXECUTABLE;
    }
  });
});

describe("mockup file bytes", () => {
  it("rejects a white png that is not a PNG", async () => {
    seedOwnedFile("aa11aa11aa11", "white_a", "front_right_white.png", Buffer.from("not-png!!"));
    seedOwnedFile("aa11aa11aa12", "white_a", "short.png", Buffer.from("short"));
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_png_bad");
    const bad = await app.request("/api/mockups/aa11aa11aa11/files/white_a", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(bad.status, 415);
    const body = (await bad.json()) as { detail?: string };
    assert.match(String(body.detail || ""), /不是 PNG/);
    const short = await app.request("/api/mockups/aa11aa11aa12/files/white_a", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(short.status, 415);
  });

  it("serves a real white png inline with UTF-8 filename", async () => {
    seedOwnedFile("bb22bb22bb22", "white_a", "白底正面_front_right.png", PNG_MAGIC);
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_png_ok");
    const res = await app.request("/api/mockups/bb22bb22bb22/files/white_a", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "private, no-cache");
    assert.match(res.headers.get("etag") || "", /^W\/"/);
    const disp = res.headers.get("content-disposition") || "";
    assert.match(disp, /^inline;/);
    assert.match(disp, /filename="_____front_right.png"/);
    assert.match(disp, /filename\*=UTF-8''%E7%99%BD%E5%BA%95%E6%AD%A3%E9%9D%A2_front_right\.png/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
    const again = await app.request("/api/mockups/bb22bb22bb22/files/white_a", {
      headers: { authorization: `Bearer ${sess.token}`, "if-none-match": res.headers.get("etag") || "" },
    });
    assert.equal(again.status, 304);
  });

  it("sends glb and pdf uncompressed with Content-Length while JSON lists still gzip", async () => {
    const glbBytes = Buffer.concat([Buffer.from("glTF"), Buffer.alloc(8192, 7)]);
    seedOwnedFile("ee55ee55ee55", "glb", "big.glb", glbBytes);
    const pdfBytes = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(4096, 32)]);
    seedOwnedFile("ee55ee55ee56", "sheet", "big_sheet.pdf", pdfBytes);
    for (let i = 0; i < 20; i++) seedOwnedFile(`ee55ee55e${String(i).padStart(3, "0")}`, "glb", "row.glb", Buffer.from("glTF"));
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_gzip");
    const headers = { authorization: `Bearer ${sess.token}`, "accept-encoding": "gzip, deflate" };
    const glb = await app.request("/api/mockups/ee55ee55ee55/files/glb", { headers });
    assert.equal(glb.status, 200);
    assert.equal(glb.headers.get("content-encoding"), null);
    assert.equal(glb.headers.get("content-length"), String(glbBytes.length));
    assert.match(glb.headers.get("etag") || "", /^W\/"/);
    assert.deepEqual(Buffer.from(await glb.arrayBuffer()), glbBytes);
    const head = await app.request("/api/mockups/ee55ee55ee55/files/glb", { method: "HEAD", headers });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(glbBytes.length));
    assert.equal(await head.text(), "");
    const pdf = await app.request("/api/mockups/ee55ee55ee56/files/sheet", { headers });
    assert.equal(pdf.headers.get("content-encoding"), null);
    assert.equal(pdf.headers.get("content-length"), String(pdfBytes.length));
    await pdf.arrayBuffer();
    const list = await app.request("/api/mockups", { headers });
    assert.equal(list.status, 200);
    assert.equal(list.headers.get("content-encoding"), "gzip");
    await list.arrayBuffer();
  });

  it("serves glb inline and ppt as attachment", async () => {
    seedOwnedFile("cc33cc33cc33", "glb", 'box"side.glb', Buffer.from("glTF"));
    seedOwnedFile("dd44dd44dd44", "ppt", "deck.pptx", Buffer.from("PK"));
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_disp");
    const glb = await app.request("/api/mockups/cc33cc33cc33/files/glb", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(glb.status, 200);
    assert.equal(glb.headers.get("content-type"), "model/gltf-binary");
    assert.match(glb.headers.get("content-disposition") || "", /^inline;/);
    assert.match(glb.headers.get("content-disposition") || "", /filename="boxside.glb"/);
    const ppt = await app.request("/api/mockups/dd44dd44dd44/files/ppt", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(ppt.status, 200);
    assert.match(ppt.headers.get("content-type") || "", /presentationml/);
    assert.match(ppt.headers.get("content-disposition") || "", /^attachment;/);
  });

  it("serves the sheet pdf as application/pdf", async () => {
    seedOwnedFile("aa77aa77aa77", "sheet", "26F23A_white_sheet.pdf", Buffer.from("%PDF-1.4"));
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_pdf");
    const res = await app.request("/api/mockups/aa77aa77aa77/files/sheet?download=1", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.match(res.headers.get("content-disposition") || "", /^attachment;/);
  });

  it("refuses leftover ai-raster labeled as white_a even if it is a PNG", async () => {
    seedOwnedFile("ff66ff66ff66", "white_a", "ai-raster.png", PNG_MAGIC);
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_old_white");
    const res = await app.request("/api/mockups/ff66ff66ff66/files/white_a", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 415);
  });

  it("forces attachment when download=1 so preview URLs stay inline", async () => {
    seedOwnedFile("ee55ee55ee55", "white_a", "front_right_white.png", PNG_MAGIC);
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_dl");
    const preview = await app.request("/api/mockups/ee55ee55ee55/files/white_a", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.match(preview.headers.get("content-disposition") || "", /^inline;/);
    const dl = await app.request("/api/mockups/ee55ee55ee55/files/white_a?download=1", {
      headers: {
        authorization: `Bearer ${sess.token}`,
        "if-none-match": preview.headers.get("etag") || "",
      },
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("cache-control"), "private, no-store");
    assert.match(dl.headers.get("content-disposition") || "", /^attachment;/);
    assert.ok((await dl.arrayBuffer()).byteLength > 0);
  });

  it("serves an on-disk panel png as read_front even when job.files omitted it", async () => {
    const id = "ab12ab12ab12";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "panel_front.png"), PNG_MAGIC);
    writeFileSync(join(dir, "box.glb"), Buffer.from("glTF"));
    writeFileSync(join(dir, "26H06A_x_front_right_white.png"), PNG_MAGIC);
    writeFileSync(join(dir, "26H06A_x_back_left_white.png"), PNG_MAGIC);
    saveMockup({
      id,
      status: "done",
      created_at: "2026-09-02T00:00:04Z",
      files: [
        { key: "glb", path: join(dir, "box.glb"), name: "box.glb" },
        { key: "white_a", path: join(dir, "26H06A_x_front_right_white.png"), name: "26H06A_x_front_right_white.png" },
        { key: "white_b", path: join(dir, "26H06A_x_back_left_white.png"), name: "26H06A_x_back_left_white.png" },
      ],
      owner: "籽烨",
      job_kind: "mockup",
      job_status: "succeeded",
    });
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_read_face");
    const listed = await app.request(`/api/mockups/${id}`, {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as { files?: Array<{ key: string; name: string }> };
    assert.equal(body.files?.some((f) => f.key === "read_front" && f.name === "panel_front.png"), true);
    assert.equal(body.files?.some((f) => f.key === "white_a" && f.name.includes("front_right")), true);
    assert.equal(body.files?.some((f) => f.key === "white_b" && f.name.includes("back_left")), true);
    const res = await app.request(`/api/mockups/${id}/files/read_front`, {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.match(res.headers.get("content-disposition") || "", /^inline;/);
  });

  it("rejects a leftover raster labeled as read_front", async () => {
    seedOwnedFile("cd34cd34cd34", "read_front", "ai-raster.png", PNG_MAGIC);
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_read_bad");
    const res = await app.request("/api/mockups/cd34cd34cd34/files/read_front", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 404);
  });

  it("rejects a panel png that is not a PNG with the print-face message", async () => {
    const id = "ee12ee12ee12";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "panel_front.png"), Buffer.from("not-png!!"));
    saveMockup({
      id,
      status: "done",
      created_at: "2026-09-02T00:00:04Z",
      files: [{ key: "read_front", path: join(dir, "assets", "panel_front.png"), name: "panel_front.png" }],
      owner: "籽烨",
      job_kind: "mockup",
      job_status: "succeeded",
    });
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_read_magic");
    const res = await app.request(`/api/mockups/${id}/files/read_front`, {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 415);
    const body = (await res.json()) as { detail?: string };
    assert.match(String(body.detail || ""), /印刷面图坏了/);
    assert.doesNotMatch(String(body.detail || ""), /白底图坏了/);
  });

  it("keeps print-face preview inline and only attaches on download=1", async () => {
    const id = "ab56ab56ab56";
    const dir = join(DATA_DIR, "mockups", id);
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "panel_front.png"), PNG_MAGIC);
    saveMockup({
      id,
      status: "done",
      created_at: "2026-09-02T00:00:04Z",
      files: [{ key: "read_front", path: join(dir, "assets", "panel_front.png"), name: "panel_front.png" }],
      owner: "籽烨",
      job_kind: "mockup",
      job_status: "succeeded",
    });
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_read_dl");
    const preview = await app.request("/api/mockups/ab56ab56ab56/files/read_front", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get("content-disposition") || "", /^inline;/);
    const dl = await app.request("/api/mockups/ab56ab56ab56/files/read_front?download=1", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("content-type"), "image/png");
    assert.match(dl.headers.get("content-disposition") || "", /^attachment;/);
  });
});

describe("mockup retry http", { concurrency: false }, () => {
  it("requeues a failed job that still has the source on disk", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    setJobsTestHooks({
      runPack: async () => ({ code: 1, stdout: "", stderr: "stop", timedOut: false }),
    });
    try {
      const id = "aa11bb22cc99";
      const dir = join(DATA_DIR, "mockups", id);
      mkdirSync(dir, { recursive: true });
      const source = join(dir, "art.ai");
      writeFileSync(source, "%PDF-1.4\n");
      saveMockup({
        id,
        status: "failed",
        title: "喷雾",
        created_at: "2026-08-20T00:00:02Z",
        files: [],
        owner: "ou_mockup_retry_ok",
        source_path: source,
        job_kind: "mockup",
        job_status: "failed",
        job_error: "打样中断",
        error: "打样中断",
        structure_engine: "v2",
        structure_status: "ready",
      });
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_mockup_retry_ok");
      const res = await app.request(`/api/mockups/${id}/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status?: string; structure_status?: string };
      assert.ok(body.status === "queued" || body.status === "running");
      assert.equal(body.structure_status, "ready");
    } finally {
      resetJobsTestHooks();
    }
  });

  it("refuses another account and already-done jobs", async () => {
    saveMockup({
      id: "bb22cc33dd44",
      status: "done",
      created_at: "2026-08-20T00:00:03Z",
      files: [],
      owner: "ou_mockup_retry_done",
      job_kind: "mockup",
      job_status: "succeeded",
    });
    const owner = issueSessionForTest("籽烨", "reviewer", "ou_mockup_retry_done");
    const done = await app.request("/api/mockups/bb22cc33dd44/retry", {
      method: "POST",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(done.status, 409);
    saveMockup({
      id: "cc33dd44ee55",
      status: "failed",
      created_at: "2026-08-20T00:00:04Z",
      files: [],
      owner: "ou_mockup_retry_own",
      job_kind: "mockup",
      job_status: "failed",
    });
    const stranger = issueSessionForTest("路人", "reviewer", "ou_mockup_retry_no");
    const denied = await app.request("/api/mockups/cc33dd44ee55/retry", {
      method: "POST",
      headers: { authorization: `Bearer ${stranger.token}` },
    });
    assert.equal(denied.status, 403);
    const anon = await app.request("/api/mockups/cc33dd44ee55/retry", { method: "POST" });
    assert.equal(anon.status, 401);
    const viewer = issueSessionForTest("只看", "viewer", "ou_mockup_retry_view");
    const forbidden = await app.request("/api/mockups/cc33dd44ee55/retry", {
      method: "POST",
      headers: { authorization: `Bearer ${viewer.token}` },
    });
    assert.equal(forbidden.status, 403);
  });
});

function resolvedPackagingPayload() {
  return {
    status: "ready",
    cache_hit: false,
    resolved: {
      schema: "resolved-packaging-job/3",
      dimensions_mm: { width: 30, depth: 20, height: 50 },
      faces: {
        front: {},
        back: {},
        left: {},
        right: {},
        top: {},
        bottom: {},
      },
    },
  };
}

function seedPrintFaceJob(
  id: string,
  owner: string,
  opts: {
    status?: "done" | "failed" | "running" | "queued" | "review_required";
    faces?: Array<"front" | "back" | "left" | "right">;
    artwork?: boolean;
    resolved?: boolean;
    engine?: "v2";
  } = {},
) {
  const dir = join(DATA_DIR, "mockups", id);
  mkdirSync(join(dir, "assets"), { recursive: true });
  const artwork = join(dir, "artwork.pdf");
  const resolution = join(dir, "structure_resolution.json");
  if (opts.artwork !== false) writeFileSync(artwork, "%PDF-1.4\n");
  if (opts.resolved !== false) writeFileSync(resolution, JSON.stringify(resolvedPackagingPayload()));
  for (const face of opts.faces || []) {
    writeFileSync(join(dir, "assets", `panel_${face}.png`), PNG_MAGIC);
  }
  const status = opts.status || "done";
  saveMockup({
    id,
    status,
    created_at: "2026-09-03T00:00:00Z",
    files: (opts.faces || []).map((face) => ({
      key: `read_${face}`,
      path: join(dir, "assets", `panel_${face}.png`),
      name: `panel_${face}.png`,
    })),
    owner,
    job_kind: "mockup",
    job_status: status === "done" ? "succeeded" : status === "failed" ? "failed" : status === "review_required" ? "waiting_input" : status,
    structure_engine: opts.engine === undefined ? "v2" : opts.engine,
    structure_status: status === "review_required" ? "review_required" : "ready",
    structure_artwork_path: opts.artwork === false ? undefined : artwork,
    structure_resolution_path: opts.resolved === false ? undefined : resolution,
  });
  return { dir, artwork, resolution };
}

function writeRequiredFaces(assets: string) {
  mkdirSync(assets, { recursive: true });
  for (const face of ["front", "back", "left", "right"] as const) {
    writeFileSync(join(assets, `panel_${face}.png`), PNG_MAGIC);
  }
}

async function waitPrintFaces(id: string) {
  const { readMockupFromDisk } = await import("./mockup.js");
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    const job = readMockupFromDisk(id)!;
    if (job.print_faces_request?.status === "succeeded" || job.print_faces_request?.status === "failed") return job;
  }
  throw new Error("补印刷面未结束");
}

describe("mockup print-faces http", { concurrency: false }, () => {
  it("GET detail returns can_repair without paths; list does not scan", async () => {
    seedPrintFaceJob("aa01aa01aa01", "ou_pf_get");
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_get");
    const detail = await app.request("/api/mockups/aa01aa01aa01", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(detail.status, 200);
    const body = (await detail.json()) as Record<string, unknown>;
    assert.equal(body.can_repair_print_faces, true);
    assert.equal(body.status, "done");
    assert.equal(JSON.stringify(body).includes("artwork.pdf"), false);
    assert.equal(JSON.stringify(body).includes("structure_resolution"), false);
    assert.equal(JSON.stringify(body).includes(DATA_DIR), false);
    const list = await app.request("/api/mockups", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(list.status, 200);
    const rows = (await list.json()) as Array<Record<string, unknown>>;
    const row = rows.find((item) => item.id === "aa01aa01aa01");
    assert.ok(row);
    assert.equal("can_repair_print_faces" in (row || {}), false);
  });

  it("GET detail is false when source is missing", async () => {
    seedPrintFaceJob("aa02aa02aa02", "ou_pf_nosrc", { artwork: false, resolved: false });
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_nosrc");
    const detail = await app.request("/api/mockups/aa02aa02aa02", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    const body = (await detail.json()) as { can_repair_print_faces?: boolean };
    assert.equal(body.can_repair_print_faces, false);
  });

  it("POST writes four read faces and keeps status done", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    seedPrintFaceJob("aa03aa03aa03", "ou_pf_ok");
    setJobsTestHooks({
      runPrintFaceRepair: async (opts) => {
        writeRequiredFaces(opts.assets);
        return { code: 0, stdout: '{"ok":true}', stderr: "", timedOut: false };
      },
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_ok");
      const res = await app.request("/api/mockups/aa03aa03aa03/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(res.status, 202);
      await waitPrintFaces("aa03aa03aa03");
      const detail = await app.request("/api/mockups/aa03aa03aa03", { headers: { authorization: `Bearer ${sess.token}` } });
      const body = (await detail.json()) as {
        status?: string;
        can_repair_print_faces?: boolean;
        files?: Array<{ key: string }>;
      };
      assert.equal(body.status, "done");
      assert.equal(body.can_repair_print_faces, false);
      const keys = new Set((body.files || []).map((file) => file.key));
      assert.equal(keys.has("read_front"), true);
      assert.equal(keys.has("read_back"), true);
      assert.equal(keys.has("read_left"), true);
      assert.equal(keys.has("read_right"), true);
    } finally {
      resetJobsTestHooks();
    }
  });

  it("POST with all four valid faces is 200 and does not recrop", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    seedPrintFaceJob("aa04aa04aa04", "ou_pf_idem", {
      faces: ["front", "back", "left", "right"],
    });
    let called = 0;
    setJobsTestHooks({
      runPrintFaceRepair: async () => {
        called += 1;
        return { code: 1, stdout: "", stderr: "should not recrop", timedOut: false };
      },
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_idem");
      const res = await app.request("/api/mockups/aa04aa04aa04/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status?: string; can_repair_print_faces?: boolean };
      assert.equal(body.status, "done");
      assert.equal(body.can_repair_print_faces, false);
      assert.equal(called, 0);
    } finally {
      resetJobsTestHooks();
    }
  });

  it("POST without source is 409 Chinese detail", async () => {
    seedPrintFaceJob("aa05aa05aa05", "ou_pf_nopdf", { artwork: false, resolved: false });
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_nopdf");
    const res = await app.request("/api/mockups/aa05aa05aa05/print-faces", {
      method: "POST",
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { detail?: string };
    assert.equal(body.detail, "这单没有可用底稿，无法补生成。请重新打样。");
  });

  it("POST from another reviewer succeeds and stamps repaired_by", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    seedPrintFaceJob("aa13aa13aa13", "ou_pf_owner");
    setJobsTestHooks({
      runPrintFaceRepair: async (opts) => {
        writeRequiredFaces(opts.assets);
        return { code: 0, stdout: '{"ok":true}', stderr: "", timedOut: false };
      },
    });
    try {
      const peer = issueSessionForTest("籽烨", "reviewer", "ou_pf_peer");
      const res = await app.request("/api/mockups/aa13aa13aa13/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${peer.token}` },
      });
      assert.equal(res.status, 202);
      await waitPrintFaces("aa13aa13aa13");
      const detail = await app.request("/api/mockups/aa13aa13aa13", { headers: { authorization: `Bearer ${peer.token}` } });
      const body = (await detail.json()) as {
        print_faces_repaired_by?: string;
        print_faces_repaired_at?: string;
      };
      assert.equal(body.print_faces_repaired_by, "ou_pf_peer");
      assert.equal(typeof body.print_faces_repaired_at, "string");
    } finally {
      resetJobsTestHooks();
    }
  });

  it("POST rejects viewer, failed, running, and blender-live jobs", async () => {
    const { setJobsLiveForTest, resetJobsTestHooks } = await import("./jobs.js");
    seedPrintFaceJob("aa06aa06aa06", "ou_pf_deny");
    seedPrintFaceJob("aa07aa07aa07", "ou_pf_fail", { status: "failed" });
    seedPrintFaceJob("aa08aa08aa08", "ou_pf_run", { status: "running" });
    seedPrintFaceJob("aa09aa09aa09", "ou_pf_live");
    const viewer = issueSessionForTest("只看", "viewer", "ou_pf_view");
    const forbidden = await app.request("/api/mockups/aa06aa06aa06/print-faces", {
      method: "POST",
      headers: { authorization: `Bearer ${viewer.token}` },
    });
    assert.equal(forbidden.status, 403);
    const failed = await app.request("/api/mockups/aa07aa07aa07/print-faces", {
      method: "POST",
      headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_pf_fail").token}` },
    });
    assert.equal(failed.status, 409);
    const failedBody = (await failed.json()) as { detail?: string };
    assert.match(String(failedBody.detail), /已出图的纸盒/);
    const running = await app.request("/api/mockups/aa08aa08aa08/print-faces", {
      method: "POST",
      headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_pf_run").token}` },
    });
    assert.equal(running.status, 409);
    const runningBody = (await running.json()) as { detail?: string };
    assert.equal(runningBody.detail, "出图还在跑，现在不能补切面。");
    setJobsLiveForTest("blender", "aa09aa09aa09");
    try {
      const live = await app.request("/api/mockups/aa09aa09aa09/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_pf_live").token}` },
      });
      assert.equal(live.status, 409);
      const liveBody = (await live.json()) as { detail?: string };
      assert.equal(liveBody.detail, "出图还在跑，现在不能补切面。");
    } finally {
      resetJobsTestHooks();
    }
  });

  it("same-job second POST reuses work; another job is durably queued", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    seedPrintFaceJob("aa10aa10aa10", "ou_pf_hold");
    seedPrintFaceJob("aa11aa11aa11", "ou_pf_wait");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => {};
    const startedAt = new Promise<void>((resolve) => {
      started = resolve;
    });
    setJobsTestHooks({
      runPrintFaceRepair: async (opts) => {
        started();
        await gate;
        writeRequiredFaces(opts.assets);
        return { code: 0, stdout: '{"ok":true}', stderr: "", timedOut: false };
      },
    });
    try {
      const firstOwner = issueSessionForTest("籽烨", "reviewer", "ou_pf_hold");
      const secondOwner = issueSessionForTest("籽烨", "reviewer", "ou_pf_wait");
      const first = app.request("/api/mockups/aa10aa10aa10/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${firstOwner.token}` },
      });
      await startedAt;
      const again = await app.request("/api/mockups/aa10aa10aa10/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${firstOwner.token}` },
      });
      assert.equal(again.status, 202);
      const againBody = (await again.json()) as { print_faces_repair?: { status: string } };
      assert.equal(againBody.print_faces_repair?.status, "running");
      const other = await app.request("/api/mockups/aa11aa11aa11/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${secondOwner.token}` },
      });
      assert.equal(other.status, 202);
      const otherBody = (await other.json()) as { print_faces_repair?: { status: string } };
      assert.equal(otherBody.print_faces_repair?.status, "queued");
      release();
      const done = await first;
      assert.equal(done.status, 202);
      await waitPrintFaces("aa10aa10aa10");
      await waitPrintFaces("aa11aa11aa11");
    } finally {
      release();
      resetJobsTestHooks();
    }
  });

  it("crop failure leaves existing assets and does not change status", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const { dir } = seedPrintFaceJob("aa12aa12aa12", "ou_pf_failcrop", { faces: ["front"] });
    const before = readFileSync(join(dir, "assets", "panel_front.png"));
    setJobsTestHooks({
      runPrintFaceRepair: async () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false }),
    });
    try {
      const sess = issueSessionForTest("籽烨", "reviewer", "ou_pf_failcrop");
      const res = await app.request("/api/mockups/aa12aa12aa12/print-faces", {
        method: "POST",
        headers: { authorization: `Bearer ${sess.token}` },
      });
      assert.equal(res.status, 202);
      const finished = await waitPrintFaces("aa12aa12aa12");
      assert.equal(finished.print_faces_request?.error, "切面失败，请稍后再试。");
      assert.deepEqual(readFileSync(join(dir, "assets", "panel_front.png")), before);
      const detail = await app.request("/api/mockups/aa12aa12aa12", {
        headers: { authorization: `Bearer ${sess.token}` },
      });
      const next = (await detail.json()) as { status?: string };
      assert.equal(next.status, "done");
    } finally {
      resetJobsTestHooks();
    }
  });
});

function seedRelightJob(
  id: string,
  owner: string,
  opts: {
    status?: "done" | "failed" | "running" | "queued";
    resolved?: boolean;
    assets?: boolean;
    stills?: boolean;
    manifest?: boolean;
  } = {},
) {
  const dir = join(DATA_DIR, "mockups", id);
  const assetsDir = join(dir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const stillA = join(dir, `${id}_pack_front_right_white.png`);
  const stillB = join(dir, `${id}_pack_back_left_white.png`);
  const assets: Record<string, string> = {};
  for (const face of ["front", "right", "back", "left", "top", "bottom"] as const) {
    const path = join(assetsDir, `panel_${face}.png`);
    if (opts.assets !== false) writeFileSync(path, PNG_MAGIC);
    assets[face] = path;
  }
  if (opts.stills !== false) {
    writeFileSync(stillA, PNG_MAGIC);
    writeFileSync(stillB, PNG_MAGIC);
  }
  const resolvedPath = join(dir, "resolved_job.json");
  if (opts.resolved !== false) {
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        assets,
        outputs: { front_right: stillA, back_left: stillB },
        render: { substrate_rgba: [1, 1, 1, 1] },
      }),
    );
  }
  const manifest = join(dir, "manifest.json");
  if (opts.manifest !== false) writeFileSync(manifest, JSON.stringify({ products: [{ code: id.slice(0, 8) }] }));
  const status = opts.status || "done";
  saveMockup({
    id,
    status,
    created_at: "2026-09-04T00:00:00Z",
    files: opts.stills === false
      ? []
      : [
          { key: "white_a", path: stillA, name: `${id}_pack_front_right_white.png` },
          { key: "white_b", path: stillB, name: `${id}_pack_back_left_white.png` },
        ],
    owner,
    job_kind: "mockup",
    job_status: status === "done" ? "succeeded" : status === "failed" ? "failed" : status,
    structure_engine: "v2",
    structure_status: "ready",
    manifest_path: opts.manifest === false ? undefined : manifest,
  });
  return { dir, stillA, stillB };
}

describe("mockup relight http", { concurrency: false }, () => {
  it("GET detail returns can_relight without paths; list does not scan", async () => {
    seedRelightJob("bb01bb01bb01", "ou_rl_get");
    const sess = issueSessionForTest("籽烨", "reviewer", "ou_rl_get");
    const detail = await app.request("/api/mockups/bb01bb01bb01", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(detail.status, 200);
    const body = (await detail.json()) as Record<string, unknown>;
    assert.equal(body.can_relight_studio, true);
    assert.equal(body.status, "done");
    assert.equal(JSON.stringify(body).includes("resolved_job"), false);
    const list = await app.request("/api/mockups", {
      headers: { authorization: `Bearer ${sess.token}` },
    });
    assert.equal(list.status, 200);
    const rows = (await list.json()) as Array<Record<string, unknown>>;
    const row = rows.find((item) => item.id === "bb01bb01bb01");
    assert.ok(row);
    assert.equal("can_relight_studio" in (row || {}), false);
  });

  it("POST no longer lets a team peer overwrite another owner's stills", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    const { stillA } = seedRelightJob("bb02bb02bb02", "ou_rl_ok");
    const before = readFileSync(stillA);
    setJobsTestHooks({
      runRelight: async () => { assert.fail("in-place relight is retired"); },
    });
    try {
      const peer = issueSessionForTest("籽烨", "reviewer", "ou_rl_peer");
      const res = await app.request("/api/mockups/bb02bb02bb02/relight", {
        method: "POST",
        headers: { authorization: `Bearer ${peer.token}` },
      });
      assert.equal(res.status, 403);
      assert.deepEqual(readFileSync(stillA), before);
    } finally {
      resetJobsTestHooks();
    }
  });

  it("POST remains production-disabled regardless of legacy sources/global slot; viewer stays 403 and files stay unchanged", async () => {
    const { setJobsTestHooks, setJobsLiveForTest, resetJobsTestHooks } = await import("./jobs.js");
    seedRelightJob("bb03bb03bb03", "ou_rl_miss", { resolved: false });
    seedRelightJob("bb04bb04bb04", "ou_rl_view");
    seedRelightJob("bb05bb05bb05", "ou_rl_live");
    const { stillA } = seedRelightJob("bb06bb06bb06", "ou_rl_fail");
    const before = readFileSync(stillA);
    const miss = await app.request("/api/mockups/bb03bb03bb03/relight", {
      method: "POST",
      headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_rl_miss").token}` },
    });
    assert.equal(miss.status, 412);
    assert.equal((await miss.json()).reason,"production_registration_disabled");
    const viewer = issueSessionForTest("只看", "viewer", "ou_rl_view");
    const forbidden = await app.request("/api/mockups/bb04bb04bb04/relight", {
      method: "POST",
      headers: { authorization: `Bearer ${viewer.token}` },
    });
    assert.equal(forbidden.status, 403);
    setJobsLiveForTest("blender", "bb05bb05bb05");
    try {
      const live = await app.request("/api/mockups/bb05bb05bb05/relight", {
        method: "POST",
        headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_rl_live").token}` },
      });
      assert.equal(live.status, 412);
      assert.equal((await live.json()).reason,"production_registration_disabled");
    } finally {
      resetJobsTestHooks();
    }
    setJobsTestHooks({
      runRelight: async () => { assert.fail("in-place relight is retired"); },
    });
    try {
      const fail = await app.request("/api/mockups/bb06bb06bb06/relight", {
        method: "POST",
        headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_rl_fail").token}` },
      });
      assert.equal(fail.status, 412);
      assert.deepEqual(readFileSync(stillA), before);
      const detail = await app.request("/api/mockups/bb06bb06bb06", {
        headers: { authorization: `Bearer ${issueSessionForTest("籽烨", "reviewer", "ou_rl_fail").token}` },
      });
      const next = (await detail.json()) as { status?: string };
      assert.equal(next.status, "done");
    } finally {
      resetJobsTestHooks();
    }
  });

  it("repeated legacy POST cannot bypass a closed runtime through an old runner hook", async () => {
    const { setJobsTestHooks, resetJobsTestHooks } = await import("./jobs.js");
    seedRelightJob("bb07bb07bb07", "ou_rl_hold");
    setJobsTestHooks({
      runRelight: async () => { assert.fail("in-place relight is retired"); },
    });
    try {
      const owner = issueSessionForTest("籽烨", "reviewer", "ou_rl_hold");
      const first = await app.request("/api/mockups/bb07bb07bb07/relight", {
        method: "POST",
        headers: { authorization: `Bearer ${owner.token}` },
      });
      const again = await app.request("/api/mockups/bb07bb07bb07/relight", {
        method: "POST",
        headers: { authorization: `Bearer ${owner.token}` },
      });
      assert.equal(again.status, 412);
      assert.equal((await again.json()).reason,"production_registration_disabled");
      assert.equal(first.status, 412);
    } finally {
      resetJobsTestHooks();
    }
  });
});
