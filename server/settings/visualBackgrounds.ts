import { backgroundImageMimeType, isBackgroundImageFile, validateBackgroundImage, writeBackgroundImage } from "./backgroundImageFiles";
import { createReadStream } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  defaultVisualBackgroundConfig,
  normalizeVisualBackgroundCrop,
  normalizeVisualMaterialPreferences,
  visualBackgroundCropLimits,
  visualMaterialExposureLimits,
  visualMaterialStrengthLimits,
  visualMaterialTones,
  visualBackgroundScenes,
  visualBackgroundScopes,
  type VisualBackgroundScene as CanonicalBackgroundScene,
  type VisualBackgroundScope as CanonicalBackgroundScope,
} from "@orf/contracts/domain/settings/visualBackgrounds";
import { ensureSystemSettingsDirectory, readSystemSettingsFile, updateSystemSettingsFile, type RawSystemSettingsFile } from "./systemSettingsStore";
import { ensurePrivateSettingsStorage, visualBackgroundDirectory } from "./settingsStorage";


export const backgroundSceneSchema = z.enum(visualBackgroundScenes);
export const backgroundScenePathSchema = z.enum(visualBackgroundScenes);
export const backgroundStorageScenePathSchema = z.enum(visualBackgroundScenes);
const backgroundScopeSchema = z.enum(visualBackgroundScopes);
export const backgroundScopePathSchema = z.enum(visualBackgroundScopes);
export const backgroundModeSchema = z.enum(["fixed", "switchable"]);
export const backgroundSwitchTriggerSchema = z.enum(["on_open", "interval"]);
export const backgroundSwitchOrderSchema = z.enum(["sequential", "random"]);
export const backgroundFitModeSchema = z.enum(["cover-crop"]);
export const backgroundCropSchema = z
  .object({
    centerX: z.coerce.number().min(visualBackgroundCropLimits.centerMin).max(visualBackgroundCropLimits.centerMax),
    centerY: z.coerce.number().min(visualBackgroundCropLimits.centerMin).max(visualBackgroundCropLimits.centerMax),
    zoom: z.coerce.number().min(visualBackgroundCropLimits.zoomMin).max(visualBackgroundCropLimits.zoomMax),
  })
  .strict()
  .transform((crop) => normalizeVisualBackgroundCrop(crop));
const backgroundMaterialPreferencesSchema = z
  .object({
    tone: z.enum(visualMaterialTones),
    exposure: z.coerce.number().min(visualMaterialExposureLimits.min).max(visualMaterialExposureLimits.max),
    overlayStrength: z.coerce.number().min(visualMaterialStrengthLimits.min).max(visualMaterialStrengthLimits.max),
    blurStrength: z.coerce.number().min(visualMaterialStrengthLimits.min).max(visualMaterialStrengthLimits.max),
    reduceTransparency: z.boolean(),
  })
  .strict()
  .transform((material) => normalizeVisualMaterialPreferences(material));
export const backgroundSceneConfigSchema = z
  .object({
    version: z.literal(4),
    fitMode: backgroundFitModeSchema,
    mode: backgroundModeSchema,
    fixedBackgroundId: z.string().nullable(),
    material: backgroundMaterialPreferencesSchema,
    switchTrigger: backgroundSwitchTriggerSchema,
    switchOrder: backgroundSwitchOrderSchema,
    switchIntervalMinutes: z.coerce.number().int().min(1).max(1440),
    crops: z.record(z.string(), backgroundCropSchema),
  })
  .strict();
export type BackgroundScene = z.infer<typeof backgroundSceneSchema>;
export type BackgroundSceneConfig = z.infer<typeof backgroundSceneConfigSchema>;
export type BackgroundScope = CanonicalBackgroundScope;

export type VisualBackgroundImage = {
  id: string;
  scene: BackgroundScene;
  fileName: string;
  url: string;
  fileKey: string;
  mimeType: string;
  fileSize: number;
  isDefault: boolean;
  createdAt?: string;
  community?: {
    shareId: string;
    state: "active" | "withdrawn";
    role: "community-copy" | "shared-source";
    canWithdraw: boolean;
  };
};

type VisualSettings = {
  visual: {
    backgrounds: Record<CanonicalBackgroundScene, BackgroundSceneConfig>;
  };
};

type ParsedBackgroundId = {
  scene: CanonicalBackgroundScene;
  scope: CanonicalBackgroundScope;
  storageScene: CanonicalBackgroundScene;
  storageScope: CanonicalBackgroundScope;
  fileName: string;
  filePath: string;
};

