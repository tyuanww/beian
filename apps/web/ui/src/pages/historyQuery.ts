import type { HistoryItem } from "../batchTypes";
import { COMPRESSION_STATUS_LABEL, reviewCompletedLabel } from "../copy/labels";
import {
  isMockupDisplayStatus,
  MOCKUP_DISPLAY_STATES,
  mockupDisplayStatus,
} from "../../../server/src/jobDisplayStatus.js";
import { liveJobLine } from "./waitCard";
export type HistoryTimeMode = "all" | "recent" | "custom";
export type HistoryFilters = { q: string; type: "" | HistoryItem["type"]; status: string; creator: string; date_from: string; date_to: string; time_mode: HistoryTimeMode };
export const emptyHistoryFilters: HistoryFilters = { q: "", type: "", status: "", creator: "", date_from: "", date_to: "", time_mode: "all" };
const FILTER_KEY = /^[a-z_]+$/;
/** 只接受英文 key；中文（旧版存的显示值）或未知值回退为 ""（=「全部」）。 */
export function normalizeHistoryFilters(raw: unknown): HistoryFilters {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (field: keyof HistoryFilters) => (typeof source[field] === "string" ? (source[field] as string) : "");
  const type = Object.hasOwn(historyTypeLabels, text("type")) ? text("type") as HistoryFilters["type"] : "";
  const status = text("status");
  const obsoleteMockupStatus = !type && (status === "review_required" || status === "unsupported");
  const incompatibleStatus = type === "mockup" ? !isMockupDisplayStatus(status)
    : Boolean(type) && (isMockupDisplayStatus(status) || (status === "unmet_target" && type !== "compression"));
  return {
    q: text("q"),
    type,
    status: !obsoleteMockupStatus && !incompatibleStatus && FILTER_KEY.test(status) ? status : "",
    creator: text("creator"),
    date_from: text("date_from"),
    date_to: text("date_to"),
    time_mode: (["all", "recent", "custom"] as const).includes(text("time_mode") as HistoryTimeMode)
      ? (text("time_mode") as HistoryTimeMode)
      : text("date_from") || text("date_to") ? "custom" : "all",
  };
}
export function historyTimeFilters(mode: HistoryTimeMode, now = new Date()): Pick<HistoryFilters, "time_mode" | "date_from" | "date_to"> {
  if (mode !== "recent") return { time_mode: mode, date_from: "", date_to: "" };
  const from = new Date(now);
  from.setDate(from.getDate() - 6);
  const day = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return { time_mode: mode, date_from: day(from), date_to: day(now) };
}
export function historyQuery(filters: HistoryFilters, cursor = "", offset = new Date().getTimezoneOffset()): string {
  const query = new URLSearchParams({ limit: "10" });
  // Time presets belong to the UI; the API only receives concrete date bounds.
  for (const key of ["q", "type", "status", "creator", "date_from", "date_to"] as const) {
    const value = filters[key].trim();
    if (value) query.set(key === "status" ? "display_status" : key, value);
  }
  if (cursor) query.set("cursor", cursor);
  if (filters.date_from || filters.date_to) {
    const minutes = Math.abs(offset);
    query.set("tz", offset === 0 ? "Z" : `${offset > 0 ? "-" : "+"}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`);
  }
  return query.toString();
}
export const historyTypeLabels: Record<HistoryItem["type"], string> = { review: "审稿", mockup: "打样", compression: "压缩", upload: "上传" };
export function historyKey(row: HistoryItem) { return `${row.type}:${row.id}`; }
export function historyLive(row: HistoryItem) {
  if (row.type === "mockup") return MOCKUP_DISPLAY_STATES[row.display_status ?? mockupDisplayStatus(row)].group === "running";
  return ["queued", "running", "uploading", "comparing", "reworking"].includes(row.status);
}
export function historyDeletable(row: HistoryItem) { return !historyLive(row); }
export function historyStatusColor(status: string) {
  if (["failed", "compare_failed"].includes(status)) return "error";
  if (["queued", "running", "uploading", "comparing", "reworking"].includes(status)) return "processing";
  if (["partial", "unsupported", "review_required", "unmet_target"].includes(status)) return "warning";
  return "default";
}

const stateLabels: Record<string, string> = {
  in_review: "待确认", pending_review: "待确认", comparing: "检查中", compare_failed: "检查失败",
  reworking: "复核中", uploaded: "待处理", queued: "排队中", running: "处理中", done: "已完成",
  completed: "已完成", signed: "已提交", failed: "失败", partial: "部分完成",
  unmet_target: COMPRESSION_STATUS_LABEL.unmet_target, ready: "待处理", uploading: "上传中",
  compared: "待确认", review_required: "待确认", unsupported: "不支持", reworked: "复核完成", idle: "待处理",
};

function historyStatusLabel(status: string): string {
  return isMockupDisplayStatus(status) ? MOCKUP_DISPLAY_STATES[status].text : stateLabels[status] || status;
}

export function historyStatusOptions(facets: Record<string, number> | undefined, { type, status }: HistoryFilters) {
  const keys = type === "mockup" ? Object.keys(MOCKUP_DISPLAY_STATES) :
    Object.keys(facets || {}).filter(key => !type || !isMockupDisplayStatus(key));
  const statuses = new Set(keys);
  if (!type || type === "compression") statuses.add("unmet_target");
  else statuses.delete("unmet_target");
  if (status) statuses.add(status);
  return [...statuses].map(value => ({
    value,
    label: !type && isMockupDisplayStatus(value) ? `打样 · ${historyStatusLabel(value)}` : historyStatusLabel(value),
  }));
}

export function historyRowStatus(row: HistoryItem) {
  if (row.type === "mockup") {
    const { text, color } = MOCKUP_DISPLAY_STATES[row.display_status ?? mockupDisplayStatus(row)];
    const progress = row.job_progress;
    const live = progress && (progress.job_status === "queued" || progress.job_stage_label || progress.job_eta_s)
      ? liveJobLine(progress) : null;
    return { text, color, live };
  }
  return {
    text: row.type === "review" && row.status === "completed" ? reviewCompletedLabel(row.complete_kind) : historyStatusLabel(row.status),
    color: historyStatusColor(row.status),
    live: null,
  };
}
