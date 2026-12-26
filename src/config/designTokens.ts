import type { AppearanceMode } from "../features/appearance/appearanceMode";

export const designTokens = {
  color: {
    avatarText: "#182128",
  },
  palette: {
    avatar: ["#39b8c8", "#a77be8", "#f5a85b", "#60a5fa", "#f06f9a", "#67c78f"],
  },
} as const;

export function applyDesignTokens(appearanceMode: AppearanceMode = "light", root: HTMLElement = document.documentElement) {
  root.setAttribute("data-orf-appearance", appearanceMode);
  root.style.colorScheme = appearanceMode;
}
