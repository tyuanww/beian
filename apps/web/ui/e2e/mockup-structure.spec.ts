import type { Locator } from "@playwright/test";
import { twoSidedPouchPreview, expect, test, type SyntheticMockup } from "./fixtures";

const ARTWORK =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='90'%3E%3Crect width='160' height='90' fill='%23fff4ee'/%3E%3Ctext x='42' y='48' font-size='12'%3EPRODUCT FRONT%3C/text%3E%3C/svg%3E";

const POUCH_ARTWORK = `data:image/svg+xml,${encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 150">
  <rect width="260" height="150" fill="#f8f6fb"/>
  <path d="M18 11H94V31L90 34L94 37V129H18V37L22 34L18 31Z" fill="#ede2f4"/>
  <path d="M126 11H202V31L198 34L202 37V129H126V37L130 34L126 31Z" fill="#eee8f3"/>
  <rect x="22" y="17" width="68" height="36" fill="#d7c3e5"/>
  <text x="28" y="31" fill="#3d234d" font-size="5" font-family="sans-serif">SHINE MAGE</text>
  <text x="28" y="72" fill="#3d234d" font-size="9" font-weight="bold" font-family="sans-serif">SOOTHE</text>
  <text x="28" y="83" fill="#3d234d" font-size="9" font-weight="bold" font-family="sans-serif">FACE MASK</text>
  <text x="28" y="110" fill="#5e4973" font-size="4" font-family="sans-serif">DAILY HYDRATION 30 mL</text>
  <text x="135" y="27" fill="#3d234d" font-size="5" font-family="sans-serif">INGREDIENTS / HOW TO USE</text>
  <path d="M135 39H194M135 45H190M135 51H193M135 57H187M135 64H194M135 71H187M135 78H194M135 85H190M135 92H181" stroke="#806c8d" stroke-width="1.4"/>
  <path d="M170 107V116M173 107V116M175 107V116M180 107V116M182 107V116M186 107V116M189 107V116M191 107V116" stroke="#3d234d" stroke-width="1.1"/>
</svg>`)}`;

const layerPreview: NonNullable<SyntheticMockup["front_artwork_layers"]> = {
  page_size_points: [260 * 72 / 25.4, 150 * 72 / 25.4],
  process_plates: [{
    name: "哑油",
    paths: [{
      closed: false,
      points: [
        [80, 269, 80, 269, 80, 269],
        [215, 269, 215, 269, 215, 269],
      ],
    }],
  }],
};

async function artworkCenterOffset(viewport: Locator): Promise<number> {
  return viewport.evaluate((frame) => {
    const { x, y, width, height } = frame.getBoundingClientRect();
    const outlines = Array.from(frame.querySelectorAll(".structure-map g > polygon"), (face) => face.getBoundingClientRect());
    const left = Math.min(...outlines.map((outline) => outline.left));
    const right = Math.max(...outlines.map((outline) => outline.right));
    const top = Math.min(...outlines.map((outline) => outline.top));
    const bottom = Math.max(...outlines.map((outline) => outline.bottom));
    return Math.max(Math.abs((left + right) / 2 - (x + width / 2)), Math.abs((top + bottom) / 2 - (y + height / 2)));
  });
}

function face(
  id: string,
  bounds: [number, number, number, number],
): NonNullable<SyntheticMockup["structure_preview"]>["faces"][number] {
  return {
    id,
    bounds_mm: bounds,
    centroid_mm: [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2],
    size_mm: [bounds[2] - bounds[0], bounds[3] - bounds[1]],
    points_mm: [
      [bounds[0], bounds[1]],
      [bounds[2], bounds[1]],
      [bounds[2], bounds[3]],
      [bounds[0], bounds[3]],
    ],
    rectangular: true,
  };
}

type NetProposal = NonNullable<SyntheticMockup["structure_preview"]>["net_proposals"][number];
type CartonNet = Omit<NetProposal, "schema" | "face_ids" | "closure_assemblies"> & {
  cap_face_ids: [string, string];
  body_face_ids: [string, string, string, string] | string[];
};

function netProposal(input: CartonNet): NetProposal {
  const top = input.cap_face_ids[0];
  const bottom = input.cap_face_ids[1];
  const attached = input.body_face_ids[0];
  const closure = (primary_face_id: string, side: -1 | 1): NonNullable<NetProposal["closure_assemblies"]>[number] => ({
    primary_face_id,
    side,
    extent: "full",
    closure_kind: "full",
    coverage_ratio: 1,
    members: [{
      face_id: primary_face_id,
      attached_body_face_id: attached,
      extent: "full",
      coverage_ratio: 1,
    }],
  });
  return {
    ...input,
    schema: "box-net-proposal/3",
    face_ids: [...input.body_face_ids, ...input.cap_face_ids],
    valid_anchors: input.valid_anchors || input.body_face_ids.map((front_face_id) => ({
      front_face_id,
      quarter_turns: [0],
      preferred_quarter_turns: 0,
    })),
    closure_assemblies: [closure(top, -1), closure(bottom, 1)],
  };
}

test("无显式语义时已登录账号可多选本稿候选层并重跑同一打样单", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-1111111111111111";
  const creaseId = "proposal-layer-2222222222222222";
  const foilId = "preview-plate-3333333333333333";
  const mockup: SyntheticMockup = {
    id: "abcdef123455",
    title: "旧稿候选层",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "刀线", stroke_only_path_count: 24 },
        { id: creaseId, name: "折线", stroke_only_path_count: 12 },
      ],
      selected_ids: [],
      truncated: false,
      preview_plates: [{ id: foilId, name: "烫雅银" }],
      preview: {
        schema: "illustrator-layer-preview/1",
        page_size_points: [160, 90],
        layers: [
          {
            candidate_id: cutId,
            paths: [{
              closed: false,
              points: [
                [10, 20, 10, 20, 10, 20],
                [140, 20, 140, 20, 140, 20],
              ],
            }],
            truncated: false,
          },
          {
            candidate_id: creaseId,
            paths: [{
              closed: false,
              points: [
                [80, 10, 80, 10, 80, 10],
                [80, 80, 80, 80, 80, 80],
              ],
            }],
            truncated: false,
          },
          {
            candidate_id: foilId,
            paths: [{
              closed: true,
              points: [
                [20, 30, 20, 30, 20, 30],
                [60, 30, 60, 30, 60, 30],
                [60, 70, 60, 70, 60, 70],
                [20, 70, 20, 70, 20, 70],
              ],
            }],
            truncated: false,
          },
        ],
      },
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);

  await expect(page.getByText("请选择刀版或刀线所在图层")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "三步完成结构确认" })).toBeVisible();
  await page.getByRole("button", { name: "开始选择" }).click();
  await expect(page.getByRole("dialog", { name: "三步完成结构确认" })).toHaveCount(0);
  await expect(page.getByText(/系统不会按颜色、白色区域或图层名称判断结构/)).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(2);
  await expect(page.getByRole("checkbox", { name: /刀线/ })).toBeChecked();
  await expect(page.locator(`.structure-input-layer-map [data-candidate-id="${cutId}"].is-selected`)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "烫雅银" })).toBeVisible();
  await page.getByRole("button", { name: "烫雅银" }).click();
  await expect(page.locator(`.structure-input-layer-map [data-candidate-id="${foilId}"] .structure-input-layer-stroke`)).toHaveAttribute(
    "d",
    "M 20 30 L 60 30 L 60 70 L 20 70 L 20 30 Z",
  );
  const submit = page.getByRole("button", { name: "重新识别结构" });
  await expect(submit).toBeEnabled();
  await page.getByText("折线", { exact: true }).click();
  await expect(page.locator(`.structure-input-layer-map [data-candidate-id="${creaseId}"].is-selected`)).toHaveCount(1);
  const toolbar = page.getByRole("group", { name: "展开图缩放" });
  const zoom = toolbar.getByRole("status");
  await toolbar.getByRole("button", { name: "放大展开图" }).click();
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeGreaterThan(100);
  await expect(submit).toBeInViewport({ ratio: 1 });
  await submit.click();

  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();
  const selection = syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure/input`,
  );
  expect(selection?.body).toEqual({ candidate_ids: [cutId, creaseId], retry_started_at: null });
});

