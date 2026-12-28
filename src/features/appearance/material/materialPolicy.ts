import { contrastRatio, mixColor, type deriveColorTheme } from "../colorTheme";
import type { AppearanceMode } from "../appearanceMode";
import type { VisualMaterialPreferences } from "../../../domain/settings/visualBackgrounds";
import type { BackgroundAnalysis } from "./backgroundAnalyzer";
import type { AdaptiveMaterial, PersistentMaterialRole } from "./materialTokens";

export type MaterialCapabilities = {
  backdropFilter: boolean;
  highContrast: boolean;
};

type MaterialPolicyInput = {
  analysis: BackgroundAnalysis;
  appearance: AppearanceMode;
  capabilities: MaterialCapabilities;
  hasBackground: boolean;
  preferences: VisualMaterialPreferences;
  role: PersistentMaterialRole;
  unfocused?: boolean;
};

type RoleMaterialParameters = {
  opacityAtMidExposure: number;
  protectedOpacity: number;
  opacityExposureResponse: number;
  opacityComplexityResponse: number;
  blur: number;
  blurMin: number;
  blurMax: number;
  blurComplexityResponse: number;
  blurExposureResponse: number;
  unfocusedOffset: number;
  darkToneOffset: number;
};

const roleParameters: Record<PersistentMaterialRole, RoleMaterialParameters> = {
  topbar: {
    opacityAtMidExposure: 0.38,
    protectedOpacity: 0.72,
    opacityExposureResponse: 0.16,
    opacityComplexityResponse: 0.04,
    blur: 18,
    blurMin: 12,
    blurMax: 30,
    blurComplexityResponse: 9,
    blurExposureResponse: 3,
    unfocusedOffset: 0.045,
    darkToneOffset: 0.02,
  },
  workspace: {
    opacityAtMidExposure: 0.28,
    protectedOpacity: 0.64,
    opacityExposureResponse: 0.21,
    opacityComplexityResponse: 0.1,
    blur: 17,
    blurMin: 12,
    blurMax: 30,
    blurComplexityResponse: 9,
    blurExposureResponse: 3,
    unfocusedOffset: 0.045,
    darkToneOffset: 0.035,
  },
};

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function deriveWorkspaceContentOpacity(preferences: VisualMaterialPreferences, highContrast: boolean) {
  if (preferences.reduceTransparency || highContrast) return 1;
  // Only the translucent part of a dense surface follows the wallpaper controls.
  // Keep the full slider responsive, including the first quarter at normal exposure.
  const strength = 0.66 + 0.285 * preferences.overlayStrength;
  return clamp(strength + (0.64 - preferences.exposure) * 0.14, 0.66, 0.98);
}

type FrameColors = Pick<ReturnType<typeof deriveColorTheme>, "canvas" | "primary" | "secondary">;

// Bound the whole image, including small bright/dark patches missed by percentile sampling.
// Search in rendered sRGB and reserve a little headroom for compositor quantization.
export function deriveShellScrimMaterial(
  preferences: VisualMaterialPreferences,
  colors: FrameColors,
  highContrast: boolean,
) {
  const { canvas, primary, secondary } = colors;
  const { overlayStrength, exposure } = preferences;
  if (highContrast || preferences.reduceTransparency) return { opacity: 1, saturation: 0 };
  const extreme = contrastRatio(primary, "#ffffff") < contrastRatio(primary, "#000000") ? "#ffffff" : "#000000";
  let low = 0;
  let high = 1;
  for (let step = 0; step < 10; step++) {
    const mid = (low + high) / 2;
    const surface = mixColor(extreme, canvas, mid);
    if (Math.min(contrastRatio(surface, primary), contrastRatio(surface, secondary)) >= 4.65) high = mid;
    else low = mid;
  }
  const opacity = high + (Math.max(0.84, high) - high) * overlayStrength;
  const saturation = exposure <= 0.64
    ? 0.45 + exposure * (0.2 / 0.64)
    : 0.65 + (exposure - 0.64) * 0.75;
  return { opacity, saturation };
}

function mixChannel(base: number, environment: number, amount: number) {
  return Math.round(base + (environment - base) * amount);
}

