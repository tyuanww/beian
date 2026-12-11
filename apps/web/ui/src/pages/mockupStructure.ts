import { ApiError, type MockupJob, type MockupStructureConfirmation, type WhitePreviewCandidate, type WhitePreviewRenderInput } from "../api";
import { customerCopy } from "./customerCopy";

export type StructureNetProposal = NonNullable<MockupJob["structure_preview"]>["net_proposals"][number];
export type StructureInput = NonNullable<MockupJob["structure_input"]>;
type StructureLayer = StructureInput["proposal_layers"][number];
const INCLUDED_PLATE_MARKERS = ["印刷", "激凹", "击凹", "击凸", "哑油", "垫白", "丝印", "注塑", "漏银", "烫"];
export type StructureAnchor = Extract<MockupStructureConfirmation, { anchor: unknown }>["anchor"];

type IllustratorPreviewPath = NonNullable<StructureInput["preview"]>["layers"][number]["paths"][number];

function svgNumber(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function samePreviewPoint(left: number[], leftOffset: number, right: number[], rightOffset: number): boolean {
  return Math.abs(left[leftOffset] - right[rightOffset]) <= 0.001
    && Math.abs(left[leftOffset + 1] - right[rightOffset + 1]) <= 0.001;
}

export function illustratorPreviewPathD(path: IllustratorPreviewPath): string {
  if (path.points.length < 2) return "";
  const first = path.points[0];
  const commands = [`M ${svgNumber(first[0])} ${svgNumber(first[1])}`];
  const segmentCount = path.closed ? path.points.length : path.points.length - 1;
  for (let index = 0; index < segmentCount; index += 1) {
    const current = path.points[index];
    const next = path.points[(index + 1) % path.points.length];
    if (samePreviewPoint(current, 0, current, 4) && samePreviewPoint(next, 0, next, 2)) {
      commands.push(`L ${svgNumber(next[0])} ${svgNumber(next[1])}`);
    } else {
      commands.push(
        `C ${svgNumber(current[4])} ${svgNumber(current[5])} ${svgNumber(next[2])} ${svgNumber(next[3])} ${svgNumber(next[0])} ${svgNumber(next[1])}`,
      );
    }
  }
  if (path.closed) commands.push("Z");
  return commands.join(" ");
}

export function illustratorLayerPreviewD(paths: IllustratorPreviewPath[]): string {
  return paths.map(illustratorPreviewPathD).filter(Boolean).join(" ");
}

export function structureInputLayers(input: StructureInput) {
  const previewPlates = input.preview_plates || [];
  const platesByName = new Map(previewPlates.map((plate) => [plate.name, plate]));
  const plateIds = new Set(previewPlates.map((plate) => plate.id));
  const candidates = input.proposal_layers.filter((candidate) => {
    if (plateIds.has(candidate.id)) return false;
    if (!INCLUDED_PLATE_MARKERS.some((marker) => candidate.name.includes(marker))) return true;
    if (!platesByName.has(candidate.name)) {
      platesByName.set(candidate.name, { id: candidate.id, name: candidate.name });
    }
    return false;
  });
  return { candidates, plates: [...platesByName.values()] };
}

export function selectedStructureLayerIds(input: StructureInput, selectedIds: string[]): string[] {
  const selected = new Set(selectedIds);
  return structureInputLayers(input).candidates
    .filter((candidate) => selected.has(candidate.id))
    .slice(0, 16)
    .map((candidate) => candidate.id);
}

function uniqueProposalLayerByName(candidates: StructureLayer[], name: string) {
  const hits = candidates.filter((candidate) => candidate.name === name);
  return hits.length === 1 ? hits[0] : undefined;
}

function uniqueFactoryKnifeLayer(candidates: StructureLayer[]) {
  const knives = candidates.filter((candidate) => candidate.name === "刀版" || candidate.name === "刀线");
  if (knives.length !== 1) return undefined;
  return knives[0];
}

export function defaultStructureLayerIds(input: StructureInput): string[] {
  if (input.selected_ids.length) return selectedStructureLayerIds(input, input.selected_ids);
  if (input.source_scan) return [];
  const { candidates } = structureInputLayers(input);
  const cut = uniqueProposalLayerByName(candidates, "上刀线") || uniqueFactoryKnifeLayer(candidates);
  return cut ? [cut.id] : [];
}

export function shouldAutoSubmitStructureLayers(input: StructureInput): boolean {
  if (input.selected_ids.length || input.source_scan) return false;
  const { candidates } = structureInputLayers(input);
  return Boolean(uniqueProposalLayerByName(candidates, "上刀线"))
    || (candidates.length === 1 && Boolean(uniqueFactoryKnifeLayer(candidates)));
}

export function sameStructureLayerSelection(input: StructureInput, selectedIds: string[]): boolean {
  const normalized = selectedStructureLayerIds(input, selectedIds);
  return normalized.length === input.selected_ids.length
    && normalized.every((id, index) => id === input.selected_ids[index]);
}

const SOURCE_SCAN_REASONS = new Map([
  ["structure_semantics_missing", "未导出可用的刀线和折线。"],
  ["structure_box_net_missing", "识别到了刀线或折线，仍未组成完整花盒。"],
  ["structure_open_boundary", "未能形成闭合边界。"],
]);
const CHECK_SOURCE_ARTWORK = "请设计师核对 AI 原稿中的刀版、刀线和折线图层，整理后重新上传。";
export const REUPLOAD_STRUCTURE_SOURCE = "原稿已缺失或变化，请重新上传。";

export function structureIssueCopy(
  job: Pick<MockupJob, "structure_code" | "structure_message" | "structure_input">,
  view: { desk?: boolean } = {},
): string {
  const message = String(job.structure_message || "").trim();
  const desk = view.desk === true;
  const input = job.structure_input;
  const reason = job.structure_code && SOURCE_SCAN_REASONS.get(job.structure_code);
  if (desk && input?.source_scan === "unavailable") return REUPLOAD_STRUCTURE_SOURCE;
  if (desk && input?.source_scan === "available" && job.structure_code === "structure_limit_exceeded") {
    return "刀版候选超出结构上限。可以用这单的原稿重新识别。";
  }
  if (desk && input?.source_scan === "available" && reason) return `所选图层${reason}`;
  if (desk && input?.source_scan === "attempted" && reason) {
    const next = structureInputLayers(input).candidates.length
      ? "可勾选实际承载刀线、折线的图层，再重新识别结构。"
      : CHECK_SOURCE_ARTWORK;
    return `按原稿重新识别后，${reason}${next}`;
  }
  if (job.structure_code === "structure_semantics_missing") {
    if (!desk) return "未能从稿件识别出打样所需的刀线和折线。";
    if (!input || !structureInputLayers(input).candidates.length) {
      return `这次识别未能验证完整盒型。${CHECK_SOURCE_ARTWORK}`;
    }
    if (input.selected_ids.length) return "所选图层未导出可用的刀线和折线。";
    return "未能自动识别结构。请勾选「刀版」或「刀线」后重新识别。";
  }
  if (job.structure_code === "structure_face_mapping_incomplete") {
    return customerCopy(message) || "尚未识别到可选正面。请设计师补齐包装面的刀线和折线后重新上传。";
  }
  if (job.structure_code === "structure_flattened_artwork") {
    return "这份稿已合并成一层。请上传保留刀线的源稿。";
  }
  if (job.structure_code === "structure_category_unsupported") {
    return message || "当前不支持这类包装。内包和标贴不要送进 3D 打样；膜袋只有两块相近刀线才走袋片。";
  }
  if (job.structure_code === "structure_open_boundary") {
    return "刀线或折线存在断口，闭合后重新识别；系统不会自动补线。";
  }
  if (job.structure_code === "structure_multiple_components") {
    return desk
      ? "稿件里检测到多套可成盒结构，请选择需要打样的完整盒型；若列表中没有外盒，请只保留正确刀版后重新上传。"
      : "生成失败。稿件里有多套盒型，当前不能自动选。";
  }
  if (job.structure_code === "structure_units_ambiguous") {
    return "结构单位不明确，请确认使用 mm、pt 或 inch 后重新导出。";
  }
  if (job.structure_code === "structure_box_net_missing") {
    return desk
      ? "这组线组不成花盒。只留刀版或刀线再识别；系统不会按颜色或白色区域猜外盒。"
      : "生成失败。这组刀线不是一个完整花盒。";
  }
  if (job.structure_code === "structure_limit_exceeded" || job.structure_code === "structure_curve_complexity_exceeded") {
    return "结构线超过安全上限。请只保留这次刀线后重新上传。";
  }
  if (job.structure_code === "structure_confirmation_stale" || job.structure_code === "structure_source_mismatch") {
    return "结构候选已随源稿或识别版本更新，请刷新本单后重新选择。";
  }
  return customerCopy(message) || (desk ? "请确认包装结构后再生成。" : "这份稿现在无法生成。");
}

export function structureConfirmationErrorCopy(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return error instanceof Error ? error.message : "结构确认失败，请检查后重试";
  }
  if (error.code === "structure_confirmation_stale" || error.code === "structure_source_mismatch") {
    return "结构候选已更新，请刷新本单后重新选择正面。";
  }
  if (error.code === "structure_fold_graph_invalid") {
    return "这套盒型不能形成连续折叠关系，请整理真实刀线和折线后重新上传。";
  }
  if (error.code === "artwork_transform_invalid" || error.code === "structure_confirmation_invalid") {
    return "当前正面未通过成盒预检，请重新选择页面仍可用的正面。";
  }
  return error.message || "结构确认失败，请检查后重试";
}

