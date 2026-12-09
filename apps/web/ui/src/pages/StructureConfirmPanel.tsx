import { useEffect, useMemo, useState } from "react";
import { Alert, App, Button, Checkbox } from "antd";
import { api, type MockupJob } from "../api";
import { FrontConfirmPanel } from "./FrontConfirmPanel";
import { MockupArtworkViewport, type ArtworkFit, type ArtworkSize } from "./MockupArtworkViewport";
import {
  cartonFrontMaps,
  flatPouchFrontMap,
  preferredStructureTurn,
  sameStructureLayerSelection,
  selectedStructureLayerIds,
  defaultStructureLayerIds,
  shouldAutoSubmitStructureLayers,
  selectedStructureAnchor,
  structureConfirmationErrorCopy,
  structureInputLayers,
  structureIssueCopy,
  illustratorLayerPreviewD,
  structureProposalHasRealPolygons,
  validTurnsForFace,
} from "./mockupStructure";

const STRUCTURE_INPUT_GUIDE_KEY = "beian:structure-input-guide:v1";
const STRUCTURE_PREVIEW_ZOOMS = [1, 1.5, 2, 3, 4, 6] as const;
const autoSubmittedStructureJobs = new Set<string>();

type Props = {
  job: MockupJob;
  canConfirmStructure: boolean;
  canAdmin?: boolean;
  onConfirmed: (job: MockupJob) => void;
};

