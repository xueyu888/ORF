import { clsx } from "clsx";
import { Monitor, Move, RotateCcw, Trash2 } from "lucide-react";
import { type CSSProperties, type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ShellBackdrop } from "../../appearance/material/ShellBackdrop";
import { sidebarLayoutLimits } from "../../../domain/settings/personalPreferences";
import { Button, IconButton } from "../../../components/ui";
import type { VisualSkinPreviewShape } from "../../../config/visualSkinSlots";
import {
  defaultVisualBackgroundCrop,
  visualBackgroundCropLimits,
  type VisualBackgroundCrop,
  type VisualBackgroundScene,
  type VisualMaterialPreferences,
} from "../../../domain/settings/visualBackgrounds";
import type { VisualBackgroundImage } from "../../../state/apiClient";
import { useShellMaterialEnvironment } from "../../appearance/material/ShellMaterialContext";
import { deriveWorkspaceContentOpacity } from "../../appearance/material/materialPolicy";
import { useAppearanceMode } from "../../appearance/appearanceMode";
import { resolveVisualBackgroundCropGeometry } from "../../appearance/background/visualBackgroundCropGeometry";
import { ensureVisualBackgroundDecoded } from "../../appearance/background/visualBackgroundImageRuntime";
import { useAdaptiveMaterial } from "../../appearance/material/useAdaptiveMaterial";
import { VisualMaterialLayer } from "../../appearance/material/VisualMaterialLayer";
import type { VisualSkinScope } from "../visualSkinWorkbenchModel";
import { clamp, SkinSlider } from "./visualSkinShared";

