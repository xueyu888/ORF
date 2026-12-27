import { clsx } from "clsx";
import {
  Check,
  Loader2,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Upload,
} from "lucide-react";
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { Button } from "../../components/ui";
import { defaultVisualSkinScene, visualSkinSlotByScene, visualSkinSlots } from "../../config/visualSkinSlots";
import {
  defaultVisualBackgroundConfig,
  defaultVisualBackgroundCrop,
  type PageVisualBackgroundScene,
  type VisualBackgroundConfig,
  type VisualBackgroundCrop,
  type VisualBackgroundScene,
  type VisualMaterialPreferences,
} from "../../domain/settings/visualBackgrounds";
import {
  deletePersonalBackground,
  getPersonalBackgrounds,
  getVisualBackgrounds,
  saveUserPreferences,
  saveVisualBackgroundConfig,
  uploadPersonalBackground,
  uploadVisualBackground,
  type PersonalBackgroundsData,
} from "../../state/apiClient";
import { useAuthSession, useRealtimeInvalidations, useUiFeedbackActions } from "../../state/OrfProvider";
import { cacheLoginBackgroundPreview, clearCachedLoginBackgroundPreview } from "../../utils/loginBackgroundCache";
import { dispatchVisualBackgroundChanged } from "../appearance/background/visualBackgroundRuntime";
import { AdaptiveMaterialSliders, PageApplyTargetsSection } from "./components/AdaptiveMaterialSliders";
import { BackgroundGalleryGrid } from "./components/BackgroundGalleryGrid";
import { useShellMaterialEnvironment } from "../appearance/material/ShellMaterialContext";
import { BackgroundCropPositionControls, BackgroundUploadCropper } from "./components/BackgroundUploadCropper";
import { useCommunityBackgroundActions } from "./components/CommunityBackgroundsPanel";
import {
  backgroundSourceInfo,
  clamp,
  configWithCrop,
  configWithMaterial,
  cropEquals,
  cropFromConfig,
  isPersonalBackground,
  pageApplyTargets,
  sameSceneSet,
  type VisualSkinBackgroundData,
  type VisualSkinRequestStatus,
} from "./components/visualSkinShared";
import { visualSkinInvalidationKey, visualSkinSettingInvalidations, type VisualSkinScope } from "./visualSkinWorkbenchModel";