test("旧单用原刀版重新识别，缩放拖动后仍可以提交", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-1111111111111111";
  const mockup: SyntheticMockup = {
    id: "abcdef123457",
    title: "旧花盒打样",
    status: "review_required",
    job_status: "waiting_input",
    job_started_at: "2026-11-24T09:00:00.000Z",
    structure_status: "review_required",
    structure_code: "structure_box_net_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "刀版", stroke_only_path_count: 104 },
        { id: "proposal-layer-2222222222222222", name: "表格", stroke_only_path_count: 6 },
      ],
      selected_ids: [cutId],
      truncated: false,
      preview: {
        schema: "illustrator-layer-preview/1",
        page_size_points: [160, 90],
        layers: [{
          candidate_id: cutId,
          paths: [{ closed: false, points: [[10, 20, 10, 20, 10, 20], [140, 20, 140, 20, 140, 20]] }],
          truncated: false,
        }],
      },
    },
  };
  syntheticApi.mockups.push(mockup);
  await page.goto(`/mockup/${mockup.id}`);
  const toolbar = page.getByRole("group", { name: "展开图缩放" });
  const zoom = toolbar.getByRole("status");
  const viewport = page.getByRole("region", { name: "查看结构图层预览" });
  const artwork = viewport.getByRole("img", { name: "当前稿件与所选图层" });
  await expect(page.getByRole("checkbox", { name: /刀版/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /表格/ })).not.toBeChecked();
  await expect(toolbar.getByRole("button", { name: "整图" })).toHaveAttribute("aria-pressed", "true");
  await toolbar.getByRole("button", { name: "缩小展开图" }).click();
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeLessThan(100);
  await toolbar.getByRole("button", { name: "整图" }).click();
  await expect(zoom).toHaveText("100%");
  await viewport.hover();
  await page.mouse.wheel(0, -480);
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeGreaterThan(140);
  const beforeDrag = await artwork.boundingBox();
  expect(beforeDrag).not.toBeNull();
  await viewport.hover();
  await page.mouse.down();
  const frame = (await viewport.boundingBox())!;
  await page.mouse.move(frame.x + frame.width / 2 + 32, frame.y + frame.height / 2 + 24, { steps: 6 });
  await page.mouse.up();
  const afterDrag = await artwork.boundingBox();
  expect(afterDrag!.x - beforeDrag!.x).toBeGreaterThan(15);
  await expect(artwork.locator(`[data-candidate-id="${cutId}"].is-selected`)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "按原稿重新识别", exact: true })).toHaveCount(0);
  const submit = page.getByRole("button", { name: "按当前图层重新识别" });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await submit.click();
  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();
  const selection = syntheticApi.calls.filter(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure/input`,
  );
  expect(selection.map((call) => call.body)).toEqual([{
    candidate_ids: [cutId], retry_started_at: "2026-11-24T09:00:00.000Z",
  }]);
});

test("只有工艺板时可预览分层路径，无法提交结构层", async ({ page, syntheticApi }) => {
  const plateId = "preview-plate-1234567890abcdef";
  const id = "abababababa2";
  syntheticApi.mockups.push({
    id, title: "仅有哑油的合成稿", status: "review_required", job_status: "waiting_input",
    structure_status: "review_required", structure_code: "structure_semantics_missing", files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2", image_url: ARTWORK,
      proposal_layers: [], selected_ids: [], truncated: false,
      preview_plates: [{ id: plateId, name: "哑油" }],
      preview: {
        schema: "illustrator-layer-preview/1", page_size_points: [160, 90],
        layers: [{ candidate_id: plateId, truncated: false, paths: [{
          closed: false, points: [[10, 20, 10, 20, 10, 20], [40, 60, 40, 60, 40, 60]],
        }] }],
      },
    },
  });
  await page.goto(`/mockup/${id}`);
  await expect(page.getByText("这份稿没有可选的结构层")).toBeVisible();
  await expect(page.getByText(/请设计师核对 AI 原稿.+整理后重新上传/)).toBeVisible();
  await page.getByRole("button", { name: "哑油", exact: true }).hover();
  await expect(page.locator(`[data-candidate-id="${plateId}"] .structure-input-layer-stroke`)).toHaveAttribute("d", "M 10 20 L 40 60");
  await expect(page.getByRole("button", { name: "重新识别结构" })).toBeDisabled();
});

test("原稿重扫已排队但响应丢失时取回同一单并继续选正面", async ({ page, syntheticApi }) => {
  const id = "abcdef123474";
  const cutId = "proposal-layer-1111111111111111";
  const startedAt = "2026-11-24T09:00:00.000Z";
  const mockup: SyntheticMockup = {
    id, title: "旧稿刀版识别失败", status: "review_required", job_status: "waiting_input",
    job_started_at: startedAt, structure_status: "review_required", structure_code: "structure_box_net_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      proposal_layers: [
        { id: cutId, name: "刀版", stroke_only_path_count: 24 },
        { id: "proposal-layer-2222222222222222", name: "折线", stroke_only_path_count: 12 },
      ],
      selected_ids: [cutId, "proposal-layer-9999999999999999"], source_scan: "available", truncated: false, image_url: ARTWORK,
    },
  };
  syntheticApi.mockups.push(mockup);
  syntheticApi.loseNextStructureInputResponse = true;
  const detailPath = `/api/mockups/${id}`;

  await page.goto(`/mockup/${id}`);
  const rescan = page.getByRole("button", { name: "按原稿重新识别", exact: true });
  await expect(rescan).toBeEnabled();
  await expect(page.getByText(/所选图层识别到了刀线或折线，仍未组成完整花盒/)).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /刀版/ })).toBeChecked();
  await page.getByRole("checkbox", { name: /折线/ }).check();
  await expect(page.getByRole("button", { name: "重新识别结构", exact: true })).toBeEnabled();
  await expect(rescan).toHaveCount(0);
  await page.getByRole("checkbox", { name: /折线/ }).uncheck();
  await rescan.click();
  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();
  expect(mockup.job_status).toBe("queued");
  expect(syntheticApi.calls.filter((call) => call.method === "GET" && call.path === detailPath)).toHaveLength(2);
  expect(syntheticApi.calls.filter((call) => call.method === "POST" && call.path === `${detailPath}/structure/input`)
    .map((call) => call.body)).toEqual([{ mode: "source", retry_started_at: startedAt }]);

  Object.assign(mockup, {
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    job_started_at: "2026-11-24T09:10:00.000Z",
    structure_code: "structure_face_mapping_incomplete",
    structure_input: undefined,
    structure_preview: {
      page_size_mm: [160, 100],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  } satisfies Partial<SyntheticMockup>);
  await expect(page.getByText("请选择需要 3D 打印的正面图", { exact: true })).toBeVisible();
  await expect(rescan).toHaveCount(0);
  await page.getByRole("button", { name: "B 面", exact: true }).click();
  await page.getByRole("button", { name: "生成立体图", exact: true }).click();
  await expect.poll(() => syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${id}/structure`,
  )?.body).toEqual({ anchor: { proposal_id: "box-net-0001", front_face_id: "body-b", quarter_turns: 0 } });
});

