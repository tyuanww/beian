import type { ProbeResult } from "../api";

export const SETUP_RETURN = "wb_setup_return_probe";
export const SETUP_NEXT = "/settings?group=" + encodeURIComponent("开工板");

export const VIRTUAL = new Set(["外观", "开工板"]);

export const BOARD_ROWS: {
  id: string;
  title: string;
  group: string;
  kind: "wizard" | "push" | "scan" | "retry";
}[] = [
  { id: "feishu", title: "登录设置", group: "飞书登录", kind: "wizard" },
  { id: "lark", title: "消息通知", group: "飞书推送", kind: "push" },
  { id: "baidu", title: "文字识别", group: "百度 OCR", kind: "wizard" },
  { id: "python", title: "Python", group: "本机依赖", kind: "retry" },
  { id: "blender", title: "Blender", group: "本机依赖", kind: "scan" },
  { id: "illustrator", title: "Illustrator", group: "本机依赖", kind: "scan" },
];

export const PROBE_BY_GROUP: Record<string, string[]> = {
  开工板: BOARD_ROWS.map((row) => row.id),
  飞书登录: ["feishu"],
  飞书推送: ["lark"],
  "百度 OCR": ["baidu"],
  本机依赖: ["python", "blender", "illustrator"],
};

export type WizardGuide = {
  intro: string;
  steps: string[];
};

export const WIZARD: Record<string, WizardGuide> = {
  飞书登录: {
    intro: "配置同事如何用飞书账号进入备案。换入口时要同步飞书开放平台的回调地址。",
    steps: [
      "填写飞书应用信息。",
      "填写回调地址。",
      "保存后点击飞书登录完成授权。",
    ],
  },
  飞书推送: {
    intro: "向当前账号发送一条测试消息。",
    steps: [
      "没有登录时，先完成飞书授权。",
      "点击发送测试。",
      "在飞书中确认是否收到消息。",
    ],
  },
  "百度 OCR": {
    intro: "从稿件图片中读取文字，帮助审稿台发现漏字和错字。",
    steps: [
      "填写文字识别服务密钥。",
      "保存设置。",
      "回到运行状态重新检查。",
    ],
  },
};

export const HOST_INTRO =
  "检查杭州服务器运行审稿和打样所需的 Python、Illustrator 和 Blender。";

export const PUSH_INTRO =
  "向当前账号发送一条测试消息。";

export function settingsGroupPath(group: string): string {
  return "/settings?group=" + encodeURIComponent(group);
}

export function feishuLoginHref(nextGroup = "开工板"): string {
  return `/api/auth/feishu/login?next=${encodeURIComponent(settingsGroupPath(nextGroup))}`;
}

export function feishuAppReady(
  groups: { fields: { key: string; set: boolean }[] }[] | undefined,
): boolean {
  if (!groups) return false;
  const fields = groups.flatMap((g) => g.fields);
  return Boolean(fields.find((f) => f.key === "FEISHU_APP_ID")?.set && fields.find((f) => f.key === "FEISHU_APP_SECRET")?.set);
}

export function shortGroupLabel(title: string): string {
  const labels: Record<string, string> = {
    外观: "外观",
    开工板: "运行状态",
    飞书登录: "登录设置",
    飞书推送: "消息通知",
    "百度 OCR": "文字识别",
    本机依赖: "运行环境",
  };
  return labels[title] || title;
}

export function setupHeadline(probes: Record<string, ProbeResult | { pending: true }>): string {
  const rows = BOARD_ROWS.map((row) => probes[row.id]);
  const done = rows.filter((r): r is ProbeResult => Boolean(r) && !("pending" in r));
  const ok = done.filter((r) => r.ok).length;
  if (done.length === 0) return "还没检查。先检查全部。";
  if (ok === BOARD_ROWS.length) return "运行环境正常。";
  const firstBad = firstBadRow(probes);
  return `还有 ${BOARD_ROWS.length - ok} 项待处理。${firstBad ? `下一步：${firstBad.title}` : "请查看状态。"}`;
}

export function firstBadRow(probes: Record<string, ProbeResult | { pending: true }>) {
  return BOARD_ROWS.find((row) => {
    const r = probes[row.id];
    return r && !("pending" in r) && !r.ok;
  });
}

export function statusWord(
  r: ProbeResult | { pending: true } | undefined,
  mode?: "send",
): { cls: string; text: string } {
  if (!r) return { cls: "is-idle", text: "未检查" };
  if ("pending" in r) return { cls: "is-wait", text: mode === "send" ? "发送中" : "检查中" };
  if (r.ok) return { cls: "is-ok", text: "正常" };
  if (r.code === "timeout") return { cls: "is-wait", text: "超时" };
  return { cls: "is-bad", text: "待处理" };
}

export function isPending(r: ProbeResult | { pending: true } | undefined): r is { pending: true } {
  return Boolean(r && "pending" in r);
}

export function rowDetail(
  row: (typeof BOARD_ROWS)[number],
  r: ProbeResult | { pending: true } | undefined,
  who: string,
  sending = false,
): string {
  if (sending && row.kind === "push") return "正在发送测试消息。";
  if (isPending(r)) {
    if (row.kind === "scan") return "正在检查运行环境…";
    return "正在检查…";
  }
  if (r) {
    if (row.id === "lark" && r.ok) return `可以发给当前账号 · ${who}`;
    return r.message;
  }
  return idleRowMessage(row.kind);
}

export function foldCatalogReason(
  group: string,
  fields: { key: string; set: boolean; last4?: string; value?: string }[],
  probe?: ProbeResult | { pending: true },
): string | null {
  const probeOk = Boolean(probe && !("pending" in probe) && probe.ok);
  if (group === "飞书推送") {
    return "接收人会由测试消息自动设置。";
  }
  if (group === "百度 OCR") {
    const ak = fields.find((f) => f.key === "BAIDU_OCR_API_KEY");
    if (probeOk) return "文字识别服务检查通过。密钥已收起。";
    if (ak?.set) return "已填写文字识别密钥。";
  }
  return null;
}

export function progressSpoken(probes: Record<string, ProbeResult | { pending: true }>, probeBusy: string): string {
  if (probeBusy) return probeBusy.replaceAll("检测中", "检查中");
  const done = BOARD_ROWS.map((row) => probes[row.id]).filter(
    (r): r is ProbeResult => Boolean(r) && !("pending" in r),
  );
  const ok = done.filter((r) => r.ok).length;
  if (done.length === 0) return `0 / ${BOARD_ROWS.length} 未检查，先检查全部`;
  const firstBad = firstBadRow(probes);
  if (ok === BOARD_ROWS.length) return `${BOARD_ROWS.length} / ${BOARD_ROWS.length} 正常`;
  if (firstBad) return `${ok} / ${BOARD_ROWS.length} 正常，下一步 ${firstBad.title}`;
  return `${ok} / ${BOARD_ROWS.length} 正常`;
}

export function idleRowMessage(kind: (typeof BOARD_ROWS)[number]["kind"]): string {
  if (kind === "scan") return "请先检查运行环境。";
  if (kind === "push") return "点击发送测试。";
  return "点击检查。";
}

export function probeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : "探测失败";
  // error-text-match-allow -- 永久例外：这里认的是浏览器 fetch 自己抛的报错（failed to fetch 等，请求没到服务器），后端永远给不了码，见 TODOS.md；不作为新增例外的先例
  if (/failed to fetch|networkerror|load failed/i.test(raw)) {
    return "服务没连上，请稍后重试。";
  }
  return raw;
}