export function BackgroundUploadCropper({
  crop,
  image,
  materialPreferences,
  onCropChange,
  previewShape,
  scene,
}: {
  scene: VisualBackgroundScene;
  crop: VisualBackgroundCrop;
  image: VisualBackgroundImage | null;
  materialPreferences: VisualMaterialPreferences;
  onCropChange: (crop: VisualBackgroundCrop) => void;
  previewShape: VisualSkinPreviewShape;
}) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const { viewports, highContrast, unfocused, colors, mobileWeb } = useShellMaterialEnvironment();
  const shell = previewShape === "sidebar";
  const previewRole = previewShape === "topbar" ? "topbar" : "workspace";
  const internalScroll = scene === "page_feedback_background" || scene === "page_chat_background";
  const viewport = (() => {
    if (shell) return mobileWeb ? { width: 1360, height: 900 } : viewports.frame;
    if (previewShape === "login") return viewports.window;
    if (previewShape === "topbar") return mobileWeb ? viewports.topbar : { width: 390, height: 56 };
    // Document scrollbars disappear on internally scrolling target pages.
    const gutter = mobileWeb && internalScroll ? viewports.window.width - viewports.frame.width : 0;
    return { ...viewports.workspace, width: viewports.workspace.width + gutter };
  })();
  const frameRatio = viewport.width / Math.max(1, viewport.height);
  const surfaceSize = useElementSize(surfaceRef);
  const [displayedImage, setDisplayedImage] = useState<{
    height: number;
    url: string;
    width: number;
  } | null>(null);
  const lastDisplayedCropRef = useRef(crop);
  const previewFrameBox = visualSkinPreviewFrameBox(previewShape, frameRatio, surfaceSize);
  const appearance = useAppearanceMode();
  const previewMaterial = useAdaptiveMaterial({
    appearance,
    crop: displayedImage?.url === image?.url ? crop : lastDisplayedCropRef.current,
    highContrast,
    unfocused,
    imageUrl: shell ? null : displayedImage?.url ?? null,
    preferences: materialPreferences,
    role: previewRole,
    viewport,
  });

  useEffect(() => {
    if (!image?.url || typeof window === "undefined") {
      setDisplayedImage(null);
      return undefined;
    }
    if (displayedImage?.url === image.url) return undefined;

    let cancelled = false;
    void ensureVisualBackgroundDecoded(image.url).then((decodedImage) => {
      if (!cancelled && decodedImage.naturalWidth > 0 && decodedImage.naturalHeight > 0) {
        setDisplayedImage({
          height: decodedImage.naturalHeight,
          url: image.url,
          width: decodedImage.naturalWidth,
        });
      }
    }).catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [displayedImage?.url, image?.url]);

  const previewCrop = displayedImage?.url === image?.url ? crop : lastDisplayedCropRef.current;
  const previewMatchesSelection = Boolean(image && displayedImage?.url === image.url);

  useLayoutEffect(() => {
    if (previewMatchesSelection) lastDisplayedCropRef.current = crop;
  }, [crop, previewMatchesSelection]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!previewMatchesSelection) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const frame = frameRef.current;
    if (!drag || !frame || drag.pointerId !== event.pointerId) return;
    const rect = frame.getBoundingClientRect();
    if (!displayedImage) return;
    const { imageRect } = resolveVisualBackgroundCropGeometry(displayedImage, rect, crop);
    const overflowX = imageRect.width - rect.width;
    const overflowY = imageRect.height - rect.height;
    const deltaX = overflowX > 0.5 ? (event.clientX - drag.x) / overflowX : 0;
    const deltaY = overflowY > 0.5 ? (event.clientY - drag.y) / overflowY : 0;
    dragRef.current = { ...drag, x: event.clientX, y: event.clientY };
    onCropChange({
      ...crop,
      centerX: clamp(crop.centerX - deltaX, visualBackgroundCropLimits.centerMin, visualBackgroundCropLimits.centerMax),
      centerY: clamp(crop.centerY - deltaY, visualBackgroundCropLimits.centerMin, visualBackgroundCropLimits.centerMax),
    });
  };

  const handleWheel = useCallback((event: globalThis.WheelEvent) => {
    if (!previewMatchesSelection) return;
    event.preventDefault();
    const nextZoom = clamp(
      crop.zoom * Math.exp(-event.deltaY * 0.0015),
      visualBackgroundCropLimits.zoomMin,
      visualBackgroundCropLimits.zoomMax,
    );
    if (Math.abs(nextZoom - crop.zoom) < 0.001) return;
    onCropChange({
      ...crop,
      zoom: Number(nextZoom.toFixed(4)),
    });
  }, [crop, onCropChange, previewMatchesSelection]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;

    surface.addEventListener("wheel", handleWheel, { passive: false });
    return () => surface.removeEventListener("wheel", handleWheel);
  }, [handleWheel]);

  const stopDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
    }
  };

  const left = mobileWeb ? sidebarLayoutLimits.expandedWidthPx.default : viewports.sidebar.width;
  const gutter = mobileWeb ? 8 : Math.max(0, viewport.width - left - viewports.workspace.width);
  const mask = {
    left: `${left / viewport.width * 100}%`,
    top: `${(mobileWeb ? 8 : viewports.topbar.height || gutter) / viewport.height * 100}%`,
    right: `${gutter / viewport.width * 100}%`,
    bottom: `${gutter / viewport.height * 100}%`,
    borderRadius: 8 * (previewFrameBox.box?.width ?? 0) / viewport.width,
  };
  const denseContent = scene === "page_feedback_background";
  const previewFrameStyle = {
    ...previewFrameBox.style,
    "--orf-content-opacity": `${deriveWorkspaceContentOpacity(materialPreferences, highContrast) * 100}%`,
  } as CSSProperties;
  const imageLayerStyle = displayedImage
    ? visualSkinPreviewImageLayerStyle(previewCrop, displayedImage.width / Math.max(1, displayedImage.height), previewFrameBox.box, surfaceSize)
    : ({ opacity: 0 } as CSSProperties);

  return (
    <div className="orf-skin-preview-shell">
      {previewShape === "topbar" && <p className="orf-page-subtitle">仅在移动端顶部栏显示。</p>}
      {shell && <p className="orf-page-subtitle">浅描边内是主画布遮挡区。拖动或放大图片，让主体露在侧栏。{mobileWeb && "此处模拟桌面窗口。"}</p>}
      <div className="orf-skin-preview-toolbar">
        <span><Monitor className="h-4 w-4" />预览</span>
      </div>
      <div
        ref={surfaceRef}
        className={clsx("orf-skin-preview", `orf-skin-preview-${previewShape}`)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
      >
        {displayedImage && !shell && (
          <img
            className="orf-skin-preview-canvas-image"
            src={displayedImage.url}
            alt=""
            style={imageLayerStyle}
            aria-hidden="true"
            draggable={false}
          />
        )}
        {!displayedImage && !image && <div className="orf-skin-preview-empty">暂无图片</div>}
        <div
          ref={frameRef}
          className={clsx("orf-skin-preview-frame", `orf-skin-preview-frame-${previewShape}`)}
          data-preview-ratio={frameRatio.toFixed(6)}
          style={previewFrameStyle}
          aria-hidden="true"
        >
          {shell && displayedImage && <>
            <ShellBackdrop imageUrl={displayedImage.url} crop={previewCrop}
              preferences={materialPreferences} colors={colors} highContrast={highContrast} />
            <span className="orf-shell-preview-mask" style={mask} />
          </>}
          {!shell && displayedImage && <>
            <VisualMaterialLayer className="orf-skin-preview-material" material={previewMaterial} role={previewRole} />
            {denseContent && <span className="orf-skin-content-preview" />}
          </>}
        </div>
        {previewMatchesSelection && <span className="orf-skin-preview-hint">拖动调整焦点</span>}
      </div>
    </div>
  );
}