export function selectedStructureAnchor(
  proposal: StructureNetProposal | undefined,
  frontFaceId: string,
  quarterTurns: 0 | 1 | 2 | 3,
): StructureAnchor | null {
  if (!proposal || !proposal.body_face_ids.includes(frontFaceId)) return null;
  const valid = validTurnsForFace(proposal, frontFaceId);
  if (!valid.includes(quarterTurns)) return null;
  return {
    proposal_id: proposal.id,
    front_face_id: frontFaceId,
    quarter_turns: quarterTurns,
  };
}

export function validTurnsForFace(
  proposal: StructureNetProposal | undefined,
  frontFaceId: string,
): Array<0 | 1 | 2 | 3> {
  if (!proposal || !proposal.body_face_ids.includes(frontFaceId)) return [];
  if (!proposal.valid_anchors) return [];
  return proposal.valid_anchors.find((item) => item.front_face_id === frontFaceId)?.quarter_turns || [];
}

export function preferredStructureTurn(
  proposal: StructureNetProposal | undefined,
  frontFaceId: string,
): 0 | 1 | 2 | 3 | null {
  const valid = validTurnsForFace(proposal, frontFaceId);
  if (!valid.length) return null;
  const preferred = proposal?.valid_anchors?.find(
    (item) => item.front_face_id === frontFaceId,
  )?.preferred_quarter_turns;
  return preferred !== undefined && valid.includes(preferred) ? preferred : null;
}