export function StructureConfirmPanel({ job, canConfirmStructure, canAdmin = false, onConfirmed }: Props) {
  const { message } = App.useApp();
  const preview = job.structure_preview;
  const structureInput = job.structure_input;
  const faces = preview?.faces || [];
  const proposals = useMemo(
    () => (preview?.net_proposals || []).filter((item) => structureProposalHasRealPolygons(item, faces)),
    [faces, preview?.net_proposals],
  );
  const [selectedLayerIds, setSelectedLayerIds] = useState<string[]>(
    () => (structureInput ? defaultStructureLayerIds(structureInput) : []),
  );
  const [selectingLayers, setSelectingLayers] = useState(false);
  const [layerSelectionError, setLayerSelectionError] = useState<string | null>(null);
  const [hoveredLayerId, setHoveredLayerId] = useState("");
  const [focusedLayerId, setFocusedLayerId] = useState("");
  const [previewFit, setPreviewFit] = useState<ArtworkFit>("width");
  const [previewScale, setPreviewScale] = useState(1);
  const [rasterSize, setRasterSize] = useState<ArtworkSize>();
  const [showLayerGuide, setShowLayerGuide] = useState(false);
  const [autoSubmittingLayers, setAutoSubmittingLayers] = useState(false);
  const normalizedLayerIds = structureInput
    ? selectedStructureLayerIds(structureInput, selectedLayerIds)
    : [];
  const selectedLayerSet = new Set(normalizedLayerIds);
  const inputLayers = useMemo(() => structureInput && structureInputLayers(structureInput), [structureInput]);
  const candidateCount = inputLayers?.candidates.length || 0;
  const currentLayerIds = structureInput?.selected_ids || [];
  const sameLayerSelection = structureInput
    ? sameStructureLayerSelection(structureInput, selectedLayerIds)
    : false;
  const layerPreview = structureInput?.preview;
  const previewSize = layerPreview
    ? { width: layerPreview.page_size_points[0], height: layerPreview.page_size_points[1] }
    : rasterSize;
  const activePreviewLayer = hoveredLayerId || focusedLayerId;
  const layerPreviewPaths = useMemo(
    () => new Map(
      (layerPreview?.layers || []).map((layer) => [layer.candidate_id, illustratorLayerPreviewD(layer.paths)]),
    ),
    [layerPreview],
  );
  const previewTruncatedIds = useMemo(
    () => new Set((layerPreview?.layers || []).filter((layer) => layer.truncated).map((layer) => layer.candidate_id)),
    [layerPreview],
  );

  useEffect(() => {
    if (!canConfirmStructure || currentLayerIds.length || !candidateCount) return;
    try {
      setShowLayerGuide(window.localStorage.getItem(STRUCTURE_INPUT_GUIDE_KEY) !== "done");
    } catch {
      setShowLayerGuide(true);
    }
  }, [canConfirmStructure, currentLayerIds.length, job.id, candidateCount]);

  function dismissLayerGuide() {
    setShowLayerGuide(false);
    try {
      window.localStorage.setItem(STRUCTURE_INPUT_GUIDE_KEY, "done");
    } catch {
      // The guide remains safely dismissible when storage is unavailable.
    }
  }

  function changePreviewScale(direction: -1 | 1) {
    const currentIndex = STRUCTURE_PREVIEW_ZOOMS.findIndex((scale) => scale === previewScale);
    const nextIndex = Math.min(
      STRUCTURE_PREVIEW_ZOOMS.length - 1,
      Math.max(0, (currentIndex < 0 ? 0 : currentIndex) + direction),
    );
    setPreviewScale(STRUCTURE_PREVIEW_ZOOMS[nextIndex]);
  }

  function fitPreview(fit: ArtworkFit) {
    setPreviewFit(fit);
    setPreviewScale(1);
  }

  function toggleLayer(candidateId: string, checked: boolean) {
    setLayerSelectionError(null);
    if (checked && !selectedLayerSet.has(candidateId) && normalizedLayerIds.length >= 16) {
      setLayerSelectionError("一次最多选择 16 个结构图层。");
      return;
    }
    if (checked) dismissLayerGuide();
    setSelectedLayerIds((current) => {
      if (!checked) return current.filter((id) => id !== candidateId);
      if (current.includes(candidateId)) return current;
      return [...current, candidateId];
    });
  }

  async function submitLayers() {
    if (!canConfirmStructure || selectingLayers || !normalizedLayerIds.length || sameLayerSelection) return;
    setSelectingLayers(true);
    setLayerSelectionError(null);
    try {
      const next = await api.selectMockupStructureInput(job.id, normalizedLayerIds);
      onConfirmed(next);
      message.success("已提交结构层，正在重新识别结构。");
    } catch (error) {
      setLayerSelectionError(error instanceof Error ? error.message : "结构层选择失败，请刷新后重试");
    } finally {
      setSelectingLayers(false);
    }
  }

  const layerPickerOpen = Boolean(
    canAdmin
    && !job.flat_pouch_faces
    && job.structure_status === "review_required"
    && (candidateCount || inputLayers?.plates.length)
    && !proposals.length,
  );
  const hadSelection = currentLayerIds.length > 0;
  const autoSubmitLayers = Boolean(
    layerPickerOpen
    && structureInput
    && shouldAutoSubmitStructureLayers(structureInput)
    && canConfirmStructure
    && !hadSelection
    && !layerSelectionError,
  );
  const autoSubmitPending = autoSubmitLayers && !autoSubmittedStructureJobs.has(job.id);

  useEffect(() => {
    if (!autoSubmitPending || selectingLayers || !normalizedLayerIds.length || sameLayerSelection) return;
    if (autoSubmittedStructureJobs.has(job.id)) return;
    autoSubmittedStructureJobs.add(job.id);
    setAutoSubmittingLayers(true);
    void submitLayers().finally(() => setAutoSubmittingLayers(false));
  }, [autoSubmitPending, job.id, normalizedLayerIds.length, sameLayerSelection, selectingLayers]);

  const issue = structureIssueCopy(job, { desk: canAdmin });
  const pouchOutlineUnverified = job.structure_code === "structure_flat_pouch_outline_unverified";
  if (job.flat_pouch_faces === 2 && job.status === "review_required") {
    const flatPreview = job.flat_pouch_preview;
    return flatPreview ? (
      <FrontConfirmPanel
        job={job}
        kind="flat-pouch"
        maps={[flatPouchFrontMap(flatPreview)]}
        artwork={flatPreview}
        canConfirm={canConfirmStructure}
        onConfirmed={onConfirmed}
      />
    ) : (
      <Alert type="warning" showIcon title="原稿预览暂不可用" description="请重新打开此单查看片装展开图。" />
    );
  }
  if (layerPickerOpen && structureInput && inputLayers) {
    if (autoSubmitPending || autoSubmittingLayers) {
      return (
        <div className="structure-confirm">
          <Alert
            type="info"
            showIcon
            title="正在识别结构"
            description="正在用默认刀线图层识别这份稿件。"
          />
        </div>
      );
    }
    let layerDescription = "勾选实际承载刀线、折线的图层，再重新识别结构。";
    if (!candidateCount) layerDescription = "请检查源稿中的刀版或刀线，再重新上传。";
    else if (pouchOutlineUnverified) layerDescription = issue;
    else if (hadSelection) layerDescription = `${issue} 可以只留刀版再识别；系统仍会检查连续盒身和上下封口。`;
    return (
      <div className="structure-confirm structure-input-confirm">
        <Alert
          type={hadSelection || !candidateCount || pouchOutlineUnverified ? "warning" : "info"}
          showIcon
          title={!candidateCount ? "这份稿没有可选的结构层" : hadSelection ? "这组线无法出图" : "请选择刀版或刀线所在图层"}
          description={layerDescription}
        />
        <div className="structure-confirm-layout structure-input-layout">
          <div className="structure-map-shell structure-input-preview">
            <div className="structure-input-preview-toolbar" aria-label="结构图层预览缩放">
              <span>高清分层预览</span>
              <Button
                aria-label="缩小结构预览"
                disabled={!structureInput.image_url || previewScale === STRUCTURE_PREVIEW_ZOOMS[0]}
                onClick={() => changePreviewScale(-1)}
                size="small"
              >
                −
              </Button>
              <span className="structure-input-preview-scale" role="status">{Math.round(previewScale * 100)}%</span>
              <Button
                aria-label="放大结构预览"
                disabled={!structureInput.image_url || previewScale === STRUCTURE_PREVIEW_ZOOMS[STRUCTURE_PREVIEW_ZOOMS.length - 1]}
                onClick={() => changePreviewScale(1)}
                size="small"
              >
                +
              </Button>
              <Button
                aria-label="适应结构预览"
                aria-pressed={previewFit === "whole" && previewScale === 1}
                disabled={!structureInput.image_url}
                onClick={() => fitPreview("whole")}
                size="small"
              >
                整图
              </Button>
              <Button
                aria-pressed={previewFit === "width" && previewScale === 1}
                disabled={!structureInput.image_url}
                onClick={() => fitPreview("width")}
                size="small"
              >
                适合宽度
              </Button>
            </div>
            <MockupArtworkViewport
              className="structure-input-preview-viewport"
              fit={previewFit}
              label="查看结构图层预览"
              scale={previewScale}
              sourceSize={structureInput.image_url ? previewSize : undefined}
            >
              {structureInput.image_url && layerPreview ? (
                <svg
                  aria-label="当前稿件与所选图层"
                  className="structure-input-layer-map"
                  preserveAspectRatio="xMidYMid meet"
                  role="img"
                  viewBox={`0 0 ${layerPreview.page_size_points[0]} ${layerPreview.page_size_points[1]}`}
                >
                  <image
                    height={layerPreview.page_size_points[1]}
                    href={structureInput.image_url}
                    preserveAspectRatio="none"
                    width={layerPreview.page_size_points[0]}
                    x="0"
                    y="0"
                  />
                  {layerPreview.layers.map((layer) => {
                    const selected = selectedLayerSet.has(layer.candidate_id);
                    const hovered = activePreviewLayer === layer.candidate_id;
                    const path = layerPreviewPaths.get(layer.candidate_id);
                    if ((!selected && !hovered) || !path) return null;
                    return (
                      <g
                        className={selected ? "is-selected" : "is-hovered"}
                        data-candidate-id={layer.candidate_id}
                        key={layer.candidate_id}
                      >
                        <path className="structure-input-layer-halo" d={path} />
                        <path className="structure-input-layer-stroke" d={path} />
                      </g>
                    );
                  })}
                </svg>
              ) : structureInput.image_url ? (
                <img
                  alt="当前稿件预览"
                  draggable={false}
                  onLoad={(event) => setRasterSize({
                    width: event.currentTarget.naturalWidth,
                    height: event.currentTarget.naturalHeight,
                  })}
                  src={structureInput.image_url}
                />
              ) : (
                <div className="structure-input-preview-empty">原稿预览暂不可用，请按图层查看。</div>
              )}
            </MockupArtworkViewport>
            <div className="structure-map-caption">
              <p>
                {layerPreview
                  ? "移到或勾选右侧图层，左侧会高亮真实路径。紫色只表示当前选择；系统不会按颜色、白色区域或图层名称判断结构。"
                  : "这份稿没有分层路径快照。重新识别后才能在勾选时高亮真实刀线；系统不会伪造路径。"}
              </p>
            </div>
          </div>

          <div className="structure-guide-card">
            <div className="structure-guide">
              {showLayerGuide ? (
                <div
                  aria-label="三步完成结构确认"
                  aria-modal="false"
                  className="structure-input-coachmark"
                  role="dialog"
                >
                  <strong>三步完成结构确认</strong>
                  <span>勾选刀线、折线所在图层，核对高亮路径，再重新识别结构。</span>
                  <Button onClick={dismissLayerGuide} size="small" type="primary">开始选择</Button>
                </div>
              ) : null}
              {candidateCount ? (
                <div className="structure-layer-list" role="group" aria-label="选择结构图层">
                  <strong>结构图层</strong>
                  {inputLayers.candidates.map((candidate) => (
                    <Checkbox
                      checked={selectedLayerSet.has(candidate.id)}
                      className="structure-layer-option"
                      disabled={!canConfirmStructure || selectingLayers}
                      key={candidate.id}
                      onBlur={() => setFocusedLayerId("")}
                      onFocus={() => setFocusedLayerId(candidate.id)}
                      onChange={(event) => toggleLayer(candidate.id, event.target.checked)}
                      onMouseEnter={() => setHoveredLayerId(candidate.id)}
                      onMouseLeave={() => setHoveredLayerId("")}
                    >
                      <strong>{candidate.name}</strong>
                      <small>
                        {candidate.stroke_only_path_count} 条纯描边路径
                        {layerPreviewPaths.get(candidate.id)
                          ? previewTruncatedIds.has(candidate.id) ? " · 预览已安全截取" : " · 可在左侧高亮"
                          : " · 本次无分层预览"}
                      </small>
                    </Checkbox>
                  ))}
                </div>
              ) : null}
              {inputLayers.plates.length ? (
                <div className="structure-preview-plates" role="group" aria-label="工艺与印刷板">
                  <strong>印刷和工艺板</strong>
                  <span>默认包含。有分层预览的版层可移入或聚焦查看。</span>
                  {inputLayers.plates.map((plate) => structureInput.image_url && layerPreviewPaths.get(plate.id) ? (
                    <button
                      className="structure-preview-plate"
                      data-candidate-id={plate.id}
                      key={plate.id}
                      onBlur={() => setFocusedLayerId("")}
                      onClick={(event) => event.currentTarget.focus()}
                      onFocus={() => setFocusedLayerId(plate.id)}
                      onMouseEnter={() => setHoveredLayerId(plate.id)}
                      onMouseLeave={() => setHoveredLayerId("")}
                      type="button"
                    >
                      {plate.name}
                    </button>
                  ) : <div className="structure-preview-plate" key={plate.id}>{plate.name}</div>)}
                </div>
              ) : null}
              {structureInput.truncated ? (
                <p className="structure-input-truncated">
                  图层较多，列表未显示全部。请整理图层后重新上传。
                </p>
              ) : null}
            </div>
            <div className="structure-confirm-actions">
              {layerSelectionError ? (
                <Alert
                  className="structure-confirm-error"
                  type="error"
                  showIcon
                  title={layerSelectionError}
                />
              ) : (
                <span>
                  {canConfirmStructure
                    ? sameLayerSelection && currentLayerIds.length
                      ? "请增删至少一个图层后再试。"
                      : normalizedLayerIds.length
                        ? `已选 ${normalizedLayerIds.length} 个图层，可以重新识别。`
                        : "请至少选择一个真实结构图层。"
                    : "当前账号不能选择结构图层。"}
                </span>
              )}
              <Button
                type="primary"
                disabled={
                  !canConfirmStructure
                  || !normalizedLayerIds.length
                  || sameLayerSelection
                  || selectingLayers
                }
                loading={selectingLayers}
                onClick={() => void submitLayers()}
              >
                重新识别结构
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (job.structure_status === "unsupported" || !faces.length) {
    return (
      <div className="structure-confirm">
        <Alert
          type={job.structure_status === "unsupported" ? "error" : "warning"}
          showIcon
          title={job.structure_status === "unsupported" ? "这类结构暂不支持" : "请先处理结构"}
          description={issue}
        />
      </div>
    );
  }

  const [map, ...otherMaps] = preview ? cartonFrontMaps(preview, proposals) : [];
  if (!preview || !map) {
    return (
      <div className="structure-confirm">
        <Alert
          type="warning"
          showIcon
          title={canAdmin ? "需要重新识别结构" : "生成失败"}
          description={canAdmin
            ? "线稿还不能形成完整六面。请补齐刀线后重新上传。"
            : issue}
        />
      </div>
    );
  }

  return (
    <FrontConfirmPanel
      job={job}
      kind="carton"
      maps={[map, ...otherMaps]}
      artwork={preview}
      canConfirm={canConfirmStructure}
      onConfirmed={onConfirmed}
    />
  );
}

export function AdminRotateFront({
  job,
  onConfirmed,
}: {
  job: MockupJob;
  onConfirmed: (job: MockupJob) => void;
}) {
  const { message } = App.useApp();
  const preview = job.structure_preview;
  const faces = preview?.faces || [];
  const proposals = (preview?.net_proposals || []).filter((item) => structureProposalHasRealPolygons(item, faces));
  const proposal = proposals[0];
  const [frontFaceId, setFrontFaceId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const preferredTurn = preferredStructureTurn(proposal, frontFaceId);
  const anchor = preferredTurn === null
    ? null
    : selectedStructureAnchor(proposal, frontFaceId, preferredTurn);
  if (!proposal || proposals.length !== 1) return null;
  return (
    <div className="structure-confirm" style={{ marginTop: 16 }}>
      <Alert
        type="info"
        showIcon
        title="换正面"
        description="点印有品名的那一面，重新生成立体图。"
      />
      <div className="structure-front-choices" aria-label="更换产品正面">
        <div>
          {proposal.body_face_ids.map((faceId, index) => (
            <Button
              key={faceId}
              type={faceId === frontFaceId ? "primary" : "default"}
              disabled={!validTurnsForFace(proposal, faceId).length || submitting}
              onClick={() => setFrontFaceId(faceId)}
            >
              {String.fromCharCode(65 + index)} 面
            </Button>
          ))}
        </div>
      </div>
      <Button
        type="primary"
        disabled={!anchor || submitting}
        loading={submitting}
        onClick={() => {
          if (!anchor) return;
          setSubmitting(true);
          void api.confirmMockupStructure(job.id, { anchor }).then((next) => {
            onConfirmed(next);
            message.success("已更换正面，开始重新出图。");
          }).catch((error) => {
            message.error(structureConfirmationErrorCopy(error));
          }).finally(() => setSubmitting(false));
        }}
      >
        换正面重出
      </Button>
    </div>
  );
}