function backdropTone(input: MaterialPolicyInput): AdaptiveMaterial["backdropTone"] {
  if (input.preferences.tone !== "auto") return input.preferences.tone;
  return input.appearance === "dark" ? "soft-dark" : "soft-light";
}

// Linear luminance percentiles are not encoded RGB values. A small bright or dark
// patch should have much less influence than a predominantly mismatched image.
function contrastProtection(tone: AdaptiveMaterial["backdropTone"], analysis: BackgroundAnalysis) {
  const { luminanceP10, luminanceP50, luminanceP90 } = analysis;
  const dark = tone === "soft-dark";
  const median = dark ? (luminanceP50 - 0.38) / 0.52 : (0.62 - luminanceP50) / 0.52;
  const tail = dark
    ? (luminanceP90 - 0.68) / 0.32
    : (0.14 - luminanceP10) / 0.14 * clamp((0.55 - luminanceP50) / 0.25, 0, 1);
  return 0.8 * clamp(median, 0, 1) ** 4 + 0.2 * clamp(tail, 0, 1) ** 2;
}

export function deriveAdaptiveMaterial(input: MaterialPolicyInput): AdaptiveMaterial {
  const role = roleParameters[input.role];
  const tone = backdropTone(input);
  const exposure = clamp(input.preferences.exposure, 0, 1);
  const overlayStrength = clamp(input.preferences.overlayStrength, 0, 1);
  const blurStrength = clamp(input.preferences.blurStrength, 0, 1);
  const environmentStrength = clamp(
    0.1 + exposure * 0.24 + input.analysis.saturation * 0.08,
    0.12,
    0.38,
  );
  const baseRgb = tone === "soft-dark" ? [18, 19, 22] as const : [255, 255, 255] as const;
  const protection = input.preferences.tone === "auto" ? contrastProtection(tone, input.analysis) : 0;
  // Keep the OKLab-derived hue, but don't let neutral white lighten a protective
  // dark tint (or neutral black darken a light tint) on a reversed background.
  const environment = input.analysis.tintRgb;
  const neutral = tone === "soft-dark" ? Math.min(...environment) : Math.max(...environment) - 255;
  const tintRgb = baseRgb.map((channel, index) =>
    mixChannel(channel, environment[index] - neutral * protection, environmentStrength));
  const tintColor = `rgb(${tintRgb[0]} ${tintRgb[1]} ${tintRgb[2]})`;
  const mustReduce = input.preferences.reduceTransparency || input.capabilities.highContrast;
  const fallback = !input.hasBackground || !input.capabilities.backdropFilter;
  const transparency = mustReduce ? "reduced" as const : fallback ? "fallback" as const : "adaptive" as const;

  if (transparency !== "adaptive") {
    return {
      backdropTone: tone,
      tintColor,
      tintOpacity: mustReduce ? 0.97 : 0.92 * overlayStrength,
      blurRadius: 0,
      saturation: 1,
      transparency,
    };
  }

  const normalOpacity = role.opacityAtMidExposure
    + (0.5 - exposure) * role.opacityExposureResponse
    + input.analysis.complexity * role.opacityComplexityResponse
    + (tone === "soft-dark" ? role.darkToneOffset : 0)
    + (input.unfocused ? role.unfocusedOffset : 0);
  // Interpolate rather than clamping at a ceiling so exposure remains effective
  // even at the extremes. Overlay strength scales the single resulting tint.
  const protectedOpacity = role.protectedOpacity - exposure * 0.04;
  const tintOpacity = (normalOpacity + (protectedOpacity - normalOpacity) * protection) * overlayStrength;
  const adaptiveBlurRadius = clamp(
    role.blur
      + input.analysis.complexity * role.blurComplexityResponse
      - exposure * role.blurExposureResponse,
    role.blurMin,
    role.blurMax,
  );

  return {
    backdropTone: tone,
    tintColor,
    tintOpacity,
    blurRadius: adaptiveBlurRadius * blurStrength,
    saturation: clamp(1.04 + input.analysis.saturation * 0.18, 1.04, 1.2),
    transparency,
  };
}
