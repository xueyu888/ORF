import assert from "node:assert/strict";
import test from "node:test";
import { backgroundAnalysisWorkerSupported } from "../src/features/appearance/material/backgroundAnalyzer";

const RuntimeWorker = class {} as unknown as typeof Worker;
const RuntimeOffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

test("background material analysis uses workers only in supported interactive browser runtimes", () => {
  assert.equal(
    backgroundAnalysisWorkerSupported({
      navigator: { webdriver: false },
      offscreenCanvas: RuntimeOffscreenCanvas,
      worker: RuntimeWorker,
    }),
    true,
  );
  assert.equal(
    backgroundAnalysisWorkerSupported({
      navigator: { webdriver: false },
      offscreenCanvas: undefined,
      worker: RuntimeWorker,
    }),
    false,
  );
  assert.equal(
    backgroundAnalysisWorkerSupported({
      navigator: { webdriver: true },
      offscreenCanvas: RuntimeOffscreenCanvas,
      worker: RuntimeWorker,
    }),
    false,
  );
});

import { defaultVisualMaterialPreferences } from "../src/domain/settings/visualBackgrounds";
import { type BackgroundAnalysis, neutralBackgroundAnalysis } from "../src/features/appearance/material/backgroundAnalyzer";
import { COLOR_THEME_PRESETS, contrastRatio, deriveColorTheme, mixColor } from "../src/features/appearance/colorTheme";
import { deriveAdaptiveMaterial, deriveShellScrimMaterial, deriveWorkspaceContentOpacity } from "../src/features/appearance/material/materialPolicy";
import { persistentMaterialRoles } from "../src/features/appearance/material/materialTokens";

const adaptiveInput = {
  analysis: neutralBackgroundAnalysis,
  appearance: "light",
  capabilities: { backdropFilter: true, highContrast: false },
  hasBackground: true,
  preferences: defaultVisualMaterialPreferences,
  role: "topbar",
} as const;

test("automatic material protects foreground polarity on light and dark backgrounds", () => {
  for (const role of persistentMaterialRoles) {
    for (const appearance of ["light", "dark"] as const) {
      const samples = [0, 1].map((luminance) => deriveAdaptiveMaterial({
        ...adaptiveInput,
        role,
        appearance,
        analysis: { ...neutralBackgroundAnalysis, luminanceP10: luminance, luminanceP50: luminance, luminanceP90: luminance },
      }));
      const lightText = appearance === "dark";
      for (const sample of samples) {
        assert.equal(sample.backdropTone, lightText ? "soft-dark" : "soft-light");
      }
      const [black, white] = samples;
      assert.ok(lightText ? white.tintOpacity > black.tintOpacity : black.tintOpacity > white.tintOpacity);
    }
  }
});

// Rounded Worker measurements for sidebar-character-guide-bg.png and zhongjingdehuahai.png,
// followed by the reference percentiles from the visual review.
const normalWallpapers = [
  { luminanceP10: 0.064, luminanceP50: 0.612, luminanceP90: 0.891, complexity: 0.741 },
  { luminanceP10: 0.028, luminanceP50: 0.376, luminanceP90: 0.805, complexity: 0.644 },
  { luminanceP10: 0.06, luminanceP50: 0.28, luminanceP90: 0.62, complexity: 0.5 },
  { luminanceP10: 0.15, luminanceP50: 0.45, luminanceP90: 0.78, complexity: 0.5 },
];

test("ordinary wallpaper stays visible and exposure continuously thins the single tint", () => {
  for (const sample of normalWallpapers) {
    for (const appearance of ["light", "dark"] as const) {
      const input = { ...adaptiveInput, appearance, analysis: { ...neutralBackgroundAnalysis, ...sample } };
      const topbar = deriveAdaptiveMaterial({ ...input, role: "topbar" });
      assert.ok(topbar.tintOpacity >= 0.34 && topbar.tintOpacity <= 0.46);
      for (const role of persistentMaterialRoles) {
        const samples = [0, 0.5, 1].map((exposure) => deriveAdaptiveMaterial({
          ...input, role, preferences: { ...input.preferences, exposure },
        }));
        const [quiet, middle, vivid] = samples;
        assert.ok(quiet.tintOpacity > middle.tintOpacity && middle.tintOpacity > vivid.tintOpacity);
        assert.ok(quiet.tintOpacity - vivid.tintOpacity > 0.08);
      }
    }
  }
});