export function BackgroundCropPositionControls({
  busy,
  canDelete,
  crop,
  hasSelectedBackground,
  onCropChange,
  onDelete,
  scope,
}: {
  busy: boolean;
  canDelete: boolean;
  crop: VisualBackgroundCrop;
  hasSelectedBackground: boolean;
  onCropChange: (crop: VisualBackgroundCrop) => void;
  onDelete: () => void;
  scope: VisualSkinScope;
}) {
  return (
    <div className="orf-skin-inspector-section">
      <div className="orf-skin-inspector-title">
        <Move className="h-4 w-4" />
        <span>位置</span>
      </div>
      <SkinSlider
        label="横向焦点"
        max={visualBackgroundCropLimits.centerMax}
        min={visualBackgroundCropLimits.centerMin}
        step={0.01}
        value={crop.centerX}
        format={(value) => `${Math.round(value * 100)}%`}
        onChange={(value) => onCropChange({ ...crop, centerX: value })}
      />
      <SkinSlider
        label="纵向焦点"
        max={visualBackgroundCropLimits.centerMax}
        min={visualBackgroundCropLimits.centerMin}
        step={0.01}
        value={crop.centerY}
        format={(value) => `${Math.round(value * 100)}%`}
        onChange={(value) => onCropChange({ ...crop, centerY: value })}
      />
      <SkinSlider
        label="放大"
        max={visualBackgroundCropLimits.zoomMax}
        min={visualBackgroundCropLimits.zoomMin}
        step={0.01}
        value={crop.zoom}
        format={(value) => `${Math.round(value * 100)}%`}
        onChange={(value) => onCropChange({ ...crop, zoom: value })}
      />
      <div className="orf-skin-mini-actions">
        <Button type="button" variant="ghost" size="sm" disabled={busy || !hasSelectedBackground} onClick={() => onCropChange(defaultVisualBackgroundCrop)}>
          <RotateCcw className="h-4 w-4" />
          重置
        </Button>
        {scope === "personal" && (
          <IconButton
            icon={Trash2}
            label="删除当前个人图片"
            size="sm"
            variant="danger"
            disabled={!canDelete}
            onClick={onDelete}
          />
        )}
      </div>
    </div>
  );
}

type ElementSize = {
  width: number;
  height: number;
};

type PreviewFitLimits = {
  allowHorizontalOverflow?: boolean;
  heightFraction: number;
  maxHeight: number;
  maxWidth: number;
  minHeight?: number;
  widthFraction: number;
};

