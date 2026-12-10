import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HISTORY_STORAGE_VERSION, historyRowAction, historyStorageKey, restore } from "./HistoryPage.js";
import { emptyHistoryFilters, historyTimeFilters } from "./historyQuery.js";
import type { HistoryRow } from "./historyRows.js";

function row(kind: HistoryRow["kind"], color: HistoryRow["color"] = "success"): HistoryRow {
  return {
    resource: kind === "compare" ? "task" : "mockup",
    kind,
    id: `${kind}-1`,
    title: "花盒",
    status: color === "processing" ? "检查中" : "已完成",
    color,
    at: "2026-08-26T00:00:00.000Z",
    actor: "籽烨",
    live: color === "processing" ? "认字" : null,
  };
}

describe("historyRowAction", () => {
  it("opens either desk outside batch-edit mode", () => {
    assert.equal(historyRowAction(row("compare"), false), "open-task");
    assert.equal(historyRowAction(row("mockup"), false), "open-mockup");
  });

  it("selects deletable rows but blocks running rows in batch-edit mode", () => {
    assert.equal(historyRowAction(row("compare"), true), "toggle");
    assert.equal(historyRowAction(row("compare", "processing"), true), "blocked");
  });
});

describe("history filter storage v3", () => {
  const store = (entries: Record<string, string>) => ({ getItem: (key: string) => entries[key] ?? null });
  const saved = (filters: Record<string, unknown>) =>
    JSON.stringify({ filters, cursors: [""], page: 0, scroll: 0 });

  it("bumps the session key from v2 to v3", () => {
    assert.equal(HISTORY_STORAGE_VERSION, "v3");
    assert.equal(historyStorageKey("籽烨"), "beian:history:v3:籽烨");
  });

  it("ignores a v2 entry so old saved Chinese filters never reach the API", () => {
    const storage = store({ "beian:history:v2:籽烨": saved({ type: "审稿台", status: "已完成" }) });
    const state = restore(historyStorageKey("籽烨"), storage);
    assert.deepEqual(state.filters, emptyHistoryFilters);
  });

  it("falls back to 全部 when an old Chinese filter value is restored, without throwing", () => {
    const storage = store({
      [historyStorageKey("籽烨")]: saved({ q: "花盒", type: "审稿台", status: "已完成", time_mode: "近 7 天" }),
    });
    assert.doesNotThrow(() => restore(historyStorageKey("籽烨"), storage));
    const state = restore(historyStorageKey("籽烨"), storage);
    assert.equal(state.filters.type, "");
    assert.equal(state.filters.status, "");
    assert.equal(state.filters.time_mode, "all");
    assert.equal(state.filters.q, "花盒");
  });

  it("restores the compression target filter only for applicable record types", () => {
    const restored = (type: string) => restore("a", store({ a: saved({ type, status: "unmet_target", time_mode: "all" }) })).filters;
    assert.equal(restored("compression").status, "unmet_target");
    assert.equal(restored("").status, "unmet_target");
    assert.equal(restored("mockup").status, "");
    assert.equal(restored("review").status, "");
  });

  it("clears old coarse mockup filters and cursors but restores fine-grained ones", () => {
    const filters = { ...emptyHistoryFilters, type: "mockup", status: "review_required", q: "花盒" };
    const old = restore("k", store({ k: JSON.stringify({ filters, cursors: ["", "old"], page: 1, scroll: 120 }) }));
    assert.equal(old.filters.status, "");
    assert.equal(old.filters.type, "mockup");
    assert.equal(old.filters.q, "花盒");
    assert.deepEqual(old.cursors, [""]);
    assert.equal(old.page, 0);
    const stale = { ...filters, time_mode: "recent", date_from: "2026-11-18", date_to: "2026-11-24" };
    const recent = restore("k", store({ k: JSON.stringify({ filters: stale, cursors: ["", "old"], page: 1, scroll: 120 }) }));
    assert.deepEqual(recent.filters, { ...stale, ...historyTimeFilters("recent"), status: "" });
    assert.deepEqual(recent.cursors, [""]);
    const current = restore("k", store({ k: saved({ ...filters, status: "mockup_awaiting_front" }) }));
    assert.equal(current.filters.status, "mockup_awaiting_front");
    const custom = { ...filters, status: "mockup_awaiting_front", time_mode: "custom", date_from: "2026-11-18", date_to: "2026-11-24" };
    const cursorState = { filters: custom, cursors: ["", "page-two"], page: 1, scroll: 120 };
    const migrated = restore("k", store({ k: JSON.stringify(cursorState) }));
    assert.deepEqual(migrated.filters, custom);
    assert.deepEqual(migrated.cursors, [""]);
    const exact = restore("k", store({ k: JSON.stringify({ ...cursorState, displayStatusFilters: true }) }));
    assert.deepEqual(exact, cursorState);
  });

  it("survives broken JSON and a missing storage", () => {
    assert.deepEqual(restore("k", store({ k: "{oops" })).filters, emptyHistoryFilters);
    assert.deepEqual(restore("k", null).filters, emptyHistoryFilters);
  });
});
