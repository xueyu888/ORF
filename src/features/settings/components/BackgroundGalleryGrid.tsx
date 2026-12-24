import { clsx } from "clsx";
import { ChevronLeft, ChevronRight, Image, ImagePlus, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { IconButton } from "../../../components/ui";
import type { VisualBackgroundImage } from "../../../state/apiClient";
import type { VisualSkinScope } from "../visualSkinWorkbenchModel";
import { CommunityBackgroundsPanel } from "./CommunityBackgroundsPanel";
import {
  backgroundSourceInfo,
  type BackgroundSourceInfo,
  type VisualSkinRequestStatus,
} from "./visualSkinShared";

function useHorizontalGalleryNavigation(itemCount: number, selectedId: string | null) {
  const galleryRef = useRef<HTMLDivElement | null>(null);
  const [scrollState, setScrollState] = useState({ canMoveBack: false, canMoveForward: false });

  const measure = useCallback(() => {
    const gallery = galleryRef.current;
    if (!gallery) return;
    const tolerance = 2;
    const nextState = {
      canMoveBack: gallery.scrollLeft > tolerance,
      canMoveForward: gallery.scrollLeft + gallery.clientWidth < gallery.scrollWidth - tolerance,
    };
    setScrollState((current) => (
      current.canMoveBack === nextState.canMoveBack && current.canMoveForward === nextState.canMoveForward
        ? current
        : nextState
    ));
  }, []);

  const revealCard = useCallback((card: HTMLElement) => {
    const gallery = galleryRef.current;
    if (!gallery) return;
    const inset = 10;
    const cardStart = card.offsetLeft;
    const cardEnd = cardStart + card.offsetWidth;
    const visibleStart = gallery.scrollLeft + inset;
    const visibleEnd = gallery.scrollLeft + gallery.clientWidth - inset;
    if (cardStart < visibleStart) {
      gallery.scrollTo({ left: Math.max(0, cardStart - inset), behavior: "auto" });
    } else if (cardEnd > visibleEnd) {
      gallery.scrollTo({ left: cardEnd - gallery.clientWidth + inset, behavior: "auto" });
    }
    window.requestAnimationFrame(measure);
  }, [measure]);

  useEffect(() => {
    const gallery = galleryRef.current;
    if (!gallery) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    gallery.addEventListener("scroll", measure, { passive: true });
    observer?.observe(gallery);
    const frame = window.requestAnimationFrame(measure);
    return () => {
      window.cancelAnimationFrame(frame);
      gallery.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [itemCount, measure]);

  useEffect(() => {
    const gallery = galleryRef.current;
    if (!gallery || !selectedId) return;
    const frame = window.requestAnimationFrame(() => {
      const selectedCard = gallery.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (!selectedCard) return;
      revealCard(selectedCard);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [itemCount, revealCard, selectedId]);

  const move = useCallback((direction: -1 | 1) => {
    const gallery = galleryRef.current;
    if (!gallery) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    gallery.scrollBy({
      left: direction * Math.max(162, gallery.clientWidth - 162),
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, []);

  return {
    galleryRef,
    ...scrollState,
    revealCard,
    moveBack: () => move(-1),
    moveForward: () => move(1),
  };
}

export function BackgroundGalleryGrid({
  backgroundList,
  canShare,
  canWithdraw,
  currentFixedBackgroundId,
  errorMessage,
  loadStatus,
  onSelectBackground,
  onShare,
  onTriggerUpload,
  onWithdraw,
  scope,
  selectedBackground,
  selectedBackgroundId,
  selectedBackgroundSource,
  shareStatus,
  slotLabel,
}: {
  backgroundList: readonly VisualBackgroundImage[];
  canShare: boolean;
  canWithdraw: boolean;
  currentFixedBackgroundId: string | null;
  errorMessage: string | null;
  loadStatus: VisualSkinRequestStatus;
  onSelectBackground: (id: string) => void;
  onShare: (image: VisualBackgroundImage) => void;
  onTriggerUpload: () => void;
  onWithdraw: (image: VisualBackgroundImage) => void;
  scope: VisualSkinScope;
  selectedBackground: VisualBackgroundImage | null;
  selectedBackgroundId: string | null;
  selectedBackgroundSource: BackgroundSourceInfo | null;
  shareStatus: VisualSkinRequestStatus;
  slotLabel: string;
}) {
  const galleryNavigation = useHorizontalGalleryNavigation(backgroundList.length, selectedBackgroundId);

  return (
    <div className="orf-skin-gallery-shell">
      <div className="orf-skin-gallery-heading">
        <div className="orf-skin-gallery-title-row">
          <div className="orf-skin-inspector-title">
            <Image className="h-4 w-4" />
            <span>图库</span>
          </div>
          <div className="orf-skin-gallery-navigation" aria-label="浏览图库">
            <IconButton
              icon={ChevronLeft}
              label="向前浏览图库"
              size="sm"
              variant="ghost"
              disabled={!galleryNavigation.canMoveBack}
              onClick={galleryNavigation.moveBack}
            />
            <IconButton
              icon={ChevronRight}
              label="向后浏览图库"
              size="sm"
              variant="ghost"
              disabled={!galleryNavigation.canMoveForward}
              onClick={galleryNavigation.moveForward}
            />
          </div>
        </div>
        <CommunityBackgroundsPanel
          canShare={canShare}
          canWithdraw={canWithdraw}
          onShare={onShare}
          onWithdraw={onWithdraw}
          scope={scope}
          selectedBackground={selectedBackground}
          selectedBackgroundSource={selectedBackgroundSource}
          shareStatus={shareStatus}
          slotLabel={slotLabel}
        />
      </div>
      <div
        ref={galleryNavigation.galleryRef}
        className="orf-skin-gallery"
        data-loading={loadStatus === "loading" ? "true" : "false"}
      >
        {loadStatus === "loading" && backgroundList.length === 0 && <div className="orf-skin-state"><Loader2 className="h-5 w-5 animate-spin" />加载中</div>}
        {loadStatus === "error" && <div className="orf-skin-state">{errorMessage ?? "加载失败"}</div>}
        {loadStatus === "success" && backgroundList.length === 0 && (
          <button type="button" className="orf-skin-empty-upload" onClick={onTriggerUpload}>
            <ImagePlus className="h-5 w-5" />
            上传第一张图片
          </button>
        )}
        {backgroundList.map((background) => {
          const selected = selectedBackgroundId === background.id;
          const current = currentFixedBackgroundId === background.id;
          const source = backgroundSourceInfo(background);
          return (
            <button
              key={background.id}
              type="button"
              className={clsx("orf-skin-gallery-card", selected && "orf-skin-gallery-card-selected")}
              aria-label={`${background.fileName}，来源：${source.detailLabel}`}
              aria-pressed={selected}
              title={`${background.fileName} / 来源：${source.detailLabel}`}
              onFocus={(event) => galleryNavigation.revealCard(event.currentTarget)}
              onClick={() => onSelectBackground(background.id)}
            >
              <img
                src={background.url}
                alt={background.fileName}
                draggable={false}
                loading={selected || current ? "eager" : "lazy"}
                decoding="async"
                fetchPriority={selected || current ? "high" : "low"}
              />
              <span className="orf-skin-gallery-card-badges">
                {current && <span>当前</span>}
                <span>{source.scopeBadge}</span>
                {source.slotLabel && <span>{source.slotLabel}</span>}
                {background.community?.role === "shared-source" && background.community.state === "active" && <span>已分享</span>}
                {background.community?.state === "withdrawn" && <span>已撤回</span>}
              </span>
            </button>
          );
        })}
      </div>
      {errorMessage && loadStatus !== "error" && <div className="orf-skin-inline-error">{errorMessage}</div>}
    </div>
  );
}
