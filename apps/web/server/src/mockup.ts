import { glbTextureFormat, type GlbTextureFormat } from "./glbWebp.js";
import { glbWebpVariantEnabled, glbWebpVariantVersions } from "./glbWebpVariant.js";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DATA_DIR, PACKAGING } from "./config.js";
import { blenderBin } from "./settings.js";
import { forgetHistory, noteHistoryMockup } from "./historyIndex.js";
import { isMockupRecordStatus, mockupDisplayStatus, type MockupRecordStatus } from "./jobDisplayStatus.js";
import { canAccessOwner, isTid, replaceFile, type Viewer } from "./tasks.js";
import { atomicReplaceJobJson } from "./mockupAtomicWrite.js";
import { collapseHomeUser, guardErrorFields } from "./pathRedact.js";
import { assertPng, isRenderGenerationOutputKey, type RenderActivationFact } from "./renderGenerations.js";
import {
  PRINT_FACE_NAMES,
  UNFOLDED_PRINT_NAME,
  UNFOLDED_SOURCE_NAME,
  pdfHeaderRegularFile,
  projectPrintFacesZip,
  projectUnfoldedPrint,
  sha256RegularFile,
  unfoldedAssetRecordValid,
  unfoldedRequestRecordValid,
  UNFOLDED_BINARY_MAX_BYTES,
  UNFOLDED_SOURCE_MAX_BYTES,
  type UnfoldedPrintAsset,
  type UnfoldedPrintRequest,
} from "./unfoldedPrint.js";

type PrintFaceRepairRequest = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  created_at: string;
  actor_id: string;
  source_sha256: string;
  started_at?: string;
  finished_at?: string;
  worker_pid?: number;
  error?: string;
};

export type MockupJob = {
  id: string;
  status: MockupRecordStatus;
  title?: string;
  error?: string;
  created_at: string;
  files: { key: string; path?: string; name: string }[];
  owner?: string;
  created_by?: string;
  source_path?: string;
  /** 仅服务端用于开始接口幂等恢复，不返回前端。 */
  source_receipt?: string;
  manifest_path?: string;
  job_kind?: "mockup";
  job_status?: "queued" | "running" | "waiting_input" | "succeeded" | "failed";
  job_stage?: string;
  job_stage_label?: string;
  job_eta_s?: number;
  job_error?: string;
  job_started_at?: string;
  job_finished_at?: string;
  job_pid?: number;
  notify_job_id?: string;
  notify_sent?: boolean;
  reclaim_count?: number;
  raster_png?: string;
  flat_pouch_faces?: FlatPouchFaceCount;
  flat_pouch_front_face?: FlatPouchFace;
  structure_engine?: "v2";
  structure_status?: "analyzing" | "review_required" | "unsupported" | "ready";
  structure_code?: string;
  structure_message?: string;
  /** 服务端恢复/确认结构使用，不返回前端。 */
  structure_resolution_path?: string;
  structure_sidecar_path?: string;
  structure_artwork_path?: string;
  structure_artwork_preview_path?: string;
  structure_source_sha256?: string;
  /** 服务端保留首次盘点结果，便于失败后重选；公开响应会去掉源稿哈希。 */
  structure_input_candidates?: StructureInputCandidates;
  white_preview_request?: WhitePreviewRequest;
  white_preview_check_pending?: true;
  /** 保存已选候选 ID。空数组表示已提交原稿重扫，缺省表示从未选层。 */
  structure_input_selection_ids?: string[];
  /** 提交结构输入时的识别轮次，用于复用同一轮的在途请求。 */
  structure_input_retry_started_at?: string | null;
  /** 首次选层前的原稿预览；重跑会隐藏所选结构线，不能覆盖这份核对依据。 */
  structure_input_preview_path?: string;
  /** 补印刷面审计：谁切的、何时。不参与权限。 */
  print_faces_request?: PrintFaceRepairRequest;
  print_faces_repaired_by?: string;
  print_faces_repaired_at?: string;
  /** 净版展开子请求。公开响应只投影 status/reason，不带路径、PID 或哈希。 */
  unfolded_print_request?: UnfoldedPrintRequest;
  /** 已核对的 1:1 PDF。失败重试不得覆盖仍匹配的成功资产。 */
  unfolded_print_asset?: UnfoldedPrintAsset;
  /** 重渲棚审计。不参与权限。 */
  studio_relit_by?: string;
  studio_relit_at?: string;
  /** 当前展示代。公开只给 id，不给目录。 */
  current_render_generation_id?: string;
  /** 小型公开摘要；私有请求字段在 render_generation_request。 */
  render_mutation?: PublicRenderMutationSummary;
  /** 仅服务端：幂等请求与提交核对。禁止进入公开详情/列表。 */
  render_generation_request?: RenderGenerationRequestRecord;
  /**
   * 仅服务端。有界幂等账本：覆盖在途与成功/失败终态。
   * 满员拒绝新 requestId，不挤旧记录；禁止进入公开详情/列表。
   */
  render_generation_idempotency?: RenderGenerationIdempotencyFact[];
  /** Current-pointer commit and this bounded audit fact are one atomic replacement. Never public. */
  render_last_activation?: RenderActivationFact;
};

type WhitePreviewIdentity = {
  id: string;
  candidate_id: string;
  front_face_id: string;
  created_at: string;
};
type WhitePreviewRequest = WhitePreviewIdentity & (
  { status: "queued" | "ready" }
  | { status: "running"; worker_pid?: number }
  | { status: "failed"; error: string }
);
export type WhitePreviewShot = "front" | "back";
const WHITE_PREVIEW_FILENAMES = { front: "front_right_white.png", back: "back_left_white.png" };

export type FlatPouchFaceCount = 1 | 2;
export type FlatPouchFace = "front" | "back";

export function flatPouchFaceNames(count: FlatPouchFaceCount): readonly FlatPouchFace[] {
  return count === 1 ? ["front"] : ["front", "back"];
}

export type PublicRenderMutationSummary = {
  id: string;
  mode: "legacy_relight" | "upgrade";
  status: "queued" | "running" | "succeeded" | "failed";
  stage?: string;
  error?: string;
};

export type RenderGenerationRequestRecord = {
  client_request_id: string;
  payload_sha256: string;
  mutation_id: string;
  mode: "legacy_relight" | "upgrade";
  source_generation_id: string;
  expected_current_generation_id: string;
  started_current_generation_id: string | null;
  studio_adjustment?: { product_light: number; background_light: number };
  created_at: string;
  actor_id: string;
  /** 触发这次出图的人的显示名（请求时会话），只给封版 actor_label 用；旧请求没有。 */
  actor_name?: string;
  worker_pid?: number;
  /** Private per-spawn identity; never serialized by publicMockup/Summary. */
  worker_execution_id?: string;
  worker_protocol?: "render-generation/1" | "windows-job-object/1";
  source_plan_sha256?: string;
};

/** 幂等账本条目。mutation 是该 requestId 当时的公开摘要，后续请求不得覆盖它。 */
export type RenderGenerationIdempotencyFact = {
  client_request_id: string;
  payload_sha256: string;
  mutation: PublicRenderMutationSummary;
};

export type StructureInputLayerCandidate = {
  id: string;
  name: string;
  stroke_only_path_count: number;
};

type StructureInputPreviewPoint = [number, number, number, number, number, number];

export type StructureInputPreview = {
  schema: "illustrator-layer-preview/1";
  page_size_points: [number, number];
  layers: Array<{
    candidate_id: string;
    paths: Array<{ closed: boolean; points: StructureInputPreviewPoint[] }>;
    truncated: boolean;
  }>;
};

type StructureInputPreviewPlate = {
  id: string;
  name: string;
};

type StructureInputCandidates = {
  schema: "packaging-structure-input-candidates/2";
  source_sha256: string;
  proposal_layers: StructureInputLayerCandidate[];
  truncated: boolean;
  preview_plates?: StructureInputPreviewPlate[];
  preview?: StructureInputPreview;
};

type StructurePreviewFace = {
  id: string;
  bounds_mm: [number, number, number, number];
  centroid_mm: [number, number];
  size_mm?: [number, number];
  points_mm?: Array<[number, number]>;
  rectangular: boolean;
};

type StructureNetProposal = {
  schema: "box-net-proposal/3" | "pouch-net-proposal/1";
  id: string;
  face_ids: string[];
  body_face_ids: string[];
  cap_face_ids?: [string, string];
  strip_axis?: "x" | "y";
  packaging_family?: "pouch";
  bounds_mm?: [number, number, number, number];
  dimensions_mm?: { width: number; depth: number; height: number };
  valid_anchors?: Array<{
    front_face_id: string;
    quarter_turns: Array<0 | 1 | 2 | 3>;
    preferred_quarter_turns?: 0 | 1 | 2 | 3;
  }>;
  closure_assemblies?: Array<{
    primary_face_id: string;
    side: -1 | 1;
    extent: "full" | "partial";
    closure_kind: "full" | "clearance" | "assembly";
    coverage_ratio: number;
    members: Array<{
      face_id: string;
      attached_body_face_id: string;
      extent: "full" | "partial";
      coverage_ratio: number;
    }>;
  }>;
};

export type StructureAnchorDecision = {
  proposal_id: string;
  front_face_id: string;
  quarter_turns: 0 | 1 | 2 | 3;
};

export type StructureConfirmationDecision = { anchor: StructureAnchorDecision };

const BOX_NET_PROPOSAL_SCHEMA = "box-net-proposal/3";
const POUCH_NET_PROPOSAL_SCHEMA = "pouch-net-proposal/1";
const STRUCTURE_INPUT_CANDIDATES_SCHEMA = "packaging-structure-input-candidates/2";
const recoveryCodeList: unknown = JSON.parse(readFileSync(join(PACKAGING, "structure_v2", "source_recovery_codes.json"), "utf8"));
if (!Array.isArray(recoveryCodeList) || !recoveryCodeList.every((code) => typeof code === "string")) {
  throw new Error("打样原稿重扫错误码清单无效");
}
const structureSourceRecoveryCodes = new Set(recoveryCodeList);
const STRUCTURE_INPUT_PREVIEW_SCHEMA = "illustrator-layer-preview/1";
const MAX_STRUCTURE_INPUT_CANDIDATES = 128;
const MAX_STRUCTURE_INPUT_SELECTIONS = 16;
const MAX_STRUCTURE_INPUT_PREVIEW_PATHS = 5_000;
const MAX_STRUCTURE_INPUT_PREVIEW_POINTS = 20_000;
const MAX_STRUCTURE_INPUT_PREVIEW_PATHS_PER_LAYER = 512;
const MAX_STRUCTURE_INPUT_PREVIEW_POINTS_PER_PATH = 256;
const MAX_STRUCTURE_INPUT_PREVIEW_RAW_LAYERS = MAX_STRUCTURE_INPUT_CANDIDATES * 2;
const MAX_STRUCTURE_ARTIFACT_BYTES = 25 * 1024 * 1024;
const LEGACY_KNIFE_PATH_LIMIT = 5_000;
const LEGACY_KNIFE_VERTEX_LIMIT = 20_000;
// A tessellated outline can use the resolver's full 20,000-edge linework budget.
const MAX_FLAT_POUCH_POINTS = 20_001;
const STRUCTURE_PAGE_TOLERANCE_MM = 0.25;
const PROCESS_PLATE_MARKERS = ["击凹", "激凹", "击凸", "哑油", "垫白", "丝印", "注塑", "漏银", "烫"];
const MIN_ASSEMBLY_MEMBER_RATIO = 0.45;
const MAX_ASSEMBLY_MEMBER_RATIO = 0.55;
const MIN_ASSEMBLY_UNION_RATIO = 0.94;
const MAX_ASSEMBLY_MEMBER_SUM_RATIO = 1.02;

export function isStructureProposalId(value: string): boolean {
  return /^(?:box-net|pouch-net)-(?:\d{4}|[0-9a-f]{16})$/.test(value);
}

const STRUCTURE_CONFIRMATION_UNPROCESSABLE = new Set([
  "artwork_transform_invalid",
  "structure_confirmation_invalid",
  "structure_dimensions_ambiguous",
  "structure_face_dimensions_mismatch",
  "structure_face_mapping_incomplete",
  "structure_face_not_rectangular",
  "structure_fold_graph_invalid",
]);

export function structureConfirmationFailureStatus(code: string): 409 | 422 | 500 {
  if (code === "structure_confirmation_stale" || code === "structure_source_mismatch") return 409;
  if (STRUCTURE_CONFIRMATION_UNPROCESSABLE.has(code)) return 422;
  return 500;
}

const cache = new Map<string, MockupJob>();
const activeStructureConfirmations = new Set<string>();
export const MAX_MOCKUP_CACHE_ITEMS = 256;

