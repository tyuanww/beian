import {
  completedTask,
  expect,
  reviewTask,
  runningTask,
  test,
  type SyntheticTask,
} from "./fixtures";

test("审稿台四栏用一行品名和进度或状态，日期单独落在底部", async ({ page, syntheticApi }) => {
  const running = runningTask("111111111111", "对照百分比产品");
  const runningWithoutStage = runningTask("555555555555", "无阶段对照产品");
  delete runningWithoutStage.job_stage_label;
  const failed: SyntheticTask = {
    ...runningTask("222222222222", "对照失败产品"),
    status: "compare_failed",
    board: "failed",
    job_status: "failed",
  };
  const review = reviewTask("333333333333");
  review.product_name = "待审核产品";
  review.title = "待审核产品";
  const done = completedTask("444444444444", "已签字产品");
  syntheticApi.tasks.push(running, runningWithoutStage, failed, review, done);

  await page.goto("/reviewup");

  const cases = [
    ["检查中", "对照百分比产品", "55% · 读取文字"],
    ["检查失败", "对照失败产品", "检查失败"],
    ["待确认", "待审核产品", "待确认"],
    ["已提交", "已签字产品", "已提交"],
  ] as const;
  for (const [columnTitle, product, state] of cases) {
    const column = page.locator(".review-col").filter({
      has: page.locator(".review-col-head").getByText(columnTitle, { exact: true }),
    });
    const card = column.locator(".review-card").filter({ hasText: product });
    await expect(card.locator(".review-card-summary")).toContainText(product);
    await expect(card.locator(".review-card-summary-state")).toHaveText(state);
    await expect(card.locator(".review-card-time")).toContainText("2026-08-26");
    await expect(card.locator(".review-card-top")).toHaveCount(0);
  }

  const genericRunning = page.locator(".review-card").filter({ hasText: "无阶段对照产品" });
  await expect(genericRunning.locator(".review-card-summary-state")).toHaveText("检查中 · 大约还要 40 秒");
  await expect(genericRunning.locator(".review-card-time")).toContainText("2026-08-26");
  const waiting = page.locator(".review-card").filter({ hasText: "待审核产品" });
  const submitted = page.locator(".review-card").filter({ hasText: "已签字产品" });
  await expect(page.getByText("等待确认。", { exact: true })).toHaveCount(0);
  await expect.poll(async () => {
    const [waitingBounds, submittedBounds] = await Promise.all([waiting.boundingBox(), submitted.boundingBox()]);
    return waitingBounds && submittedBounds ? Math.abs(waitingBounds.y - submittedBounds.y) : Infinity;
  }).toBeLessThanOrEqual(1);

  await page.locator(".review-card").filter({ hasText: "对照百分比产品" }).click();
  await expect(page).toHaveURL(`/review/${running.id}`);
});

test("窄屏待确认卡紧跟标题，仍能打开审稿单", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const review = reviewTask("333333333333");
  review.product_name = "窄屏待审核产品";
  review.title = review.product_name;
  syntheticApi.tasks.push(review);

  await page.goto("/reviewup");
  const column = page.locator(".review-col").filter({
    has: page.locator(".review-col-head").getByText("待确认", { exact: true }),
  });
  const card = column.locator(".review-card").filter({ hasText: review.product_name });
  await expect(card).toBeVisible();
  await expect.poll(async () => {
    const head = await column.locator(".review-col-head").boundingBox();
    const item = await card.boundingBox();
    return head && item ? Math.abs(item.y - head.y - head.height) : Infinity;
  }).toBeLessThanOrEqual(1);
  await card.click();
  await expect(page).toHaveURL(`/review/${review.id}`);
});
