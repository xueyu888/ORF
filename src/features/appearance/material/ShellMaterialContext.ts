import type { deriveColorTheme } from "../colorTheme";
import { createContext, useContext } from "react";
import type { MaterialViewportSize } from "./backgroundViewport";
import type { PersistentMaterialRole } from "./materialTokens";

type ShellMaterialEnvironment = {
  viewports: Record<PersistentMaterialRole, MaterialViewportSize> & {
    window: MaterialViewportSize;
    frame: MaterialViewportSize;
    sidebar: MaterialViewportSize;
  };
  colors: ReturnType<typeof deriveColorTheme>;
  wallpaperEnabled: boolean;
  highContrast: boolean;
  unfocused: boolean;
  mobileWeb: boolean;
};

export const ShellMaterialContext = createContext<ShellMaterialEnvironment | null>(null);

export function useShellMaterialEnvironment() {
  const environment = useContext(ShellMaterialContext);
  if (!environment) throw new Error("Shell material requires AppShell");
  return environment;
}
