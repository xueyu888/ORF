import { z } from "zod";

export const appearanceModeSchema = z.enum(["dark", "light"]);
export const displayDensitySchema = z.enum(["compact", "default", "comfortable"]);
export const displayContrastSchema = z.enum(["default", "high"]);
export const displayPreferenceLimits = {
  contentFontSize: { max: 28, min: 13 },
  interfaceFontSize: { max: 22, min: 12 },
  workbenchZoomLevel: { max: 4, min: -2, shortcutStep: 1, step: 0.25 },
} as const;
export const sidebarLayoutLimits = {
  expandedWidthPx: { default: 232, max: 560, min: 220 },
} as const;
export const workbenchZoomLevelSchema = z.coerce.number().finite()
  .min(displayPreferenceLimits.workbenchZoomLevel.min)
  .max(displayPreferenceLimits.workbenchZoomLevel.max)
  .transform(quantizeWorkbenchZoomLevel);
export const interfaceFontSizeSchema = z.coerce.number().int()
  .min(displayPreferenceLimits.interfaceFontSize.min)
  .max(displayPreferenceLimits.interfaceFontSize.max);
export const contentFontSizeSchema = z.coerce.number().int()
  .min(displayPreferenceLimits.contentFontSize.min)
  .max(displayPreferenceLimits.contentFontSize.max);
export const sidebarWidthSchema = z.coerce.number().int()
  .min(sidebarLayoutLimits.expandedWidthPx.min)
  .max(sidebarLayoutLimits.expandedWidthPx.max);

export type AppearanceMode = z.infer<typeof appearanceModeSchema>;
export type DisplayDensity = z.infer<typeof displayDensitySchema>;
export type DisplayContrast = z.infer<typeof displayContrastSchema>;
export const defaultUserAppearanceMode: AppearanceMode = "dark";
export const colorThemePresetSchema = z.enum([
  "linear",
  "graphite",
  "ocean",
  "forest",
  "amber",
  "violet",
  "custom",
]);
export type ColorThemePreset = z.infer<typeof colorThemePresetSchema>;
export const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const userColorThemeSchema = z.object({
  preset: colorThemePresetSchema,
  accentColor: hexColorSchema.nullable(),
  baseTint: hexColorSchema.nullable(),
});
export type UserColorTheme = z.infer<typeof userColorThemeSchema>;

export const defaultDisplayControls = {
  contentFontSize: 14,
  contrast: "default",
  density: "default",
  interfaceFontSize: 14,
  workbenchZoomLevel: 0,
} as const;
export const defaultUserDisplayPreferences = {
  ...defaultDisplayControls,
  theme: { preset: "linear", accentColor: null, baseTint: null },
  wallpaperEnabled: true,
} as const satisfies UserDisplayPreferences;

export const userDisplayPreferencesSchema = z.object({
  contentFontSize: contentFontSizeSchema,
  contrast: displayContrastSchema,
  density: displayDensitySchema,
  interfaceFontSize: interfaceFontSizeSchema,
  theme: userColorThemeSchema,
  wallpaperEnabled: z.boolean(),
  workbenchZoomLevel: workbenchZoomLevelSchema,
});
export type UserDisplayPreferences = z.infer<typeof userDisplayPreferencesSchema>;

export const userDisplayPreferencesPatchSchema = userDisplayPreferencesSchema.partial().extend({
  theme: userColorThemeSchema.partial().optional(),
});
export type UserDisplayPreferencesPatch = z.infer<typeof userDisplayPreferencesPatchSchema>;

function readDisplayField<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  if (value === undefined) return fallback;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

export function normalizeUserDisplayPreferences(input: unknown): UserDisplayPreferences {
  const stored = input as UserDisplayPreferencesPatch | null | undefined;
  const defaults = defaultUserDisplayPreferences;
  const fields = userDisplayPreferencesSchema.shape;
  const theme = userColorThemeSchema.shape;
  return {
    contentFontSize: readDisplayField(fields.contentFontSize, stored?.contentFontSize, defaults.contentFontSize),
    contrast: readDisplayField(fields.contrast, stored?.contrast, defaults.contrast),
    density: readDisplayField(fields.density, stored?.density, defaults.density),
    interfaceFontSize: readDisplayField(fields.interfaceFontSize, stored?.interfaceFontSize, defaults.interfaceFontSize),
    theme: {
      preset: readDisplayField(theme.preset, stored?.theme?.preset, defaults.theme.preset),
      accentColor: readDisplayField(theme.accentColor, stored?.theme?.accentColor, defaults.theme.accentColor),
      baseTint: readDisplayField(theme.baseTint, stored?.theme?.baseTint, defaults.theme.baseTint),
    },
    wallpaperEnabled: readDisplayField(fields.wallpaperEnabled, stored?.wallpaperEnabled, defaults.wallpaperEnabled),
    workbenchZoomLevel: readDisplayField(fields.workbenchZoomLevel, stored?.workbenchZoomLevel, defaults.workbenchZoomLevel),
  };
}

export function mergeUserDisplayPreferences(
  current: UserDisplayPreferences,
  patch: UserDisplayPreferencesPatch,
): UserDisplayPreferences {
  return userDisplayPreferencesSchema.parse({
    ...current,
    ...patch,
    theme: { ...current.theme, ...patch.theme },
  });
}

export function normalizeSidebarWidth(input: unknown) {
  const parsed = sidebarWidthSchema.safeParse(input);
  return parsed.success ? parsed.data : sidebarLayoutLimits.expandedWidthPx.default;
}

export function quantizeWorkbenchZoomLevel(value: number) {
  const { max, min, step } = displayPreferenceLimits.workbenchZoomLevel;
  const clamped = Math.max(min, Math.min(max, value));
  return Math.round(clamped / step) * step;
}
