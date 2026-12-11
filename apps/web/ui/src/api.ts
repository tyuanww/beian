import type { MockupDisplayStatus, MockupRecordStatus } from "../../server/src/jobDisplayStatus.js";
import type { CompressionBatch, CompressionFilingMode, PdfCompressionLevel, HistoryResult, UnfoldedPrint } from "./batchTypes";
import type { NativeTextEvidence } from "./pages/nativeTextEvidence";
import type { GlbTextureInfo } from "./pages/mockupGlbTexture";
import type { StudioDownloadBody } from "./pages/mockupStillDownload";
import { API_DOWN_LOCAL } from "./apiHint";
import { describeBrokenApi } from "./authGate";
import { uploadTooLargeText } from "./uploadLimit";
import { uploadPausedLine } from "./copy/labels";
import type { JobErrorCode, ReviewParams } from "../../server/src/reviewCodes.ts";
import type { HitTextProjection } from "../../server/src/hitText.ts";

function apiHost(): string {
  return typeof window === "undefined" ? "" : window.location.host;
}

export class ApiError extends Error {
  status: number;
  brokenApi: boolean;
  code: string | null;
  reason: string | null;
  /** 审稿接口带码返回体 `{ detail, code, params? }` 的 `params`（加码 §1）；没有就是 null。 */
  params: ReviewParams | null;
  constructor(status: number, message: string, brokenApi = false, code: string | null = null, reason: string | null = null, params: ReviewParams | null = null) {
    super(message);
    this.status = status;
    this.brokenApi = brokenApi;
    this.code = code;
    this.reason = reason;
    this.params = params;
  }
}

/** 返回体里的 `params`：只收对象，形状按码由 `reviewCodes.ts` 定义，前端用到时再按码取字段。 */
function bodyParams(value: unknown): ReviewParams | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ReviewParams) : null;
}

export const UPLOAD_RECEIPT_EXPIRED_CODE = "upload_receipt_expired";
const UPLOAD_CONCURRENCY_BUSY_CODE = "upload_concurrency_busy";

export function isUploadConcurrencyBusy(err: unknown): boolean {
  return err instanceof ApiError && err.status === 429 && err.code === UPLOAD_CONCURRENCY_BUSY_CODE;
}

export function isUploadReceiptExpired(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && err.code === UPLOAD_RECEIPT_EXPIRED_CODE;
}

/** 开机探测：HTML / 空体 / 本机 Vite JSON 502 才点亮拒绝页。不要扫文案里有没有 8787。 */
export function brokenApiMessage(err: unknown, host = ""): string | null {
  if (err instanceof ApiError) return err.brokenApi ? err.message : null;
  return describeBrokenApi(0, "text/html", host);
}

export const GET_TIMEOUT_MS = 15_000;
// 旧 multipart 仍是一条长连接；分片会话使用更短的单步上限，超时后进入“继续上传”。
export const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;
export const RESUMABLE_STEP_TIMEOUT_MS = 20_000;
// 1 MiB at 34,000 bytes/s needs about 31 s before the server can reply.
const RESUMABLE_CHUNK_TIMEOUT_MS = 60_000;
const GET_RETRY_BASE_MS = 5_000;
const GET_RETRY_MAX_MS = 60_000;
type PendingGet = { epoch: number; promise: Promise<unknown> };
const pendingGets = new Map<string, PendingGet>();
const failedGets = new Map<string, { failures: number; retryAt: number; error: unknown }>();
let getEpoch = 0;

/** 写成功后废弃写前的轮询与退避；旧 GET 会转接到当前代次，不把旧列表交给页面。 */
function invalidateGetCache(): void {
  getEpoch += 1;
  pendingGets.clear();
  failedGets.clear();
}

type RequestOptions = RequestInit & { timeoutMs?: number };

function isGet(opts: RequestInit): boolean {
  return String(opts.method || "GET").toUpperCase() === "GET";
}

export function transientApiFailure(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 0 || err.status === 429 || [502, 503, 504, 524].includes(err.status);
  }
  return err instanceof TypeError || (err instanceof DOMException && err.name === "AbortError");
}