test("可按原稿识别时，管理员仍可重试当前图层", async ({ page, syntheticApi }) => {
  const id = "abcdef123476";
  const cutId = "proposal-layer-1111111111111111";
  const startedAt = "2026-11-24T09:00:00.000Z";
  syntheticApi.mockups.push({
    id, title: "需要核对选层", status: "review_required", job_status: "waiting_input",
    job_started_at: startedAt, structure_status: "review_required", structure_code: "structure_box_net_missing", files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      proposal_layers: [{ id: cutId, name: "刀版", stroke_only_path_count: 24 }],
      selected_ids: [cutId], source_scan: "available", truncated: false,
    },
  });
  let returnSubmit: () => void = () => {};
  const pending = new Promise<void>((resolve) => { returnSubmit = resolve; });
  await page.route(`**/api/mockups/${id}/structure/input`, async (route) => {
    await pending;
    await route.fallback();
  });
  await page.goto(`/mockup/${id}`);
  const source = page.getByRole("button", { name: "按原稿重新识别" });
  const currentLayers = page.getByRole("button", { name: "按当前图层重新识别" });
  await expect(source).toBeEnabled();
  await currentLayers.click();
  try {
    await expect(currentLayers).toBeDisabled();
    await expect(source).toBeDisabled();
    await expect(currentLayers.getByRole("img", { name: "loading" })).toBeVisible();
    await expect(source.getByRole("img", { name: "loading" })).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "正在用所选图层重新识别结构。" })).toBeVisible();
  } finally {
    returnSubmit();
  }
  await expect.poll(() => syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${id}/structure/input`,
  )?.body).toEqual({ candidate_ids: [cutId], retry_started_at: startedAt });
});

test("同一单的交接详情更新后，未编辑的勾选跟随最新识别结果", async ({ page, syntheticApi }) => {
  const id = "abcdef123477";
  const cutId = "proposal-layer-1111111111111111";
  const creaseId = "proposal-layer-2222222222222222";
  const input: NonNullable<SyntheticMockup["structure_input"]> = {
    schema: "packaging-structure-input-candidates/2",
    proposal_layers: [
      { id: cutId, name: "刀版", stroke_only_path_count: 24 },
      { id: creaseId, name: "折线", stroke_only_path_count: 12 },
    ],
    selected_ids: [cutId], source_scan: "available", truncated: false,
  };
  const handoff: SyntheticMockup = {
    id, title: "待确认图层交接", status: "review_required", job_status: "waiting_input",
    job_started_at: "2026-11-24T09:00:00.000Z", structure_status: "review_required",
    structure_code: "structure_box_net_missing", structure_input: input, files: [],
  };
  syntheticApi.mockups.push({
    ...handoff, job_started_at: "2026-11-24T09:10:00.000Z",
    structure_input: { ...input, selected_ids: [creaseId] },
  });
  let returnDetail: () => void = () => {};
  const pendingDetail = new Promise<void>((resolve) => { returnDetail = resolve; });
  await page.route(`**/api/mockups/${id}`, async (route) => {
    await pendingDetail;
    await route.fallback();
  });
  await page.route("**/api/mockups/start", (route) => route.fulfill({ json: handoff }));
  await page.goto("/mockup/new");
  await page.getByLabel("平面稿文件").setInputFiles({
    name: "structure-handoff.ai", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n"),
  });
  await expect(page.getByText("上传完成，可以开始生成。")).toBeVisible();
  await page.getByRole("button", { name: "开始生成", exact: true }).click();
  const cut = page.getByRole("checkbox", { name: /刀版/ });
  const crease = page.getByRole("checkbox", { name: /折线/ });
  const source = page.getByRole("button", { name: "按原稿重新识别" });
  try {
    await expect(cut).toBeChecked();
    await expect(crease).not.toBeChecked();
    await expect(source).toBeEnabled();
  } finally {
    returnDetail();
  }
  await expect(crease).toBeChecked();
  await expect(cut).not.toBeChecked();
  await expect(source).toBeEnabled();
});

test("图层提交读回同一轮次时保留勾选，过期后改为最新一轮的勾选", async ({ page, syntheticApi }) => {
  const id = "abcdef123478";
  const cutId = "proposal-layer-1111111111111111";
  const creaseId = "proposal-layer-2222222222222222";
  const startedAt = "2026-11-24T09:00:00.000Z";
  const input: NonNullable<SyntheticMockup["structure_input"]> = {
    schema: "packaging-structure-input-candidates/2",
    proposal_layers: [
      { id: cutId, name: "刀版", stroke_only_path_count: 24 },
      { id: creaseId, name: "折线", stroke_only_path_count: 12 },
    ],
    selected_ids: [cutId], source_scan: "available", truncated: false,
  };
  const mockup: SyntheticMockup = {
    id, title: "待确认图层已更新", status: "review_required", job_status: "waiting_input",
    job_started_at: startedAt, structure_status: "review_required",
    structure_code: "structure_box_net_missing", structure_input: input, files: [],
  };
  syntheticApi.mockups.push(mockup);
  const detailPath = `/api/mockups/${id}`;
  const posts: unknown[] = [];
  await page.route(`**${detailPath}/structure/input`, async (route) => {
    posts.push(route.request().postDataJSON());
    if (posts.length === 1) {
      await route.fulfill({ status: 502, json: { detail: "合成接口中断" } });
      return;
    }
    mockup.job_started_at = "2026-11-24T09:10:00.000Z";
    mockup.structure_input = { ...input, selected_ids: [creaseId] };
    await route.fallback();
  });
  await page.goto(`/mockup/${id}`);
  const cut = page.getByRole("checkbox", { name: /刀版/ });
  const crease = page.getByRole("checkbox", { name: /折线/ });
  const submit = page.getByRole("button", { name: "重新识别结构", exact: true });
  await crease.check();
  await submit.click();
  await expect(page.getByText("提交结果未确认，可以重新识别。")).toBeVisible();
  await expect(cut).toBeChecked();
  await expect(crease).toBeChecked();
  await submit.click();
  await expect(page.getByRole("button", { name: "按原稿重新识别" })).toBeEnabled();
  await expect(cut).not.toBeChecked();
  await expect(crease).toBeChecked();
  expect(posts).toEqual(Array(2).fill({ candidate_ids: [cutId, creaseId], retry_started_at: startedAt }));
  expect(syntheticApi.calls.filter((call) => call.method === "GET" && call.path === detailPath)).toHaveLength(3);
});

test("原稿缺失或变化时请用户重新上传，保留图层及稿件预览", async ({ page, syntheticApi }) => {
  const id = "abcdef123479";
  const cutId = "proposal-layer-1111111111111111";
  const input: NonNullable<SyntheticMockup["structure_input"]> = {
    schema: "packaging-structure-input-candidates/2",
    proposal_layers: [{ id: cutId, name: "刀版", stroke_only_path_count: 24 }],
    selected_ids: [cutId], source_scan: "available", truncated: false, image_url: ARTWORK,
  };
  const mockup: SyntheticMockup = {
    id, title: "原稿已变化", status: "review_required", job_status: "waiting_input",
    job_started_at: "2026-11-24T09:00:00.000Z", structure_status: "review_required",
    structure_code: "structure_box_net_missing", structure_input: input, files: [],
  };
  syntheticApi.mockups.push(mockup);
  const postPath = `/api/mockups/${id}/structure/input`;
  await page.route(`**${postPath}`, (route) => {
    mockup.structure_input = { ...input, source_scan: "unavailable" };
    return route.fallback();
  });
  await page.goto(`/mockup/${id}`);
  const source = page.getByRole("button", { name: "按原稿重新识别" });
  await source.click();
  await expect(page.getByText("原稿已缺失或变化，请重新上传。")).toBeVisible();
  await expect(source).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: /刀版/ })).toBeDisabled();
  await expect(page.getByRole("button", { name: "按当前图层重新识别" })).toBeDisabled();
  await expect(page.getByRole("img", { name: "当前稿件预览" })).toBeVisible();
  await page.reload();
  await expect(page.getByText("原稿已缺失或变化，请重新上传。")).toBeVisible();
  expect(syntheticApi.calls.filter((call) => call.method === "POST" && call.path === postPath)).toHaveLength(1);
});

for (const status of ["review_required", "unsupported"] as const) {
  test(`旧单刀版超限时可同单按原稿重新识别（${status}）`, async ({ page, syntheticApi }) => {
    const id = "abcdef123476";
    const startedAt = "2026-12-10T09:07:52.682Z";
    syntheticApi.mockups.push({
      id,
      title: "旧单刀版超限",
      status,
      job_status: "waiting_input",
      job_started_at: startedAt,
      structure_status: status,
      structure_code: "structure_limit_exceeded",
      structure_input: {
        schema: "packaging-structure-input-candidates/2",
        proposal_layers: [],
        selected_ids: [],
        source_scan: "available",
        truncated: false,
      },
      files: [],
    });
    await page.goto(`/mockup/${id}`);
    await expect(page.getByText("刀版候选超出结构上限。可以用这单的原稿重新识别。")).toBeVisible();
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await page.getByRole("button", { name: "按原稿重新识别", exact: true }).click();
    await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/mockup/${id}$`));
    expect(syntheticApi.calls.filter(
      (call) => call.method === "POST" && call.path === `/api/mockups/${id}/structure/input`,
    ).map((call) => call.body)).toEqual([{ mode: "source", retry_started_at: startedAt }]);
  });
}