function rememberMockup(job: MockupJob): void {
  cache.delete(job.id);
  cache.set(job.id, job);
  while (cache.size > MAX_MOCKUP_CACHE_ITEMS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

export function mockupCacheSize(): number {
  return cache.size;
}

export function resetMockupCache(): void {
  cache.clear();
  activeStructureConfirmations.clear();
}

export function beginStructureConfirmation(job: MockupJob): void {
  const current = readMockupFromDisk(job.id) ?? job;
  if (isGenerationManagedMockup(current)) throw generationManagedReject("structure");
  if (whitePreviewActive(current)) throw Object.assign(new Error("正在生成白底图，暂时不能重新确认结构。"), { status: 409 });
  if (printFaceRepairActive(current)) throw Object.assign(new Error("正在补印刷面，暂时不能换正面。"), { status: 409 });
  if (unfoldedPrintActive(current)) throw Object.assign(new Error("正在做净版展开，暂时不能换正面。"), { status: 409 });
  if (current.render_mutation?.status === "queued" || current.render_mutation?.status === "running"
    || current.render_generation_request?.worker_pid !== undefined) {
    throw Object.assign(new Error("这单渲染版本尚未结束，暂时不能换正面。"), { status: 409, code: "render_generation_busy" });
  }
  if (activeStructureConfirmations.has(job.id)) {
    throw Object.assign(new Error("这单结构正在确认，请稍候"), { status: 409 });
  }
  activeStructureConfirmations.add(job.id);
}

export function finishStructureConfirmation(jobId: string): void {
  activeStructureConfirmations.delete(jobId);
}

export function structureConfirmationActive(jobId: string): boolean {
  return activeStructureConfirmations.has(jobId);
}

function mockupRoot(create = true) {
  const d = join(DATA_DIR, "mockups");
  if (create) mkdirSync(d, { recursive: true });
  return d;
}

function jobPath(id: string, create = true) {
  return join(mockupRoot(create), id, "job.json");
}

export function findBlender(): string | null {
  const env = blenderBin() || process.env.BLENDER_EXECUTABLE;
  if (env && existsSync(env)) return env;
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const out = execFileSync(finder, ["blender"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    return out && existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

export function isGenerationManagedMockup(job: MockupJob | Pick<MockupJob, "current_render_generation_id">): boolean {
  return Boolean(job.current_render_generation_id && String(job.current_render_generation_id).trim());
}

export function generationManagedReject(action: "retry" | "relight" | "print-faces" | "collect" | "structure"): Error {
  const message =
    action === "retry"
      ? "这单已托管渲染代际，不能用旧重试覆盖成片。"
      : action === "relight"
        ? "这单已托管渲染代际，不能用旧重渲覆盖成片。"
        : action === "print-faces"
          ? "这单已托管渲染代际，不能用旧补面覆盖成片。"
          : action === "structure"
            ? "这单已托管渲染代际，不能用旧换正面覆盖成片。"
            : "这单已托管渲染代际，不能扫描输出覆盖成片。";
  return Object.assign(new Error(message), { status: 409, code: "render_generation_managed" });
}

export function applyRenderGenerationPatch(job: MockupJob, patch: { current_render_generation_id: string; files: MockupJob["files"] }): MockupJob {
  const preserved = (job.files || []).filter((file) => file.key && !isRenderGenerationOutputKey(file.key));
  return {
    ...job,
    current_render_generation_id: patch.current_render_generation_id,
    files: [...patch.files.map((file) => ({ ...file })), ...preserved.map((file) => ({ ...file }))],
  };
}

export function saveMockup(job: MockupJob, checkpoint?: () => void): void {
  const payload = JSON.stringify(job, null, 2);
  if (isGenerationManagedMockup(job)) {
    atomicReplaceJobJson(jobPath(job.id, false), payload, checkpoint);
  } else {
    const dir = join(mockupRoot(), job.id);
    mkdirSync(dir, { recursive: true });
    replaceFile(jobPath(job.id), payload);
  }
  rememberMockup(job);
  try { noteHistoryMockup(job); } catch { /* 摘要失败不回滚打样记录 */ }
}

/** 提交代际指针时必须绕过 loadMockup 缓存；失败路径不要先改缓存对象。 */
export function readMockupFromDisk(id: string): MockupJob | undefined {
  if (!isTid(id)) return undefined;
  const p = jobPath(id, false);
  if (!existsSync(p)) return undefined;
  try {
    const job = JSON.parse(readFileSync(p, "utf8")) as MockupJob;
    if (!job || typeof job !== "object" || Array.isArray(job) || job.id !== id) return undefined;
    // 旧版唯一正面自动确认在释放 worker 后曾保存 queued/running。恢复到可人工接续的状态。
    if (job.status === "queued" && job.job_status === "running" && job.job_kind === "mockup"
      && job.job_stage === "structure" && job.structure_status === "review_required"
      && job.structure_code === "structure_face_mapping_incomplete" && job.job_pid === undefined) {
      job.status = "review_required";
      job.job_status = "waiting_input";
      delete job.job_stage;
      delete job.job_stage_label;
      delete job.job_eta_s;
    }
    return job;
  } catch {
    return undefined;
  }
}

export function loadMockup(id: string): MockupJob | undefined {
  if (!isTid(id)) return undefined;
  const p = jobPath(id, false);
  if (!existsSync(p)) {
    cache.delete(id);
    return undefined;
  }
  const hit = cache.get(id);
  if (hit) {
    rememberMockup(hit);
    return hit;
  }
  const job = readMockupFromDisk(id);
  if (job) rememberMockup(job);
  return job;
}

export function getJob(id: string): MockupJob | undefined {
  return loadMockup(id);
}

export function mockupOwner(job: MockupJob): string {
  return String(job.owner || "");
}

/** 写操作仍服从对象所有权；团队共享读取不经过这里。 */
export function assertCanManageMockup(job: MockupJob, viewer: Viewer): void {
  if (!canAccessOwner(mockupOwner(job), viewer)) {
    throw Object.assign(new Error("没有权限"), { status: 403 });
  }
}

/** 回执属于具体账号；管理员权限也不能跨账号命中别人的幂等键。 */
export function findMockupBySourceReceipt(receiptId: string, owner: string): MockupJob | undefined {
  if (!isTid(receiptId) || !owner) return undefined;
  return loadAllMockups().find(
    (job) => job.source_receipt === receiptId && mockupOwner(job) === owner,
  );
}

export function loadAllMockups(): MockupJob[] {
  return mockupStoreSnapshot().jobs;
}

const MOCKUP_JOB_STATUSES = new Set(["queued", "running", "waiting_input", "succeeded", "failed"]);

/** Keep corrupt or contradictory durable state out of release counters. */
function hasValidMockupJobState(job: MockupJob): boolean {
  if (!isMockupRecordStatus(job.status)) return false;
  const repair = job.print_faces_request;
  if (repair && (!/^[a-f0-9]{32}$/.test(repair.id) || !["queued", "running", "succeeded", "failed"].includes(repair.status)
    || typeof repair.created_at !== "string" || typeof repair.actor_id !== "string"
    || !/^[a-f0-9]{64}$/.test(repair.source_sha256) || (printFaceRepairActive(job) && job.status !== "done")
    || (repair.worker_pid !== undefined && (repair.status !== "running" || !Number.isSafeInteger(repair.worker_pid) || repair.worker_pid <= 0)))) return false;
  if (!whitePreviewRequestValid(job)) return false;
  if (job.unfolded_print_request && !unfoldedRequestRecordValid(job.unfolded_print_request, job.status)) return false;
  if (job.unfolded_print_asset && !unfoldedAssetRecordValid(job.unfolded_print_asset)) return false;
  const hasKind = job.job_kind !== undefined;
  const hasJobStatus = job.job_status !== undefined;
  const hasPid = job.job_pid !== undefined;
  if (hasKind !== hasJobStatus) return false;
  if (!hasKind) return !hasPid && (job.status === "done" || job.status === "failed");
  if (job.job_kind !== "mockup" || !MOCKUP_JOB_STATUSES.has(String(job.job_status))) return false;
  if (hasPid && (!Number.isSafeInteger(job.job_pid) || Number(job.job_pid) <= 0 || job.job_status !== "running")) {
    return false;
  }
  if (job.job_status === "queued") return job.status === "queued";
  if (job.job_status === "running") return job.status === "running";
  if (job.job_status === "waiting_input") {
    return job.status === "review_required" || job.status === "unsupported";
  }
  if (job.job_status === "succeeded") return job.status === "done";
  return job.status === "failed";
}

/**
 * 发版闸门必须直接核对磁盘，不能让内存 cache 掩盖半写或损坏的 job.json。
 * 业务列表仍只返回可解析记录；不可读数量由 jobs 模块变成 jobs_unknown。
 */
export function mockupStoreSnapshot(): { jobs: MockupJob[]; unreadable: number; unreadable_ids: string[] } {
  const root = mockupRoot();
  const out: MockupJob[] = [];
  let unreadable = 0;
  const unreadable_ids: string[] = [];
  if (!existsSync(root)) return { jobs: out, unreadable, unreadable_ids };
  for (const name of readdirSync(root, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    try {
      const job = readMockupFromDisk(name.name);
      if (!job || !hasValidMockupJobState(job)) {
        throw new Error("invalid mockup record");
      }
      rememberMockup(job);
      out.push(job);
    } catch {
      cache.delete(name.name);
      unreadable += 1;
      unreadable_ids.push(name.name);
    }
  }
  return { jobs: out, unreadable, unreadable_ids };
}

export function listJobs(): MockupJob[] {
  return loadAllMockups().sort((a, b) => b.created_at.localeCompare(a.created_at));
}

const PUBLIC_MOCKUP_ERROR_FALLBACK = "打样失败，请让管理员在本机检查详细原因";

/**
 * 打样列表现在是团队共享读取边界；旧任务可能持久化过 worker 原文。
 * 在序列化时再次脱敏，避免绝对路径和客户稿件名随历史记录扩散。
 */
function publicMockupError(value: unknown): string | undefined {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return undefined;
  if (/https?:\/\/|file:\/\/|Bearer\s+|access_token|client_secret|api[_-]?key|authorization|cookie/i.test(raw)) {
    return PUBLIC_MOCKUP_ERROR_FALLBACK;
  }
  const safe = raw
    .replace(/[A-Za-z]:\\[^\s,，。;；"'）)\r\n]*/g, "本机稿件")
    .replace(/\\\\[^\s,，。;；"'）)\r\n]*/g, "本机稿件")
    .replace(/(^|[\s=:：("'（])\/[^\s,，。;；"'）)\r\n]*/g, "$1本机稿件")
    .replace(/[^\s/\\:："'（）()]+\.(?:ai|pdf|png|glb|json|blend|pptx)(?=$|[\s,，。;；:："'）)])/giu, "稿件文件")
    .trim();
  return (safe || PUBLIC_MOCKUP_ERROR_FALLBACK).slice(0, 80);
}

/** 非管理员：publicMockupError 之后再脱敏 + 兜底（guardErrorFields），仍只留前 80 字；管理员照旧只走 publicMockupError。 */
function capMockupError(value: unknown): string | undefined {
  const t = typeof value === "string" ? value.trim() : "";
  return t ? t.slice(0, 80) : undefined;
}

function guardedMockupErrors(job: Pick<MockupJob, "id" | "error" | "job_error" | "render_mutation">) {
  // 先走原来的打样脱敏（客户稿件名、网址/凭据整条替换、80 字），再叠加通用脱敏 + 兜底。
  const str = (v: unknown) => publicMockupError(typeof v === "string" ? collapseHomeUser(v) : v) || "";
  const g = guardErrorFields(job.id, {
    error: str(job.error),
    job_error: str(job.job_error),
    render_error: str(job.render_mutation?.error),
  });
  return {
    error: capMockupError(g.error),
    job_error: capMockupError(g.job_error),
    render_error: capMockupError(g.render_error),
    flags: g.error_hidden ? { error_hidden: true as const, error_ticket: job.id } : {},
  };
}

export type MockupErrorView = {
  /** 管理员看 publicMockupError 结果（原行为）；其余角色走脱敏 + 兜底。 */
  admin?: boolean;
};

export function publicRenderMutation(
  job: Pick<MockupJob, "id" | "render_mutation"> & Partial<Pick<MockupJob, "error" | "job_error">>,
  view: MockupErrorView = {},
): PublicRenderMutationSummary | undefined {
  const mutation = job.render_mutation;
  if (!mutation || typeof mutation !== "object") return undefined;
  const summary: PublicRenderMutationSummary = {
    id: String(mutation.id || ""),
    mode: mutation.mode,
    status: mutation.status,
  };
  if (mutation.stage) summary.stage = mutation.stage;
  if (mutation.error) summary.error = view.admin ? publicMockupError(mutation.error) : guardedMockupErrors(job).render_error;
  if (!summary.id || (summary.mode !== "legacy_relight" && summary.mode !== "upgrade")) return undefined;
  if (summary.status !== "queued" && summary.status !== "running" && summary.status !== "succeeded" && summary.status !== "failed") {
    return undefined;
  }
  return summary;
}

function frontPreviews(job: MockupJob, resolution: StructureResolution | undefined) {
  const structure_preview = job.flat_pouch_faces ? undefined : structurePreviewFromResolution(job, resolution);
  const flat = awaitingFlatPouchFront(job) ? verifiedFlatPouchPreview(job, resolution) : undefined;
  const flat_pouch_preview = flat && flatPouchFaceImagesReady(job) ? {
    image_url: `/api/mockups/${job.id}/structure-preview`,
    page_size_mm: flat.page_size_mm,
    faces: flat.faces,
  } : undefined;
  return { structure_preview, flat_pouch_preview, flatSourceHash: flat?.sourceHash };
}

export function displayStatusForMockup(job: MockupJob, previews?: ReturnType<typeof frontPreviews>) {
  if (job.status !== "review_required") return mockupDisplayStatus(job);
  if (job.structure_status !== "review_required" || job.job_status !== "waiting_input") return "mockup_failed";
  const front = previews ?? frontPreviews(job, readStructureResolution(job));
  const status = mockupDisplayStatus({ ...job, ...front });
  if (status === "mockup_awaiting_front" && front.structure_preview) {
    const inputs = [job.source_path, job.structure_artwork_path, job.manifest_path];
    if (inputs.some(path => !mockupContainedRegularPath(job.id, path))
      || !verifiedMockupPng(job.id, job.structure_artwork_preview_path)) return "mockup_failed";
  }
  return status;
}

function publicMockupSummaryFields(job: MockupJob, view: MockupErrorView = {}, previews?: ReturnType<typeof frontPreviews>) {
  const guarded = view.admin ? undefined : guardedMockupErrors(job);
  const legacyError = guarded ? guarded.error : publicMockupError(job.error);
  const jobError = guarded ? guarded.job_error : publicMockupError(job.job_error);
  const mutation = publicRenderMutation(job, view);
  return {
    ...(guarded?.flags || {}),
    id: job.id,
    status: job.status,
    display_status: displayStatusForMockup(job, previews),
    title: job.title || "",
    error: legacyError || jobError,
    created_at: job.created_at,
    // 生成人只认 created_by；缺失时返回 null，不回落到账号 id。
    owner: job.created_by || null,
    files: listedMockupFiles(job),
    flat_pouch_faces: job.flat_pouch_faces,
    job_kind: job.job_kind || "mockup",
    job_status: job.job_status,
    job_stage: job.job_stage,
    job_stage_label: job.job_stage_label,
    job_eta_s: job.job_eta_s,
    job_error: jobError,
    job_started_at: job.job_started_at,
    job_finished_at: job.job_finished_at,
    structure_engine: job.structure_engine,
    structure_status: job.structure_status,
    structure_code: job.structure_code,
    structure_message: job.structure_message,
    has_render_generations: isGenerationManagedMockup(job) ? true : undefined,
    current_render_generation_id: job.current_render_generation_id,
    render_mutation: mutation,
  };
}

export function publicMockupSummary(job: MockupJob, view: MockupErrorView = {}) {
  return publicMockupSummaryFields(job, view);
}

export type PublicMockupView = MockupErrorView & {
  /** Admin structure desk. Reviewer/viewer never receive layer candidates. */
  structureDesk?: boolean;
};

export function publicMockup(job: MockupJob, view: PublicMockupView = {}) {
  const resolution = readStructureResolution(job);
  const previews = frontPreviews(job, resolution);
  const { structure_preview: structurePreview, flat_pouch_preview: flatPreview } = previews;
  const cartonPage = structurePreview?.net_proposals.length && structurePreview.image_url
    ? structurePreview.page_size_mm
    : undefined;
  const artworkPage = flatPreview?.page_size_mm ?? cartonPage;
  const artworkPreview = job.status === "done" && mockupStructureArtworkPreviewPath(job);
  return {
    ...publicMockupSummaryFields(job, view, previews),
    files: visibleMockupFiles(job),
    can_repair_print_faces: canRepairPrintFaces(job),
    print_faces_repair: job.print_faces_request ? { status: job.print_faces_request.status, error: job.print_faces_request.error } : undefined,
    print_faces_repaired_by: job.print_faces_repaired_by,
    print_faces_repaired_at: job.print_faces_repaired_at,
    unfolded_print: mockupUnfoldedPrint(job, true),
    ...(artworkPreview ? { unfolded_artwork_preview_url: `/api/mockups/${job.id}/structure-preview` } : {}),
    print_faces_zip: projectPrintFacesZip(job.flat_pouch_faces ? 0 : readyPrintFaceCount(job.id)),
    can_relight_studio: canRelightStudio(job),
    studio_relit_by: job.studio_relit_by,
    studio_relit_at: job.studio_relit_at,
    flat_pouch_front_face: job.flat_pouch_faces === 2 ? job.flat_pouch_front_face : undefined,
    flat_pouch_preview: flatPreview,
    front_artwork_layers: artworkPage && frontArtworkLayers(job, resolution, artworkPage, previews.flatSourceHash),
    structure_preview: structurePreview,
    white_preview: publicWhitePreview(job, resolution),
    structure_input: job.flat_pouch_faces || view.structureDesk === false
      ? undefined
      : publicStructureInput(job, resolution),
  };
}

export function uniquePublishedNetId(job: MockupJob): string | null {
  const preview = structurePreviewFromResolution(job, readStructureResolution(job));
  if (!preview || preview.net_proposals.length !== 1) return null;
  return preview.net_proposals[0].id;
}

export function uniqueConfirmableAnchor(job: MockupJob): StructureAnchorDecision | null {
  const preview = structurePreviewFromResolution(job, readStructureResolution(job));
  if (!preview || preview.net_proposals.length !== 1) return null;
  const proposal = preview.net_proposals[0];
  const anchors = proposal.valid_anchors || [];
  if (anchors.length !== 1) return null;
  const preferred = anchors[0].preferred_quarter_turns;
  if (preferred === undefined || !anchors[0].quarter_turns.includes(preferred)) return null;
  return {
    proposal_id: proposal.id,
    front_face_id: anchors[0].front_face_id,
    quarter_turns: preferred,
  };
}

export function stampAutoConfirmed(job: MockupJob, anchor: StructureAnchorDecision): void {
  const path = job.structure_resolution_path;
  if (!path || !existsSync(path) || !underJobDir(job.id, path)) return;
  try {
    const resolution = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    resolution.auto_confirmed = {
      proposal_id: anchor.proposal_id,
      front_face_id: anchor.front_face_id,
      quarter_turns: anchor.quarter_turns,
    };
    replaceFile(path, `${JSON.stringify(resolution, null, 2)}\n`);
  } catch {
    // Desk logs still have structure_code; missing auto_confirmed is recoverable.
  }
}

type StructureResolution = {
  status?: unknown;
  code?: unknown;
  flat_pouch?: unknown;
  topology?: { face_proposal?: unknown[]; net_proposals?: unknown[] };
  structure?: {
    structure_hash?: unknown;
    source?: { page_size?: unknown; sha256?: unknown };
    validation?: { status?: unknown };
    faces?: Array<{ role?: unknown } | null>;
  };
  input_candidates?: unknown;
  white_preview?: unknown;
  white_preview_checked?: unknown;
  white_preview_problem?: unknown;
};

function readStructureResolution(job: MockupJob, path = job.structure_resolution_path): StructureResolution | undefined {
  return readStructureArtifact(job, path);
}

function readStructureArtifact(job: MockupJob, path: string | undefined): Record<string, unknown> | undefined {
  const contained = mockupContainedRegularPath(job.id, path);
  if (!contained) return undefined;
  const contents = readBoundedFile(contained, MAX_STRUCTURE_ARTIFACT_BYTES);
  if (!contents) return undefined;
  try {
    const value: unknown = JSON.parse(contents.toString("utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function legacyUnfoldedGeometryRetry(job: MockupJob): boolean {
  const request = job.unfolded_print_request;
  if (request?.status !== "failed" || request.reason !== "geometry_incomplete" || !/^0{64}$/.test(request.source_sha256)) return false;
  const path = unfoldedSourceResolutionPath(job);
  if (!path) return false;
  const resolution = readStructureResolution(job, path);
  if (resolution?.status !== "ready" || resolution.structure?.validation?.status !== "accepted") return false;
  const faces = resolution.structure.faces;
  if (!Array.isArray(faces)) return false;
  const roles = new Set(faces.map((face) => face?.role));
  return roles.has("glue_tab") && roles.has("flap");
}

function canonicalSourceHash(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function structureSourceFileMatches(job: MockupJob, expected: string): boolean {
  const source = mockupContainedRegularPath(job.id, job.source_path);
  if (!source) return false;
  try {
    const root = realpathSync(mockupJobDir(job.id));
    return sha256RegularFile(source, root, UNFOLDED_BINARY_MAX_BYTES) === expected;
  } catch {
    return false;
  }
}

function currentStructureSourceHash(job: MockupJob, resolution: StructureResolution | undefined): string | undefined {
  const expected = canonicalSourceHash(job.structure_source_sha256);
  if (expected && resolution?.structure?.source?.sha256 === expected && structureSourceFileMatches(job, expected)) {
    return expected;
  }
  return undefined;
}

export function awaitingFlatPouchFront(job: MockupJob): boolean {
  return job.flat_pouch_faces === 2
    && job.status === "review_required"
    && job.job_status === "waiting_input"
    && job.structure_status === "review_required"
    && job.structure_code === "structure_face_mapping_incomplete"
    && job.flat_pouch_front_face === undefined;
}

function flatPouchOutline(raw: unknown, pageSize: [number, number]): Array<[number, number]> | undefined {
  const points = finitePointPairs(raw, MAX_FLAT_POUCH_POINTS);
  if (!points || points.length < 4) return undefined;
  const [x, y] = points[0];
  const [endX, endY] = points[points.length - 1];
  if (x !== endX || y !== endY) return undefined;
  const epsilon = STRUCTURE_PAGE_TOLERANCE_MM;
  if (points.some(([px, py]) => px < -epsilon || px > pageSize[0] + epsilon
    || py < -epsilon || py > pageSize[1] + epsilon)) return undefined;
  let doubleArea = 0;
  for (let i = 1; i < points.length; i++) {
    const [leftX, leftY] = points[i - 1];
    const [rightX, rightY] = points[i];
    doubleArea += (leftX - x) * (rightY - y) - (rightX - x) * (leftY - y);
  }
  return Math.abs(doubleArea) > 1e-6 ? points : undefined;
}

function isWhitePreviewHold(job: MockupJob, resolution: StructureResolution | undefined): boolean {
  return job.status === "unsupported" && job.structure_status === "unsupported"
    && job.job_status === "waiting_input" && job.structure_code === "structure_snap_lock_fold_order_required"
    && resolution?.status === "unsupported" && resolution.code === job.structure_code;
}

function whitePreviewCandidate(job: MockupJob, resolution: StructureResolution | undefined) {
  const value = resolution?.white_preview;
  if (!isWhitePreviewHold(job, resolution) || !isRecord(value) || value.schema !== "packaging-white-preview/1") return;
  const id = canonicalSourceHash(value.id);
  const artifactHash = canonicalSourceHash(value.artwork_sha256);
  const sourceHash = canonicalSourceHash(value.source_sha256);
  const page = finiteNumbers(value.page_size_mm, 2);
  if (!id || !artifactHash || !sourceHash || sourceHash !== job.structure_source_sha256
    || sourceHash !== resolution?.structure?.source?.sha256
    || typeof value.structure_hash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.structure_hash)
    || value.structure_hash !== resolution.structure.structure_hash
    || !page || page.some(size => size <= 0 || size > 1_000_000)
    || !Array.isArray(value.faces) || value.faces.length !== 4 || !isRecord(value.choices)) return;
  const points = (raw: unknown) => {
    if (!Array.isArray(raw) || raw.length !== 4) return;
    const corners = raw.map(point => finiteNumbers(point, 2));
    if (corners.some(point => !point || point.some((px, axis) => px < -0.25 || px > page[axis] + 0.25))) return;
    return corners;
  };
  const cap = points(value.top_points_mm);
  if (!cap) return;
  const faces = [];
  for (const face of value.faces) {
    if (!isRecord(face) || typeof face.id !== "string" || !/^rect-face-[a-f0-9]{16}$/.test(face.id)
      || !Object.hasOwn(value.choices, face.id)) return;
    const corners = points(face.points_mm);
    if (!corners) return;
    faces.push({ id: face.id, points_mm: corners });
  }
  if (new Set(faces.map(face => face.id)).size !== 4) return;
  return { id, artifactHash, sourceHash, page, cap, faces };
}

function publicWhitePreview(job: MockupJob, resolution: StructureResolution | undefined) {
  if (!isWhitePreviewHold(job, resolution)) return undefined;
  if (resolution?.white_preview_checked !== true && !resolution?.white_preview) {
    return mockupContainedRegularPath(job.id, job.source_path) && mockupContainedRegularPath(job.id, job.manifest_path)
      ? { status: "check_required" as const } : undefined;
  }
  const candidate = whitePreviewCandidate(job, resolution);
  if (!candidate) {
    if (typeof resolution?.white_preview_problem === "string") return { status: "blocked" as const, message: resolution.white_preview_problem };
    return undefined;
  }
  const request = job.white_preview_request?.candidate_id === candidate.id ? job.white_preview_request : undefined;
  if (request?.status === "ready" && !whitePreviewInputs(job)) {
    return { status: "blocked" as const, message: "原稿或印刷来源已变化，当前白底图需重新核对。" };
  }
  const urls = request?.status === "ready" ? {
    front: `/api/mockups/${job.id}/white-preview/${request.id}/front`,
    back: `/api/mockups/${job.id}/white-preview/${request.id}/back`,
  } : undefined;
  return {
    status: request?.status ?? "available",
    candidate_id: candidate.id,
    front_face_id: request?.front_face_id,
    message: request?.status === "failed" ? request.error : undefined,
    image_url: mockupStructureArtworkPreviewPath(job) ? `/api/mockups/${job.id}/structure-preview` : undefined,
    page_size_mm: candidate.page,
    top_points_mm: candidate.cap,
    faces: candidate.faces,
    urls,
  };
}

export function whitePreviewInputs(job: MockupJob) {
  const resolution = readStructureResolution(job);
  const candidate = whitePreviewCandidate(job, resolution);
  if (!candidate) return;
  const resolutionPath = mockupContainedRegularPath(job.id, job.structure_resolution_path);
  const artwork = mockupContainedRegularPath(job.id, job.structure_artwork_path);
  const source = mockupContainedRegularPath(job.id, job.source_path);
  if (!resolutionPath || !artwork || !source || !structureSourceFileMatches(job, candidate.sourceHash)) return;
  try {
    if (sha256RegularFile(artwork, realpathSync(mockupJobDir(job.id)), UNFOLDED_BINARY_MAX_BYTES) !== candidate.artifactHash) return;
  } catch { return; }
  return { candidate, source, resolution: resolutionPath, artwork };
}

export function canCheckLegacyWhitePreview(job: MockupJob): boolean {
  const resolution = readStructureResolution(job);
  return publicWhitePreview(job, resolution)?.status === "check_required" && Boolean(currentStructureSourceHash(job, resolution));
}

function whitePreviewRequestValid(job: MockupJob): boolean {
  const request = job.white_preview_request;
  if (!request) return true;
  if (!/^[a-f0-9]{32}$/.test(request.id) || !canonicalSourceHash(request.candidate_id)
    || !/^rect-face-[a-f0-9]{16}$/.test(request.front_face_id)
    || typeof request.created_at !== "string") return false;
  switch (request.status) {
    case "queued":
      return job.status === "unsupported" && job.job_status === "waiting_input";
    case "running":
      return job.status === "unsupported" && job.job_status === "waiting_input"
        && (request.worker_pid === undefined || Number.isSafeInteger(request.worker_pid) && request.worker_pid > 0);
    case "failed":
      return typeof request.error === "string";
    case "ready":
      return true;
    default:
      return false;
  }
}

export function whitePreviewActive(job: MockupJob): boolean {
  return job.white_preview_request?.status === "queued" || job.white_preview_request?.status === "running";
}

export function whitePreviewDirectory(jobId: string, requestId: string): string {
  if (!/^[a-f0-9]{32}$/.test(requestId)) throw new Error("白底任务编号无效。");
  return join(mockupJobDir(jobId), `.white-preview-${requestId}`);
}

export function whitePreviewPairReady(job: MockupJob, requestId: string): boolean {
  const dir = whitePreviewDirectory(job.id, requestId);
  return Object.values(WHITE_PREVIEW_FILENAMES).every(name => {
    const image = verifiedMockupPng(job.id, join(dir, name));
    return image?.width === 3000 && image.height === 3600;
  });
}

export function whitePreviewDownload(job: MockupJob, requestId: string, shot: WhitePreviewShot): string | undefined {
  const request = job.white_preview_request;
  if (request?.status !== "ready" || request.id !== requestId) return;
  const inputs = whitePreviewInputs(job);
  if (!inputs || inputs.candidate.id !== request.candidate_id
    || !inputs.candidate.faces.some(face => face.id === request.front_face_id)) return;
  return mockupContainedRegularPath(job.id, join(whitePreviewDirectory(job.id, request.id), WHITE_PREVIEW_FILENAMES[shot]));
}

function flatPouchGeometry(job: MockupJob, resolution: StructureResolution | undefined) {
  const faceCount = job.flat_pouch_faces;
  const size = finiteNumbers(resolution?.structure?.source?.page_size, 2);
  const rawFaces = resolution?.flat_pouch;
  if (!faceCount || resolution?.status !== "ready" || !size
    || size.some(value => value <= 0 || value > 1_000_000)
    || !Array.isArray(rawFaces) || rawFaces.length !== faceCount) return undefined;
  const pageSize: [number, number] = [size[0], size[1]];
  const faces: Array<{ id: FlatPouchFace; points_mm: Array<[number, number]> }> = [];
  for (const [i, id] of flatPouchFaceNames(faceCount).entries()) {
    const points = flatPouchOutline(rawFaces[i], pageSize);
    if (!points) return undefined;
    faces.push({ id, points_mm: points });
  }
  const sourceHash = currentStructureSourceHash(job, resolution);
  if (!sourceHash) return undefined;
  return { page_size_mm: pageSize, faces, sourceHash };
}

// Validate complete chunk framing and checksums, including on reread after publication.
function verifiedMockupPng(jobId: string, path: string | undefined) {
  const contained = mockupContainedRegularPath(jobId, path);
  if (!contained) return undefined;
  try {
    if (statSync(contained).size > UNFOLDED_BINARY_MAX_BYTES) return undefined;
    const png = readFileSync(contained);
    if (png.length > UNFOLDED_BINARY_MAX_BYTES) return undefined;
    assertPng(png, "structure-preview");
    return { path: contained, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  } catch {
    return undefined;
  }
}

export function flatPouchFaceImagesReady(job: MockupJob): boolean {
  return flatPouchFaceNames(2).every(name => verifiedMockupPng(job.id, fileOf(job, `read_${name}`)?.path));
}

function verifiedFlatPouchPreview(job: MockupJob, resolution = readStructureResolution(job)) {
  const geometry = flatPouchGeometry(job, resolution);
  if (!geometry) return undefined;
  const imagePath = verifiedArtworkImagePath(job, geometry.page_size_mm);
  return imagePath ? { ...geometry, imagePath } : undefined;
}

function verifiedArtworkImagePath(job: MockupJob, pageSize: [number, number]): string | undefined {
  const image = verifiedMockupPng(job.id, job.structure_artwork_preview_path);
  if (!image) return undefined;
  const [w, h] = pageSize;
  const expectedWidth = w / h * image.height;
  const tolerance = 1 + w / h + STRUCTURE_PAGE_TOLERANCE_MM * image.height / h;
  return Math.abs(image.width - expectedWidth) <= tolerance ? image.path : undefined;
}

export function bindFlatPouchPreflight(job: MockupJob, faces: FlatPouchFaceCount, product: Record<string, unknown>): MockupJob | undefined {
  const resolutionPath = mockupContainedRegularPath(job.id, product.structure_resolution_path);
  const artworkPath = mockupContainedRegularPath(job.id, product.normalized_print_pdf);
  const sourceHash = canonicalSourceHash(product.structure_source_sha256);
  if (!resolutionPath || !artworkPath || !sourceHash || !pdfHeaderRegularFile(artworkPath, dirname(artworkPath))) return undefined;
  const next: MockupJob = {
    ...job,
    flat_pouch_faces: faces,
    structure_resolution_path: resolutionPath,
    structure_artwork_path: artworkPath,
    structure_artwork_preview_path: mockupContainedRegularPath(job.id, product.structure_artwork_preview_path),
    structure_source_sha256: sourceHash,
  };
  const verified = faces === 2
    ? verifiedFlatPouchPreview(next)
    : flatPouchGeometry(next, readStructureResolution(next));
  return verified ? next : undefined;
}

function frontArtworkLayers(
  job: MockupJob,
  resolution: StructureResolution | undefined,
  pageSize: [number, number],
  verifiedSourceHash?: string,
) {
  if (!resolution?.input_candidates) return undefined;
  const sourceHash = verifiedSourceHash ?? currentStructureSourceHash(job, resolution);
  if (!sourceHash) return undefined;
  const candidates = normalizeStructureInputCandidates(resolution.input_candidates, sourceHash, true);
  const preview = candidates?.preview;
  const plates = candidates?.preview_plates;
  if (!preview || !plates || preview.page_size_points.some((points, i) =>
    Math.abs(points * 25.4 / 72 - pageSize[i]) > STRUCTURE_PAGE_TOLERANCE_MM)) return undefined;
  if (!verifiedSourceHash && !verifiedArtworkImagePath(job, pageSize)) return undefined;
  const names = new Map(plates
    .filter(plate => !plate.name.includes("印刷") && PROCESS_PLATE_MARKERS.some(marker => plate.name.includes(marker)))
    .map(plate => [plate.id, plate.name.trim()]));
  const processPlates = preview.layers.flatMap(layer => {
    const name = names.get(layer.candidate_id);
    return name && !layer.truncated ? [{ name, paths: layer.paths }] : [];
  });
  return processPlates.length ? { page_size_points: preview.page_size_points, process_plates: processPlates } : undefined;
}

function normalizeStructureInputPreview(
  value: unknown,
  candidateIds: Set<string>,
): StructureInputPreview | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const size = finiteNumbers(input.page_size_points, 2);
  const rawLayers = input.layers;
  if (
    input.schema !== STRUCTURE_INPUT_PREVIEW_SCHEMA
    || !size
    || size.some((number) => number < 1 || number > 1_000_000)
    || !Array.isArray(rawLayers)
    || rawLayers.length < 1
    || rawLayers.length > MAX_STRUCTURE_INPUT_PREVIEW_RAW_LAYERS
  ) return undefined;
  const layers: StructureInputPreview["layers"] = [];
  const seen = new Set<string>();
  let proposalPathCount = 0;
  let proposalPointCount = 0;
  let platePathCount = 0;
  let platePointCount = 0;
  for (const rawLayer of rawLayers) {
    if (!rawLayer || typeof rawLayer !== "object" || Array.isArray(rawLayer)) return undefined;
    const layer = rawLayer as Record<string, unknown>;
    const candidateId = typeof layer.candidate_id === "string" ? layer.candidate_id : "";
    const rawPaths = layer.paths;
    if (!candidateIds.has(candidateId) || seen.has(candidateId)) continue;
    if (
      typeof layer.truncated !== "boolean"
      || !Array.isArray(rawPaths)
      || rawPaths.length < 1
      || rawPaths.length > MAX_STRUCTURE_INPUT_PREVIEW_PATHS_PER_LAYER
    ) return undefined;
    const paths: StructureInputPreview["layers"][number]["paths"] = [];
    for (const rawPath of rawPaths) {
      if (!rawPath || typeof rawPath !== "object" || Array.isArray(rawPath)) return undefined;
      const path = rawPath as Record<string, unknown>;
      const rawPoints = path.points;
      if (
        typeof path.closed !== "boolean"
        || !Array.isArray(rawPoints)
        || rawPoints.length < 2
        || rawPoints.length > MAX_STRUCTURE_INPUT_PREVIEW_POINTS_PER_PATH
      ) return undefined;
      const points: StructureInputPreviewPoint[] = [];
      for (const rawPoint of rawPoints) {
        const point = finiteNumbers(rawPoint, 6);
        if (!point || point.some((number) => Math.abs(number) > 10_000_000)) return undefined;
        points.push(point as StructureInputPreviewPoint);
      }
      if (candidateId.startsWith("preview-plate-")) {
        platePathCount += 1;
        platePointCount += points.length;
        if (
          platePathCount > MAX_STRUCTURE_INPUT_PREVIEW_PATHS
          || platePointCount > MAX_STRUCTURE_INPUT_PREVIEW_POINTS
        ) return undefined;
      } else {
        proposalPathCount += 1;
        proposalPointCount += points.length;
        if (
          proposalPathCount > MAX_STRUCTURE_INPUT_PREVIEW_PATHS
          || proposalPointCount > MAX_STRUCTURE_INPUT_PREVIEW_POINTS
        ) return undefined;
      }
      paths.push({ closed: path.closed, points });
    }
    seen.add(candidateId);
    layers.push({ candidate_id: candidateId, paths, truncated: layer.truncated });
  }
  if (!layers.length) return undefined;
  return {
    schema: STRUCTURE_INPUT_PREVIEW_SCHEMA,
    page_size_points: size as [number, number],
    layers,
  };
}

function normalizeStructureInputCandidates(
  value: unknown,
  expectedSourceHash: string,
  allowPlateOnly = false,
): StructureInputCandidates | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const sourceHash = canonicalSourceHash(input.source_sha256);
  const rawLayers = input.proposal_layers;
  if (
    input.schema !== STRUCTURE_INPUT_CANDIDATES_SCHEMA
    || !sourceHash
    || sourceHash !== expectedSourceHash
    || !Array.isArray(rawLayers)
    || (!allowPlateOnly && rawLayers.length < 1)
    || rawLayers.length > MAX_STRUCTURE_INPUT_CANDIDATES
    || typeof input.truncated !== "boolean"
  ) return undefined;
  const layers: StructureInputLayerCandidate[] = [];
  const ids = new Set<string>();
  const displayNames = new Set<string>();
  for (const raw of rawLayers) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const candidate = raw as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id : "";
    const name = typeof candidate.name === "string" ? candidate.name : "";
    const displayName = name.trim();
    const count = candidate.stroke_only_path_count;
    const expectedId = displayName
      ? `proposal-layer-${createHash("sha256").update(`${sourceHash}\0${name}`).digest("hex").slice(0, 16)}`
      : "";
    if (
      id !== expectedId
      || !displayName
      || name.length > 160
      || ids.has(id)
      || displayNames.has(displayName)
      || typeof count !== "number"
      || !Number.isSafeInteger(count)
      || count < 1
      || count > 1_000_000
    ) return undefined;
    ids.add(id);
    displayNames.add(displayName);
    layers.push({ id, name, stroke_only_path_count: count });
  }
  const plates = normalizePreviewPlates(input.preview_plates, sourceHash, ids, displayNames);
  if (!layers.length && !plates.length) return undefined;
  const previewIds = new Set([...ids, ...plates.map((plate) => plate.id)]);
  const preview = normalizeStructureInputPreview(input.preview, previewIds);
  return {
    schema: STRUCTURE_INPUT_CANDIDATES_SCHEMA,
    source_sha256: sourceHash,
    proposal_layers: layers,
    truncated: input.truncated,
    ...(plates.length ? { preview_plates: plates } : {}),
    ...(preview ? { preview } : {}),
  };
}

function normalizePreviewPlates(
  value: unknown,
  sourceHash: string,
  takenIds: Set<string>,
  takenNames: Set<string>,
): StructureInputPreviewPlate[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_STRUCTURE_INPUT_CANDIDATES) {
    return [];
  }
  const plates: StructureInputPreviewPlate[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const plate = raw as Record<string, unknown>;
    const id = typeof plate.id === "string" ? plate.id : "";
    const name = typeof plate.name === "string" ? plate.name : "";
    const displayName = name.trim();
    const expectedId = displayName
      ? `preview-plate-${createHash("sha256").update(`${sourceHash}\0${name}`).digest("hex").slice(0, 16)}`
      : "";
    if (
      id !== expectedId
      || !displayName
      || name.length > 160
      || ids.has(id)
      || names.has(displayName)
      || takenIds.has(id)
      || takenNames.has(displayName)
    ) continue;
    ids.add(id);
    names.add(displayName);
    plates.push({ id, name });
  }
  return plates;
}

function loadStructureInputCandidates(
  job: MockupJob,
  resolution: StructureResolution | undefined,
  allowPlateOnly = false,
): StructureInputCandidates | undefined {
  const expectedSourceHash = canonicalSourceHash(job.structure_source_sha256);
  if (!expectedSourceHash) return undefined;
  const stored = normalizeStructureInputCandidates(job.structure_input_candidates, expectedSourceHash, allowPlateOnly);
  if (stored) return stored;
  if (canonicalSourceHash(resolution?.structure?.source?.sha256) !== expectedSourceHash) return undefined;
  return normalizeStructureInputCandidates(resolution?.input_candidates, expectedSourceHash, allowPlateOnly);
}

function publicStructureInput(job: MockupJob, resolution: StructureResolution | undefined): {
  schema: "packaging-structure-input-candidates/2";
  proposal_layers: StructureInputLayerCandidate[];
  selected_ids: string[];
  source_scan?: StructureSourceScan["state"];
  truncated: boolean;
  image_url?: string;
  preview_plates?: StructureInputPreviewPlate[];
  preview?: StructureInputPreview;
} | undefined {
  const sourceScan = structureSourceScan(job, resolution)?.state;
  const allowLayerSelection = job.structure_status === "review_required";
  const candidates = allowLayerSelection ? loadStructureInputCandidates(job, resolution, true) : undefined;
  if (!candidates && !sourceScan) return undefined;
  const layers = candidates?.proposal_layers ?? [];
  const selected = new Set(Array.isArray(job.structure_input_selection_ids) ? job.structure_input_selection_ids : []);
  const preview = allowLayerSelection && (job.structure_input_preview_path || job.structure_artwork_preview_path);
  return {
    schema: STRUCTURE_INPUT_CANDIDATES_SCHEMA,
    proposal_layers: layers,
    selected_ids: layers.filter(({ id }) => selected.has(id)).map(({ id }) => id),
    ...(sourceScan ? { source_scan: sourceScan } : {}),
    truncated: candidates?.truncated ?? false,
    ...(candidates?.preview_plates?.length ? { preview_plates: candidates.preview_plates } : {}),
    ...(candidates?.preview ? { preview: candidates.preview } : {}),
    ...(preview && existsSync(preview) && underJobDir(job.id, preview)
      ? { image_url: `/api/mockups/${job.id}/structure-input-preview` }
      : {}),
  };
}

export function isStructureInputCandidateIds(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length >= 1
    && value.length <= MAX_STRUCTURE_INPUT_SELECTIONS
    && value.every((id) => typeof id === "string" && /^proposal-layer-[0-9a-f]{16}$/.test(id))
    && new Set(value).size === value.length;
}

export function prepareStructureInputSelection(
  job: MockupJob,
  candidateIds: unknown,
  retryStartedAt?: string | null,
): { job: MockupJob; changed: boolean } {
  assertWaitingForStructureInput(job);
  if (!isStructureInputCandidateIds(candidateIds)) {
    throw Object.assign(new Error("请选择 1–16 个当前稿件列出的结构图层"), { status: 400 });
  }
  const candidates = loadStructureInputCandidates(job, readStructureResolution(job));
  if (!candidates) {
    throw Object.assign(new Error("结构层候选已失效，请刷新或重新识别"), { status: 409 });
  }
  const requested = new Set(candidateIds);
  const selected = candidates.proposal_layers.filter((candidate) => requested.has(candidate.id));
  if (selected.length !== requested.size || selected.some(({ name }) => /印刷|激凹|击凹|击凸|哑油|垫白|丝印|注塑|漏银|烫/.test(name))) {
    throw Object.assign(new Error("结构层候选已变化，请刷新后重新选择"), { status: 400 });
  }
  const normalizedIds = selected.map((candidate) => candidate.id);
  if (
    retryStartedAt === undefined
    && Array.isArray(job.structure_input_selection_ids)
    && job.structure_input_selection_ids.length === normalizedIds.length
    && job.structure_input_selection_ids.every((id, index) => id === normalizedIds[index])
  ) {
    return { job, changed: false };
  }
  if (!structureSourceFileMatches(job, candidates.source_sha256)) {
    throw new StructureInputSourceUnavailable();
  }
  return { job: queueStructureInput(job, { mode: "layers", candidates, selected, retryStartedAt }), changed: true };
}

export class StructureInputSourceUnavailable extends Error {
  constructor() {
    super("原稿已缺失或变化，请重新上传。");
  }
}

export function prepareStructureSourceRescan(
  job: MockupJob,
  retryStartedAt: string | null,
): { job: MockupJob; changed: true } {
  const scan = structureSourceScan(job, readStructureResolution(job));
  if (scan?.state === "unavailable") throw new StructureInputSourceUnavailable();
  if (scan?.state !== "available") {
    throw Object.assign(new Error("结构识别结果已变化，请刷新后重试"), { status: 409 });
  }
  return { job: queueStructureInput(job, { mode: "source", sourceHash: scan.sourceHash, retryStartedAt }), changed: true };
}

type StructureSourceScan =
  | { state: "available"; sourceHash: string }
  | { state: "attempted" | "unavailable" };

function isLegacyKnifeGraph(graph: unknown, sourceHash: string): graph is {
  vertices: unknown[];
  edges: unknown[];
  validation: { errors: unknown[] };
} {
  return isRecord(graph) && graph.schema === "packaging-structure/1" && isRecord(graph.source)
    && graph.source.adapter === "illustrator-stroke-proposal/1" && graph.source.adapter_version === "1.1.0"
    && graph.source.sha256 === sourceHash && isRecord(graph.validation)
    && Array.isArray(graph.validation.errors) && Array.isArray(graph.vertices) && Array.isArray(graph.edges);
}

function isLegacyKnifePathOverflow(graph: unknown, sourceHash: string): boolean {
  return isLegacyKnifeGraph(graph, sourceHash) && graph.vertices.length === 0 && graph.edges.length === 0
    && graph.validation.errors.includes("structure_limit_exceeded");
}

function canRescanLegacyKnifeExport(
  job: MockupJob,
  resolution: StructureResolution | undefined,
  sourceHash: string,
): boolean {
  if (job.structure_code !== "structure_limit_exceeded" || job.structure_input_selection_ids !== undefined
    || resolution?.code !== job.structure_code || resolution.status !== job.structure_status) {
    return false;
  }
  const sidecarPath = job.structure_sidecar_path;
  if (!sidecarPath || !job.source_path || basename(sidecarPath) !== "structure.json"
    || basename(dirname(sidecarPath)) !== "illustrator_semantic"
    || !mockupContainedRegularPath(job.id, sidecarPath)) return false;
  const directory = dirname(sidecarPath);
  const input = readStructureArtifact(job, join(directory, "illustrator_input.json"));
  const result = readStructureArtifact(job, join(directory, "illustrator_result.json"));
  if (!input || !result || input.source_sha256 !== sourceHash
    || typeof input.source_ai !== "string" || resolve(input.source_ai) !== resolve(job.source_path)
    || typeof input.structure_json !== "string" || resolve(input.structure_json) !== resolve(sidecarPath)
    || typeof input.attempt_id !== "string" || !/^[0-9a-f]{32}$/.test(input.attempt_id)
    || !Array.isArray(input.proposal_layers) || input.proposal_layers.length !== 0
    || !isRecord(input.semantic_assignments) || Object.keys(input.semantic_assignments).length
    || result.attempt_id !== input.attempt_id || result.source_ai !== input.source_ai || result.structure_json !== input.structure_json
    || result.success !== true || result.proposal_mode !== true || !Array.isArray(result.layers)) return false;
  // The exporter chose from the full top-level inventory. The candidate menu can omit names.
  const knifeLayers = result.layers.filter(name => name === "刀版" || name === "刀线");
  if (knifeLayers.length !== 1) return false;

  const raw = readStructureArtifact(job, sidecarPath);
  if (job.structure_status === "unsupported") {
    return typeof result.proposal_path_count === "number" && Number.isSafeInteger(result.proposal_path_count)
      && result.proposal_path_count > LEGACY_KNIFE_PATH_LIMIT
      && Array.isArray(result.semantic_errors) && result.semantic_errors.includes(job.structure_code)
      && isLegacyKnifePathOverflow(raw, sourceHash) && isLegacyKnifePathOverflow(resolution.structure, sourceHash);
  }
  // The decoder capped vertices even when the Illustrator export stayed within its edge and path limits.
  return !resolution.structure && isLegacyKnifeGraph(raw, sourceHash) && raw.vertices.length > LEGACY_KNIFE_VERTEX_LIMIT;
}

function structureSourceScan(job: MockupJob, resolution: StructureResolution | undefined): StructureSourceScan | undefined {
  const waitingForLayers = waitingForStructureInput(job);
  const unsupportedOverflow = !job.flat_pouch_faces && job.job_status === "waiting_input"
    && job.structure_status === "unsupported" && job.structure_code === "structure_limit_exceeded";
  if ((!waitingForLayers && !unsupportedOverflow) || resolution?.topology?.net_proposals?.length
    || resolution?.status === "ready" || resolution?.flat_pouch) {
    return undefined;
  }
  const selected = job.structure_input_selection_ids;
  const sourceHash = canonicalSourceHash(job.structure_source_sha256);
  if (Array.isArray(selected) && selected.length === 0) {
    if (!mockupContainedRegularPath(job.id, job.source_path) || (sourceHash && !structureSourceFileMatches(job, sourceHash))) {
      return { state: "unavailable" };
    }
    return { state: "attempted" };
  }
  if (!sourceHash) return undefined;
  const recoverableSelection = waitingForLayers && resolution?.structure?.source?.sha256 === sourceHash
    && !!job.structure_code && structureSourceRecoveryCodes.has(job.structure_code)
    && isStructureInputCandidateIds(selected);
  if (!recoverableSelection && !canRescanLegacyKnifeExport(job, resolution, sourceHash)) return undefined;
  if (!structureSourceFileMatches(job, sourceHash)) return { state: "unavailable" };
  return { state: "available", sourceHash };
}

function waitingForStructureInput(job: MockupJob): boolean {
  return !job.flat_pouch_faces && job.structure_status === "review_required" && job.job_status === "waiting_input";
}

function assertWaitingForStructureInput(job: MockupJob): void {
  if (!waitingForStructureInput(job)) {
    throw Object.assign(new Error("这单当前没有待选择的包装结构层"), { status: 409 });
  }
}

type StructureInputSelection =
  | { mode: "layers"; candidates: StructureInputCandidates; selected: StructureInputLayerCandidate[]; retryStartedAt?: string | null }
  | { mode: "source"; sourceHash: string; retryStartedAt: string | null };

function queueStructureInput(job: MockupJob, input: StructureInputSelection): MockupJob {
  const source = job.source_path;
  const manifestPath = job.manifest_path;
  if (!source || !mockupContainedRegularPath(job.id, source)) {
    throw new StructureInputSourceUnavailable();
  }
  if (!manifestPath || !existsSync(manifestPath) || !underJobDir(job.id, manifestPath)) {
    throw Object.assign(new Error("打样任务文件已变化，请重新上传"), { status: 409 });
  }
  let manifest: { products?: Array<Record<string, unknown>> };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest;
  } catch {
    throw Object.assign(new Error("打样任务清单已损坏，请重新上传"), { status: 409 });
  }
  if (!Array.isArray(manifest.products) || manifest.products.length !== 1) {
    throw Object.assign(new Error("打样任务清单已变化，请重新上传"), { status: 409 });
  }
  const product = manifest.products[0];
  if (typeof product.source_ai !== "string" || resolve(product.source_ai) !== resolve(source)) {
    throw Object.assign(new Error("打样源稿已变化，请重新上传"), { status: 409 });
  }
  const nextProduct: Record<string, unknown> = { ...product, structure_engine: "v2" };
  delete nextProduct.structure_sidecar;
  delete nextProduct.artwork_pdf;
  if (input.mode === "source") {
    delete nextProduct.proposal_layers;
    delete nextProduct.proposal_source_sha256;
    nextProduct.structure_source_rescan_sha256 = input.sourceHash;
  } else {
    delete nextProduct.structure_source_rescan_sha256;
    nextProduct.proposal_layers = input.selected.map((candidate) => candidate.name);
    nextProduct.proposal_source_sha256 = input.candidates.source_sha256;
  }
  manifest.products[0] = nextProduct;
  const sourceHash = input.mode === "source" ? input.sourceHash : input.candidates.source_sha256;
  const selectionIds = input.mode === "source" ? [] : input.selected.map((candidate) => candidate.id);
  const selectionId = createHash("sha256")
    .update(`${sourceHash}\0${selectionIds.join("\0")}`)
    .digest("hex")
    .slice(0, 16);
  const selectedManifest = join(mockupRoot(), job.id, `structure-input-${selectionId}.json`);
  replaceFile(selectedManifest, JSON.stringify(manifest, null, 2));

  const nextJob: MockupJob = {
    ...job,
    structure_input_selection_ids: selectionIds,
    manifest_path: selectedManifest,
    structure_status: "analyzing",
    status: "queued",
    job_status: "queued",
    reclaim_count: 0,
  };
  if (input.retryStartedAt === undefined) {
    delete nextJob.structure_input_retry_started_at;
  } else {
    nextJob.structure_input_retry_started_at = input.retryStartedAt;
  }
  if (input.mode === "source") {
    delete nextJob.structure_input_candidates;
    delete nextJob.structure_input_preview_path;
  } else {
    nextJob.structure_input_candidates = input.candidates;
    if (
      !job.structure_input_preview_path
      && job.structure_artwork_preview_path
      && existsSync(job.structure_artwork_preview_path)
      && underJobDir(job.id, job.structure_artwork_preview_path)
    ) {
      const inputPreview = join(mockupRoot(), job.id, "structure-input-preview.png");
      copyFileSync(job.structure_artwork_preview_path, inputPreview);
      nextJob.structure_input_preview_path = inputPreview;
    }
  }
  delete nextJob.structure_code;
  delete nextJob.structure_message;
  delete nextJob.structure_resolution_path;
  delete nextJob.structure_sidecar_path;
  delete nextJob.structure_artwork_path;
  delete nextJob.structure_artwork_preview_path;
  delete nextJob.job_stage;
  delete nextJob.job_stage_label;
  delete nextJob.job_eta_s;
  delete nextJob.job_error;
  delete nextJob.error;
  delete nextJob.job_finished_at;
  saveMockup(nextJob);
  return nextJob;
}

function finiteNumbers(value: unknown, count: number): number[] | null {
  if (!Array.isArray(value) || value.length !== count) return null;
  const numbers: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item)) return null;
    numbers.push(item);
  }
  return numbers;
}

function finitePointPairs(value: unknown, maxPoints = 128): Array<[number, number]> | undefined {
  if (!Array.isArray(value) || value.length < 3 || value.length > maxPoints) return undefined;
  const points: Array<[number, number]> = [];
  for (const raw of value) {
    const point = finiteNumbers(raw, 2);
    if (!point) return undefined;
    points.push([point[0], point[1]]);
  }
  return points;
}

function positiveDimensions(value: unknown): StructureNetProposal["dimensions_mm"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const width = Number(raw.width);
  const depth = Number(raw.depth);
  const height = Number(raw.height);
  if (![width, depth, height].every((item) => Number.isFinite(item) && item > 0)) return undefined;
  return { width, depth, height };
}

function structurePreviewFromResolution(
  job: MockupJob,
  resolution: StructureResolution | undefined,
): {
  faces: StructurePreviewFace[];
  net_proposals: StructureNetProposal[];
  page_size_mm?: [number, number];
  image_url?: string;
} | undefined {
  if (!resolution) return undefined;
  try {
    const currentStructureHash = typeof resolution.structure?.structure_hash === "string"
      && /^sha256:[0-9a-f]{64}$/.test(resolution.structure.structure_hash)
      ? resolution.structure.structure_hash
      : null;
    const resolutionSourceHash = typeof resolution.structure?.source?.sha256 === "string"
      && /^[0-9a-f]{64}$/.test(resolution.structure.source.sha256)
      ? resolution.structure.source.sha256
      : null;
    const jobSourceHash = typeof job.structure_source_sha256 === "string"
      && /^[0-9a-f]{64}$/.test(job.structure_source_sha256)
      ? job.structure_source_sha256
      : null;
    const sourceMatchesJob = resolutionSourceHash !== null
      && jobSourceHash !== null
      && resolutionSourceHash === jobSourceHash;
    const raw = resolution.topology?.face_proposal;
    if (!Array.isArray(raw) || raw.length > 1000) return undefined;
    const faces: StructurePreviewFace[] = [];
    for (const value of raw) {
      if (!value || typeof value !== "object") continue;
      const face = value as Record<string, unknown>;
      const id = typeof face.id === "string" ? face.id : "";
      const bounds = finiteNumbers(face.bounds_mm, 4);
      const centroid = finiteNumbers(face.centroid_mm, 2);
      const size = finiteNumbers(face.size_mm, 2);
      const points = finitePointPairs(face.points_mm);
      if (!id || !bounds || !centroid) continue;
      faces.push({
        id,
        bounds_mm: bounds as StructurePreviewFace["bounds_mm"],
        centroid_mm: centroid as StructurePreviewFace["centroid_mm"],
        rectangular: face.rectangular === true,
        ...(size ? { size_mm: size as [number, number] } : {}),
        ...(points ? { points_mm: points } : {}),
      });
    }
    if (!faces.length) return undefined;
    const faceIds = new Set(faces.map((face) => face.id));
    const polygonFaceIds = new Set(
      faces.filter((face) => Boolean(face.points_mm)).map((face) => face.id),
    );
    const netProposals: StructureNetProposal[] = [];
    const rawNets = resolution.topology?.net_proposals;
    if (Array.isArray(rawNets) && rawNets.length <= 24) {
      for (const value of rawNets) {
        if (!value || typeof value !== "object") continue;
        const net = value as Record<string, unknown>;
        const id = typeof net.id === "string" ? net.id : "";
        const faceIdsRaw = Array.isArray(net.face_ids) ? net.face_ids.map(String) : [];
        const bodyIds = Array.isArray(net.body_face_ids) ? net.body_face_ids.map(String) : [];
        const capIds = Array.isArray(net.cap_face_ids) ? net.cap_face_ids.map(String) : [];
        const stripAxis = net.strip_axis === "x" || net.strip_axis === "y" ? net.strip_axis : null;
        const bounds = finiteNumbers(net.bounds_mm, 4);
        if (net.schema === POUCH_NET_PROPOSAL_SCHEMA) {
          const pouchAnchors = Array.isArray(net.valid_anchors) ? net.valid_anchors : null;
          if (
            !isStructureProposalId(id)
            || !currentStructureHash
            || !sourceMatchesJob
            || net.structure_hash !== currentStructureHash
            || faceIdsRaw.length !== 2
            || new Set(faceIdsRaw).size !== 2
            || bodyIds.length !== 2
            || new Set(bodyIds).size !== 2
            || bodyIds.some((faceId) => !faceIdsRaw.includes(faceId))
            || faceIdsRaw.some((faceId) => !faceIds.has(faceId))
            || faceIdsRaw.some((faceId) => !polygonFaceIds.has(faceId))
            || !pouchAnchors
            || pouchAnchors.length < 1
            || pouchAnchors.length > 2
          ) {
            continue;
          }
          const pouchValid: NonNullable<StructureNetProposal["valid_anchors"]> = [];
          for (const rawAnchor of pouchAnchors) {
            if (!rawAnchor || typeof rawAnchor !== "object" || Array.isArray(rawAnchor)) continue;
            const anchor = rawAnchor as Record<string, unknown>;
            const frontFaceId = typeof anchor.front_face_id === "string" ? anchor.front_face_id : "";
            const rawTurns = Array.isArray(anchor.quarter_turns) ? anchor.quarter_turns : [];
            const turns = rawTurns.filter((turn): turn is number => (
              typeof turn === "number" && Number.isInteger(turn) && turn >= 0 && turn <= 3
            ));
            const preferred = anchor.preferred_quarter_turns;
            if (
              !bodyIds.includes(frontFaceId)
              || !turns.length
              || turns.length !== rawTurns.length
              || new Set(turns).size !== turns.length
              || typeof preferred !== "number"
              || !Number.isInteger(preferred)
              || !turns.includes(preferred)
            ) continue;
            pouchValid.push({
              front_face_id: frontFaceId,
              quarter_turns: turns as Array<0 | 1 | 2 | 3>,
              preferred_quarter_turns: preferred as 0 | 1 | 2 | 3,
            });
          }
          if (
            pouchValid.length !== pouchAnchors.length
            || new Set(pouchValid.map((anchor) => anchor.front_face_id)).size !== pouchValid.length
          ) continue;
          const pouchDimensions = positiveDimensions(net.dimensions_mm);
          if (net.dimensions_mm !== undefined && !pouchDimensions) continue;
          netProposals.push({
            schema: POUCH_NET_PROPOSAL_SCHEMA,
            id,
            face_ids: faceIdsRaw,
            body_face_ids: bodyIds,
            packaging_family: "pouch",
            ...(bounds ? { bounds_mm: bounds as StructureNetProposal["bounds_mm"] } : {}),
            ...(pouchDimensions ? { dimensions_mm: pouchDimensions } : {}),
            valid_anchors: pouchValid,
          });
          continue;
        }
        if (
          net.schema !== BOX_NET_PROPOSAL_SCHEMA ||
          !isStructureProposalId(id) ||
          !currentStructureHash ||
          !sourceMatchesJob ||
          net.structure_hash !== currentStructureHash ||
          faceIdsRaw.length < 6 ||
          faceIdsRaw.length > 8 ||
          new Set(faceIdsRaw).size !== faceIdsRaw.length ||
          bodyIds.length !== 4 ||
          new Set(bodyIds).size !== 4 ||
          capIds.length !== 2 ||
          new Set(capIds).size !== 2 ||
          new Set([...bodyIds, ...capIds]).size !== 6 ||
          !stripAxis ||
          bodyIds.some((faceId) => !faceIdsRaw.includes(faceId)) ||
          capIds.some((faceId) => !faceIdsRaw.includes(faceId)) ||
          faceIdsRaw.some((faceId) => !faceIds.has(faceId)) ||
          faceIdsRaw.some((faceId) => !polygonFaceIds.has(faceId))
        ) {
          continue;
        }
        const dimensions = positiveDimensions(net.dimensions_mm);
        const rawAnchors = Array.isArray(net.valid_anchors) ? net.valid_anchors : null;
        if (net.dimensions_mm !== undefined && !dimensions) continue;
        if (!rawAnchors || !rawAnchors.length || rawAnchors.length > 4) continue;
        const validAnchors: NonNullable<StructureNetProposal["valid_anchors"]> = [];
        for (const rawAnchor of rawAnchors) {
          if (!rawAnchor || typeof rawAnchor !== "object" || Array.isArray(rawAnchor)) continue;
          const anchor = rawAnchor as Record<string, unknown>;
          const frontFaceId = typeof anchor.front_face_id === "string" ? anchor.front_face_id : "";
          const rawTurns = Array.isArray(anchor.quarter_turns) ? anchor.quarter_turns : [];
          const turns = rawTurns.filter((turn): turn is number => (
            typeof turn === "number" && Number.isInteger(turn) && turn >= 0 && turn <= 3
          ));
          const preferred = anchor.preferred_quarter_turns;
          if (
            !bodyIds.includes(frontFaceId)
            || !turns.length
            || turns.length !== rawTurns.length
            || new Set(turns).size !== turns.length
            || typeof preferred !== "number"
            || !Number.isInteger(preferred)
            || !turns.includes(preferred)
          ) continue;
          validAnchors.push({
            front_face_id: frontFaceId,
            quarter_turns: turns as Array<0 | 1 | 2 | 3>,
            preferred_quarter_turns: preferred as 0 | 1 | 2 | 3,
          });
        }
        if (
          validAnchors.length !== rawAnchors.length
          || new Set(validAnchors.map((anchor) => anchor.front_face_id)).size !== validAnchors.length
        ) continue;
        const rawClosures = Array.isArray(net.closure_assemblies) ? net.closure_assemblies : undefined;
        if (!rawClosures || rawClosures.length !== 2) continue;
        const closures: NonNullable<StructureNetProposal["closure_assemblies"]> = [];
        const closureMemberIds = new Set<string>();
        const closureSides = new Set<number>();
        for (const rawClosure of rawClosures) {
          if (!rawClosure || typeof rawClosure !== "object" || Array.isArray(rawClosure)) continue;
          const closure = rawClosure as Record<string, unknown>;
          const primaryFaceId = typeof closure.primary_face_id === "string" ? closure.primary_face_id : "";
          const side = closure.side === -1 || closure.side === 1 ? closure.side : null;
          const extent = closure.extent === "full" || closure.extent === "partial" ? closure.extent : null;
          const closureKind = closure.closure_kind === "full"
            || closure.closure_kind === "clearance"
            || closure.closure_kind === "assembly"
            ? closure.closure_kind
            : null;
          const ratio = closure.coverage_ratio;
          const rawMembers = Array.isArray(closure.members) ? closure.members : null;
          const expectedMembers = closureKind === "assembly" ? 2 : 1;
          if (
            !capIds.includes(primaryFaceId)
            || side === null
            || closureSides.has(side)
            || !extent
            || !closureKind
            || typeof ratio !== "number"
            || !Number.isFinite(ratio)
            || ratio <= 0
            || ratio > 1
            || !rawMembers
            || rawMembers.length !== expectedMembers
            || (closureKind === "full" && Math.abs(ratio - 1) > 1e-6)
            || (closureKind === "assembly" && ratio < MIN_ASSEMBLY_UNION_RATIO)
          ) continue;
          const members: NonNullable<StructureNetProposal["closure_assemblies"]>[number]["members"] = [];
          for (const rawMember of rawMembers) {
            if (!rawMember || typeof rawMember !== "object" || Array.isArray(rawMember)) continue;
            const member = rawMember as Record<string, unknown>;
            const faceId = typeof member.face_id === "string" ? member.face_id : "";
            const bodyId = typeof member.attached_body_face_id === "string" ? member.attached_body_face_id : "";
            const memberExtent = member.extent === "full" || member.extent === "partial" ? member.extent : null;
            const memberRatio = member.coverage_ratio;
            if (
              !faceIdsRaw.includes(faceId)
              || bodyIds.includes(faceId)
              || closureMemberIds.has(faceId)
              || !bodyIds.includes(bodyId)
              || !memberExtent
              || typeof memberRatio !== "number"
              || !Number.isFinite(memberRatio)
              || memberRatio <= 0
              || memberRatio > 1
              || (closureKind === "assembly" && (
                memberExtent !== "partial"
                || memberRatio < MIN_ASSEMBLY_MEMBER_RATIO
                || memberRatio > MAX_ASSEMBLY_MEMBER_RATIO
              ))
            ) continue;
            closureMemberIds.add(faceId);
            members.push({
              face_id: faceId,
              attached_body_face_id: bodyId,
              extent: memberExtent,
              coverage_ratio: memberRatio,
            });
          }
          if (members.length !== expectedMembers || !members.some((member) => member.face_id === primaryFaceId)) continue;
          if (closureKind === "assembly") {
            const attachmentIndexes = members.map((member) => bodyIds.indexOf(member.attached_body_face_id));
            const declaredMemberCoverage = members.reduce((total, member) => total + member.coverage_ratio, 0);
            if (
              attachmentIndexes.length !== 2
              || Math.abs(attachmentIndexes[0] - attachmentIndexes[1]) !== 2
              || ratio > Math.min(1, declaredMemberCoverage) + 1e-6
              || declaredMemberCoverage > MAX_ASSEMBLY_MEMBER_SUM_RATIO + 1e-6
            ) continue;
          } else if (Math.abs(members[0].coverage_ratio - ratio) > 1e-6) {
            continue;
          }
          closureSides.add(side);
          closures.push({
            primary_face_id: primaryFaceId,
            side,
            extent,
            closure_kind: closureKind,
            coverage_ratio: ratio,
            members,
          });
        }
        if (
          closures.length !== 2
          || closureSides.size !== 2
          || new Set([...bodyIds, ...closureMemberIds]).size !== faceIdsRaw.length
          || faceIdsRaw.some((faceId) => !bodyIds.includes(faceId) && !closureMemberIds.has(faceId))
        ) continue;
        netProposals.push({
          schema: BOX_NET_PROPOSAL_SCHEMA,
          id,
          face_ids: faceIdsRaw,
          body_face_ids: bodyIds as StructureNetProposal["body_face_ids"],
          cap_face_ids: capIds as StructureNetProposal["cap_face_ids"],
          strip_axis: stripAxis,
          ...(bounds ? { bounds_mm: bounds as StructureNetProposal["bounds_mm"] } : {}),
          ...(dimensions ? { dimensions_mm: dimensions } : {}),
          ...(validAnchors.length ? { valid_anchors: validAnchors } : {}),
          closure_assemblies: closures,
        });
      }
    }
    const pageSize = finiteNumbers(resolution.structure?.source?.page_size, 2);
    const hasPreview = mockupStructureArtworkPreviewPath(job);
    return {
      faces,
      net_proposals: netProposals,
      ...(pageSize && pageSize.every((value) => value > 0)
        ? { page_size_mm: pageSize as [number, number] }
        : {}),
      ...(hasPreview ? { image_url: `/api/mockups/${job.id}/structure-preview` } : {}),
    };
  } catch {
    return undefined;
  }
}

export function prepareStructureConfirmation(
  job: MockupJob,
  decision: StructureConfirmationDecision,
): { source: string; resolution: string; decisions: string; output: string } {
  const required = {
    source: job.source_path,
    resolution: job.structure_resolution_path,
    artwork: job.structure_artwork_path,
  };
  for (const [label, path] of Object.entries(required)) {
    if (!path || !existsSync(path) || !underJobDir(job.id, path)) {
      throw Object.assign(new Error(`结构确认缺少${label}文件，请重新识别`), { status: 409 });
    }
  }
  const root = join(mockupRoot(), job.id);
  const normalizedDecision: StructureConfirmationDecision = {
    anchor: {
      proposal_id: decision.anchor.proposal_id,
      front_face_id: decision.anchor.front_face_id,
      quarter_turns: decision.anchor.quarter_turns,
    },
  };
  const decisionsPayload = JSON.stringify(normalizedDecision, null, 2);
  const decisionId = createHash("sha256").update(decisionsPayload).digest("hex").slice(0, 16);
  const decisions = join(root, `structure_decisions-${decisionId}.json`);
  const output = join(root, `structure_approved-${decisionId}.json`);
  replaceFile(decisions, decisionsPayload);
  return {
    source: required.source as string,
    resolution: required.resolution as string,
    decisions,
    output,
  };
}

export function acceptStructureConfirmation(job: MockupJob, approvedSidecar: string): MockupJob {
  const artwork = job.structure_artwork_path;
  const manifestPath = job.manifest_path;
  if (
    !approvedSidecar ||
    !existsSync(approvedSidecar) ||
    !underJobDir(job.id, approvedSidecar) ||
    !artwork ||
    !existsSync(artwork) ||
    !underJobDir(job.id, artwork) ||
    !manifestPath ||
    !existsSync(manifestPath) ||
    !underJobDir(job.id, manifestPath)
  ) {
    throw Object.assign(new Error("结构确认结果不完整，请重新识别"), { status: 409 });
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    products?: Array<Record<string, unknown>>;
  };
  if (!Array.isArray(manifest.products) || manifest.products.length !== 1) {
    throw Object.assign(new Error("打样任务清单已变化，请重新识别"), { status: 409 });
  }
  const confirmedProduct: Record<string, unknown> = {
    ...manifest.products[0],
    structure_engine: "v2",
    structure_sidecar: approvedSidecar,
    artwork_pdf: artwork,
  };
  delete confirmedProduct.structure_source_rescan_sha256;
  manifest.products[0] = confirmedProduct;
  const confirmedManifest = join(mockupRoot(), job.id, "confirmed_manifest.json");
  replaceFile(confirmedManifest, JSON.stringify(manifest, null, 2));
  job.manifest_path = confirmedManifest;
  job.structure_sidecar_path = approvedSidecar;
  job.structure_status = "ready";
  job.structure_code = undefined;
  job.structure_message = undefined;
  job.status = "queued";
  job.job_status = "queued";
  job.job_stage = undefined;
  job.job_stage_label = undefined;
  job.job_eta_s = undefined;
  job.job_error = undefined;
  job.reclaim_count = 0;
  delete job.job_finished_at;
  delete job.notify_job_id;
  job.notify_sent = false;
  saveMockup(job);
  return job;
}

const READ_PANEL_NAME = /^panel_(front|back|right|left|top|bottom)\.png$/;
const REQUIRED_PRINT_FACES = ["front", "back", "left", "right"] as const;
const RESOLVED_PACKAGING_SCHEMA = "resolved-packaging-job/3";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngMagicAtPath(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(8);
    const n = readSync(fd, buf, 0, 8, 0);
    return n >= 8 && buf.equals(PNG_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function hasResolvedPackagingJob(path: string): boolean {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const resolved = data.schema === RESOLVED_PACKAGING_SCHEMA ? data : data.resolved;
    if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) return false;
    const payload = resolved as Record<string, unknown>;
    return payload.schema === RESOLVED_PACKAGING_SCHEMA && Boolean(payload.faces) && typeof payload.faces === "object";
  } catch {
    return false;
  }
}

export function requiredPrintFacesReady(jobId: string): boolean {
  if (!isTid(jobId) || existsSync(printFacesPublicationMarker(jobId))) return false;
  for (const face of REQUIRED_PRINT_FACES) {
    const path = join(mockupRoot(false), jobId, "assets", `panel_${face}.png`);
    if (!existsSync(path) || !underJobDir(jobId, path) || !pngMagicAtPath(path)) return false;
  }
  return true;
}

export type PrintFaceRepairSource = {
  jobDir: string;
  artwork: string;
  resolved: string;
  assets: string;
};

export function printFaceRepairSource(job: MockupJob): PrintFaceRepairSource | null {
  if (job.structure_engine !== "v2" || job.flat_pouch_faces) return null;
  const artwork = job.structure_artwork_path;
  const resolved = job.structure_resolution_path;
  if (!isMockupJobFile(job.id, artwork) || !isMockupJobFile(job.id, resolved)) return null;
  if (!hasResolvedPackagingJob(resolved)) return null;
  const jobDir = join(mockupRoot(false), job.id);
  return { jobDir, artwork, resolved, assets: join(jobDir, "assets") };
}

export function printFaceRepairActive(job: MockupJob): boolean {
  return job.print_faces_request?.status === "queued" || job.print_faces_request?.status === "running";
}

export function unfoldedPrintActive(job: MockupJob): boolean {
  return job.unfolded_print_request?.status === "queued" || job.unfolded_print_request?.status === "running";
}

function readyPrintFaceCount(jobId: string): number {
  if (!isTid(jobId) || existsSync(printFacesPublicationMarker(jobId))) return 0;
  let ready = 0;
  for (const face of PRINT_FACE_NAMES) {
    const path = join(mockupRoot(false), jobId, "assets", `panel_${face}.png`);
    if (existsSync(path) && underJobDir(jobId, path) && pngMagicAtPath(path)) ready += 1;
  }
  return ready;
}

/**
 * Validate the six fixed panel paths without reading their payloads. The
 * total cap is the same 256 MiB envelope used by print assets, so a
 * download cannot first allocate six independent 256 MiB buffers.
 */
export function printFacesZipEntries(jobId: string): Array<{ name: string; path: string }> | null {
  if (readyPrintFaceCount(jobId) !== PRINT_FACE_NAMES.length) return null;
  const entries: Array<{ name: string; path: string }> = [];
  let total = 0;
  for (const face of PRINT_FACE_NAMES) {
    const path = join(mockupRoot(false), jobId, "assets", `panel_${face}.png`);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > UNFOLDED_BINARY_MAX_BYTES || !pngMagicAtPath(path)) return null;
      total += stat.size;
      if (total > UNFOLDED_BINARY_MAX_BYTES) return null;
      entries.push({ name: `panel_${face}.png`, path });
    } catch {
      return null;
    }
  }
  return entries;
}

function canRepairPrintFaces(job: MockupJob): boolean {
  if (isGenerationManagedMockup(job)) return false;
  return job.status === "done" && printFaceRepairSource(job) !== null
    && (printFaceRepairActive(job) || job.print_faces_request?.status === "failed" || !requiredPrintFacesReady(job.id));
}

type RelightStudioSource = {
  jobDir: string;
  manifest: string;
};

function findResolvedJobPath(jobDir: string, jobId: string): string | null {
  let entriesRead = 0;
  const walk = (dir: string, depth = 0): string | null => {
    if (depth > 6 || entriesRead > 256) return null;
    if (!existsSync(dir)) return null;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++entriesRead > 256) return null;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        const nested = walk(path, depth + 1);
        if (nested) return nested;
        continue;
      }
      if (entry.isFile() && entry.name === "resolved_job.json" && underJobDir(jobId, path)) {
        return path;
      }
    }
    return null;
  };
  return walk(jobDir);
}

function hasRelightAssets(path: string, jobId: string): boolean {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const assets = data.assets;
    const outputs = data.outputs;
    if (!assets || typeof assets !== "object" || Array.isArray(assets)) return false;
    if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) return false;
    for (const face of ["front", "right", "back", "left", "top", "bottom"] as const) {
      const panel = String((assets as Record<string, unknown>)[face] || "");
      if (!isMockupJobFile(jobId, panel) || !pngMagicAtPath(panel)) return false;
    }
    const front = String((outputs as Record<string, unknown>).front_right || "");
    const back = String((outputs as Record<string, unknown>).back_left || "");
    return Boolean(isMockupJobFile(jobId, front) && isMockupJobFile(jobId, back));
  } catch {
    return false;
  }
}

function relightStudioSource(job: MockupJob): RelightStudioSource | null {
  if (job.structure_engine !== "v2") return null;
  const jobDir = join(mockupRoot(false), job.id);
  const manifest = job.manifest_path || join(jobDir, "manifest.json");
  if (!isMockupJobFile(job.id, manifest)) return null;
  const resolved = findResolvedJobPath(jobDir, job.id);
  if (!resolved || !hasRelightAssets(resolved, job.id)) return null;
  return { jobDir, manifest };
}

/**
 * 读取已落盘的 resolved_job 原始字节。这不是 RF-02 验证。
 * 验证必须走 jobs 注入的服务端验证适配器；禁止把 JSON.parse 或自报哈希当已验证。
 */
export function mockupRenderPlanBytes(job: MockupJob): { path: string; bytes: Buffer } | null {
  const jobDir = join(mockupRoot(false), job.id);
  const resolved = findResolvedJobPath(jobDir, job.id);
  if (!resolved || !isMockupJobFile(job.id, resolved)) return null;
  const bytes = readBoundedFile(resolved, 8 * 1024 * 1024);
  return bytes ? { path: resolved, bytes } : null;
}

function readBoundedFile(path: string, maxBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return undefined;
    fd = openSync(path, "r");
    const before = fstatSync(fd);
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes) return undefined;
    // Bound the read even if the file grows after its size was checked.
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, count);
      if (!n) break;
      count += n;
    }
    const after = fstatSync(fd);
    if (count !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return undefined;
    return bytes.subarray(0, count);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function mockupJobDir(id: string): string {
  return join(mockupRoot(false), id);
}

export function mockupProjectCode(id: string): string {
  return id.slice(0, 8);
}

export function printFacesPublicationMarker(id: string): string {
  return join(mockupJobDir(id), ".print-faces-publishing");
}

function canRelightStudio(job: MockupJob): boolean {
  if (job.flat_pouch_faces || isGenerationManagedMockup(job)) return false;
  const mutationStatus = job.render_mutation?.status;
  if (mutationStatus === "queued" || mutationStatus === "running") return false;
  return job.status === "done" && relightStudioSource(job) !== null;
}

function readKeyForPanelName(name: string): string | undefined {
  const match = basename(name).toLowerCase().match(READ_PANEL_NAME);
  return match ? `read_${match[1]}` : undefined;
}

function stillKeyFromName(lower: string): string {
  const card = lower.includes("_card.png");
  let base = "";
  if (lower.endsWith(".png") && lower.includes("front_right")) {
    if (/front_right_set(?:_card)?\.png$/.test(lower)) base = "white_a_set";
    else if (/front_right_ground(?:_card)?\.png$/.test(lower)) base = "white_a_ground";
    else base = "white_a";
  } else if (lower.endsWith(".png") && lower.includes("back_left")) {
    if (/back_left_set(?:_card)?\.png$/.test(lower)) base = "white_b_set";
    else if (/back_left_ground(?:_card)?\.png$/.test(lower)) base = "white_b_ground";
    else base = "white_b";
  }
  if (!base) return "";
  return card ? `${base}_card` : base;
}

const STILL_FILE_KEYS = new Set([
  "white_a",
  "white_b",
  "white_a_ground",
  "white_b_ground",
  "white_a_set",
  "white_b_set",
  "white_a_card",
  "white_b_card",
  "white_a_ground_card",
  "white_b_ground_card",
  "white_a_set_card",
  "white_b_set_card",
]);

export function isWhiteFile(key: string, name: string): boolean {
  const lower = name.toLowerCase();
  if (STILL_FILE_KEYS.has(key)) {
    return stillKeyFromName(lower) === key;
  }
  if (key.startsWith("read_")) return readKeyForPanelName(name) === key;
  if (key === "unfolded_print") return name.toLowerCase() === UNFOLDED_PRINT_NAME;
  return true;
}

export function mockupFileBrokenMessage(key: string): string {
  if (key.startsWith("read_")) return "这张印刷面图坏了，不是 PNG。重新打样后才能读字。";
  return "这张白底图坏了，不是 PNG。回到打样台重新打。";
}

export function collectOutputs(root: string): MockupJob["files"] {
  const found: MockupJob["files"] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) {
        if (!name.name.startsWith(".")) walk(p);
      } else if (/\.(glb|png|pptx|pdf)$/i.test(name.name)) {
        const lower = name.name.toLowerCase();
        let key = "";
        if (lower.endsWith(".glb")) key = "glb";
        else if (lower.endsWith(".pptx")) key = "ppt";
        else if (lower.endsWith(".pdf") && lower.includes("white_sheet")) key = "sheet";
        else key = stillKeyFromName(lower);
        if (!key && lower.endsWith(".png")) {
          const readKey = readKeyForPanelName(name.name);
          if (!readKey) continue;
          const rel = relative(root, p).replace(/\\/g, "/").toLowerCase();
          if (rel !== `assets/${basename(p).toLowerCase()}`) continue;
          key = readKey;
        }
        if (!key) continue;
        if (found.some((f) => f.key === key)) continue;
        found.push({ key, path: p, name: basename(p) });
      }
    }
  };
  walk(root);
  return found;
}

function underJobDir(jobId: string, p: string): boolean {
  const root = resolve(mockupRoot(false), jobId);
  const full = resolve(p);
  const lexical = relative(root, full);
  if (Boolean(lexical) && !lexical.startsWith("..") && !isAbsolute(lexical)) return true;
  try {
    const rel = relative(realpathSync(root), realpathSync(full));
    return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function liveReadPanelFiles(job: MockupJob): MockupJob["files"] {
  if (existsSync(printFacesPublicationMarker(job.id))) return [];
  const flatFaces = job.flat_pouch_faces;
  const faces = flatFaces ? flatPouchFaceNames(flatFaces) : ["front", "back", "right", "left", "top", "bottom"];
  const files: MockupJob["files"] = [];
  for (const face of faces) {
    const name = `panel_${face}.png`;
    const path = join(mockupRoot(false), job.id, "assets", name);
    if (flatFaces ? mockupContainedRegularPath(job.id, path) : existsSync(path) && underJobDir(job.id, path)) {
      files.push({ key: `read_${face}`, path, name });
    }
  }
  return files;
}

type PublicMockupFile = {
  key: string;
  name: string;
  texture_format?: GlbTextureFormat;
  glb_version?: string;
  glb_original_version?: string;
};

/**
 * GLB 才带 texture_format（"webp" | "png"），由 extensionsUsed 判定并按文件缓存；读不出则不输出。
 * 旁路开关打开（且非代际托管单）时：与文件路由同一校验、同一缓存，
 * texture_format 报默认端点实际返回内容的格式，并带 glb_version（默认端点内容 sha256 前 16 位）
 * 与 glb_original_version（原件 sha256 前 16 位，即 ?variant=original 的内容）。开关关时不输出版本字段。
 */
function publicMockupFile(job: MockupJob, file: { key: string; name: string; path?: string }): PublicMockupFile {
  if (file.key !== "glb") return { key: file.key, name: file.name };
  const path = fileOf(job, "glb")?.path;
  const versions = glbWebpVariantEnabled() && !isGenerationManagedMockup(job) ? glbWebpVariantVersions(job.id, path) : null;
  const format = versions?.variantVerified ? "webp" : glbTextureFormat(path);
  const out: PublicMockupFile = { key: file.key, name: file.name };
  if (format) out.texture_format = format;
  if (versions) {
    out.glb_version = versions.glb_version;
    out.glb_original_version = versions.glb_original_version;
  }
  return out;
}

function listedMockupFiles(job: MockupJob): PublicMockupFile[] {
  const flatFaces = job.flat_pouch_faces;
  const files = job.files || [];
  const keys = flatFaces ? flatPouchFaceNames(flatFaces).map((face) => `read_${face}`) : undefined;
  const listed = keys ? files.filter((file) => keys.includes(file.key)) : files;
  return listed.map((file) => publicMockupFile(job, file));
}

function visibleMockupFiles(job: MockupJob): PublicMockupFile[] {
  const livePanels = liveReadPanelFiles(job);
  if (job.flat_pouch_faces) return livePanels.map((file) => publicMockupFile(job, file));
  const byKey = new Map<string, PublicMockupFile>();
  const publishingFaces = existsSync(printFacesPublicationMarker(job.id));
  for (const file of job.files || []) {
    if (!file.key || !file.name) continue;
    if (publishingFaces && file.key.startsWith("read_")) continue;
    byKey.set(file.key, publicMockupFile(job, file));
  }
  for (const file of livePanels) {
    if (!byKey.has(file.key)) byKey.set(file.key, { key: file.key, name: file.name });
  }
  return [...byKey.values()];
}

export function isMockupJobFile(jobId: string, path: string | null | undefined): path is string {
  return Boolean(path && existsSync(path) && underJobDir(jobId, path));
}

export function mockupContainedRegularPath(id: string, path?: unknown): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  try {
    const root = mockupJobDir(id);
    if (!lstatSync(root).isDirectory() || !lstatSync(path).isFile()) return undefined;
    const actual = realpathSync(path);
    const rel = relative(realpathSync(root), actual);
    return rel && !rel.startsWith("..") && !isAbsolute(rel) ? actual : undefined;
  } catch {
    return undefined;
  }
}

export function unfoldedSourceResolutionPath(job: MockupJob): string | undefined {
  return mockupContainedRegularPath(job.id, join(mockupJobDir(job.id), mockupProjectCode(job.id), "structure_resolution.json"))
    || mockupContainedRegularPath(job.id, job.structure_resolution_path);
}

export function mockupStructureArtworkPreviewPath(job: MockupJob): string | undefined {
  if (job.flat_pouch_faces) return awaitingFlatPouchFront(job) ? verifiedFlatPouchPreview(job)?.imagePath : undefined;
  const path = mockupContainedRegularPath(job.id, job.structure_artwork_preview_path);
  return path && pngMagicAtPath(path) ? path : undefined;
}

export function mockupUnfoldedPrint(job: MockupJob, allowLegacyGeometryRetry = false): ReturnType<typeof projectUnfoldedPrint> {
  if (job.flat_pouch_faces) return { status: "unavailable" };
  const root = mockupJobDir(job.id);
  return projectUnfoldedPrint({
    request: job.unfolded_print_request,
    asset: job.unfolded_print_asset,
    generationId: job.current_render_generation_id || "",
    sourceSha256: sha256RegularFile(join(root, UNFOLDED_SOURCE_NAME), root, UNFOLDED_SOURCE_MAX_BYTES),
    pdfReady: pdfHeaderRegularFile(join(root, "assets", UNFOLDED_PRINT_NAME), root),
    legacyGeometryRetry: allowLegacyGeometryRetry && legacyUnfoldedGeometryRetry(job),
  });
}

export function fileOf(job: MockupJob, key: string) {
  if (job.flat_pouch_faces || key.startsWith("read_")) {
    return liveReadPanelFiles(job).find((item) => item.key === key);
  }
  if (key === "unfolded_print") {
    if (mockupUnfoldedPrint(job).status !== "ready") return undefined;
    const path = join(mockupRoot(false), job.id, "assets", UNFOLDED_PRINT_NAME);
    if (!pdfHeaderRegularFile(path, join(mockupRoot(false), job.id)) || !underJobDir(job.id, path)) return undefined;
    return { key, path, name: UNFOLDED_PRINT_NAME };
  }
  const listed = job.files.find((x) => x.key === key);
  if (!listed) return undefined;
  if (listed.path && existsSync(listed.path) && underJobDir(job.id, listed.path)) return listed;
  const guess = join(mockupRoot(false), job.id, basename(listed.name || "file"));
  if (existsSync(guess) && underJobDir(job.id, guess)) return { ...listed, path: guess };
  return undefined;
}

function templatesDir(): string {
  return join(PACKAGING, "templates");
}

function isSmokeTemplate(name: string): boolean {
  return /smoke/i.test(name);
}

export function productionTemplatePaths(): string[] {
  const dir = templatesDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json") && !isSmokeTemplate(name))
    .sort()
    .map((name) => join(dir, name));
}

export function defaultTemplatePath(): string {
  const all = productionTemplatePaths();
  const preferred = all.find((p) => basename(p) === "flower_box_47_5x47_5x177_5.json");
  const hit = preferred || all[0];
  if (!hit || !existsSync(hit)) {
    throw Object.assign(new Error("缺少花盒模板"), { status: 412 });
  }
  return hit;
}

/** Product/ground stills anywhere except assets/. Leaves assets/panel_*.png. */
export function unlinkSameGenerationStills(jobId: string): void {
  const root = join(mockupRoot(false), jobId);
  if (!existsSync(root)) return;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "assets" || entry.name.startsWith(".")) continue;
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!stillKeyFromName(entry.name.toLowerCase())) continue;
      try {
        unlinkSync(path);
      } catch {
        /* leftover check below fails the retry instead of mixing generations */
      }
    }
  };
  walk(root);
  const leftover = collectOutputs(root).some((file) => Boolean(stillKeyFromName((file.name || "").toLowerCase())));
  if (leftover) {
    throw Object.assign(new Error("旧成片删不掉，请稍后再试"), { status: 409 });
  }
}