export function structureProposalHasRealPolygons(
  proposal: StructureNetProposal,
  faces: NonNullable<MockupJob["structure_preview"]>["faces"],
): boolean {
  const polygonFaceIds = new Set(
    faces
      .filter((face) => (
        Array.isArray(face.points_mm)
        && face.points_mm.length >= 3
        && face.points_mm.every((point) => point.every(Number.isFinite))
      ))
      .map((face) => face.id),
  );
  return proposal.face_ids.every((faceId) => polygonFaceIds.has(faceId));
}

export function structureViewBox(
  faces: NonNullable<MockupJob["structure_preview"]>["faces"],
): ArtworkViewBox {
  if (!faces.length) return [0, 0, 1, 1];
  const left = Math.min(...faces.map((face) => face.bounds_mm[0]));
  const top = Math.min(...faces.map((face) => face.bounds_mm[1]));
  const right = Math.max(...faces.map((face) => face.bounds_mm[2]));
  const bottom = Math.max(...faces.map((face) => face.bounds_mm[3]));
  return paddedArtworkBounds(left, top, right, bottom);
}

type ArtworkViewBox = [number, number, number, number];

function paddedArtworkBounds(left: number, top: number, right: number, bottom: number): ArtworkViewBox {
  const pad = Math.max(2, Math.max(right - left, bottom - top) * 0.04);
  return [left - pad, top - pad, Math.max(1, right - left + 2 * pad), Math.max(1, bottom - top + 2 * pad)];
}

export function structurePolygonPoints(
  face: Pick<NonNullable<MockupJob["structure_preview"]>["faces"][number], "id" | "points_mm">,
): string | null {
  if (!face.points_mm?.length) return null;
  return face.points_mm.map(([x, y]) => `${x},${y}`).join(" ");
}

