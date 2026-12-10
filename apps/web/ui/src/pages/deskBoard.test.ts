import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PENDING_REVIEW, deskCardState, deskClock, deskShortId } from "./deskBoard.js";

describe("deskBoard", () => {
  it("keeps the pending-review copy as 待确认", () => {
    assert.equal(PENDING_REVIEW, "待确认");
  });

  it("shortens a 12-char task id for the card corner", () => {
    assert.equal(deskShortId("e5969b58cd47"), "e5969b58");
    assert.equal(deskShortId("abc"), "abc");
    assert.equal(deskShortId(""), "—");
  });

  it("formats work time as local clock", () => {
    assert.equal(deskClock(""), "—");
    assert.equal(deskClock(undefined), "—");
    const out = deskClock("2026-08-25T11:49:00.000Z");
    assert.match(out, /^2026-08-25 \d{2}:\d{2}$/);
  });

  it("keeps the real live stage in the compact state line", () => {
    assert.equal(
      deskCardState({
        id: "1",
        title: "产品",
        statusText: "检查中",
        statusColor: "processing",
        progress: 55,
        live: "读取文字 · 大约还要 40 秒",
      }),
      "55% · 读取文字",
    );
    assert.equal(
      deskCardState({
        id: "mockup",
        title: "产品",
        statusText: "生成中",
        statusColor: "processing",
        showStatusWithProgress: true,
        progress: 70,
        live: "生成盒型 · 大约还要 4 分钟",
      }),
      "生成中 · 70% · 生成盒型",
    );
    assert.equal(
      deskCardState({
        id: "2",
        title: "产品",
        statusText: "检查中",
        statusColor: "processing",
        live: "大约还要 40 秒",
      }),
      "检查中 · 大约还要 40 秒",
    );
  });

  it("queued compact card drops 0% and shows only queue position", () => {
    const row = { id: "3", title: "产品", statusText: "检查中", statusColor: "processing" as const, progress: 0, queued: true };
    assert.equal(deskCardState({ ...row, live: "前面还有 2 单" }), "排队中 · 前面还有 2 单");
    assert.doesNotMatch(deskCardState({ ...row, live: "前面还有 2 单" }), /0%/);
    assert.equal(deskCardState({ ...row, live: "就快轮到" }), "排队中 · 就快轮到");
    assert.equal(deskCardState({ ...row, live: "" }), "排队中");
  });
});