export function VisualSkinWorkbench({ scope }: { scope: VisualSkinScope }) {
  const { currentUser } = useAuthSession();
  const { wallpaperEnabled } = useShellMaterialEnvironment();
  const { notify } = useUiFeedbackActions();
  const { readModelInvalidations } = useRealtimeInvalidations();
  const confirm = useConfirmDialog();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const observedSettingsInvalidationKeyRef = useRef<string | null>(null);
  const loadGenerationRef = useRef(0);
  const displayedDataKeyRef = useRef<string | null>(null);
  const activeLoadRef = useRef<{
    key: string;
    preferredBackgroundId?: string | null;
    refreshQueued: boolean;
    promise: Promise<void>;
  } | null>(null);
  const sceneCacheRef = useRef(new Map<string, VisualSkinBackgroundData>());
  const [scene, setScene] = useState<VisualBackgroundScene>(defaultVisualSkinScene);
  const [data, setData] = useState<VisualSkinBackgroundData | null>(null);
  const [draftConfig, setDraftConfig] = useState<VisualBackgroundConfig>(() => defaultVisualBackgroundConfig());
  const [loadStatus, setLoadStatus] = useState<VisualSkinRequestStatus>("idle");
  const [saveStatus, setSaveStatus] = useState<VisualSkinRequestStatus>("idle");
  const [uploadStatus, setUploadStatus] = useState<VisualSkinRequestStatus>("idle");
  const [deleteStatus, setDeleteStatus] = useState<VisualSkinRequestStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pageTargetScenes, setPageTargetScenes] = useState<PageVisualBackgroundScene[]>([]);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  const relevantInvalidations = useMemo(
    () => visualSkinSettingInvalidations(readModelInvalidations, scope, currentUser?.id),
    [currentUser?.id, readModelInvalidations, scope],
  );
  const settingsInvalidationKey = visualSkinInvalidationKey(relevantInvalidations);

  const slot = visualSkinSlotByScene(scene);
  const hasCurrentSceneData = data?.scene === scene;
  const backgroundList = hasCurrentSceneData ? data.list : [];
  // A fallback preview is not a user selection. Only a deliberate edit should pin it.
  const selectedBackground = backgroundList.find((image) => image.id === draftConfig.fixedBackgroundId) ?? backgroundList[0] ?? null;
  const selectedBackgroundId = selectedBackground?.id ?? null;
  const selectedBackgroundSource = selectedBackground ? backgroundSourceInfo(selectedBackground) : null;
  const draftCrop = cropFromConfig(draftConfig, selectedBackgroundId);
  const isPageSlot = slot.kind === "page";
  const effectivePageTargetScenes = isPageSlot ? pageApplyTargets(scene, pageTargetScenes) : [];
  const pageTargetsDirty = isPageSlot && !sameSceneSet(effectivePageTargetScenes, [scene]);

  const groupedSlots = useMemo(() => {
    const groups = new Map<string, typeof visualSkinSlots[number][]>();
    for (const item of visualSkinSlots) {
      groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
    }
    return Array.from(groups.entries());
  }, []);

  const applyLoadedData = useCallback((nextData: VisualSkinBackgroundData, preferredBackgroundId?: string | null) => {
    const dataKey = `${scope}:${nextData.scene}`;
    sceneCacheRef.current.set(dataKey, nextData);
    displayedDataKeyRef.current = dataKey;
    setData(nextData);
    setDraftConfig(preferredBackgroundId && nextData.list.some((image) => image.id === preferredBackgroundId)
      ? { ...nextData.config, fixedBackgroundId: preferredBackgroundId }
      : nextData.config);
  }, [scope]);

  const loadScene = useCallback(async (preferredBackgroundId?: string | null, refreshIfActive = false) => {
    const requestKey = `${scope}:${scene}`;
    const activeLoad = activeLoadRef.current;
    if (activeLoad?.key === requestKey) {
      if (preferredBackgroundId !== undefined) activeLoad.preferredBackgroundId = preferredBackgroundId;
      if (refreshIfActive) activeLoad.refreshQueued = true;
      return activeLoad.promise;
    }

    const generation = ++loadGenerationRef.current;
    const cachedData = sceneCacheRef.current.get(requestKey);
    if (cachedData && displayedDataKeyRef.current !== requestKey) applyLoadedData(cachedData, preferredBackgroundId);
    setLoadStatus("loading");
    setErrorMessage(null);

    const request = {
      key: requestKey,
      preferredBackgroundId,
      refreshQueued: false,
      promise: Promise.resolve(),
    };
    const promise = (async () => {
      while (generation === loadGenerationRef.current) {
        request.refreshQueued = false;
        try {
          const nextData = scope === "system" ? await getVisualBackgrounds(scene) : await getPersonalBackgrounds(scene);
          if (generation !== loadGenerationRef.current) return;
          if (request.refreshQueued) continue;
          applyLoadedData(nextData, request.preferredBackgroundId);
          setLoadStatus("success");
          return;
        } catch (error) {
          if (generation !== loadGenerationRef.current) return;
          if (request.refreshQueued) continue;
          const message = error instanceof Error ? error.message : "皮肤设置加载失败";
          setLoadStatus("error");
          setErrorMessage(message);
          return;
        }
      }
    })();

    request.promise = promise;
    activeLoadRef.current = request;
    void promise.finally(() => {
      if (activeLoadRef.current?.promise === promise) activeLoadRef.current = null;
    });
    return promise;
  }, [applyLoadedData, scene, scope]);

  const {
    confirmCommunityShare,
    handleCommunityShare,
    handleCommunityWithdraw,
    shareStatus,
  } = useCommunityBackgroundActions({
    backgroundList,
    loadScene,
    notify,
    onErrorMessage: setErrorMessage,
    scope,
  });

  const isDirty = Boolean(
    hasCurrentSceneData &&
      selectedBackgroundId &&
      (pageTargetsDirty ||
        draftConfig.fixedBackgroundId !== data.config.fixedBackgroundId ||
        draftConfig.mode !== data.config.mode ||
        draftConfig.switchTrigger !== data.config.switchTrigger ||
        draftConfig.switchOrder !== data.config.switchOrder ||
        draftConfig.switchIntervalMinutes !== data.config.switchIntervalMinutes ||
        draftConfig.material.tone !== data.config.material.tone ||
        draftConfig.material.exposure !== data.config.material.exposure ||
        draftConfig.material.overlayStrength !== data.config.material.overlayStrength ||
        draftConfig.material.blurStrength !== data.config.material.blurStrength ||
        draftConfig.material.reduceTransparency !== data.config.material.reduceTransparency ||
        Object.entries(draftConfig.crops).some(([id, crop]) => !cropEquals(crop, cropFromConfig(data.config, id)))),
  );
  const busy = loadStatus === "loading" || saveStatus === "loading" || uploadStatus === "loading" || deleteStatus === "loading" || shareStatus === "loading";
  const canSave = isDirty && !busy;
  const canDelete = scope === "personal" && isPersonalBackground(selectedBackgroundId) && !busy;
  const canShare = Boolean(
    scope === "personal" &&
      selectedBackground &&
      isPersonalBackground(selectedBackground.id) &&
      selectedBackground.community?.state !== "active" &&
      !busy,
  );
  const canWithdraw = Boolean(
    scope === "personal" &&
      selectedBackground?.community?.state === "active" &&
      selectedBackground.community.canWithdraw &&
      !busy,
  );

  useEffect(() => {
    // Defer background refreshes while editing. They replace the whole draft.
    if (isDirty) return;
    const previousKey = observedSettingsInvalidationKeyRef.current;
    if (previousKey === settingsInvalidationKey && hasCurrentSceneData) return;
    observedSettingsInvalidationKeyRef.current = settingsInvalidationKey;
    void loadScene(undefined, previousKey !== null && previousKey !== settingsInvalidationKey);
  }, [hasCurrentSceneData, isDirty, loadScene, settingsInvalidationKey]);

  useEffect(() => () => {
    loadGenerationRef.current += 1;
    activeLoadRef.current = null;
  }, []);

  const changeScene = async (nextScene: VisualBackgroundScene) => {
    if (scene === nextScene || busy) return;
    if (isDirty && !(await confirm({
      title: "放弃未保存的改动？",
      description: `切换到「${visualSkinSlotByScene(nextScene).label}」会放弃「${slot.label}」的未保存改动。`,
      cancelLabel: "继续编辑",
      confirmLabel: "放弃并切换",
      tone: "danger",
    }))) return;
    setPageTargetScenes([]);
    setScene(nextScene);
  };

  const restoreDraft = () => {
    if (!hasCurrentSceneData) return;
    setPageTargetScenes([]);
    applyLoadedData(data);
    setErrorMessage(null);
  };

  const updateCrop = (nextCrop: VisualBackgroundCrop) => {
    if (!selectedBackgroundId || busy) return;
    setDraftConfig((current) => configWithCrop(current, selectedBackgroundId, nextCrop));
  };

  const handleUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file || uploadStatus === "loading") return;
    if (!file.type.startsWith("image/")) {
      const message = "仅支持上传图片文件";
      setErrorMessage(message);
      notify(message);
      return;
    }

    setUploadStatus("loading");
    setErrorMessage(null);
    try {
      const uploaded = scope === "system" ? await uploadVisualBackground(scene, file) : await uploadPersonalBackground(scene, file);
      if (hasCurrentSceneData) {
        const nextData = { ...data, list: [...data.list, uploaded] };
        setData(nextData);
        sceneCacheRef.current.set(`${scope}:${scene}`, nextData);
        setDraftConfig((current) => configWithCrop(current, uploaded.id, defaultVisualBackgroundCrop));
      } else {
        await loadScene(uploaded.id);
      }
      setUploadStatus("success");
      notify("图片已上传");
      if (scope === "personal" && await confirmCommunityShare(uploaded)) {
        await handleCommunityShare(uploaded, false);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "上传失败";
      setUploadStatus("error");
      setErrorMessage(message);
      notify(message);
    }
  };

  const handleSave = async () => {
    if (!selectedBackgroundId || !selectedBackground || !canSave) return;
    const nextConfig = configWithCrop(
      {
        ...draftConfig,
        version: 4,
        fitMode: "cover-crop",
        switchIntervalMinutes: clamp(draftConfig.switchIntervalMinutes, 1, 1440),
      },
      selectedBackgroundId,
      draftCrop,
    );

    setSaveStatus("loading");
    setErrorMessage(null);
    try {
      let savedCurrentConfig: VisualBackgroundConfig | null = null;
      let savedPreferences: PersonalBackgroundsData["preferences"] | null = null;
      if (scope === "system") {
        const targets = slot.kind === "page" ? effectivePageTargetScenes : [scene];
        for (const targetScene of targets) {
          const result = await saveVisualBackgroundConfig(targetScene, nextConfig);
          if (targetScene === scene) {
            savedCurrentConfig = result.config;
          }
        }
      } else {
        const targets = slot.kind === "page" ? effectivePageTargetScenes : [scene];
        const backgrounds: Partial<Record<VisualBackgroundScene, VisualBackgroundConfig | null>> = Object.fromEntries(
          targets.map((targetScene) => [targetScene, nextConfig]),
        );
        savedPreferences = await saveUserPreferences({ backgrounds });
        savedCurrentConfig = savedPreferences.backgrounds[scene] ?? nextConfig;
        if (scene === "login_background" && currentUser) {
          await cacheLoginBackgroundPreview({
            userId: currentUser.id,
            imageUrl: selectedBackground.url,
            crop: draftCrop,
            material: nextConfig.material,
          }).catch(() => undefined);
        }
      }
      const changedScenes = slot.kind === "page" ? effectivePageTargetScenes : [scene];
      for (const changedScene of changedScenes) {
        dispatchVisualBackgroundChanged({ scene: changedScene, userId: currentUser?.id ?? null });
      }
      if (data?.scene === scene) {
        const confirmedConfig = savedCurrentConfig ?? nextConfig;
        const nextData = "preferences" in data && savedPreferences
          ? { ...data, config: confirmedConfig, preferences: savedPreferences }
          : { ...data, config: confirmedConfig };
        applyLoadedData(nextData, selectedBackgroundId);
      } else {
        setDraftConfig(savedCurrentConfig ?? nextConfig);
      }
      if (slot.kind === "page") {
        setPageTargetScenes([scene as PageVisualBackgroundScene]);
      }
      setSaveStatus("success");
      notify(changedScenes.length > 1 ? `已保存到 ${changedScenes.length} 个页面` : "皮肤已保存");
    } catch (error) {
      const message = error instanceof Error ? error.message : "保存失败";
      setSaveStatus("error");
      setErrorMessage(message);
      notify(message);
    }
  };

  const handleUseSystemDefault = async () => {
    if (scope !== "personal" || busy) return;
    setSaveStatus("loading");
    setErrorMessage(null);
    try {
      const backgrounds: Partial<Record<VisualBackgroundScene, VisualBackgroundConfig | null>> = { [scene]: null };
      await saveUserPreferences({ backgrounds });
      if (scene === "login_background") {
        clearCachedLoginBackgroundPreview(currentUser?.id);
      }
      dispatchVisualBackgroundChanged({ scene, userId: currentUser?.id ?? null });
      await loadScene();
      setSaveStatus("success");
      notify("已使用系统默认");
    } catch (error) {
      const message = error instanceof Error ? error.message : "保存失败";
      setSaveStatus("error");
      setErrorMessage(message);
      notify(message);
    }
  };

  const handleDelete = async () => {
    if (!selectedBackgroundId || !canDelete) return;
    setDeleteStatus("loading");
    setErrorMessage(null);
    try {
      await deletePersonalBackground(selectedBackgroundId);
      if (scene === "login_background") {
        clearCachedLoginBackgroundPreview(currentUser?.id);
      }
      dispatchVisualBackgroundChanged({ scene, userId: currentUser?.id ?? null });
      await loadScene();
      setDeleteStatus("success");
      notify("个人图片已删除");
    } catch (error) {
      const message = error instanceof Error ? error.message : "删除失败";
      setDeleteStatus("error");
      setErrorMessage(message);
      notify(message);
    }
  };

  const setMode = (mode: VisualBackgroundConfig["mode"]) => {
    setDraftConfig((current) => ({ ...current, mode }));
  };

  const setSwitchTrigger = (switchTrigger: VisualBackgroundConfig["switchTrigger"]) => {
    setDraftConfig((current) => ({ ...current, switchTrigger }));
  };

  const setSwitchOrder = (switchOrder: VisualBackgroundConfig["switchOrder"]) => {
    setDraftConfig((current) => ({ ...current, switchOrder }));
  };

  const setSwitchInterval = (value: number) => {
    setDraftConfig((current) => ({ ...current, switchIntervalMinutes: clamp(value, 1, 1440) }));
  };

  const setMaterial = (material: Partial<VisualMaterialPreferences>) => {
    setDraftConfig((current) => configWithMaterial(current, material));
  };

  return (
    <section className="orf-skin-workbench" data-scope={scope}>
      <header className="orf-skin-workbench-heading">
        <div>
          <span>{scope === "system" ? "系统视觉" : "个性化背景"}</span>
          <h2>背景工作台</h2>
        </div>
        <p>{wallpaperEnabled || scene === "login_background"
          ? "分别设置登录页、桌面外壳、移动顶栏和各个页面的背景。"
          : scope === "personal"
            ? "已关闭工作台壁纸，仍可编辑和预览。可在主题配色中重新开启。"
            : "你的个人壁纸已关闭，不影响这里的系统默认背景。"}</p>
      </header>
      <aside className="orf-skin-slot-rail" aria-label="皮肤槽位">
        {groupedSlots.map(([group, items]) => (
          <div className="orf-skin-slot-group" key={group}>
            <div className="orf-skin-slot-group-label">{group}</div>
            <div className="orf-skin-slot-list">
              {items.map((item) => {
                const selected = item.scene === scene;
                return (
                  <button
                    key={item.scene}
                    type="button"
                    className={clsx("orf-skin-slot-button", selected && "orf-skin-slot-button-active")}
                    aria-pressed={selected}
                    disabled={busy}
                    onClick={() => void changeScene(item.scene)}
                  >
                    <span>{item.label}</span>
                    {selected && <Check className="h-3.5 w-3.5" />}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </aside>

      <div className="orf-skin-editor">
        <header className="orf-skin-editor-header">
          <div className="orf-skin-editor-title">
            <span className="orf-skin-editor-kicker">{scope === "system" ? "系统默认" : "我的皮肤"}</span>
            <h2>{slot.label}</h2>
            {isDirty && <span className="orf-skin-unsaved" role="status">有未保存改动</span>}
          </div>
          <div className="orf-skin-editor-actions">
            <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={(event) => void handleUpload(event)} />
            {scope === "personal" && (
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void handleUseSystemDefault()}>
                <RotateCcw className="h-4 w-4" />
                系统默认
              </Button>
            )}
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => fileInputRef.current?.click()}>
              {uploadStatus === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              上传
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={!canSave} onClick={restoreDraft}>
              还原
            </Button>
            <Button type="button" size="sm" disabled={!canSave} onClick={() => void handleSave()}>
              {saveStatus === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              保存
            </Button>
          </div>
        </header>

        <div className="orf-skin-stage-row" inert={busy || !hasCurrentSceneData}>
          <BackgroundUploadCropper
            scene={scene}
            crop={draftCrop}
            image={selectedBackground}
            materialPreferences={draftConfig.material}
            previewShape={slot.previewShape}
            onCropChange={updateCrop}
          />

          <button
            type="button"
            className="orf-skin-mobile-inspector-toggle"
            aria-controls="orf-skin-inspector"
            aria-expanded={mobileInspectorOpen}
            onClick={() => setMobileInspectorOpen((open) => !open)}
          >
            <SlidersHorizontal className="h-4 w-4" />
            <span>{mobileInspectorOpen ? "收起精细调整" : "位置、材质与切换"}</span>
          </button>

          <div id="orf-skin-inspector" className="orf-skin-inspector" data-mobile-open={mobileInspectorOpen ? "true" : "false"}>
            {isPageSlot && (
              <PageApplyTargetsSection
                effectivePageTargetScenes={effectivePageTargetScenes}
                onSetPageTargetScenes={setPageTargetScenes}
                scene={scene}
              />
            )}

            <BackgroundCropPositionControls
              busy={busy}
              canDelete={canDelete}
              crop={draftCrop}
              hasSelectedBackground={Boolean(selectedBackgroundId)}
              onCropChange={updateCrop}
              onDelete={() => void handleDelete()}
              scope={scope}
            />

            <AdaptiveMaterialSliders
              shell={scene === "sidebar_background"}
              config={draftConfig}
              onMaterialChange={setMaterial}
              onModeChange={setMode}
              onSwitchIntervalChange={setSwitchInterval}
              onSwitchOrderChange={setSwitchOrder}
              onSwitchTriggerChange={setSwitchTrigger}
            />
          </div>
        </div>

        <BackgroundGalleryGrid
          backgroundList={backgroundList}
          canShare={canShare}
          canWithdraw={canWithdraw}
          currentFixedBackgroundId={hasCurrentSceneData ? data.config.fixedBackgroundId : null}
          errorMessage={errorMessage}
          loadStatus={loadStatus}
          onSelectBackground={(id) => setDraftConfig((current) => ({ ...current, fixedBackgroundId: id }))}
          onShare={(image) => void handleCommunityShare(image)}
          onTriggerUpload={() => fileInputRef.current?.click()}
          onWithdraw={(image) => void handleCommunityWithdraw(image)}
          scope={scope}
          selectedBackground={selectedBackground}
          selectedBackgroundId={selectedBackgroundId}
          selectedBackgroundSource={selectedBackgroundSource}
          shareStatus={shareStatus}
          slotLabel={slot.label}
        />
      </div>
    </section>
  );
}