test("按原稿仍无法验证结构时保留人工选层，刷新也不自动提交默认刀版", async ({ page, syntheticApi }) => {
  const id = "abcdef123475";
  const cutId = "proposal-layer-1111111111111111";
  const startedAt = "2026-11-24T09:00:00.000Z";
  const rescannedAt = "2026-11-24T09:10:00.000Z";
  const mockup: SyntheticMockup = {
    id, title: "原稿结构仍未验证", status: "review_required", job_status: "waiting_input",
    job_started_at: startedAt, structure_status: "review_required", structure_code: "structure_open_boundary", files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      proposal_layers: [], selected_ids: [], source_scan: "available", truncated: false,
    },
  };
  syntheticApi.mockups.push(mockup);
  const sourcePath = `/api/mockups/${id}/structure/input`;
  await page.goto(`/mockup/${id}`);
  await expect(page.getByText(/未能形成闭合边界/)).toBeVisible();
  const rescan = page.getByRole("button", { name: "按原稿重新识别", exact: true });
  await expect(rescan).toBeEnabled();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByText(/重新上传/)).toHaveCount(0);
  await rescan.click();
  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();

  Object.assign(mockup, {
    status: "review_required",
    job_status: "waiting_input",
    job_started_at: rescannedAt,
    structure_status: "review_required",
    structure_code: "structure_box_net_missing",
    structure_input: {
      schema: "packaging-structure-input-candidates/2", image_url: ARTWORK,
      proposal_layers: [{ id: cutId, name: "刀版", stroke_only_path_count: 24 }],
      selected_ids: [], source_scan: "attempted", truncated: true,
    },
  } satisfies Partial<SyntheticMockup>);
  await page.reload();
  await expect(page.getByText("原稿结构仍未通过验证")).toBeVisible();
  await expect(page.getByText("图层较多，列表未显示全部。请整理图层后重新上传。")).toBeVisible();
  await expect(rescan).toHaveCount(0);
  const layer = page.getByRole("checkbox", { name: /刀版/ });
  const submit = page.getByRole("button", { name: "重新识别结构", exact: true });
  await expect(layer).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await layer.check();
  await submit.click();
  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();

  Object.assign(mockup, {
    status: "unsupported",
    job_status: "failed",
    structure_status: "unsupported",
    structure_code: "structure_limit_exceeded",
    structure_input: undefined,
  } satisfies Partial<SyntheticMockup>);
  await page.reload();
  await expect(page.getByText(/结构线超过安全上限/)).toBeVisible();
  await expect(rescan).toHaveCount(0);
  await expect(submit).toHaveCount(0);
  expect(syntheticApi.calls.filter(
    (call) => call.method === "POST" && call.path === sourcePath,
  ).map((call) => call.body)).toEqual([
    { mode: "source", retry_started_at: startedAt },
    { candidate_ids: [cutId], retry_started_at: rescannedAt },
  ]);
});

