import { clsx } from "clsx";
import { Check, SlidersHorizontal } from "lucide-react";
import { visualSkinPageSlots } from "../../../config/visualSkinSlots";
import {
  visualMaterialExposureLimits,
  visualMaterialStrengthLimits,
  type PageVisualBackgroundScene,
  type VisualBackgroundConfig,
  type VisualBackgroundScene,
  type VisualMaterialPreferences,
} from "../../../domain/settings/visualBackgrounds";
import { pageApplyMode, pageApplyTargets, SegmentedControl, SkinSlider } from "./visualSkinShared";

export function PageApplyTargetsSection({
  effectivePageTargetScenes,
  onSetPageTargetScenes,
  scene,
}: {
  effectivePageTargetScenes: PageVisualBackgroundScene[];
  onSetPageTargetScenes: (
    next: PageVisualBackgroundScene[] | ((current: PageVisualBackgroundScene[]) => PageVisualBackgroundScene[]),
  ) => void;
  scene: VisualBackgroundScene;
}) {
  return (
    <div className="orf-skin-inspector-section">
      <div className="orf-skin-inspector-title">
        <Check className="h-4 w-4" />
        <span>应用页面</span>
      </div>
      <SegmentedControl
        label="应用页面"
        value={pageApplyMode(scene, effectivePageTargetScenes)}
        options={[
          { label: "当前", value: "current" },
          { label: "全部", value: "all" },
          { label: "自选", value: "custom" },
        ]}
        onChange={(value) => {
          if (value === "all") {
            onSetPageTargetScenes(visualSkinPageSlots.map((item) => item.scene as PageVisualBackgroundScene));
            return;
          }
          if (value === "current") {
            onSetPageTargetScenes([scene as PageVisualBackgroundScene]);
            return;
          }
          onSetPageTargetScenes(effectivePageTargetScenes);
        }}
      />
      <div className="orf-skin-page-targets">
        {visualSkinPageSlots.map((item) => {
          const targetScene = item.scene as PageVisualBackgroundScene;
          const selected = effectivePageTargetScenes.includes(targetScene);
          return (
            <button
              key={item.scene}
              type="button"
              className={clsx("orf-skin-page-target", selected && "orf-skin-page-target-active")}
              aria-pressed={selected}
              onClick={() => {
                onSetPageTargetScenes((current) => {
                  const currentSet = new Set(pageApplyTargets(scene, current));
                  if (currentSet.has(targetScene)) {
                    currentSet.delete(targetScene);
                  } else {
                    currentSet.add(targetScene);
                  }
                  currentSet.add(scene as PageVisualBackgroundScene);
                  return Array.from(currentSet);
                });
              }}
            >
              <span>{item.label}</span>
              {selected && <Check className="h-3.5 w-3.5" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AdaptiveMaterialSliders({
  shell,
  config,
  onMaterialChange,
  onModeChange,
  onSwitchIntervalChange,
  onSwitchOrderChange,
  onSwitchTriggerChange,
}: {
  shell: boolean;
  config: VisualBackgroundConfig;
  onMaterialChange: (material: Partial<VisualMaterialPreferences>) => void;
  onModeChange: (mode: VisualBackgroundConfig["mode"]) => void;
  onSwitchIntervalChange: (minutes: number) => void;
  onSwitchOrderChange: (order: VisualBackgroundConfig["switchOrder"]) => void;
  onSwitchTriggerChange: (trigger: VisualBackgroundConfig["switchTrigger"]) => void;
}) {
  return (
    <>
      <div className="orf-skin-inspector-section">
        <div className="orf-skin-inspector-title">
          <SlidersHorizontal className="h-4 w-4" />
          <span>自适应材质</span>
        </div>
        <SegmentedControl
          label="透明度"
          value={config.material.reduceTransparency ? "reduced" : "adaptive"}
          options={[
            { label: "自适应", value: "adaptive" },
            { label: "减少透明", value: "reduced" },
          ]}
          onChange={(value) => onMaterialChange({ reduceTransparency: value === "reduced" })}
        />
        {!config.material.reduceTransparency && (
          <>
            {!shell && <SegmentedControl
              label="色调"
              value={config.material.tone}
              options={[
                { label: "自动", value: "auto" },
                { label: "柔亮", value: "soft-light" },
                { label: "柔暗", value: "soft-dark" },
              ]}
              onChange={(value) => onMaterialChange({ tone: value })}
            />}
            <SkinSlider
              label={shell ? "背景生命力（色彩保留）" : "背景生命力"}
              max={visualMaterialExposureLimits.max}
              min={visualMaterialExposureLimits.min}
              step={0.01}
              value={config.material.exposure}
              format={(value) => `${Math.round(value * 100)}%`}
              onChange={(value) => onMaterialChange({ exposure: value })}
            />
            <SkinSlider
              label={shell ? "遮罩（蒙层浓度）" : "遮罩"}
              max={visualMaterialStrengthLimits.max}
              min={visualMaterialStrengthLimits.min}
              step={0.01}
              value={config.material.overlayStrength}
              format={(value) => `${Math.round(value * 100)}%`}
              onChange={(value) => onMaterialChange({ overlayStrength: value })}
            />
            {!shell && <SkinSlider
              label="模糊"
              max={visualMaterialStrengthLimits.max}
              min={visualMaterialStrengthLimits.min}
              step={0.01}
              value={config.material.blurStrength}
              format={(value) => `${Math.round(value * 100)}%`}
              onChange={(value) => onMaterialChange({ blurStrength: value })}
            />}
          </>
        )}
      </div>

      <div className="orf-skin-inspector-section">
        <div className="orf-skin-inspector-title">
          <SlidersHorizontal className="h-4 w-4" />
          <span>切换</span>
        </div>
        <SegmentedControl
          label="切换模式"
          value={config.mode}
          options={[
            { label: "固定", value: "fixed" },
            { label: "轮换", value: "switchable" },
          ]}
          onChange={onModeChange}
        />
        {config.mode === "switchable" && (
          <>
            <SegmentedControl
              label="切换时机"
              value={config.switchTrigger}
              options={[
                { label: "打开", value: "on_open" },
                { label: "定时", value: "interval" },
              ]}
              onChange={onSwitchTriggerChange}
            />
            <SegmentedControl
              label="切换顺序"
              value={config.switchOrder}
              options={[
                { label: "顺序", value: "sequential" },
                { label: "随机", value: "random" },
              ]}
              onChange={onSwitchOrderChange}
            />
            {config.switchTrigger === "interval" && (
              <SkinSlider
                label="分钟"
                max={1440}
                min={1}
                step={1}
                value={config.switchIntervalMinutes}
                onChange={onSwitchIntervalChange}
              />
            )}
          </>
        )}
      </div>
    </>
  );
}
