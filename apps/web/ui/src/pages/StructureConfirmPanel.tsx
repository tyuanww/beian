import { useEffect, useMemo, useState } from "react";
import { Alert, App, Button, Checkbox } from "antd";
import { api, ApiError, type MockupJob } from "../api";
import { FrontConfirmPanel } from "./FrontConfirmPanel";
import type { ArtworkSize } from "./MockupArtworkViewport";
import { MockupZoomableArtwork } from "./MockupZoomableArtwork";
import {
  cartonFrontMaps,
  flatPouchFrontMap,
  preferredStructureTurn,
  REUPLOAD_STRUCTURE_SOURCE,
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
const autoSubmittedStructureJobs = new Set<string>();
const STRUCTURE_INPUT_LABELS = {
  source: "按原稿重新识别",
  "retry-layers": "按当前图层重新识别",
  layers: "重新识别结构",
};

type StructureInputMode = keyof typeof STRUCTURE_INPUT_LABELS;
type StructureInputSubmission =
  | { action: "automatic"; mode: "layers" }
  | { action: "primary"; mode: StructureInputMode }
  | { action: "secondary"; mode: "retry-layers" };
type LayerSelectionError =
  | { attempt: string | null; kind: "error"; message: string }
  | { attempt: string | null; kind: "source-unavailable" };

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
  const initialLayerIds = useMemo(
    () => structureInput ? defaultStructureLayerIds(structureInput) : [],
    [structureInput],
  );
  const attempt = job.job_started_at ?? null;
  const [layerEdits, setLayerEdits] = useState<{ attempt: string | null; ids: string[] } | null>(null);
  const [submission, setSubmission] = useState<StructureInputSubmission | null>(null);
  const [selectionError, setSelectionError] = useState<LayerSelectionError | null>(null);
  const layerSelectionError = selectionError?.attempt === attempt ? selectionError : null;
  const [hoveredLayerId, setHoveredLayerId] = useState("");
  const [focusedLayerId, setFocusedLayerId] = useState("");
  const [rasterSize, setRasterSize] = useState<ArtworkSize>();
  const [showLayerGuide, setShowLayerGuide] = useState(false);
  const selectedLayerIds = layerEdits?.attempt === attempt ? layerEdits.ids : initialLayerIds;
  const normalizedLayerIds = structureInput
    ? selectedStructureLayerIds(structureInput, selectedLayerIds)
    : [];
  const selectedLayerSet = new Set(normalizedLayerIds);
  const inputLayers = useMemo(() => structureInput && structureInputLayers(structureInput), [structureInput]);
  const candidateCount = inputLayers?.candidates.length || 0;
  const hadSelection = Boolean(structureInput?.selected_ids.length);
  const sourceScan = structureInput?.source_scan;
  const sourceUnavailable = sourceScan === "unavailable" || layerSelectionError?.kind === "source-unavailable";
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
    if (!canConfirmStructure || hadSelection || sourceScan || !candidateCount) return;
    try {
      setShowLayerGuide(window.localStorage.getItem(STRUCTURE_INPUT_GUIDE_KEY) !== "done");
    } catch {
      setShowLayerGuide(true);
    }
  }, [canConfirmStructure, hadSelection, sourceScan, job.id, candidateCount]);

  function dismissLayerGuide() {
    setShowLayerGuide(false);
    try {
      window.localStorage.setItem(STRUCTURE_INPUT_GUIDE_KEY, "done");
    } catch {
      // The guide remains safely dismissible when storage is unavailable.
    }
  }

  function toggleLayer(candidateId: string, checked: boolean) {
    if (checked && !selectedLayerSet.has(candidateId) && normalizedLayerIds.length >= 16) {
      setSelectionError({ attempt, kind: "error", message: "一次最多选择 16 个结构图层。" });
      return;
    }
    setSelectionError(null);
    if (checked) dismissLayerGuide();
    const ids = checked ? [...selectedLayerSet, candidateId] : normalizedLayerIds.filter((id) => id !== candidateId);
    setLayerEdits({ attempt, ids });
  }

  const layerPickerOpen = Boolean(
    canAdmin
    && !job.flat_pouch_faces
    && (job.structure_status === "review_required" || (job.structure_status === "unsupported" && sourceScan))
    && (candidateCount || inputLayers?.plates.length || sourceScan)
    && !proposals.length,
  );
  const canRescanSource = layerPickerOpen
    && canConfirmStructure
    && !sourceUnavailable
    && sourceScan === "available";
  const retrySource = canRescanSource
    && (!normalizedLayerIds.length || (
      normalizedLayerIds.length === initialLayerIds.length
      && normalizedLayerIds.every((id, index) => id === initialLayerIds[index])
    ));
  let submitMode: StructureInputMode = "layers";
  if (retrySource) submitMode = "source";
  else if (sameLayerSelection && normalizedLayerIds.length) submitMode = "retry-layers";
  const canEditInput = layerPickerOpen && canConfirmStructure && !sourceUnavailable && !submission;
  const canSubmitInput = canEditInput
    && (retrySource || normalizedLayerIds.length > 0);

  async function submitStructureInput(input: StructureInputSubmission) {
    if (!canSubmitInput) return;

    const fromSource = input.mode === "source";
    setSubmission(input);
    setSelectionError(null);
    try {
      const next = await api.submitMockupStructureInput(job.id, fromSource
        ? { mode: "source", retry_started_at: attempt }
        : { candidate_ids: normalizedLayerIds, retry_started_at: attempt });
      onConfirmed(next);
      message.success(fromSource ? "已提交原稿，正在重新识别结构。" : "已提交结构层，正在重新识别结构。");
    } catch (error) {
      const sourceRejected = error instanceof ApiError && error.code === "packaging_structure_source_unavailable";
      const stale = error instanceof ApiError && error.code === "packaging_structure_selection_stale";
      const uncertain = !(error instanceof ApiError) || error.brokenApi || error.status >= 500 || error.status === 408;
      let errorCopy = error instanceof Error ? error.message : "提交失败，请重新打开本单查看。";
      if (stale || sourceRejected || uncertain) {
        try {
          const next = await api.refreshMockup(job.id);
          onConfirmed(next);
          if (!next.structure_input || (next.job_started_at ?? null) !== attempt || next.structure_input.source_scan !== sourceScan) return;
          if (uncertain) errorCopy = "提交结果未确认，可以重新识别。";
        } catch {
          if (uncertain) errorCopy = "暂时无法确认提交结果，请重新打开本单查看。";
        }
      }
      setSelectionError(sourceRejected
        ? { attempt, kind: "source-unavailable" }
        : { attempt, kind: "error", message: errorCopy });
    } finally {
      setSubmission(null);
    }
  }

  const autoSubmitLayers = Boolean(
    layerPickerOpen
    && structureInput
    && shouldAutoSubmitStructureLayers(structureInput)
    && canConfirmStructure
    && !layerSelectionError,
  );
  const autoSubmitPending = autoSubmitLayers && !autoSubmittedStructureJobs.has(job.id);

  useEffect(() => {
    if (!autoSubmitPending || !canSubmitInput || submitMode !== "layers") return;
    if (autoSubmittedStructureJobs.has(job.id)) return;
    autoSubmittedStructureJobs.add(job.id);
    void submitStructureInput({ mode: "layers", action: "automatic" });
  }, [autoSubmitPending, canSubmitInput, job.id, submitMode]);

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
    if (autoSubmitPending || submission?.action === "automatic") {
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
    if (sourceUnavailable) layerDescription = REUPLOAD_STRUCTURE_SOURCE;
    else if (sourceScan || (!candidateCount && job.structure_code === "structure_semantics_missing")) layerDescription = issue;
    else if (!candidateCount) layerDescription = "请检查源稿中的刀版或刀线，再重新上传。";
    else if (pouchOutlineUnverified || hadSelection) layerDescription = issue;
    const layerIssue = hadSelection || sourceScan || sourceUnavailable || pouchOutlineUnverified || !candidateCount;
    let layerTitle = "请选择刀版或刀线所在图层";
    if (sourceUnavailable) layerTitle = "原稿不可用";
    else if (sourceScan === "attempted") layerTitle = "原稿结构仍未通过验证";
    else if (sourceScan === "available" && job.structure_code === "structure_limit_exceeded") layerTitle = "刀版候选超限";
    else if (!candidateCount) layerTitle = "这份稿没有可选的结构层";
    else if (hadSelection) layerTitle = "这组线无法出图";

    let primaryMode = submitMode;
    if (!sourceUnavailable && submission?.action === "primary") primaryMode = submission.mode;
    else if (!sourceUnavailable && submission?.action === "secondary") primaryMode = "source";
    const submitLabel = STRUCTURE_INPUT_LABELS[primaryMode];
    const showLayerRetry = (!sourceUnavailable && submission?.action === "secondary")
      || (retrySource && sameLayerSelection && normalizedLayerIds.length > 0);
    let actionHint = "请至少选择一个真实结构图层。";
    if (sourceUnavailable) actionHint = "";
    else if (!canConfirmStructure) actionHint = "当前账号不能选择结构图层。";
    else if (submission?.mode === "source") actionHint = "正在扫描本单保存的原稿。";
    else if (submission) actionHint = "正在用所选图层重新识别结构。";
    else if (retrySource) actionHint = "将扫描本单保存的原稿。";
    else if (normalizedLayerIds.length) actionHint = `已选 ${normalizedLayerIds.length} 个图层，可以重新识别。`;
    const layerActions = (
      <div className="structure-confirm-actions">
        {layerSelectionError?.kind === "error" && !sourceUnavailable ? (
          <Alert
            className="structure-confirm-error"
            type="error"
            showIcon
            title={layerSelectionError.message}
          />
        ) : (
          <span role="status">{actionHint}</span>
        )}
        {showLayerRetry ? (
          <Button
            type="link"
            disabled={!canSubmitInput}
            loading={submission?.action === "secondary"}
            onClick={() => void submitStructureInput({ mode: "retry-layers", action: "secondary" })}
          >
            {STRUCTURE_INPUT_LABELS["retry-layers"]}
          </Button>
        ) : null}
        <Button
          aria-label={submitLabel}
          type="primary"
          disabled={!canSubmitInput}
          loading={submission?.action === "primary"}
          onClick={() => void submitStructureInput({ mode: submitMode, action: "primary" })}
        >
          {submitLabel}
        </Button>
      </div>
    );
    const layerAlert = (
      <Alert
        type={layerIssue ? "warning" : "info"}
        showIcon
        title={layerTitle}
        description={layerDescription}
      />
    );
    if (!candidateCount && !inputLayers.plates.length) {
      return (
        <div className="structure-confirm structure-input-confirm">
          {layerAlert}
          {!sourceUnavailable && (retrySource || submission || layerSelectionError) ? layerActions : null}
        </div>
      );
    }
    return (
      <div className="structure-confirm structure-input-confirm">
        {layerAlert}
        <div className="structure-confirm-layout structure-input-layout">
          <div className="structure-map-shell structure-input-preview">
            <MockupZoomableArtwork
              label="查看结构图层预览"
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
            </MockupZoomableArtwork>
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
              {showLayerGuide && !sourceScan && !sourceUnavailable ? (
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
                      disabled={!canEditInput}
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
                  图层较多，列表未显示全部。{canRescanSource ? "" : "请整理图层后重新上传。"}
                </p>
              ) : null}
            </div>
            {layerActions}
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
          description={canAdmin && job.structure_code !== "structure_face_mapping_incomplete"
            ? "线稿还不能形成完整六面。请补齐刀线后重新上传。"
            : issue}
        />
      </div>
    );
  }

  if (job.display_status === "mockup_failed") {
    return <Alert type="warning" showIcon title="正面暂不可确认" description="请重新识别结构，或上传完整原稿后再打样。" />;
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