/**
 * 打样中 / 打样失败用机上已有稿再排。不重传。进行中的 PID 由 jobs 杀掉。
 * 结构已 ready 的单跳过 Illustrator，从 Blender 再跑。
 */
export function resetMockupForRetry(job: MockupJob): MockupJob {
  if (isGenerationManagedMockup(job) || job.render_mutation?.status === "queued" || job.render_mutation?.status === "running") {
    throw generationManagedReject("retry");
  }
  if (activeStructureConfirmations.has(job.id)) {
    throw Object.assign(new Error("结构正在确认，暂时不能重试"), { status: 409 });
  }
  if (unfoldedPrintActive(job)) {
    throw Object.assign(new Error("正在做净版展开，暂时不能重试"), { status: 409 });
  }
  if (job.status === "done") {
    throw Object.assign(new Error("已经出图，不用重试"), { status: 409 });
  }
  if (job.status === "review_required") {
    throw Object.assign(new Error("先确认结构再打样"), { status: 409 });
  }
  if (job.status === "unsupported") {
    throw Object.assign(new Error("当前结构还不支持，不能重试"), { status: 409 });
  }
  if (job.status !== "queued" && job.status !== "running" && job.status !== "failed") {
    throw Object.assign(new Error("这单当前不能重试"), { status: 409 });
  }
  if (!isMockupJobFile(job.id, job.source_path)) {
    throw Object.assign(new Error("稿件不在了，请重新上传"), { status: 409 });
  }
  unlinkSameGenerationStills(job.id);
  const resultPath = join(mockupRoot(false), job.id, "pipeline_result.json");
  if (existsSync(resultPath)) {
    try {
      unlinkSync(resultPath);
    } catch {
      /* 删不掉时下一次仍可能命中旧缓存，不要假装已经强制重跑 */
    }
  }
  job.status = "queued";
  job.job_kind = "mockup";
  job.job_status = "queued";
  job.error = undefined;
  job.job_error = undefined;
  job.job_stage = undefined;
  job.job_stage_label = undefined;
  job.job_eta_s = undefined;
  delete job.job_started_at;
  delete job.structure_input_retry_started_at;
  delete job.job_finished_at;
  delete job.job_pid;
  delete job.notify_job_id;
  delete job.white_preview_check_pending;
  job.notify_sent = false;
  job.reclaim_count = 0;
  if (job.structure_engine === "v2" && job.structure_status !== "ready") {
    job.structure_status = "analyzing";
  }
  saveMockup(job);
  return job;
}