test("唯一上刀线时黑盒提交默认结构层，不展示选层", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-9999999999999999";
  const printId = "proposal-layer-8888888888888888";
  const mockup: SyntheticMockup = {
    id: "abcdef123450",
    title: "默认上刀线",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "上刀线", stroke_only_path_count: 18 },
        { id: printId, name: "印刷", stroke_only_path_count: 4 },
      ],
      selected_ids: [],
      truncated: false,
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);
  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重新识别结构" })).toHaveCount(0);
  const selection = syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure/input`,
  );
  expect(selection?.body).toEqual({ candidate_ids: [cutId], retry_started_at: null });
});

test("自动提交失败后露出选层，改勾选不会再自动提交", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-7777777777777777";
  const printId = "proposal-layer-6666666666666666";
  const mockup: SyntheticMockup = {
    id: "abcdef123470",
    title: "默认上刀线失败",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "上刀线", stroke_only_path_count: 18 },
        { id: printId, name: "印刷", stroke_only_path_count: 4 },
      ],
      selected_ids: [],
      truncated: false,
    },
  };
  syntheticApi.mockups.push(mockup);
  let posts = 0;
  await page.route(`**/api/mockups/${mockup.id}/structure/input`, async (route) => {
    posts += 1;
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ detail: "合成结构层选择无效" }),
    });
  });

  await page.goto(`/mockup/${mockup.id}`);
  await expect(page.getByText("合成结构层选择无效")).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(1);
  await expect(page.getByRole("checkbox", { name: /印刷/ })).toHaveCount(0);
  await expect(page.getByText("印刷", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重新识别结构" })).toBeVisible();
  await expect.poll(() => posts).toBe(1);
  await page.getByRole("checkbox", { name: /上刀线/ }).uncheck();
  await expect.poll(() => posts).toBe(1);
});

test("已有完整盒型时不因上刀线再自动提交结构层", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-5555555555555555";
  const mockup: SyntheticMockup = {
    id: "abcdef123471",
    title: "已有展开图",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "上刀线", stroke_only_path_count: 18 },
      ],
      selected_ids: [],
      truncated: false,
    },
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);
  await expect(page.getByText("请选择需要 3D 打印的正面图", { exact: true })).toBeVisible();
  const selection = syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure/input`,
  );
  expect(selection).toBeUndefined();
});

test("没有结构确认权限时唯一上刀线也不自动提交", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-4444444444444444";
  const mockup: SyntheticMockup = {
    id: "abcdef123472",
    title: "无权限上刀线",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "上刀线", stroke_only_path_count: 18 },
      ],
      selected_ids: [],
      truncated: false,
    },
  };
  syntheticApi.mockups.push(mockup);
  await page.route("**/api/auth/me", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      logged_in: true,
      display_name: "只读访客",
      open_id: "ou_no_confirm_layers",
      role: "viewer",
      perms: ["read", "export"],
    }),
  }));

  await page.goto(`/mockup/${mockup.id}`);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByText("重新识别结构")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "按原稿重新识别", exact: true })).toHaveCount(0);
  await expect(page.getByText("未能从稿件识别出打样所需的刀线和折线。")).toBeVisible();

  if (mockup.structure_input) {
    mockup.structure_input.selected_ids = [cutId];
    mockup.structure_input.source_scan = "available";
  }
  await page.reload();
  await expect(page.getByText("未能从稿件识别出打样所需的刀线和折线。")).toBeVisible();
  await expect(page.getByRole("button", { name: "按原稿重新识别", exact: true })).toHaveCount(0);
  const selection = syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure/input`,
  );
  expect(selection).toBeUndefined();
});

test("旧单无分层预览仍可多选图层重跑", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-aaaaaaaaaaaaaaaa";
  const creaseId = "proposal-layer-bbbbbbbbbbbbbbbb";
  const mockup: SyntheticMockup = {
    id: "abcdef123454",
    title: "旧稿无快照",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "刀线", stroke_only_path_count: 24 },
        { id: creaseId, name: "折线", stroke_only_path_count: 12 },
      ],
      selected_ids: [],
      truncated: false,
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);
  await page.getByRole("button", { name: "开始选择" }).click();
  await expect(page.getByText(/这份稿没有分层路径快照/)).toBeVisible();
  await expect(page.getByRole("img", { name: "当前稿件预览" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /刀线/ })).toBeChecked();
  await page.getByRole("button", { name: "重新识别结构" }).click();
  const selection = syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure/input`,
  );
  expect(selection?.body).toEqual({ candidate_ids: [cutId], retry_started_at: null });
});

