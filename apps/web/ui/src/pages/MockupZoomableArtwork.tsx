import { useId, useState, type ReactNode } from "react";
import { Button } from "antd";
import { TransformComponent, TransformWrapper, type ReactZoomPanPinchContentRef, type ReactZoomPanPinchProps } from "react-zoom-pan-pinch";
import type { ArtworkFit, ArtworkSize } from "./MockupArtworkViewport";
import { ZOOM_MAX } from "./canvasZoom";

const MIN_ZOOM = 0.5;
const FIT_PERCENTAGE = 100;
const BUTTON_ZOOM_STEP = 0.22;
const WHEEL_ZOOM_STEP = 0.0025;

export function MockupZoomableArtwork({ sourceSize, label, children }: {
  sourceSize?: ArtworkSize;
  label: string;
  children: ReactNode;
}) {
  const [fit, setFit] = useState<ArtworkFit>("whole");
  const [percentage, setPercentage] = useState(FIT_PERCENTAGE);
  const gesturesId = useId();
  const aspectRatio = sourceSize && sourceSize.width > 0 && sourceSize.height > 0
    ? sourceSize.width / sourceSize.height
    : 0;
  const canZoom = aspectRatio > 0;
  const width = canZoom && fit === "whole" ? `min(100cqw, ${aspectRatio * 100}cqh)` : "100cqw";
  const widthFittedHeight = canZoom ? `${100 / aspectRatio}cqw` : "100cqh";
  const height = fit === "whole" ? `min(${widthFittedHeight}, 100cqh)` : widthFittedHeight;
  const updatePercentage: NonNullable<ReactZoomPanPinchProps["onTransform"]> = (_, { scale }) => {
    setPercentage(Math.round(scale * 100));
  };

  return (
    <TransformWrapper key={fit} disabled={!canZoom} minScale={MIN_ZOOM} maxScale={ZOOM_MAX}
      initialPositionX="center" initialPositionY={fit === "whole" ? "center" : "top"}
      centerZoomedOut disablePadding doubleClick={{ disabled: true }} keyboard={{ disabled: false }} wheel={{ step: WHEEL_ZOOM_STEP }}
      panning={{ allowMiddleClickPan: false, allowRightClickPan: false }} onTransform={updatePercentage}>
      {({ zoomIn, zoomOut, resetTransform }: ReactZoomPanPinchContentRef) => {
        function chooseFit(next: ArtworkFit) {
          if (fit === next) {
            void resetTransform(0);
          } else {
            setPercentage(FIT_PERCENTAGE);
            setFit(next);
          }
        }

        return (
          <>
            <div className="mockup-zoom-toolbar" role="group" aria-label="展开图缩放">
              <Button aria-label="缩小展开图" disabled={!canZoom || percentage <= MIN_ZOOM * 100}
                onClick={() => void zoomOut(BUTTON_ZOOM_STEP, 0)}>−</Button>
              <span className="mockup-zoom-scale" role="status">{percentage}%</span>
              <Button aria-label="放大展开图" disabled={!canZoom || percentage >= ZOOM_MAX * 100}
                onClick={() => void zoomIn(BUTTON_ZOOM_STEP, 0)}>+</Button>
              <Button disabled={!canZoom} aria-pressed={fit === "whole" && percentage === FIT_PERCENTAGE}
                onClick={() => chooseFit("whole")}>整图</Button>
              <Button disabled={!canZoom} aria-pressed={fit === "width" && percentage === FIT_PERCENTAGE}
                onClick={() => chooseFit("width")}>适宽</Button>
              {canZoom ? <span id={gesturesId}>滚轮缩放，拖动查看</span> : null}
            </div>
            <div className="mockup-zoom-viewport">
              <TransformComponent wrapperClass={canZoom ? "mockup-zoom-transform is-interactive" : "mockup-zoom-transform"}
                contentClass="mockup-zoom-artwork"
                wrapperStyle={{ width: "100%", height: "100%" }} contentStyle={{ width, height }}
                wrapperProps={{ role: "region", "aria-label": label, "aria-describedby": canZoom ? gesturesId : undefined }}>
                {children}
              </TransformComponent>
            </div>
          </>
        );
      }}
    </TransformWrapper>
  );
}
