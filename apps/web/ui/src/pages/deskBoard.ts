/** 两台看板共用：短 ID、工作时间、待确认文案。列布局在 DeskCol。 */

import { REVIEW_STATUS_LABEL } from "../copy/labels";

export const PENDING_REVIEW = REVIEW_STATUS_LABEL.pending;

export function deskShortId(id: string): string {
  const t = (id || "").trim();
  if (t.length <= 8) return t || "—";
  return t.slice(0, 8);
}

export function deskClock(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export type DeskStatusColor = "default" | "warning" | "error" | "processing" | "success";

export type DeskCardRow = {
  id: string;
  shortId?: string;
  title: string;
  statusText: string;
  statusColor: DeskStatusColor;
  actor?: string;
  at?: string;
  live?: string | null;
  error?: string | null;
  progress?: number;
  showStatusWithProgress?: boolean;
  /** 后端 job_status=queued：紧凑卡不显示 0%，只写排队与前面单数。 */
  queued?: boolean;
};

/**
 * 紧凑卡只留一行状态，但运行中的真实阶段不能丢。ETA/排队信息保留在 title，
 * 行内只取第一个片段，避免长文案挤掉品名。
 */
const DESK_QUEUED = "排队中";

export function deskCardState(row: DeskCardRow): string {
  if (row.queued) {
    const ahead = (row.live || "").trim();
    return ahead ? `${DESK_QUEUED} · ${ahead}` : DESK_QUEUED;
  }
  const progress = row.progress == null ? null : `${Math.round(row.progress)}%`;
  const primary = progress && row.showStatusWithProgress ? `${row.statusText} · ${progress}` : progress ?? row.statusText;
  const live = (row.live || "").trim();
  if (!live) return primary;
  const compactLive = live.split(" · ", 1)[0]?.trim();
  if (!compactLive || compactLive === row.statusText || compactLive === primary) return primary;
  return `${primary} · ${compactLive}`;
}