async function fetchJson<T>(path: string, opts: RequestOptions): Promise<T> {
  const { timeoutMs, ...requestInit } = opts;
  const headers = new Headers(requestInit.headers);
  if (!(requestInit.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const getRequest = isGet(requestInit);
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort(requestInit.signal?.reason);
  if (requestInit.signal?.aborted) abortFromCaller();
  else requestInit.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs ?? (getRequest ? GET_TIMEOUT_MS : UPLOAD_TIMEOUT_MS));
  try {
    const res = await fetch(path, {
      credentials: "same-origin",
      ...requestInit,
      signal: controller.signal,
      headers,
    });
    return await readJsonResponse<T>(res);
  } catch (err) {
    if (timedOut) {
      throw new ApiError(0, getRequest ? "审稿服务响应超时，请稍后重试。" : "上传请求响应超时，正在重试。", true);
    }
    controller.signal.throwIfAborted();
    if (err instanceof TypeError) {
      const hint = describeBrokenApi(0, "text/html", apiHost()) || "审稿服务没回上。刷新后再试。";
      throw new ApiError(0, hint, true);
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timeout);
    requestInit.signal?.removeEventListener("abort", abortFromCaller);
  }
}

async function readJsonResponse<T>(res: Response): Promise<T> {
  const ct = res.headers.get("content-type") || "";
  if (res.status === 413) {
    throw new ApiError(413, uploadTooLargeText(), false);
  }
  const hint = describeBrokenApi(res.status, ct, apiHost());
  if (!res.ok) {
    let detail = res.statusText;
    let code: string | null = null;
    let reason: string | null = null;
    let params: ReviewParams | null = null;
    try {
      if (ct.includes("application/json")) {
        const body = (await res.json()) as { detail?: unknown; code?: unknown; reason?:unknown; message?:unknown; params?: unknown };
        if (typeof body.detail === "string") detail = body.detail;
        else if (body.detail) detail = JSON.stringify(body.detail);
        else if (typeof body.message === "string") detail = body.message;
        if (typeof body.code === "string") code = body.code;
        if (typeof body.reason === "string") reason = body.reason;
        params = bodyParams(body.params);
      }
    } catch {
      /* keep statusText */
    }
    const message = hint || detail || (res.status >= 500 ? "审稿服务暂时不可用，请稍后重试。" : "请求失败");
    throw new ApiError(res.status, message, Boolean(hint) || message === API_DOWN_LOCAL, code, reason, params);
  }
  if (!ct.includes("application/json")) {
    throw new ApiError(res.status || 502, hint || "接口没有返回 JSON", true);
  }
  return (await res.json()) as T;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  if (!isGet(opts)) {
    const body = await fetchJson<T>(path, opts);
    invalidateGetCache();
    return body;
  }

  // A caller-owned AbortSignal must never share a cached promise: aborting one
  // page's request would otherwise reject a later page that reused the path.
  if (opts.signal) return fetchJson<T>(path, opts);

  const epoch = getEpoch;
  const failed = failedGets.get(path);
  if (failed && failed.retryAt > Date.now()) throw failed.error;
  const pending = pendingGets.get(path);
  if (pending && pending.epoch === epoch) return pending.promise as Promise<T>;

  let next!: Promise<T>;
  next = fetchJson<T>(path, opts)
    .then((body) => {
      if (epoch !== getEpoch) return request<T>(path, opts);
      failedGets.delete(path);
      return body;
    })
    .catch((err) => {
      if (epoch !== getEpoch) return request<T>(path, opts);
      if (transientApiFailure(err)) {
        const failures = (failedGets.get(path)?.failures || 0) + 1;
        const retryDelay = Math.min(GET_RETRY_BASE_MS * 2 ** (failures - 1), GET_RETRY_MAX_MS);
        failedGets.set(path, { failures, retryAt: Date.now() + retryDelay, error: err });
      }
      throw err;
    })
    .finally(() => {
      if (pendingGets.get(path)?.promise === next) pendingGets.delete(path);
    });
  pendingGets.set(path, { epoch, promise: next });
  return next;
}

export type UploadReceipt = {
  receipt: string;
  client_upload_id?: string;
  files: { field: string; name: string; bytes: number }[];
};

export type PendingUploadReceipt = {
  id: string;
  files: { field: string; name: string; bytes: number; received: number; last_modified?: number }[];
  bytes: number;
  received: number;
  created_at: string;
  client_upload_id?: string;
  product_name?: string;
  pack_surface?: string;
  kind: "compare" | "mockup" | "compression";
  phase: "ready" | "paused";
};

export type UploadProgress = {
  pct: number;
  loaded: number;
  total: number;
  phase?: "uploading" | "waiting" | "retrying" | "confirming";
  retryAttempt?: number;
  uploadId?: string;
};

export function uploadWithProgress<T>(
  path: string,
  fd: FormData,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (typeof XMLHttpRequest === "undefined") {
    return request<T>(path, { method: "POST", body: fd, signal });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let abortListener: (() => void) | undefined;
    const cleanup = () => {
      if (signal && abortListener) signal.removeEventListener("abort", abortListener);
    };
    const fail = (err: ApiError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = (body: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      invalidateGetCache();
      resolve(body);
    };
    xhr.open("POST", path);
    xhr.withCredentials = true;
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.upload.onprogress = (ev) => {
      if (!onProgress || !ev.lengthComputable || ev.total <= 0) return;
      onProgress({
        pct: Math.max(0, Math.min(100, Math.round((ev.loaded / ev.total) * 100))),
        loaded: ev.loaded,
        total: ev.total,
      });
    };
    if (signal) {
      if (signal.aborted) {
        fail(new ApiError(0, "上传已停止", false));
        return;
      }
      abortListener = () => xhr.abort();
      signal.addEventListener("abort", abortListener, { once: true });
    }
    xhr.onabort = () => fail(new ApiError(0, "上传已停止", false));
    xhr.onload = () => {
      const ct = xhr.getResponseHeader("content-type") || "";
      if (xhr.status === 413) {
        fail(new ApiError(413, uploadTooLargeText(), false));
        return;
      }
      let detail = xhr.statusText;
      let code: string | null = null;
      let params: ReviewParams | null = null;
      try {
        if (ct.includes("application/json") && xhr.responseText) {
          const body = JSON.parse(xhr.responseText) as T & { detail?: unknown; code?: unknown; params?: unknown };
          if (xhr.status >= 200 && xhr.status < 300) {
            succeed(body);
            return;
          }
          if (typeof body.detail === "string") detail = body.detail;
          if (typeof body.code === "string") code = body.code;
          params = bodyParams(body.params);
        }
      } catch {
        /* keep statusText */
      }
      const hint = describeBrokenApi(xhr.status, ct, apiHost());
      fail(new ApiError(xhr.status, hint || detail, Boolean(hint), code, null, params));
    };
    xhr.onerror = () => fail(new ApiError(0, "上传中断。请检查网络后重新上传。", true));
    xhr.ontimeout = () => fail(new ApiError(0, "上传超时。请检查网络后重新上传。", false));
    xhr.send(fd);
  });
}

export class UploadPausedError extends ApiError {
  uploadId?: string;
  constructor(message: string, uploadId?: string) {
    super(0, message, false);
    this.uploadId = uploadId;
  }
}

const RESUMABLE_CHUNK_BYTES = 1024 * 1024;
const RESUMABLE_RETRIES = 3;
const UPLOAD_SLOT_POLL_MS = 5_000;
const UPLOAD_SLOT_MAX_INTERVAL_MS = 15_000;

type UploadSessionResponse = {
  upload: PendingUploadReceipt;
  prefix_verification?: true;
  offset_advanced?: true;
};

function uploadStep<T>(path: string, opts: RequestInit): Promise<T> {
  const headers = new Headers(opts.headers);
  const requestId = globalThis.crypto?.randomUUID?.();
  if (requestId) headers.set("X-Upload-Request-Id", requestId);
  const timeoutMs = opts.body instanceof ArrayBuffer ? RESUMABLE_CHUNK_TIMEOUT_MS : RESUMABLE_STEP_TIMEOUT_MS;
  const run = isGet(opts) ? fetchJson : request;
  return run<T>(path, { ...opts, headers, timeoutMs });
}

function abortError(): ApiError {
  return new ApiError(0, "上传已停止", false);
}

function transientUploadFailure(err: unknown): boolean {
  if (err instanceof ApiError && err.status === 530) return true;
  return !(err instanceof ApiError && err.status === 429) && transientApiFailure(err);
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, ms);
    const abort = () => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type UploadRetryOptions = {
  onRetry: (attempt: number) => void;
  waitForSlot: (error: unknown, busyResponseMs: number) => Promise<void>;
  signal?: AbortSignal;
  uploadId?: string;
  confirmedBytes?: number;
};

async function retryUploadCall<T>(
  run: (retrying: boolean) => Promise<T>,
  { onRetry, waitForSlot, signal, uploadId, confirmedBytes = 0 }: UploadRetryOptions,
): Promise<T> {
  let lastError: unknown;
  let attempt = 0;
  let retrying = false;
  let slotPollStartedAt: number | undefined;
  for (;;) {
    if (signal?.aborted) throw abortError();
    try {
      return await run(retrying);
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw abortError();
      retrying = true;
      if (isUploadConcurrencyBusy(err)) {
        const busyResponseMs = slotPollStartedAt === undefined ? 0 : performance.now() - slotPollStartedAt;
        await waitForSlot(err, busyResponseMs);
        slotPollStartedAt = performance.now();
        continue;
      }
      slotPollStartedAt = undefined;
      if (!transientUploadFailure(err)) throw err;
      if (attempt >= RESUMABLE_RETRIES) break;
      onRetry(attempt + 1);
      await waitForRetry(Math.min(1000 * 2 ** attempt, 8000), signal);
      attempt += 1;
    }
  }
  const detail = lastError instanceof Error ? lastError.message : "网络连接中断";
  const message = uploadId
    ? `${uploadPausedLine(confirmedBytes)}。网络恢复后点“继续上传”。${detail ? `（${detail}）` : ""}`
    : `暂时无法确认服务器是否收到这次上传，正在按上传标识查找。${detail ? `（${detail}）` : ""}`;
  throw new UploadPausedError(message, uploadId);
}

type SelectedUploadFile = { field: "excel" | "pdf" | "ai" | `asset${number}`; file: File };

function resumableForm(fd: FormData): {
  clientUploadId: string;
  productName: string;
  packSurface: string;
  purpose?: "compression";
  files: SelectedUploadFile[];
} {
  const clientUploadId = String(fd.get("client_upload_id") || "");
  const productName = String(fd.get("product_name") || "");
  const packSurface = String(fd.get("pack_surface") || "");
  const files: SelectedUploadFile[] = [];
  for (const [formField, uploadField] of [
    ["excel", "excel"],
    ["pdf", "pdf"],
    ["file", "ai"],
  ] as const) {
    const value = fd.get(formField);
    if (value instanceof File) files.push({ field: uploadField, file: value });
  }
  const purpose = fd.get("purpose") === "compression" ? "compression" : undefined;
  if (purpose) {
    files.length = 0;
    for (let index = 1; index <= 20; index += 1) {
      const value = fd.get(`asset${index}`);
      if (value instanceof File) files.push({ field: `asset${index}`, file: value });
    }
  }
  return { clientUploadId, productName, packSurface, purpose, files };
}

function uploadReceipt(upload: PendingUploadReceipt): UploadReceipt {
  return {
    receipt: upload.id,
    client_upload_id: upload.client_upload_id,
    files: upload.files.map(({ field, name, bytes }) => ({ field, name, bytes })),
  };
}

function confirmedFileBytes(session: PendingUploadReceipt, selected: SelectedUploadFile): number {
  const file = session.files.find((item) => item.field === selected.field);
  if (!file) throw new ApiError(409, "服务器上传记录不完整，请重新开始");
  if (!Number.isInteger(file.received) || file.received < 0 || file.received > selected.file.size) {
    throw new ApiError(409, "服务器上传进度不正确，请重新开始");
  }
  return file.received;
}

/**
 * 每 1 MiB 独立确认。续传沿用 client_upload_id，从服务端确认的 offset 继续。
 * 分片响应丢失后重查 offset，已收到的范围只发摘要。
 */
export async function uploadResumable(
  fd: FormData,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<UploadReceipt> {
  const input = resumableForm(fd);
  const total = input.files.reduce((sum, item) => sum + item.file.size, 0);
  if (!input.clientUploadId || !input.files.length || total <= 0) throw new ApiError(400, "没有可上传的文件");

  let uploadId: string | undefined;
  let latestProgress = { loaded: 0, total, pct: 0 };
  let slotWaitMs = 0;
  let slotPollIntervalMs = UPLOAD_SLOT_POLL_MS;
  const retry: UploadRetryOptions = {
    signal,
    onRetry: (attempt) => onProgress?.({ ...latestProgress, phase: "retrying", retryAttempt: attempt, uploadId }),
    async waitForSlot(error, busyResponseMs) {
      slotWaitMs += busyResponseMs;
      const delay = Math.min(slotPollIntervalMs, UPLOAD_TIMEOUT_MS - slotWaitMs);
      if (delay <= 0) throw error;
      slotPollIntervalMs = Math.min(slotPollIntervalMs + UPLOAD_SLOT_POLL_MS, UPLOAD_SLOT_MAX_INTERVAL_MS);
      onProgress?.({ ...latestProgress, phase: "waiting", uploadId });
      const startedAt = performance.now();
      await waitForRetry(delay, signal);
      slotWaitMs += Math.max(delay, performance.now() - startedAt);
      if (slotWaitMs >= UPLOAD_TIMEOUT_MS) throw error;
    },
  };
  const startBody = {
    client_upload_id: input.clientUploadId,
    ...(input.purpose ? { purpose: input.purpose } : {}),
    product_name: input.productName,
    pack_surface: input.packSurface,
    files: input.files.map(({ field, file }) => ({
      field,
      name: file.name,
      bytes: file.size,
      last_modified: file.lastModified,
    })),
  };
  const startSession = () => uploadStep<UploadSessionResponse>("/api/uploads/sessions", {
    method: "POST",
    body: JSON.stringify(startBody),
    signal,
  });
  const started = await retryUploadCall(startSession, retry);
  let session = started.upload;
  const verifyPrefix = started.prefix_verification === true;
  uploadId = session.id;
  if (session.phase === "ready" && !verifyPrefix) return uploadReceipt(session);

  const updateProgress = (includeComplete: boolean) => {
    const loaded = session.files.reduce((sum, file) => sum + file.received, 0);
    latestProgress = { loaded, total, pct: Math.min(100, Math.round((loaded / total) * 100)) };
    if (loaded < total || includeComplete) onProgress?.({ ...latestProgress, phase: "uploading", uploadId });
  };
  updateProgress(true);

  for (const selected of input.files) {
    let confirmed = confirmedFileBytes(session, selected);
    let offset = 0;
    const path = `/api/uploads/sessions/${encodeURIComponent(uploadId)}/files/${selected.field}`;
    while (offset < selected.file.size) {
      const checkingPrefix = offset < confirmed;
      const end = Math.min(offset + RESUMABLE_CHUNK_BYTES, checkingPrefix ? confirmed : selected.file.size);
      const buffer = await selected.file.slice(offset, end).arrayBuffer();
      const sha256 = await sha256Hex(buffer);
      const digestOnly = verifyPrefix && checkingPrefix;
      const response = await retryUploadCall(
        async (retrying): Promise<UploadSessionResponse> => {
          if (retrying && verifyPrefix && !digestOnly) {
            const uploads = await uploadStep<PendingUploadReceipt[]>("/api/uploads", { signal, cache: "no-store" });
            const upload = uploads.find((item) => item.id === uploadId);
            if (!upload) throw new ApiError(404, "上传会话已过期，请重新选择文件");
            if (confirmedFileBytes(upload, selected) > offset) return { upload, offset_advanced: true };
          }
          return uploadStep<UploadSessionResponse>(path, {
            method: "PUT",
            headers: {
              "Content-Type": "application/octet-stream",
              "x-upload-offset": String(offset),
              "x-upload-sha256": sha256,
              ...(verifyPrefix ? { "x-upload-prefix-bytes": String(digestOnly ? end - offset : 0) } : {}),
            },
            body: digestOnly ? undefined : buffer,
            signal,
          });
        },
        { ...retry, uploadId, confirmedBytes: latestProgress.loaded },
      );
      session = response.upload;
      confirmed = confirmedFileBytes(session, selected);
      if (response.offset_advanced === true && verifyPrefix && !checkingPrefix && confirmed > offset) {
        updateProgress(true);
        continue;
      }
      if (confirmed < end || response.offset_advanced === true) throw new ApiError(409, "服务器没有确认本次上传分片");
      offset = end;
      if (!checkingPrefix) updateProgress(false);
    }
  }

  if (session.phase === "ready") return uploadReceipt(session);

  latestProgress = { loaded: total, total, pct: 100 };
  onProgress?.({ ...latestProgress, phase: "confirming", uploadId });
  session = (
    await retryUploadCall(
      () =>
        uploadStep<UploadSessionResponse>(`/api/uploads/sessions/${encodeURIComponent(uploadId!)}/complete`, {
          method: "POST",
          body: JSON.stringify({}),
          signal,
        }),
      { ...retry, uploadId, confirmedBytes: latestProgress.loaded },
    )
  ).upload;
  return uploadReceipt(session);
}

export type Me = {
  logged_in: boolean;
  display_name: string | null;
  avatar_url?: string | null;
  role: string | null;
  open_id?: string;
  expires_at?: string | number;
  perms: string[];
  /** 可选：服务端给这个账号的上传上限（字节）；前端取它和公网 99,000,000 字节（100MB 十进制留 1MB 余量）里小的。 */
  upload_limit_bytes?: number;
};

export type HealthView = {
  ok?: boolean;
  jobs?: unknown;
  uploads?: { active?: number; waiting?: number };
  feishu_notify?: boolean;
  version?: string;
  runtime?: string;
};

export type TaskSummary = {
  id: string;
  title: string;
  product_name?: string;
  type: string;
  status: string;
  created_at?: string;
  summary?: unknown;
  owner?: string | null;
  completed_by?: string;
  completed_at?: string;
  /** 审稿完成方式：signed 签字通过 / rework 退回改稿。老记录可能没有。 */
  complete_kind?: string;
  board?: "comparing" | "failed" | "review" | "done";
  error?: string;
  round?: number;
  job_kind?: string;
  job_status?: string;
  job_stage?: string;
  job_stage_label?: string;
  job_eta_s?: number;
  job_error?: string;
  /**
   * 任务报错码：取值从服务端共享码表 `reviewCodes.ts` 的 `JOB_ERROR_CODES` 推导（page_over / ocr_failed /
   * result_truncated / private_data_failed），不手抄；其他报错不带，重跑/成功后清空。
   */
  job_error_code?: JobErrorCode;
  /** 仅 page_over 时可能带；后端暂未填充，前端不依赖。 */
  job_error_detail?: { page_count?: number; max_pages?: number };
  job_started_at?: string;
  job_finished_at?: string;
  queue_ahead?: number;
};

export type FieldHit = {
  native_text_evidence?: NativeTextEvidence;
  id?: string;
  field?: string;
  status?: string;
  excel?: string;
  excel_value?: string;
  pdf?: string;
  expected?: string;
  found?: string;
  page?: number | string;
  note?: string;
  decision?: string;
  bbox_space?: string;
  bboxes?: Array<Record<string, unknown>>;
  page_skew?: boolean;
  qrcode_boxes?: Array<Record<string, unknown>>;
  bilingual_pair_id?: string;
  field_group?: string;
  doubt_bucket?: string;
  coverage?: {
    miss?: string[];
    hit?: string[];
    ratio?: number;
    matched?: number;
    total?: number;
    parts?: {
      net?: {
        coverage?: number;
        matched?: number;
        total?: number;
        hit_phrases?: string[];
        miss_phrases?: string[];
      };
      barcode?: {
        coverage?: number;
        matched?: number;
        total?: number;
        hit_phrases?: string[];
        miss_phrases?: string[];
        ignored_codes?: string[];
      };
    };
  };
  evidence?: string;
  sequence_diff?: { only_in_excel?: string[] };
  /** 新逐字核对才有。旧单没有这把键。 */
  manuscript?: string;
  excel_standard?: string;
  item?: string;
  excel_row_count?: number;
  pdf_span?: [number, number];
  excel_span?: [number, number];
  pdf_span_omit?: "duplicate" | "unmatched";
  excel_span_omit?: "duplicate" | "unmatched";
  /** 服务端读时投影的结构化文案（加码 §5，`server/src/hitText.ts`）：人话漏读词、核算说明、人话 evidence、读到的字、有没有定位。不落盘。 */
  hit_text?: HitTextProjection;
};

export type TaskPage = {
  url?: string;
  raster_url?: string;
  name?: string;
  review_name?: string;
  review_format?: "svg" | "png";
  page?: number;
  width?: number;
  height?: number;
};

export type TaskDetail = TaskSummary & {
  native_text?: { status: "queued" | "running" | "ready" | "fallback"; reason?: string; message?: string };
  ocr_meta?: {
    skipped?: boolean;
    reason?: string;
    engines?: string[];
    pages_ran?: number;
    words?: number;
    native_coverage?: { matched?: number; total?: number };
    surfaces?: Array<{
      surface?: string;
      skipped?: boolean;
      reason?: string;
      pages_ran?: number;
      ocr_engine?: string;
      words?: number;
      native_coverage?: { matched?: number; total?: number };
    }>;
  };
  hits?: FieldHit[];
  hits_v2?: FieldHit[];
  verbatim_check?: boolean;
  verbatim_warning?: string;
  fsc_note?: string;
  disclaimer?: string;
  pack_surface?: string;
  pages?: TaskPage[];
  pages_v2?: TaskPage[];
  round?: number;
  rework_check?: Array<{
    field?: string;
    v1_status?: string;
    v2_status?: string;
    expected_text?: string;
    observed_text?: string;
    page?: number | string;
  }>;
  conclusion?: string;
  complete_kind?: string;
};

export type Decision = "confirm" | "issue" | "ignore" | "pending";

export function studioDownloadCollection(jobId: string): string {
  return `/api/mockups/${encodeURIComponent(jobId)}/studio-downloads`;
}

export const api = {
  me: () => request<Me>("/api/auth/me"),
  health: () => request<HealthView>("/api/health"),
  status: () => request<HealthView>("/api/status"),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  tasks: (q?: string) =>
    request<TaskSummary[]>(q ? `/api/tasks?q=${encodeURIComponent(q)}` : "/api/tasks"),
  task: (id: string) => request<TaskDetail>(`/api/tasks/${id}`),
  history: (query: string, signal?: AbortSignal) => fetchJson<HistoryResult>(`/api/history?${query}`, { signal }),
  compressions: () => request<{ items: CompressionBatch[]; unreadable_ids?: string[] }>("/api/compressions"),
  compression: (id: string, signal?: AbortSignal) => request<CompressionBatch>(`/api/compressions/${id}`, { signal }),
  compressionOptions: (signal?: AbortSignal) =>
    fetchJson<{ manual_pdf_available: boolean }>("/api/compressions/options", { signal }),
  startCompression: (receipt: string, title?: string, pdf_level?: PdfCompressionLevel) =>
    request<CompressionBatch>("/api/compressions/start", { method: "POST", body: JSON.stringify({ receipt, title, pdf_level }) }),
  retryCompression: (id: string, expected_revision: number, file_ids: string[], mode?: CompressionFilingMode, pdf_level?: PdfCompressionLevel) =>
    request<CompressionBatch>(`/api/compressions/${id}/retry`, { method: "POST", body: JSON.stringify({ expected_revision, file_ids, mode, pdf_level }) }),
  deleteCompression: (id: string) => request<{ ok: boolean }>(`/api/compressions/${id}`, { method: "DELETE" }),
  requestUnfoldedPrint: (id: string) => request<MockupJob>(`/api/mockups/${id}/unfolded-print`, { method: "POST" }),
  uploads: () => request<PendingUploadReceipt[]>("/api/uploads"),
  discardUpload: (id: string) => request<{ ok: boolean }>(`/api/uploads/${id}`, { method: "DELETE" }),
  stageUpload: (fd: FormData, onProgress?: (progress: UploadProgress) => void, signal?: AbortSignal) =>
    uploadResumable(fd, onProgress, signal),
  startTask: (body: { receipt: string; product_name: string; title?: string; pack_surface?: string }) =>
    request<TaskDetail>("/api/tasks/start", { method: "POST", body: JSON.stringify(body) }),
  startMockup: (body: { receipt: string; title?: string; product_name?: string }) =>
    request<MockupJob>("/api/mockups/start", { method: "POST", body: JSON.stringify(body) }),
  retryMockup: (id: string) =>
    request<MockupJob>(`/api/mockups/${id}/retry`, { method: "POST" }),
  studioDownloads: (id: string, signal: AbortSignal) =>
    fetchJson<unknown>(studioDownloadCollection(id), { signal, cache: "no-store", priority: "low" }),
  prepareStudioDownload: (id: string, body: StudioDownloadBody, signal: AbortSignal) =>
    fetchJson<unknown>(studioDownloadCollection(id), {
      method: "POST", body: JSON.stringify(body), signal, timeoutMs: GET_TIMEOUT_MS,
    }),
  repairMockupPrintFaces: (id: string) =>
    request<MockupJob>(`/api/mockups/${id}/print-faces`, { method: "POST" }),
  createRenderGeneration: (id: string, body: RenderGenerationCreate) =>
    request<RenderGenerationCreated>(`/api/mockups/${id}/render-generations`, { method: "POST",body:JSON.stringify(body),timeoutMs:20_000 }),
  renderGenerations: (id:string,cursor?:string) =>
    request<RenderGenerationHistory>(`/api/mockups/${id}/render-generations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  activateRenderGeneration: (id:string,generation:string,expected:string) =>
    request<MockupJob>(`/api/mockups/${id}/render-generations/${encodeURIComponent(generation)}/activate`,
      {method:"POST",body:JSON.stringify({expected_current_generation_id:expected}),timeoutMs:20_000}),
  refreshMockup: (id:string) => {
    invalidateGetCache();
    return request<MockupJob>(`/api/mockups/${id}`);
  },
  submitMockupStructureInput: (
    id: string,
    input: { candidate_ids: string[]; retry_started_at: string | null }
      | { mode: "source"; retry_started_at: string | null },
  ) =>
    request<MockupJob>(`/api/mockups/${id}/structure/input`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  requestWhitePreview: (id: string, input: WhitePreviewInput) =>
    request<MockupJob>(`/api/mockups/${id}/white-preview`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  confirmMockupStructure: (
    id: string,
    confirmation: MockupStructureConfirmation,
  ) =>
    request<MockupJob>(`/api/mockups/${id}/structure`, {
      method: "POST",
      body: JSON.stringify(confirmation),
    }),
  decide: (id: string, body: { hit_id: string; decision: Decision; note?: string }) =>
    request<TaskDetail>(`/api/tasks/${id}/decision`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  complete: (id: string, body: { conclusion: string; order_held_confirm?: boolean }) =>
    request<TaskDetail>(`/api/tasks/${id}/complete`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  rework: (id: string, fd: FormData) =>
    request<TaskDetail>(`/api/tasks/${id}/rework`, { method: "POST", body: fd }),
  mockups: () => request<MockupJob[]>("/api/mockups"),
  mockup: (id: string) => request<MockupJob>(`/api/mockups/${id}`),
  deleteTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}`, { method: "DELETE" }),
  deleteMockup: (id: string) => request<{ ok: boolean }>(`/api/mockups/${id}`, { method: "DELETE" }),
  settings: () => request<SettingsView>("/api/settings"),
  saveSettings: (values: Record<string, string>) =>
    request<SettingsView & { restart?: boolean }>("/api/settings", {
      method: "POST",
      body: JSON.stringify({ values }),
    }),
  probe: (id: string) => request<ProbeResult>("/api/settings/probe", {
    method: "POST",
    body: JSON.stringify({ id }),
  }),
  scanLocal: () =>
    request<{ hits: { kind: string; label: string; path: string }[]; timedOut: boolean; roots: string[]; message: string }>(
      "/api/settings/scan",
      { method: "POST", body: JSON.stringify({}) },
    ),
};

export type SettingFieldView = {
  key: string;
  label: string;
  kind: "text" | "secret" | "toggle" | "path";
  help: string;
  restart: boolean;
  adminOnly?: boolean;
  set: boolean;
  /** 非管理员时后端对敏感字段省略 last4 / value（不是 null），只留 set。 */
  last4?: string;
  value?: string;
};

export type SettingsView = {
  groups: { title: string; fields: SettingFieldView[] }[];
  probes: { id: string; label: string }[];
  derived?: { redirect_uri?: string; tenant_key_filled?: boolean; python?: string };
  health?: Record<string, { ok: boolean; title: string; detail: string }>;
};

export type ProbeResult = { id: string; ok: boolean; message: string; code?: "disabled" | "timeout" | "feishu_credentials" };

type RenderCapability = {allowed:boolean;reason?:string};
export type RenderMutation = {id:string;mode:"legacy_relight" | "upgrade";status:"queued" | "running" | "succeeded" | "failed";stage?:string;error?:string};
export type RenderGenerationCreate = {client_request_id:string;mode:"legacy_relight";source_generation_id:string;
  expected_current_generation_id:string;studio_adjustment:{product_light:number;background_light:number}};
export type RenderGenerationCreated = {mutation:RenderMutation;current_render_generation_id?:string;has_render_generations:boolean;job_status:MockupJob["status"]};
export type RenderGenerationRow = {generation_id:string;mode:"legacy_import" | "legacy_relight" | "upgrade";profile:string;
  created_at:string;actor_label?:string | null;quality_status:"unwired" | "runtime_verified" | "failed";current:boolean};
export type RenderGenerationHistory = {items:RenderGenerationRow[];next_cursor:string | null};

export type FlatPouchFace = "front" | "back";
export type MockupStructureConfirmation = {
  anchor: { proposal_id: string; front_face_id: string; quarter_turns: 0 | 1 | 2 | 3 };
} | { flat_face: FlatPouchFace };

type IllustratorPreviewPath = {
  closed: boolean;
  points: Array<[number, number, number, number, number, number]>;
};

export type WhitePreviewRenderInput = { kind: "render"; candidate_id: string; front_face_id: string };
type WhitePreviewInput = { kind: "check" } | WhitePreviewRenderInput;
export type WhitePreviewCandidate = {
  candidate_id: string;
  front_face_id?: string;
  image_url?: string;
  page_size_mm: [number, number];
  top_points_mm: Array<[number, number]>;
  faces: Array<{ id: string; points_mm: Array<[number, number]> }>;
};
type WhitePreviewState =
  | { status: "check_required" }
  | { status: "blocked"; message: string }
  | (WhitePreviewCandidate & (
      { status: "available" | "queued" | "running" }
      | { status: "failed"; message: string }
      | { status: "ready"; urls: { front: string; back: string } }
    ));

export type MockupJob = {
  unfolded_print?: UnfoldedPrint;
  unfolded_artwork_preview_url?: string;
  print_faces_zip?: { status: "unavailable" | "incomplete" | "ready"; reason?: "faces_incomplete"; file_key?: "print_faces_zip" };
  id: string;
  status: MockupRecordStatus;
  display_status?: MockupDisplayStatus;
  title?: string;
  error?: string;
  created_at?: string;
  owner?: string | null;
  /** 仅 key="glb" 可能带 texture_format：GLB 贴图为 EXT_texture_webp 时 "webp"，否则 "png"；服务端读不出时省略。 */
  files: ({ key: string; name: string } & GlbTextureInfo)[];
  can_repair_print_faces?: boolean;
  print_faces_repair?: { status: "queued" | "running" | "succeeded" | "failed"; error?: string };
  can_relight_studio?: boolean;
  current_render_generation_id?: string;
  render_mutation?: RenderMutation;
  has_render_generations?: boolean;
  render_generation_capabilities?: Record<"history" | "activate" | "legacy_relight" | "upgrade", RenderCapability>;
  studio_relit_by?: string;
  studio_relit_at?: string;
  job_kind?: string;
  job_status?: string;
  job_stage?: string;
  job_stage_label?: string;
  job_eta_s?: number;
  job_error?: string;
  job_started_at?: string;
  job_finished_at?: string;
  queue_ahead?: number;
  flat_pouch_faces?: 1 | 2;
  flat_pouch_front_face?: FlatPouchFace;
  flat_pouch_preview?: {
    image_url: string;
    page_size_mm: [number, number];
    faces: Array<{ id: FlatPouchFace; points_mm: Array<[number, number]> }>;
  };
  front_artwork_layers?: {
    page_size_points: [number, number];
    process_plates: Array<{ name: string; paths: IllustratorPreviewPath[] }>;
  };
  structure_engine?: "v2";
  structure_status?: "analyzing" | "review_required" | "unsupported" | "ready";
  structure_code?: string;
  structure_message?: string;
  white_preview?: WhitePreviewState;
  can_request_white_preview?: boolean;
  structure_input?: {
    schema: "packaging-structure-input-candidates/2";
    proposal_layers: Array<{
      id: string;
      name: string;
      stroke_only_path_count: number;
    }>;
    selected_ids: string[];
    source_scan?: "available" | "attempted" | "unavailable";
    truncated: boolean;
    image_url?: string;
    preview_plates?: Array<{ id: string; name: string }>;
    preview?: {
      schema: "illustrator-layer-preview/1";
      page_size_points: [number, number];
      layers: Array<{
        candidate_id: string;
        paths: IllustratorPreviewPath[];
        truncated: boolean;
      }>;
    };
  };
  structure_preview?: {
    page_size_mm?: [number, number];
    image_url?: string;
    net_proposals: Array<{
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
    }>;
    faces: Array<{
      id: string;
      bounds_mm: [number, number, number, number];
      centroid_mm: [number, number];
      size_mm?: [number, number];
      points_mm?: Array<[number, number]>;
      rectangular: boolean;
    }>;
  };
};