export function deleteMockup(id: string): void {
  const job = loadMockup(id);
  if (!job) throw Object.assign(new Error("没有这单打样"), { status: 404 });
  if (whitePreviewActive(job)) throw Object.assign(new Error("正在生成白底图，暂时不能删除。"), { status: 409 });
  if (printFaceRepairActive(job)) throw Object.assign(new Error("正在补印刷面，暂时不能删除。"), { status: 409 });
  if (unfoldedPrintActive(job)) throw Object.assign(new Error("正在做净版展开，暂时不能删除。"), { status: 409 });
  if (activeStructureConfirmations.has(id)) {
    throw Object.assign(new Error("结构正在确认，暂时不能删除"), { status: 409 });
  }
  if (
    job.status === "queued" ||
    job.status === "running" ||
    job.job_status === "queued" ||
    job.job_status === "running" ||
    job.render_mutation?.status === "queued" ||
    job.render_mutation?.status === "running" ||
    job.render_generation_request?.worker_pid !== undefined
  ) {
    throw Object.assign(new Error("打样还在跑，不能删。等结束或失败后再删。"), { status: 409 });
  }
  rmSync(join(mockupRoot(false), job.id), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  cache.delete(job.id);
  try { forgetHistory("mockup", job.id); } catch { /* 摘要失败不恢复已删除打样 */ }
}

export function queueMockup(opts: {
  id: string;
  sourcePath: string;
  sourceFilename: string;
  sourceReceipt?: string;
  ownerId: string;
  displayName: string;
  illustratorExecutable: string;
  title?: string;
}): MockupJob {
  const template = defaultTemplatePath();
  const title = (opts.title || "").trim().slice(0, 80);
  const outDir = join(mockupRoot(), opts.id);
  mkdirSync(outDir, { recursive: true });
  const product = {
    code: mockupProjectCode(opts.id),
    slug: "pack",
    title,
    display_name: (title || opts.displayName).slice(0, 40),
    source_ai: opts.sourcePath,
    source_filename: opts.sourceFilename.split(/[\\/]/).pop() || basename(opts.sourcePath),
    template,
    structure_engine: "v2" as const,
  };
  const manifest = {
    pipeline_name: "审稿室打样",
    output_root: outDir,
    workers: 1,
    blender_executable: findBlender() ?? undefined,
    illustrator: { enabled: true, application: opts.illustratorExecutable },
    generate_ppt: true,
    products: [product],
  };
  const manifestPath = join(outDir, "manifest.json");
  replaceFile(manifestPath, JSON.stringify(manifest, null, 2));
  const job: MockupJob = {
    id: opts.id,
    status: "queued",
    title,
    created_at: new Date().toISOString(),
    files: [],
    owner: opts.ownerId,
    created_by: opts.displayName,
    source_path: opts.sourcePath,
    source_receipt: opts.sourceReceipt,
    manifest_path: manifestPath,
    job_kind: "mockup",
    job_status: "queued",
    structure_engine: "v2",
    structure_status: "analyzing",
  };
  saveMockup(job);
  return job;
}