test("截取后的分层预览仍显示安全截取说明", async ({ page, syntheticApi }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const cutId = "proposal-layer-cccccccccccccccc";
  syntheticApi.mockups.push({
    id: "abcdef123453",
    title: "截取预览",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_semantics_missing",
    files: [],
    structure_input: {
      schema: "packaging-structure-input-candidates/2",
      image_url: ARTWORK,
      proposal_layers: [
        { id: cutId, name: "刀线", stroke_only_path_count: 24 },
        { id: "proposal-layer-dddddddddddddddd", name: "折线", stroke_only_path_count: 8 },
      ],
      selected_ids: [],
      truncated: false,
      preview: {
        schema: "illustrator-layer-preview/1",
        page_size_points: [160, 90],
        layers: [{
          candidate_id: cutId,
          paths: [{ closed: false, points: [[10, 20, 10, 20, 10, 20], [140, 20, 140, 20, 140, 20]] }],
          truncated: true,
        }],
      },
    },
  });

  await page.goto("/mockup/abcdef123453");
  await expect(page.getByText("预览已安全截取")).toBeVisible();
});

test("已登录账号只需看展开图、选择正面并生成，朝向由系统决定", async ({ page, syntheticApi }, testInfo) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const mockup: SyntheticMockup = {
    id: "abcdef123456",
    title: "合成六面盒",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_face_mapping_incomplete",
    structure_message: "已识别完整盒型，请选择正面和朝向。",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
        face("nested-dimension-box", [14, 40, 24, 55]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
        bounds_mm: [10, 5, 110, 95],
        valid_anchors: [
          { front_face_id: "body-a", quarter_turns: [0, 2], preferred_quarter_turns: 0 },
          { front_face_id: "body-b", quarter_turns: [0, 2], preferred_quarter_turns: 2 },
          { front_face_id: "body-c", quarter_turns: [0, 2], preferred_quarter_turns: 0 },
          { front_face_id: "body-d", quarter_turns: [0, 2], preferred_quarter_turns: 0 },
        ],
      })],
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);

  await expect(page.locator(".sidebar-version")).toHaveText("v0.0.0.0");
  await expect(page.locator(".account-copy > .account-name + .sidebar-version")).toHaveCount(1);
  await expect(page.getByText("请选择需要 3D 打印的正面图", { exact: true })).toBeVisible();
  await expect(page.getByText("文字朝向", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/底面 .*高 .*mm/)).toHaveCount(0);
  await expect(page.locator(".structure-map g")).toHaveCount(6);
  await expect(page.locator(".structure-front-choices button")).toHaveCount(4);
  const viewport = page.getByRole("region", { name: "查看包装展开图" });
  await expect.poll(() => artworkCenterOffset(viewport)).toBeLessThanOrEqual(2);

  const startButton = page.locator(".structure-confirm-actions").getByRole("button", { name: "生成立体图" });
  const zoomIn = page.getByRole("button", { name: "放大展开图" });
  await zoomIn.click();
  await zoomIn.click();
  await page.locator('.structure-map g[aria-label="选择 B 面作为产品正面"]').click();
  await expect(page.locator(".structure-front-choices").getByRole("button", { name: "B 面" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.structure-map g[aria-label="选择 B 面作为产品正面"]')).toHaveAttribute("aria-pressed", "true");
  await expect(startButton).toBeInViewport({ ratio: 1 });
  await startButton.click({ trial: true });
  await expect(startButton).toBeEnabled();
  await page.screenshot({ animations: "disabled", path: testInfo.outputPath("花盒放大选正面.png") });
  await page.setViewportSize({ width: 1366, height: 640 });
  await expect(startButton).toBeInViewport({ ratio: 1 });
  await startButton.click({ trial: true });
  await startButton.click();

  await expect(page.getByRole("heading", { name: "排队中" })).toBeVisible();
  const confirmation = syntheticApi.calls.find(
    (call) => call.method === "POST" && call.path === `/api/mockups/${mockup.id}/structure`,
  );
  expect(confirmation?.body).toEqual({
    anchor: {
      proposal_id: "box-net-0001",
      front_face_id: "body-b",
      quarter_turns: 2,
    },
  });
});

test("双面片装的图层默认全选，滚轮放大和拖动后可以点图确认正面", async ({ page, syntheticApi }, testInfo) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  const mockup: SyntheticMockup = {
    id: "262626a00002",
    title: "舒缓面膜 30 mL（合成两面稿）",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_face_mapping_incomplete",
    ...twoSidedPouchPreview(POUCH_ARTWORK),
    front_artwork_layers: layerPreview,
  };
  syntheticApi.mockups.push(mockup);
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: {
      logged_in: true,
      display_name: "审稿员",
      open_id: "ou_front_reviewer",
      role: "reviewer",
      perms: ["read", "create", "confirm_structure"],
    },
  }));

  await page.route(`**/api/mockups/${mockup.id}/files/read_front*`, (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: decodeURIComponent(POUCH_ARTWORK.split(",")[1]).replace('viewBox="0 0 260 150"', 'viewBox="18 11 76 118"'),
    }));
  await page.goto(`/mockup/${mockup.id}`);
  const knife = page.getByRole("checkbox", { name: /刀线/ });
  const print = page.getByRole("checkbox", { name: /印刷/ });
  const craft = page.getByRole("checkbox", { name: /工艺/ });
  await expect(knife).toBeChecked();
  await expect(print).toBeChecked();
  await expect(craft).toBeChecked();
  const artwork = page.locator(".structure-map-artwork");
  await expect(artwork).toBeVisible();
  const printLabel = page.getByText("印刷", { exact: true });
  await printLabel.click();
  await expect(print).not.toBeChecked();
  await expect(artwork).toHaveAttribute("data-visible", "false");
  await printLabel.click();
  await expect(print).toBeChecked();
  await expect(artwork).toHaveAttribute("data-visible", "true");
  const craftLabel = page.getByText("工艺", { exact: true });
  await craftLabel.click();
  await expect(craft).not.toBeChecked();
  await expect(page.locator('.structure-map-process path[data-plate="哑油"]')).toHaveCount(0);
  await craftLabel.click();
  await expect(craft).toBeChecked();
  await expect(page.locator('.structure-map-process path[data-plate="哑油"]')).toHaveCount(1);
  const knifeLabel = page.getByText("刀线", { exact: true });
  await knifeLabel.click();
  await expect(knife).not.toBeChecked();
  await expect(page.locator(".structure-map")).toHaveAttribute("data-show-knife", "false");
  await knifeLabel.click();
  await expect(knife).toBeChecked();

  const confirm = page.getByRole("button", { name: "确认正面", exact: true });
  await expect(confirm).toBeDisabled();
  const front = page.locator('.structure-map [aria-label="选择第 1 面作为正面"]');
  const toolbar = page.getByRole("group", { name: "展开图缩放" });
  const zoom = toolbar.getByRole("status");
  const viewport = page.getByRole("region", { name: "查看包装展开图" });
  const zoomOut = toolbar.getByRole("button", { name: "缩小展开图" });
  const fitWhole = toolbar.getByRole("button", { name: "整图" });
  await expect(zoom).toHaveText("100%");
  await expect.poll(() => artworkCenterOffset(viewport)).toBeLessThanOrEqual(2);
  await zoomOut.click();
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeLessThan(100);
  await expect.poll(() => artworkCenterOffset(viewport)).toBeLessThanOrEqual(2);
  await fitWhole.click();
  await viewport.hover();
  await page.mouse.wheel(0, 450);
  await expect(zoom).toHaveText("50%");
  await expect(zoomOut).toBeDisabled();
  await expect.poll(() => artworkCenterOffset(viewport)).toBeLessThanOrEqual(2);
  const fitWidth = toolbar.getByRole("button", { name: "适宽" });
  await fitWidth.click();
  await expect(fitWidth).toHaveAttribute("aria-pressed", "true");
  await fitWhole.click();
  await expect(zoom).toHaveText("100%");
  await front.hover();
  await page.mouse.wheel(0, -180);
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeGreaterThan(100);
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeLessThanOrEqual(160);

  const beforeDrag = await front.boundingBox();
  if (!beforeDrag) throw new Error("正面未出现在画布中");
  const x = beforeDrag.x + beforeDrag.width / 2;
  const y = beforeDrag.y + beforeDrag.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 32, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => {
    const afterDrag = await front.boundingBox();
    return Math.abs((afterDrag?.y ?? beforeDrag.y) - beforeDrag.y);
  }).toBeGreaterThan(5);
  await expect(front).toHaveAttribute("aria-pressed", "false");
  await expect(confirm).toBeDisabled();
  await front.click();
  await expect(front).toHaveAttribute("aria-pressed", "true");
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await confirm.click({ trial: true });
  await expect(confirm).toBeEnabled();
  await page.screenshot({ animations: "disabled", path: testInfo.outputPath("片装放大选正面.png") });

  await page.setViewportSize({ width: 960, height: 540 });
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeEnabled();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await confirm.click();
  await expect(page.getByRole("region", { name: "片装平面图", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "正面", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("img", { name: "正面印刷面" })).toBeVisible();
  expect(syntheticApi.calls.find((call) => call.method === "POST" && call.path.endsWith("/structure"))?.body)
    .toEqual({ flat_face: "front" });
});

