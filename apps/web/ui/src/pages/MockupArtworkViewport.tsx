import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type ArtworkFit = "whole" | "width";
export type ArtworkSize = { width: number; height: number };
type ViewportPoint = { x: number; y: number };

type Props = {
  label: string;
  sourceSize?: ArtworkSize;
  fit: ArtworkFit;
  scale: number;
  className?: string;
  children: ReactNode;
  "aria-busy"?: boolean;
};

export function MockupArtworkViewport({ label, sourceSize, fit, scale, className, children, "aria-busy": busy }: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const center = useRef<ViewportPoint | null>(null);
  const [viewport, setViewport] = useState<ArtworkSize>({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const frame = viewportRef.current;
    if (!frame) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = frame;
      setViewport((current) => current.width === width && current.height === height ? current : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  let width = 0;
  let height = 0;
  if (sourceSize && sourceSize.width > 0 && sourceSize.height > 0) {
    const widthFit = viewport.width / sourceSize.width;
    const base = fit === "width" ? widthFit : Math.min(widthFit, viewport.height / sourceSize.height);
    width = sourceSize.width * base * scale;
    height = sourceSize.height * base * scale;
  }

  useLayoutEffect(() => {
    const frame = viewportRef.current;
    const surface = surfaceRef.current;
    if (!frame || !surface || !width || !height) return;
    if (center.current) {
      frame.scrollLeft = center.current.x * surface.offsetWidth - frame.clientWidth / 2;
      frame.scrollTop = center.current.y * surface.offsetHeight - frame.clientHeight / 2;
    }
    center.current = viewportCenter(frame, surface);
  }, [width, height]);

  return (
    <div
      aria-busy={busy}
      aria-label={label}
      className={className ? `mockup-artwork-viewport ${className}` : "mockup-artwork-viewport"}
      onScroll={(event) => {
        const frame = event.currentTarget;
        const surface = surfaceRef.current;
        if (!surface) return;
        center.current = viewportCenter(frame, surface);
      }}
      ref={viewportRef}
      role="region"
      tabIndex={0}
    >
      <div className="mockup-artwork-surface" ref={surfaceRef} style={{ width, height }}>
        <div className="mockup-artwork-stage" style={sourceSize ? { width, height } : undefined}>
          {children}
        </div>
      </div>
    </div>
  );
}

function viewportCenter(frame: HTMLDivElement, surface: HTMLDivElement): ViewportPoint {
  return {
    x: (frame.scrollLeft + frame.clientWidth / 2) / Math.max(1, surface.offsetWidth),
    y: (frame.scrollTop + frame.clientHeight / 2) / Math.max(1, surface.offsetHeight),
  };
}
