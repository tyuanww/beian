import { completedMockup, completedTask, expect, test } from "./fixtures";

const desks = [
  { path: "/mockup", column: "已完成", detail: "/mockup/", width: 1440, height: 900 },
  { path: "/reviewup", column: "已提交", detail: "/review/", width: 390, height: 520 },
];

for (const desk of desks) {
  test(`${desk.path} 的全部每页十条，翻页可打开对应的记录`, async ({ page, syntheticApi }) => {
    await page.setViewportSize({ width: desk.width, height: desk.height });
    for (let index = 1; index <= 23; index++) {
      const id = index.toString(16).padStart(12, "0");
      const title = `分页样单 ${index} 花盒`;
      if (desk.path === "/mockup") syntheticApi.mockups.push(completedMockup(id, title));
      else syntheticApi.tasks.push(completedTask(id, title));
    }
    await page.goto(desk.path);
    const column = page.locator(".review-col").filter({
      has: page.locator(".review-col-head").getByText(desk.column, { exact: true }),
    });
    const openAll = column.getByRole("button", { name: "全部" });
    await openAll.click();
    const dialog = page.getByRole("dialog", { name: desk.column });
    const records = dialog.locator("tr[data-row-key]");
    const keys = () => records.evaluateAll(rows => rows.map(row => row.getAttribute("data-row-key")));
    const prev = dialog.getByRole("button", { name: "上一页" });
    const next = dialog.getByRole("button", { name: "下一页" });
    await expect(records).toHaveCount(10);
    await expect(prev).toBeDisabled();
    await expect(next).toBeInViewport();
    const first = await keys();
    await next.click();
    await expect(records).toHaveCount(10);
    const second = await keys();
    await next.click();
    await expect(records).toHaveCount(3);
    await expect(next).toBeDisabled();
    await expect(next).toBeInViewport();
    expect(new Set([...first, ...second, ...await keys()]).size).toBe(23);
    await prev.click();
    expect(await keys()).toEqual(second);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await openAll.click();
    await expect(prev).toBeDisabled();
    expect(await keys()).toEqual(first);
    await next.click();
    await records.first().getByRole("button").click();
    await expect(page).toHaveURL(`${desk.detail}${second[0]}`);
  });
}
