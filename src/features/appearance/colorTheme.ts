import type { AppearanceMode, UserColorTheme } from "../../domain/settings/personalPreferences";

export const COLOR_THEME_PRESETS = [
  { preset: "linear", label: "Linear 经典", accentColor: "#5e6ad2", darkAccentColor: "#5e6ad2", baseTint: "#808080" },
  { preset: "graphite", label: "极简石墨", accentColor: "#52525b", darkAccentColor: "#a1a1aa", baseTint: "#71717a" },
  { preset: "ocean", label: "海湾清蓝", accentColor: "#2563eb", darkAccentColor: "#4f8df7", baseTint: "#509de6" },
  { preset: "forest", label: "森林松绿", accentColor: "#15803d", darkAccentColor: "#2eb67d", baseTint: "#44a97c" },
  { preset: "amber", label: "暖纸琥珀", accentColor: "#b45309", darkAccentColor: "#e08b36", baseTint: "#f5ac50" },
  { preset: "violet", label: "星夜紫晶", accentColor: "#6d28d9", darkAccentColor: "#8b6df6", baseTint: "#9c77ed" },
] as const;

const white = "#ffffff";
const black = "#000000";
const ink = "#111216";
const minimumContrast = 4.5;

function channel(hex: string, start: number) {
  return Number.parseInt(hex.slice(start, start + 2), 16);
}

// Contrast is evaluated after sRGB compositing and 8-bit quantization.
export function mixColor(a: string, b: string, amount: number) {
  return "#" + [1, 3, 5].map(index => {
    const value = channel(a, index) * (1 - amount) + channel(b, index) * amount;
    return Math.round(value).toString(16).padStart(2, "0");
  }).join("");
}

export function relativeLuminance(hex: string) {
  function linear(index: number) {
    const c = channel(hex, index) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  return linear(1) * 0.2126 + linear(3) * 0.7152 + linear(5) * 0.0722;
}

export function contrastRatio(a: string, b: string) {
  const x = relativeLuminance(a);
  const y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function buttonForeground(accent: string) {
  const light = contrastRatio(accent, white);
  const dark = contrastRatio(accent, ink);
  if (light >= dark && light >= minimumContrast) return white;
  if (dark >= minimumContrast) return ink;
  // White and pure black cannot both fall below 4.5 on an opaque sRGB color.
  return black;
}

function buttonHover(accent: string, foreground: string) {
  const darker = mixColor(accent, black, 0.12);
  if (darker !== accent && contrastRatio(darker, foreground) >= minimumContrast) return darker;
  return mixColor(accent, white, 0.12);
}

// Move only as far as necessary towards the safe end of the tonal range.
// Leave a small margin for browser rounding of translucent selection layers.
function readableLink(color: string, target: string, backgrounds: string[]) {
  const readable = (candidate: string) => backgrounds.every(bg => contrastRatio(candidate, bg) >= minimumContrast + 0.15);
  if (readable(color)) return color;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2;
    if (readable(mixColor(color, target, mid))) high = mid;
    else low = mid;
  }
  return mixColor(color, target, high);
}

export function deriveColorTheme(theme: UserColorTheme, appearance: AppearanceMode) {
  const dark = appearance === "dark";
  const custom = theme.preset === "custom";
  const linear = COLOR_THEME_PRESETS[0];
  const preset = COLOR_THEME_PRESETS.find(item => item.preset === theme.preset) ?? linear;
  const presetAccent = dark ? preset.darkAccentColor : preset.accentColor;
  const accent = custom && theme.accentColor ? theme.accentColor.toLowerCase() : presetAccent;
  const tint = custom ? theme.baseTint : preset === linear ? null : preset.baseTint;
  const baseCanvas = dark ? "#08090a" : "#f3f4f6";
  const basePanel = dark ? "#121316" : white;
  const canvas = tint ? mixColor(baseCanvas, tint, 0.06) : baseCanvas;
  const panel = tint ? mixColor(basePanel, tint, 0.04) : basePanel;
  const primary = dark ? "#f7f8f8" : "#141519";
  const secondary = dark ? "#c8ccd4" : "#484e5a";
  const onAccent = buttonForeground(accent);
  const classic = accent === linear.accentColor;
  const hover = classic ? (dark ? "#505cc6" : "#4c58c0") : buttonHover(accent, onAccent);

  // Cover both the regular selected row and the stronger high-contrast hover.
  const selected = mixColor(panel, accent, dark ? 0.15 : 0.09);
  const backgrounds = [panel, canvas, selected,
    mixColor(panel, primary, 0.08), mixColor(canvas, primary, 0.08),
    mixColor(panel, accent, 0.18), mixColor(canvas, accent, 0.18)];
  const target = dark ? white : black;
  const link = readableLink(classic ? (dark ? "#94a0ff" : "#4955be") : accent, target, backgrounds);
  const linkHover = classic
    ? readableLink(dark ? "#b2bbff" : "#3b46a8", target, backgrounds)
    : mixColor(link, target, 0.18);

  const variables: Record<string, string> = {
    "--orf-seed-canvas": canvas,
    "--orf-seed-panel": panel,
    "--orf-seed-accent": accent,
    "--orf-seed-hover": hover,
    "--orf-seed-on-accent": onAccent,
    "--orf-seed-link": link,
    "--orf-seed-link-hover": linkHover,
  };
  return { canvas, panel, selected, accent, hover, onAccent, link, linkHover, primary, secondary, variables };
}