function luminance(rgb: readonly number[]) {
  const [r, g, b] = rgb.map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test("solid white and black wallpaper protect primary text even at maximum exposure, without shadows", () => {
  for (const { role, appearance, level, foreground } of [
    { role: "topbar", appearance: "dark", level: 1, foreground: [247, 248, 248] },
    { role: "topbar", appearance: "light", level: 0, foreground: [20, 21, 25] },
  ] as const) {
    const channel = 255 * level;
    const analysis: BackgroundAnalysis = {
      ...neutralBackgroundAnalysis, luminanceP10: level, luminanceP50: level, luminanceP90: level,
      tintRgb: [channel, channel, channel], saturation: 0, complexity: 0,
    };
    let previous = 1;
    for (const exposure of [0, 0.5, 0.64, 1]) {
      const { tintOpacity, tintColor } = deriveAdaptiveMaterial({
        ...adaptiveInput, role, appearance, analysis, preferences: { ...adaptiveInput.preferences, exposure },
      });
      assert.ok(tintOpacity < previous);
      previous = tintOpacity;
      const tint = tintColor.match(/\d+/g)!.map(Number);
      const bg = luminance(tint.map((c) => c * tintOpacity + channel * (1 - tintOpacity)));
      const fg = luminance(foreground);
      assert.ok((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5);
    }
  }
});

test("extreme local contrast only changes automatic tint, never the shadow or blur controls", () => {
  const sample = (p90: number) => deriveAdaptiveMaterial({
    ...adaptiveInput, appearance: "dark", analysis: { ...neutralBackgroundAnalysis, luminanceP90: p90 },
  });
  const normal = sample(0.68);
  assert.equal(normal.tintOpacity, sample(0.6).tintOpacity);
  assert.ok(sample(0.9).tintOpacity > normal.tintOpacity);
  assert.equal("shadowOpacity" in sample(0.9), false);

  const lightTint = (p10: number, p50: number) => deriveAdaptiveMaterial({
    ...adaptiveInput, role: "topbar", analysis: { ...neutralBackgroundAnalysis, luminanceP10: p10, luminanceP50: p50 },
  }).tintOpacity;
  assert.equal(lightTint(0, 0.55), lightTint(0.14, 0.55));
  assert.equal(lightTint(0.14, 0.3), lightTint(0.2, 0.3));
  assert.ok(lightTint(0, 0.3) > lightTint(0.14, 0.3));

  for (const tone of ["soft-light", "soft-dark"] as const) {
    const manual = deriveAdaptiveMaterial({ ...adaptiveInput, preferences: { ...adaptiveInput.preferences, tone } });
    assert.equal(manual.backdropTone, tone);
    assert.equal("shadowOpacity" in manual, false);
  }
  const off = deriveAdaptiveMaterial({
    ...adaptiveInput, role: "topbar", preferences: { ...adaptiveInput.preferences, overlayStrength: 0 },
  });
  assert.equal(off.tintOpacity, 0);
  assert.equal("shadowOpacity" in off, false);
  assert.equal(off.blurRadius, deriveAdaptiveMaterial({ ...adaptiveInput, role: "topbar" }).blurRadius);
});

test("dense workspace content protects readability and honors transparency preferences", () => {
  const opacity = (settings: Partial<typeof defaultVisualMaterialPreferences>, highContrast = false) =>
    deriveWorkspaceContentOpacity({ ...defaultVisualMaterialPreferences, ...settings }, highContrast);
  assert.ok(Math.abs(opacity({}) - 0.945) < 1e-6);
  assert.equal(opacity({ overlayStrength: 0 }), 0.66);
  assert.equal(opacity({ exposure: 0 }), 0.98);
  assert.equal(opacity({ overlayStrength: 0, reduceTransparency: true }), 1);
  assert.equal(opacity({ overlayStrength: 0 }, true), 1);
});

test("frame protects both text levels at either wallpaper extreme and honors historical controls", () => {
  for (const appearance of ["light", "dark"] as const) {
    for (const { preset } of COLOR_THEME_PRESETS) {
      const colors = deriveColorTheme({ preset, accentColor: null, baseTint: null }, appearance);
      const frame = (preferences: Partial<typeof defaultVisualMaterialPreferences>, high = false) =>
        deriveShellScrimMaterial({ ...defaultVisualMaterialPreferences, ...preferences }, colors, high);
      assert.deepEqual(frame({}), { opacity: 0.84, saturation: 0.65 });
      assert.deepEqual(frame({ tone: "soft-dark", blurStrength: 0 }), frame({}));
      assert.equal(frame({ exposure: 0 }).saturation, 0.45);
      assert.equal(frame({ exposure: 1 }).saturation, 0.92);
      assert.equal(frame({ reduceTransparency: true }).opacity, 1);
      assert.equal(frame({}, true).opacity, 1);
      const { opacity } = frame({ overlayStrength: 0 });
      assert.ok(opacity < frame({}).opacity);
      for (const extreme of ["#000000", "#ffffff"]) {
        const surface = mixColor(extreme, colors.canvas, opacity);
        for (const foreground of [colors.primary, colors.secondary]) {
          assert.ok(contrastRatio(surface, foreground) >= 4.5, [appearance, preset, surface, foreground].join(" "));
        }
      }
    }
  }
});

test("preset and custom colors keep buttons, hover states and links readable", () => {
  const samples = ["#777777", "#facc15", "#312e81", "#000000", "#ffffff"];
  for (const appearance of ["light", "dark"] as const) {
    const themes = [
      ...COLOR_THEME_PRESETS.map(({ preset }) => ({ preset, accentColor: null, baseTint: null })),
      ...samples.flatMap(accentColor => samples.map(baseTint => ({ preset: "custom" as const, accentColor, baseTint }))),
    ];
    for (const theme of themes) {
      const c = deriveColorTheme(theme, appearance);
      for (const bg of [c.accent, c.hover]) assert.ok(contrastRatio(c.onAccent, bg) >= 4.5);
      for (const bg of [c.canvas, c.panel, c.selected]) {
        for (const link of [c.link, c.linkHover]) assert.ok(contrastRatio(link, bg) >= 4.5);
      }
      assert.ok(Object.keys(c.variables).every(key => key.startsWith("--orf-seed-")));
    }
  }
});