test("结构确认失败留在原位给出可重试原因，不产生未处理 Promise", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123460",
    title: "可恢复结构确认",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  let attempts = 0;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  await page.route(`**/api/mockups/${mockup.id}/structure`, async (route) => {
    attempts += 1;
    if (attempts === 1) await firstPending;
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ detail: "盒盖尺寸与盒身宽深不一致，不能形成闭合盒。" }),
    });
  });
  await page.goto(`/mockup/${mockup.id}`);
  await page.locator(".structure-front-choices").getByRole("button", { name: "A 面" }).click();
  await page.getByRole("button", { name: "生成立体图" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => attempts).toBe(1);
  releaseFirst();

  await expect(page.getByText("盒盖尺寸与盒身宽深不一致，不能形成闭合盒。")).toBeVisible();
  await expect(page.getByRole("button", { name: "生成立体图" })).toBeEnabled();
  await page.getByRole("button", { name: "生成立体图" }).click();
  await expect.poll(() => attempts).toBe(2);
  expect(pageErrors).toEqual([]);
});

test("多张展开图只显示视觉翻页，切换后清空上一张的正面", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123461",
    title: "多盒型候选",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [
        netProposal({
          id: "box-net-0001",
          body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
          cap_face_ids: ["cap-top", "cap-bottom"],
          strip_axis: "x",
          dimensions_mm: { width: 30, depth: 20, height: 50 },
          valid_anchors: [
            { front_face_id: "body-a", quarter_turns: [0], preferred_quarter_turns: 0 },
            { front_face_id: "body-b", quarter_turns: [0], preferred_quarter_turns: 0 },
            { front_face_id: "body-c", quarter_turns: [0], preferred_quarter_turns: 0 },
            { front_face_id: "body-d", quarter_turns: [0], preferred_quarter_turns: 0 },
          ],
        }),
        netProposal({
          id: "box-net-0002",
          body_face_ids: ["body-d", "body-c", "body-b", "body-a"],
          cap_face_ids: ["cap-top", "cap-bottom"],
          strip_axis: "x",
          dimensions_mm: { width: 31, depth: 20, height: 50 },
          valid_anchors: [
            { front_face_id: "body-d", quarter_turns: [0, 2], preferred_quarter_turns: 2 },
            { front_face_id: "body-c", quarter_turns: [0, 2], preferred_quarter_turns: 2 },
            { front_face_id: "body-b", quarter_turns: [0, 2], preferred_quarter_turns: 2 },
            { front_face_id: "body-a", quarter_turns: [0, 2], preferred_quarter_turns: 2 },
          ],
        }),
      ],
    },
  };
  syntheticApi.mockups.push(mockup);
  await page.goto(`/mockup/${mockup.id}`);

  const startButton = page.getByRole("button", { name: "生成立体图" });
  await page.locator(".structure-front-choices").getByRole("button", { name: "B 面" }).click();
  await expect(startButton).toBeEnabled();

  await page.getByRole("button", { name: "下一张" }).click();

  await expect(page.getByText("第 2 张，共 2 张")).toBeVisible();
  await expect(page.getByText(/底面 .*高 .*mm/)).toHaveCount(0);
  await expect(startButton).toBeDisabled();
  await expect(page.locator(".structure-front-choices .ant-btn-primary")).toHaveCount(0);
});