type FrontFace = {
  id: string;
  outline: string | null;
  center: readonly [number, number];
  choice?: { label: string; actionLabel: string; confirmation: MockupStructureConfirmation | { white_preview: WhitePreviewRenderInput } | null };
};

export type FrontConfirmationMap = {
  faces: FrontFace[];
  viewBox: ArtworkViewBox;
};

function centeredFrontViewBox(facesBox: ArtworkViewBox, pageSize?: readonly [number, number]): ArtworkViewBox {
  if (!pageSize) return facesBox;
  const [left, top, width, height] = facesBox;
  const centerX = left + width / 2;
  const centerY = top + height / 2;
  // Keep the full artboard within the preview, including print marks outside the dieline.
  const halfWidth = Math.max(width / 2, centerX, pageSize[0] - centerX);
  const halfHeight = Math.max(height / 2, centerY, pageSize[1] - centerY);
  return [centerX - halfWidth, centerY - halfHeight, 2 * halfWidth, 2 * halfHeight];
}

export function cartonFrontMaps(
  preview: NonNullable<MockupJob["structure_preview"]>,
  proposals: StructureNetProposal[],
): FrontConfirmationMap[] {
  return proposals.map((proposal) => {
    const faces = preview.faces.filter((face) => proposal.face_ids.includes(face.id));
    return {
      viewBox: centeredFrontViewBox(structureViewBox(faces), preview.page_size_mm),
      faces: faces.map((face) => {
        const index = proposal.body_face_ids.indexOf(face.id);
        const label = `${String.fromCharCode(65 + index)} 面`;
        const turn = preferredStructureTurn(proposal, face.id);
        const anchor = turn === null ? null : selectedStructureAnchor(proposal, face.id, turn);
        return {
          id: face.id,
          outline: structurePolygonPoints(face),
          center: face.centroid_mm,
          choice: index < 0 ? undefined : {
            label,
            actionLabel: `选择 ${label}作为产品正面`,
            confirmation: anchor ? { anchor } : null,
          },
        };
      }),
    };
  });
}

export function flatPouchFrontMap(preview: NonNullable<MockupJob["flat_pouch_preview"]>): FrontConfirmationMap {
  const points = preview.faces.flatMap((face) => face.points_mm);
  const x = points.map(([x]) => x);
  const y = points.map(([, y]) => y);
  const viewBox = points.length
    ? centeredFrontViewBox(paddedArtworkBounds(Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)), preview.page_size_mm)
    : [0, 0, ...preview.page_size_mm] satisfies ArtworkViewBox;
  return {
    viewBox,
    faces: preview.faces.map((face, index) => {
      const label = `第 ${index + 1} 面`;
      const [sumX, sumY] = face.points_mm.reduce(([x, y], [pointX, pointY]) => [x + pointX, y + pointY], [0, 0]);
      return {
        id: face.id,
        outline: structurePolygonPoints(face),
        center: [sumX / face.points_mm.length, sumY / face.points_mm.length],
        choice: { label, actionLabel: `选择${label}作为正面`, confirmation: { flat_face: face.id } },
      };
    }),
  };
}


export function whitePreviewFrontMap(preview: WhitePreviewCandidate): FrontConfirmationMap {
  const top = { id: "top", points_mm: preview.top_points_mm };
  const visibleFaces = [...preview.faces, top];
  const points = visibleFaces.flatMap((face) => face.points_mm);
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const viewBox = centeredFrontViewBox(
    paddedArtworkBounds(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)),
    preview.page_size_mm,
  );
  return {
    viewBox,
    faces: visibleFaces.map((face, index) => {
      const label = `${String.fromCharCode(65 + index)} 面`;
      const [sumX, sumY] = face.points_mm.reduce(([x, y], [pointX, pointY]) => [x + pointX, y + pointY], [0, 0]);
      return {
        id: face.id,
        outline: structurePolygonPoints(face),
        center: [sumX / face.points_mm.length, sumY / face.points_mm.length],
        choice: face === top ? undefined : {
          label,
          actionLabel: `选择 ${label}作为产品正面`,
          confirmation: { white_preview: { kind: "render", candidate_id: preview.candidate_id, front_face_id: face.id } },
        },
      };
    }),
  };
}
