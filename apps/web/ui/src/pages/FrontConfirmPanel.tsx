import { useMemo, useRef, useState } from "react";
import { Alert, App, Button, Checkbox } from "antd";
import { api, type MockupJob } from "../api";
import { InlineAlert } from "../chrome/InlineAlert";
import { MockupZoomableArtwork } from "./MockupZoomableArtwork";
import { illustratorLayerPreviewD, structureConfirmationErrorCopy, type FrontConfirmationMap } from "./mockupStructure";

type Layer = "knife" | "print" | "process";
type Artwork = { image_url?: string; page_size_mm?: [number, number] };

export function FrontConfirmPanel({ job, kind, maps, artwork, canConfirm, onConfirmed }: {
  job: MockupJob;
  kind: "carton" | "flat-pouch" | "white-preview";
  maps: readonly [FrontConfirmationMap, ...FrontConfirmationMap[]];
  artwork: Artwork;
  canConfirm: boolean;
  onConfirmed: (job: MockupJob) => void;
}) {
  const { message } = App.useApp();
  const [mapIndex, setMapIndex] = useState(0);
  const preview = job.white_preview;
  const previousFront = kind === "white-preview" && preview && "front_face_id" in preview ? preview.front_face_id : undefined;
  const [frontId, setFrontId] = useState(previousFront ?? "");
  const [hiddenLayers, setHiddenLayers] = useState<Layer[]>([]);
  const [loadedImage, setLoadedImage] = useState("");
  const [failedImage, setFailedImage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const submitLock = useRef(false);

  const flatPouch = kind === "flat-pouch";
  const whitePreview = kind === "white-preview";
  const map = maps[mapIndex] ?? maps[0];
  const { image_url: image, page_size_mm: pageSize } = artwork;
  const artworkReady = Boolean(image && pageSize && loadedImage === image);
  const artworkMissing = !image || !pageSize || failedImage === image;
  const canSelect = canConfirm && artworkReady && !submitting;
  const confirmation = map.faces.find((face) => face.id === frontId)?.choice?.confirmation;
  const hasKnife = map.faces.some((face) => face.outline);
  const layers = job.front_artwork_layers;
  const processPaths = useMemo(
    () => (layers?.process_plates ?? []).flatMap(({ name, paths }, index) => {
      const d = illustratorLayerPreviewD(paths);
      return d ? [{ name, d, index }] : [];
    }),
    [layers],
  );
  const processSize = layers?.page_size_points;
  const hasProcess = Boolean(pageSize && processSize?.every((dimension) => dimension > 0) && processPaths.length);
  const layerOptions: { value: Layer; label: string; disabled: boolean; title?: string }[] = [
    { value: "knife", label: "刀线", disabled: !hasKnife },
    { value: "print", label: "印刷", disabled: !artworkReady },
    { value: "process", label: "工艺", disabled: !hasProcess, title: hasProcess ? undefined : "本稿没有可预览的工艺路径" },
  ];
  const availableLayers = layerOptions.filter((option) => !option.disabled).map((option) => option.value);

  function selectFront(id: string) {
    setFrontId(id);
    setSubmitError(undefined);
  }

  async function submit() {
    if (!canSelect || !confirmation || submitLock.current) return;
    submitLock.current = true;
    setSubmitting(true);
    setSubmitError(undefined);
    try {
      const next = "white_preview" in confirmation
        ? await api.requestWhitePreview(job.id, confirmation.white_preview)
        : await api.confirmMockupStructure(job.id, confirmation);
      onConfirmed(next);
      if (!whitePreview) message.success(flatPouch ? "已确认正面。" : "已选择正面，开始生成立体图。");
    } catch (error) {
      setSubmitError(structureConfirmationErrorCopy(error));
    } finally {
      submitLock.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div className="structure-confirm structure-front-confirm">
      <InlineAlert role={canConfirm ? "note" : "alert"}>
        {canConfirm
          ? whitePreview ? "请选择印有品名的正面。白底图以已核对的上盖朝上。" : "请选择需要 3D 打印的正面图"
          : "当前账号不能选择正面。"}
      </InlineAlert>
      <div className="structure-confirm-layout">
        <div className="structure-map-shell structure-front-map-shell">
          <MockupZoomableArtwork label="查看包装展开图" sourceSize={{ width: map.viewBox[2], height: map.viewBox[3] }}>
            <svg className="structure-map" data-show-knife={!hiddenLayers.includes("knife")}
              viewBox={map.viewBox.join(" ")} role="group" aria-label={whitePreview ? "印刷原稿与白底图可见盒面" : "包装展开图"}>
              {image && pageSize ? (
                <image className="structure-map-artwork" data-visible={!hiddenLayers.includes("print")}
                  href={image} width={pageSize[0]} height={pageSize[1]} preserveAspectRatio="none"
                  onLoad={() => setLoadedImage(image)} onError={() => setFailedImage(image)} />
              ) : null}
              {hasProcess && !hiddenLayers.includes("process") && pageSize && processSize ? (
                <svg className="structure-map-process" aria-hidden="true" width={pageSize[0]} height={pageSize[1]}
                  viewBox={`0 0 ${processSize.join(" ")}`} preserveAspectRatio="none">
                  {processPaths.map(({ name, d, index }) => <path key={index} data-plate={name} d={d} />)}
                </svg>
              ) : null}
              {map.faces.map(({ id, outline, center, choice }) => {
                const selected = id === frontId;
                const interactive = Boolean(canSelect && choice?.confirmation && outline);
                const label = selected ? "正面" : choice?.label;
                return (
                  <g key={id} className={`${choice ? "is-body" : "is-cap"}${selected ? " is-selected" : ""}`}
                    role={interactive ? "button" : undefined} tabIndex={interactive ? 0 : undefined}
                    aria-label={interactive ? choice?.actionLabel : undefined} aria-pressed={interactive ? selected : undefined}
                    onClick={interactive ? () => selectFront(id) : undefined}
                    onKeyDown={interactive ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        selectFront(id);
                      }
                    } : undefined}>
                    {outline ? <polygon points={outline} /> : null}
                    {label ? <text x={center[0]} y={center[1]} dominantBaseline="central">{label}</text> : null}
                  </g>
                );
              })}
            </svg>
          </MockupZoomableArtwork>
          {artworkMissing || !artworkReady || maps.length > 1 ? (
            <div className="structure-map-caption">
              {artworkMissing ? <p role="status">原稿预览暂不可用，不能可靠判断正面。请重新打开此单。</p>
                : !artworkReady ? <p role="status">正在加载原稿预览…</p> : null}
              {maps.length > 1 ? (
                <div className="structure-proposal-nav" role="group" aria-label="切换展开图">
                  <Button disabled={mapIndex === 0 || submitting}
                    onClick={() => { setMapIndex(mapIndex - 1); selectFront(""); }}>上一张</Button>
                  <span>第 {mapIndex + 1} 张，共 {maps.length} 张</span>
                  <Button disabled={mapIndex === maps.length - 1 || submitting}
                    onClick={() => { setMapIndex(mapIndex + 1); selectFront(""); }}>下一张</Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="structure-guide-card">
          <div className="structure-guide structure-front-guide">
            <fieldset className="structure-front-layers">
              <legend>预览图层</legend>
              <Checkbox.Group<Layer> name="preview-layers" options={layerOptions}
                value={availableLayers.filter((layer) => !hiddenLayers.includes(layer))}
                onChange={(checked) => setHiddenLayers(availableLayers.filter((layer) => !checked.includes(layer)))} />
            </fieldset>
            <div className="structure-front-choices" role="group" aria-label="选择产品正面">
              <strong>产品正面</strong>
              <div>
                {map.faces.flatMap(({ id, choice }) => choice ? (
                  <Button key={id} aria-pressed={id === frontId} disabled={!canSelect || !choice.confirmation}
                    onClick={() => selectFront(id)}>{choice.label}</Button>
                ) : [])}
              </div>
            </div>
          </div>
          <div className="structure-confirm-actions">
            {submitError ? <Alert className="structure-confirm-error" type="error" showIcon title={submitError} />
              : canSelect ? <span role="status">{confirmation ? "已选正面" : "请选择产品正面"}</span> : null}
            <Button type="primary" disabled={!confirmation || !canSelect} loading={submitting} onClick={() => void submit()}>
              {flatPouch ? "确认正面" : whitePreview ? "生成白底正背图" : "生成立体图"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
