import { twoSidedPouchPreview, expect, test, type SyntheticMockup } from "./fixtures";

test("同名打样的刀线失败与待选正面可以分别筛出并打开", async ({ page, syntheticApi }) => {
  const failed: SyntheticMockup = {
    id: "ffa000000001", title: "面膜花盒", status: "review_required", job_status: "waiting_input",
    structure_status: "review_required", structure_code: "structure_face_mapping_incomplete", files: [],
  };
  const front = { ...failed, id: "ffa000000002", ...twoSidedPouchPreview() };
  syntheticApi.mockups.push(failed, front);
  await page.goto("/history");
  await page.getByRole("combobox", { name: "类型" }).click();
  await page.locator(".ant-select-item-option-content").filter({ hasText: /^打样$/ }).click();

  for (const [label, id] of [["生成失败", failed.id], ["待选正面", front.id]]) {
    await page.getByRole("combobox", { name: "状态" }).click();
    await page.locator(".ant-select-item-option-content").filter({ hasText: new RegExp(`^${label}$`) }).click();
    const rows = page.locator("tr[data-row-key]");
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveAttribute("data-row-key", `mockup:${id}`);
    await expect(rows.locator(".ant-tag")).toHaveText(label);
  }
  await page.getByRole("button", { name: "打开打样记录：面膜花盒" }).click();
  await expect(page).toHaveURL(`/mockup/${front.id}`);
  await expect(page.locator(".mockup-sheet .ant-tag").first()).toHaveText("待选正面");
});