test("非法结构锚点被拒绝且待确认任务保持原状", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123459",
    title: "拒绝非法结构锚点",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);
  await page.goto(`/mockup/${mockup.id}`);

  const response = await page.evaluate(async (id) => {
    const result = await fetch(`/api/mockups/${id}/structure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        anchor: {
          proposal_id: "box-net-0001",
          front_face_id: "cap-top",
          quarter_turns: 4,
        },
      }),
    });
    return { status: result.status, body: await result.json() };
  }, mockup.id);

  expect(response.status).toBe(400);
  expect(response.body).toEqual({ detail: "合成结构锚点不完整" });
  expect(mockup.status).toBe("review_required");
  expect(mockup.job_status).toBe("waiting_input");
  expect(mockup.structure_status).toBe("review_required");
});

test("旧版零散候选不会退回逐面猜测", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123457",
    title: "旧版零散候选",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    structure_code: "structure_face_mapping_incomplete",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("legacy-a", [10, 25, 40, 75]),
        face("legacy-b", [40, 25, 60, 75]),
        face("legacy-c", [60, 25, 90, 75]),
        face("legacy-d", [90, 25, 110, 75]),
        face("legacy-e", [10, 5, 40, 25]),
        face("legacy-f", [10, 75, 40, 95]),
      ],
      net_proposals: [],
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);

  await expect(page.getByText("需要重新识别结构")).toBeVisible();
  await expect(page.getByRole("button", { name: "生成立体图" })).toHaveCount(0);
});

test("没有原稿预览时完整盒型也不能盲选正面", async ({ page, syntheticApi }) => {
  const bodyIds = ["body-a", "body-b", "body-c", "body-d"] as [string, string, string, string];
  const capIds = ["cap-top", "cap-bottom"] as [string, string];
  const mockup: SyntheticMockup = {
    id: "abcdef123458",
    title: "缺少原稿预览",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      faces: [
        face(bodyIds[0], [10, 25, 40, 75]),
        face(bodyIds[1], [40, 25, 60, 75]),
        face(bodyIds[2], [60, 25, 90, 75]),
        face(bodyIds[3], [90, 25, 110, 75]),
        face(capIds[0], [10, 5, 40, 25]),
        face(capIds[1], [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: bodyIds,
        cap_face_ids: capIds,
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);

  await page.goto(`/mockup/${mockup.id}`);

  await expect(page.getByText(/原稿预览.*不可用，不能可靠判断正面/)).toBeVisible();
  await expect(page.locator(".structure-front-choices button")).toHaveCount(4);
  await expect(page.locator(".structure-front-choices button").first()).toBeDisabled();
  await expect(page.getByRole("button", { name: "生成立体图" })).toBeDisabled();
});

test("审稿员可以选择正面并生成立体图", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123462",
    title: "团队可见待确认单",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);
  await page.route("**/api/auth/me", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      logged_in: true,
      display_name: "审稿员",
      open_id: "ou_reviewer",
      role: "reviewer",
      perms: ["read", "create", "delete", "confirm_structure"],
    }),
  }));

  await page.goto(`/mockup/${mockup.id}`);

  await expect(page.getByText("请选择需要 3D 打印的正面图", { exact: true })).toBeVisible();
  await expect(page.locator(".structure-map")).toBeVisible();
  const frontA = page.locator(".structure-front-choices").getByRole("button", { name: "A 面" });
  await expect(frontA).toBeEnabled();
  await frontA.click();
  await expect(page.getByRole("button", { name: "生成立体图" })).toBeEnabled();
});

test("没有结构确认权限时不能选择正面或生成", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123464",
    title: "无确认权限待确认单",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);
  await page.route("**/api/auth/me", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      logged_in: true,
      display_name: "只读访客",
      open_id: "ou_no_confirm",
      role: "viewer",
      perms: ["read", "export"],
    }),
  }));

  await page.goto(`/mockup/${mockup.id}`);

  await expect(page.getByRole("alert").getByText("当前账号不能选择正面。")).toBeVisible();
  await expect(page.locator(".structure-map")).toBeVisible();
  await expect(page.locator(".structure-front-choices button")).toHaveCount(4);
  await expect(page.locator(".structure-front-choices button").first()).toBeDisabled();
  await expect(page.getByRole("button", { name: "生成立体图" })).toBeDisabled();
});

test("页面重新可见时刷新身份并立即撤销结构确认权限", async ({ page, syntheticApi }) => {
  const mockup: SyntheticMockup = {
    id: "abcdef123463",
    title: "权限即时收回",
    status: "review_required",
    job_status: "waiting_input",
    structure_status: "review_required",
    files: [],
    structure_preview: {
      page_size_mm: [160, 90],
      image_url: ARTWORK,
      faces: [
        face("body-a", [10, 25, 40, 75]),
        face("body-b", [40, 25, 60, 75]),
        face("body-c", [60, 25, 90, 75]),
        face("body-d", [90, 25, 110, 75]),
        face("cap-top", [10, 5, 40, 25]),
        face("cap-bottom", [10, 75, 40, 95]),
      ],
      net_proposals: [netProposal({
        id: "box-net-0001",
        body_face_ids: ["body-a", "body-b", "body-c", "body-d"],
        cap_face_ids: ["cap-top", "cap-bottom"],
        strip_axis: "x",
      })],
    },
  };
  syntheticApi.mockups.push(mockup);
  let isAdmin = true;
  await page.route("**/api/auth/me", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      logged_in: true,
      display_name: isAdmin ? "管理员" : "审稿员",
      open_id: "ou_permission_refresh",
      role: isAdmin ? "admin" : "reviewer",
      perms: isAdmin ? ["read", "create", "delete", "confirm_structure"] : ["read", "create", "delete"],
    }),
  }));

  await page.goto(`/mockup/${mockup.id}`);
  const frontA = page.locator(".structure-front-choices").getByRole("button", { name: "A 面" });
  const generate = page.getByRole("button", { name: "生成立体图" });
  await frontA.click();
  await expect(generate).toBeEnabled();

  isAdmin = false;
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/auth/me"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await refreshed;

  await expect(page.getByRole("alert").getByText("当前账号不能选择正面。")).toBeVisible();
  await expect(frontA).toBeDisabled();
  await expect(generate).toBeDisabled();
});
