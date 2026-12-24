import { clsx } from "clsx";
import { visualSkinPageSlots, visualSkinSlots } from "../../../config/visualSkinSlots";
import {
  defaultVisualBackgroundCrop,
  normalizeVisualBackgroundCrop,
  type PageVisualBackgroundScene,
  type VisualBackgroundConfig,
  type VisualBackgroundCrop,
  type VisualBackgroundScene,
  type VisualMaterialPreferences,
} from "../../../domain/settings/visualBackgrounds";
import type { PersonalBackgroundsData, VisualBackgroundImage, VisualBackgroundsData } from "../../../state/apiClient";

export type VisualSkinRequestStatus = "idle" | "loading" | "success" | "error";
export type VisualSkinBackgroundData = VisualBackgroundsData | PersonalBackgroundsData;

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function cropEquals(first: VisualBackgroundCrop, second: VisualBackgroundCrop) {
  return first.centerX === second.centerX && first.centerY === second.centerY && first.zoom === second.zoom;
}

export function isPersonalBackground(id: string | null | undefined) {
  return Boolean(id?.includes("/personal/"));
}

export type BackgroundSourceInfo = {
  detailLabel: string;
  scopeBadge: string;
  slotLabel: string | null;
};

export function backgroundSourceInfo(background: VisualBackgroundImage): BackgroundSourceInfo {
  if (background.community?.role === "community-copy") {
    return {
      detailLabel: "社区图库",
      scopeBadge: "社区",
      slotLabel: null,
    };
  }

  let decodedId = background.id;
  try {
    decodedId = decodeURIComponent(background.id);
  } catch {
    decodedId = background.id;
  }
  const [sceneRaw, scopeRaw] = decodedId.split("/");
  const slotLabel = visualSkinSlots.find((item) => item.scene === sceneRaw)?.label ?? "未知槽位";
  const scopeLabel = scopeRaw === "personal"
    ? "个人图库"
    : scopeRaw === "default"
      ? "内置图库"
      : "系统图库";
  const scopeBadge = scopeRaw === "personal"
    ? "个人"
    : scopeRaw === "default"
      ? "内置"
      : "系统";
  return {
    detailLabel: `${scopeLabel} / ${slotLabel}`,
    scopeBadge,
    slotLabel,
  };
}

export function cropFromConfig(config: VisualBackgroundConfig, imageId: string | null | undefined) {
  return imageId ? normalizeVisualBackgroundCrop(config.crops[imageId]) : defaultVisualBackgroundCrop;
}

export function configWithCrop(
  config: VisualBackgroundConfig,
  imageId: string,
  crop: VisualBackgroundCrop,
): VisualBackgroundConfig {
  return {
    ...config,
    version: 4,
    fitMode: "cover-crop",
    fixedBackgroundId: imageId,
    crops: {
      ...config.crops,
      [imageId]: normalizeVisualBackgroundCrop(crop),
    },
  };
}

export function configWithMaterial(
  config: VisualBackgroundConfig,
  material: Partial<VisualMaterialPreferences>,
): VisualBackgroundConfig {
  return {
    ...config,
    material: {
      ...config.material,
      ...material,
    },
  };
}

export function pageApplyMode(scene: VisualBackgroundScene, scenes: readonly PageVisualBackgroundScene[]) {
  if (scenes.length === visualSkinPageSlots.length) return "all";
  if (scenes.length === 1 && scenes[0] === scene) return "current";
  return "custom";
}

export function sameSceneSet(first: readonly VisualBackgroundScene[], second: readonly VisualBackgroundScene[]) {
  if (first.length !== second.length) return false;
  const secondSet = new Set(second);
  return first.every((scene) => secondSet.has(scene));
}

export function pageApplyTargets(scene: VisualBackgroundScene, scenes: readonly PageVisualBackgroundScene[]) {
  const selected = scenes.length > 0 ? scenes : [scene as PageVisualBackgroundScene];
  return Array.from(new Set(selected));
}

export function SkinSlider({
  disabled,
  label,
  max,
  min,
  onChange,
  step = 1,
  value,
  format,
}: {
  disabled?: boolean;
  format?: (value: number) => string;
  label: string;
  max: number;
  min: number;
  onChange: (value: number) => void;
  step?: number;
  value: number;
}) {
  return (
    <label className="orf-skin-slider">
      <span>{label}</span>
      <input
        aria-label={label}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <output>{format ? format(value) : step < 1 ? value.toFixed(2) : Math.round(value)}</output>
    </label>
  );
}

export function SegmentedControl({
  disabled,
  onChange,
  options,
  value,
}: {
  disabled?: boolean;
  onChange: (value: string) => void;
  options: Array<{ label: string; value: string }>;
  value: string;
}) {
  return (
    <div className="orf-skin-segmented" aria-disabled={disabled ? "true" : "false"}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          className={clsx(option.value === value && "orf-skin-segmented-active")}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