type PreviewFrameBox = {
  box: ElementSize | null;
  style: CSSProperties;
};

function useElementSize(ref: { current: HTMLElement | null }) {
  const [size, setSize] = useState<ElementSize | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const updateSize = () => {
      const rect = element.getBoundingClientRect();
      const nextSize = { width: rect.width, height: rect.height };
      setSize((current) => (
        current && Math.abs(current.width - nextSize.width) < 0.5 && Math.abs(current.height - nextSize.height) < 0.5
          ? current
          : nextSize
      ));
    };

    updateSize();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateSize);
      return () => window.removeEventListener("resize", updateSize);
    }

    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    window.addEventListener("resize", updateSize);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateSize);
    };
  }, [ref]);

  return size;
}

function visualSkinPreviewImageLayerStyle(
  crop: VisualBackgroundCrop,
  sourceRatio: number,
  frameBox: ElementSize | null,
  surfaceSize: ElementSize | null,
) {
  if (!frameBox || !surfaceSize) {
    return { opacity: 0 } as CSSProperties;
  }

  const geometry = resolveVisualBackgroundCropGeometry(
    { width: sourceRatio, height: 1 },
    frameBox,
    crop,
  );
  const frameLeft = (surfaceSize.width - frameBox.width) / 2;
  const frameTop = (surfaceSize.height - frameBox.height) / 2;

  return {
    height: geometry.imageRect.height,
    transform: `translate3d(${frameLeft + geometry.imageRect.x}px, ${frameTop + geometry.imageRect.y}px, 0)`,
    width: geometry.imageRect.width,
  } as CSSProperties;
}

function visualSkinPreviewFrameBox(previewShape: VisualSkinPreviewShape, frameRatio: number, surfaceSize: ElementSize | null): PreviewFrameBox {
  const style = {
    "--orf-skin-preview-frame-ratio": `${frameRatio} / 1`,
  } as CSSProperties;

  if (!surfaceSize) return { box: null, style };

  const box = fitPreviewRect(frameRatio, surfaceSize, previewFrameFitLimits[previewShape]);
  return {
    box,
    style: {
      ...style,
      ...box,
    } as CSSProperties,
  };
}

const previewFrameFitLimits: Record<VisualSkinPreviewShape, PreviewFitLimits> = {
  login: { widthFraction: 0.78, heightFraction: 0.86, maxWidth: 720, maxHeight: 560 },
  page: { widthFraction: 0.78, heightFraction: 0.86, maxWidth: 720, maxHeight: 560 },
  sidebar: { widthFraction: 0.94, heightFraction: 0.86, maxWidth: 720, maxHeight: 520 },
  topbar: {
    widthFraction: 0.94,
    heightFraction: 0.86,
    maxWidth: 1000,
    maxHeight: 560,
    minHeight: 86,
    allowHorizontalOverflow: true,
  },
};

function fitPreviewRect(ratio: number, surfaceSize: ElementSize, limits: PreviewFitLimits) {
  const maxWidth = Math.min(surfaceSize.width * limits.widthFraction, limits.maxWidth);
  const maxHeight = Math.min(surfaceSize.height * limits.heightFraction, limits.maxHeight);
  const normalizedRatio = Math.max(0.01, ratio);
  const fitByHeight = maxWidth / Math.max(1, maxHeight) > normalizedRatio;
  const fitted = {
    width: fitByHeight ? maxHeight * normalizedRatio : maxWidth,
    height: fitByHeight ? maxHeight : maxWidth / normalizedRatio,
  };

  if (!limits.minHeight || fitted.height >= limits.minHeight) {
    return fitted;
  }

  const minHeight = Math.min(limits.minHeight, maxHeight);
  const minHeightWidth = minHeight * normalizedRatio;
  if (limits.allowHorizontalOverflow || minHeightWidth <= maxWidth) {
    return {
      width: minHeightWidth,
      height: minHeight,
    };
  }

  return fitted;
}
