import type { CSSProperties } from "react";
import { VisualBackgroundSlot } from "../../../components/VisualBackgroundSlot";
import type { VisualBackgroundCrop, VisualMaterialPreferences } from "../../../domain/settings/visualBackgrounds";
import type { deriveColorTheme } from "../colorTheme";
import { deriveShellScrimMaterial } from "./materialPolicy";

type ShellBackdropProps = {
  imageUrl: string;
  crop: VisualBackgroundCrop;
  preferences: VisualMaterialPreferences;
  colors: ReturnType<typeof deriveColorTheme>;
  highContrast: boolean;
};

export function ShellBackdrop({ imageUrl, crop, preferences, colors, highContrast }: ShellBackdropProps) {
  const { opacity, saturation } = deriveShellScrimMaterial(preferences, colors, highContrast);
  return (
    <div className="orf-shell-backdrop" aria-hidden="true" style={{ "--orf-shell-saturation": saturation } as CSSProperties}>
      {opacity < 1 && <VisualBackgroundSlot frameClassName="orf-shell-image" imageUrl={imageUrl} crop={crop} />}
      <span className="orf-shell-scrim" style={{ opacity }} />
    </div>
  );
}