const emptyVisualSettings = (): VisualSettings => ({
  visual: {
    backgrounds: Object.fromEntries(visualBackgroundScenes.map((scene) => [scene, defaultVisualBackgroundConfig()])) as Record<
      CanonicalBackgroundScene,
      BackgroundSceneConfig
    >,
  },
});

function sceneDir(scene: CanonicalBackgroundScene, scope: CanonicalBackgroundScope) {
  return visualBackgroundDirectory(scene, scope);
}

function sceneUrl(scene: CanonicalBackgroundScene, scope: CanonicalBackgroundScope, fileName: string) {
  return `/settings/backgrounds/${scene}/${scope}/${encodeURIComponent(fileName)}`;
}

async function ensureBackgroundDirectories() {
  await Promise.all([
    ensurePrivateSettingsStorage(),
    ensureSystemSettingsDirectory(),
    ...visualBackgroundScenes.map((scene) => mkdir(sceneDir(scene, "system"), { recursive: true })),
  ]);
}

function readBackgroundConfig(input: unknown): BackgroundSceneConfig {
  return input === undefined
    ? backgroundSceneConfigSchema.parse(defaultVisualBackgroundConfig())
    : backgroundSceneConfigSchema.parse(input);
}

function currentVisualSettings(input: RawSystemSettingsFile | null | undefined): VisualSettings {
  const settings = emptyVisualSettings();
  for (const scene of visualBackgroundScenes) {
    settings.visual.backgrounds[scene] = readBackgroundConfig(
      input?.visual?.backgrounds?.[scene],
    );
  }
  return settings;
}

async function readVisualSettings() {
  await ensureBackgroundDirectories();
  const rawSettings = await readSystemSettingsFile();
  return currentVisualSettings(rawSettings);
}

function storageSceneNames(scene: CanonicalBackgroundScene): CanonicalBackgroundScene[] {
  return [scene, ...visualBackgroundScenes.filter((candidate) => candidate !== scene)];
}

async function scanBackgroundScope(scene: CanonicalBackgroundScene, scope: CanonicalBackgroundScope) {
  const images: VisualBackgroundImage[] = [];

  for (const storageScene of storageSceneNames(scene)) {
    const directory = sceneDir(storageScene, scope);
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    images.push(
      ...(await Promise.all(
        entries
          .filter((entry) => entry.isFile() && isBackgroundImageFile(entry.name))
          .sort((first, second) => first.name.localeCompare(second.name))
          .map(async (entry) => {
            const filePath = path.join(directory, entry.name);
            const fileStat = await stat(filePath);
            const fileKey = `${storageScene}/${scope}/${entry.name}`;
            return {
              id: fileKey,
              scene,
              fileName: entry.name,
              url: sceneUrl(storageScene, scope, entry.name),
              fileKey,
              mimeType: backgroundImageMimeType(entry.name),
              fileSize: fileStat.size,
              isDefault: false,
              createdAt: fileStat.birthtime.toISOString(),
            } satisfies VisualBackgroundImage;
          }),
      )),
    );
  }

  return images;
}

export async function listVisualBackgrounds(scene: BackgroundScene) {
  const settings = await readVisualSettings();
  const defaultImages = await scanBackgroundScope(scene, "default");
  const systemImages = await scanBackgroundScope(scene, "system");
  const list = [...defaultImages, ...systemImages];
  const config = settings.visual.backgrounds[scene];
  const configuredFixedExists = config.fixedBackgroundId ? list.some((image) => image.id === config.fixedBackgroundId) : false;
  const fixedBackgroundId = configuredFixedExists ? config.fixedBackgroundId : defaultImages[0]?.id ?? list[0]?.id ?? null;
  const normalizedConfig = {
    ...config,
    fixedBackgroundId,
  } satisfies BackgroundSceneConfig;

  return {
    scene,
    config: normalizedConfig,
    list: list.map((image) => ({ ...image, isDefault: image.id === fixedBackgroundId })),
  };
}

export function parseBackgroundId(id: string): ParsedBackgroundId {
  let decodedId: string;
  try {
    decodedId = decodeURIComponent(id);
  } catch {
    throw new Error("background not found");
  }

  const [sceneRaw, scopeRaw, ...fileNameParts] = decodedId.split("/");
  const scene = backgroundSceneSchema.parse(sceneRaw);
  const scope = backgroundScopeSchema.parse(scopeRaw);
  const storageScene = backgroundStorageScenePathSchema.parse(sceneRaw);
  const storageScope = backgroundScopeSchema.parse(scopeRaw);
  const fileName = fileNameParts.join("/");

  if (!fileName || fileName.includes("/") || fileName.includes("\\") || path.basename(fileName) !== fileName) {
    throw new Error("background not found");
  }

  return {
    scene,
    scope,
    storageScene,
    storageScope,
    fileName,
    filePath: path.join(sceneDir(storageScene, storageScope), fileName),
  };
}

