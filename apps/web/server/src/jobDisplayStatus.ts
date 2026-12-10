export const MOCKUP_RECORD_STATUSES = ["queued", "running", "review_required", "unsupported", "done", "failed"] as const;

export const MOCKUP_DISPLAY_STATES = {
  mockup_queued: { text: "排队中", group: "running", color: "processing" },
  mockup_recognizing: { text: "识别中", group: "running", color: "processing" },
  mockup_awaiting_front: { text: "待选正面", group: "waiting", color: "warning" },
  mockup_generating: { text: "生成中", group: "running", color: "processing" },
  mockup_failed: { text: "生成失败", group: "failed", color: "error" },
  mockup_interrupted: { text: "生成中断", group: "failed", color: "error" },
  mockup_unsupported: { text: "暂不支持", group: "failed", color: "error" },
  mockup_done: { text: "已完成", group: "done", color: "success" },
} as const;

export type MockupDisplayStatus = keyof typeof MOCKUP_DISPLAY_STATES;

export type MockupRecordStatus = (typeof MOCKUP_RECORD_STATUSES)[number];

export function isMockupRecordStatus(value: string): value is MockupRecordStatus {
  return MOCKUP_RECORD_STATUSES.some((status) => status === value);
}

export function isMockupDisplayStatus(value: unknown): value is MockupDisplayStatus {
  return typeof value === "string" && Object.hasOwn(MOCKUP_DISPLAY_STATES, value);
}

type MockupStatusSource = {
  status: string;
  job_status?: unknown;
  job_stage?: unknown;
  structure_status?: unknown;
  structure_code?: unknown;
  flat_pouch_faces?: unknown;
  structure_preview?: {
    image_url?: string;
    page_size_mm?: readonly number[];
    net_proposals: readonly { valid_anchors?: readonly { preferred_quarter_turns?: number; quarter_turns: readonly number[] }[] }[];
  };
  flat_pouch_preview?: { image_url: string; page_size_mm: readonly number[]; faces: readonly unknown[] };
  job_error?: unknown;
  error?: unknown;
};

const interruptionReasons = new Set(["打样中断", "结构识别中断", "生成中断"]);

export function mockupDisplayStatus(job: MockupStatusSource): MockupDisplayStatus {
  if (job.status === "done") return "mockup_done";
  if (job.job_status === "running" || job.status === "running") {
    return job.structure_status === "analyzing" || job.job_stage === "structure"
      ? "mockup_recognizing"
      : "mockup_generating";
  }
  if (job.job_status === "queued" || job.status === "queued") return "mockup_queued";
  if (job.status === "unsupported" || job.structure_status === "unsupported") return "mockup_unsupported";
  if (job.status === "failed" || job.job_status === "failed") {
    const interrupted = [job.job_error, job.error].some(
      (reason) => typeof reason === "string" && interruptionReasons.has(reason.trim()),
    );
    return interrupted ? "mockup_interrupted" : "mockup_failed";
  }
  if (job.status === "review_required" || job.structure_status === "review_required") {
    const flat = job.flat_pouch_preview;
    const carton = job.structure_preview;
    if (job.flat_pouch_faces === 2 && flat?.image_url && flat.faces.length === 2) return "mockup_awaiting_front";
    if (carton?.image_url && carton.page_size_mm && carton.net_proposals.some(proposal =>
      proposal.valid_anchors?.some(anchor => anchor.preferred_quarter_turns !== undefined
        && anchor.quarter_turns.includes(anchor.preferred_quarter_turns)),
    )) return "mockup_awaiting_front";
  }
  return "mockup_failed";
}

export const PUBLIC_JOB_STAGE: Readonly<Record<string, string>> = {
  structure: "正在出图",
  illustrator: "转图",
  illustrator_opening: "打开稿件",
  illustrator_inventory: "盘点图层",
  illustrator_saving_full_pdf: "保存整页 PDF",
  illustrator_saving_artwork_pdf: "保存印刷 PDF",
  illustrator_writing_result: "写出结构",
  illustrator_closing: "关闭文档",
  render_pdf: "出图",
  ingest: "识稿",
  layout: "分区",
  ocr: "认字",
  match: "对照",
  blender: "打样",
  export: "导出",
};

export type MockupDisplayProgress = {
  kind: "mockup";
  job_status: "queued" | "running";
  job_stage_label?: string;
  job_eta_s?: number;
  queue_ahead?: number;
};