export async function getVisualBackgroundFile(scene: CanonicalBackgroundScene, scope: CanonicalBackgroundScope, fileName: string) {
  const parsed = parseBackgroundId(`${scene}/${scope}/${fileName}`);
  const fileStat = await stat(parsed.filePath);
  if (!fileStat.isFile()) {
    throw new Error("background not found");
  }

  return {
    stream: createReadStream(parsed.filePath),
    mimeType: backgroundImageMimeType(parsed.fileName),
  };
}

export async function saveUploadedVisualBackground(input: { scene: BackgroundScene; fileName: string; mimeType: string; buffer: Buffer }) {
  validateBackgroundImage(input);

  const directory = sceneDir(input.scene, "system");
  const { fileName, filePath } = await writeBackgroundImage(directory, input);

  const fileStat = await stat(filePath);
  const fileKey = `${input.scene}/system/${fileName}`;
  return {
    id: fileKey,
    scene: input.scene,
    fileName,
    url: sceneUrl(input.scene, "system", fileName),
    fileKey,
    mimeType: input.mimeType,
    fileSize: fileStat.size,
    isDefault: false,
    createdAt: fileStat.birthtime.toISOString(),
  } satisfies VisualBackgroundImage;
}

async function assertBackgroundExists(id: string) {
  const parsed = parseBackgroundId(id);
  const fileStat = await stat(parsed.filePath).catch(() => null);
  if (!fileStat?.isFile()) {
    throw new Error("background not found");
  }
  return parsed;
}

export async function saveVisualBackgroundConfig(scene: BackgroundScene, input: BackgroundSceneConfig) {
  const config = backgroundSceneConfigSchema.parse(input);
  if (config.mode === "fixed" && !config.fixedBackgroundId) {
    throw new Error("invalid background config");
  }

  let fixedBackgroundId: string | null = null;
  if (config.fixedBackgroundId) {
    const fixedBackground = await assertBackgroundExists(config.fixedBackgroundId);
    if (fixedBackground.scope === "personal") {
      throw new Error("background not found");
    }
    fixedBackgroundId = `${fixedBackground.storageScene}/${fixedBackground.storageScope}/${fixedBackground.fileName}`;
  }

  return updateSystemSettingsFile((rawSettings) => {
    const savedConfig = {
      ...config,
      fixedBackgroundId,
    };
    rawSettings.visual = {
      ...rawSettings.visual,
      backgrounds: {
        ...currentVisualSettings(rawSettings).visual.backgrounds,
        [scene]: savedConfig,
      },
    };

    return {
      scene,
      config: savedConfig,
    };
  });
}

export async function setDefaultVisualBackground(id: string) {
  const parsed = await assertBackgroundExists(id);
  if (parsed.scope === "personal") {
    throw new Error("background not found");
  }
  const scene = parsed.scene;

  return updateSystemSettingsFile((rawSettings) => {
    const settings = currentVisualSettings(rawSettings);
    const config = {
      ...settings.visual.backgrounds[scene],
      mode: "fixed",
      fixedBackgroundId: `${parsed.storageScene}/${parsed.storageScope}/${parsed.fileName}`,
    };
    rawSettings.visual = {
      ...rawSettings.visual,
      backgrounds: {
        ...settings.visual.backgrounds,
        [scene]: config,
      },
    };

    return {
      id: config.fixedBackgroundId,
      scene,
      config,
      isDefault: true,
    };
  });
}

export function visualBackgroundError(error: unknown) {
  if (error instanceof z.ZodError) {
    return { status: 400, code: 40001, message: "invalid scene" };
  }

  const message = error instanceof Error ? error.message : String(error);
  if (message === "invalid file type") {
    return { status: 400, code: 40003, message };
  }
  if (message === "file too large") {
    return { status: 400, code: 40004, message };
  }
  if (message === "invalid background config") {
    return { status: 400, code: 40005, message };
  }
  if (/file too large|request body is too large|part exceeded/i.test(message)) {
    return { status: 400, code: 40004, message: "file too large" };
  }
  if (message === "background not found") {
    return { status: 404, code: 40401, message };
  }
  return { status: 500, code: 50001, message: "settings failed" };
}
