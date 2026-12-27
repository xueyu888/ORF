import { Check, Palette, RotateCcw } from "lucide-react";
import { useState } from "react";
import { Button } from "../../../components/ui";
import {
  hexColorSchema,
  type UserColorTheme,
  type UserDisplayPreferences,
  type UserDisplayPreferencesPatch,
} from "../../../domain/settings/personalPreferences";
import { useAppearanceMode } from "../../appearance/appearanceMode";
import { COLOR_THEME_PRESETS, deriveColorTheme } from "../../appearance/colorTheme";

type SaveDisplay = (patch: UserDisplayPreferencesPatch) => Promise<boolean>;

export function ColorThemePicker({ display, disabled, save }: {
  display: UserDisplayPreferences;
  disabled: boolean;
  save: SaveDisplay;
}) {
  const appearance = useAppearanceMode();
  const { theme, wallpaperEnabled } = display;
  const options = [...COLOR_THEME_PRESETS, { preset: "custom", label: "自定义" } as const];
  return (
    <section className="orf-theme-picker" aria-label="主题配色">
      <div className="orf-personal-settings-display-heading">
        <div><Palette size={16} />主题配色</div>
        <button type="button" className="orf-theme-reset" disabled={disabled}
          onClick={() => void save({ theme: { preset: "linear" } })}>
          <RotateCcw size={13} />恢复 Linear 默认
        </button>
      </div>
      <div className="orf-theme-grid">
        {options.map(({ preset, label }) => {
          const colors = deriveColorTheme({ ...theme, preset }, appearance);
          const selected = theme.preset === preset;
          return (
            <button key={preset} type="button" className="orf-theme-option" aria-pressed={selected}
              disabled={disabled} onClick={() => void save({ theme: { preset } })}>
              <span className="orf-theme-swatch" aria-hidden="true" style={{ background: colors.canvas }}>
                <span style={{ background: colors.panel }} />
                <i style={{ background: colors.accent }} />
              </span>
              {label}{selected && <Check size={14} />}
            </button>
          );
        })}
      </div>
      {theme.preset === "custom" && <CustomColors key={theme.accentColor + "/" + theme.baseTint}
        theme={theme} disabled={disabled} save={save} />}
      <label className="orf-personal-settings-setting-row">
        <span>显示背景壁纸<small className="orf-personal-settings-row-desc">关闭后保留壁纸与裁剪，登录页不受影响。</small></span>
        <input type="checkbox" className="orf-preference-switch" aria-label="显示背景壁纸"
          disabled={disabled} checked={wallpaperEnabled}
          onChange={event => void save({ wallpaperEnabled: event.target.checked })} />
      </label>
      <Button type="button" variant="secondary" disabled={disabled}
        onClick={() => void save({ theme: { preset: "linear" }, wallpaperEnabled: false })}>
        使用 Linear 默认纯色
      </Button>
    </section>
  );
}

const fields = [
  { key: "accentColor", label: "强调色", fallback: "#5e6ad2" },
  { key: "baseTint", label: "基底色调", fallback: "#808080" },
] as const;

function CustomColors({ theme, disabled, save }: { theme: UserColorTheme; disabled: boolean; save: SaveDisplay }) {
  const [draft, setDraft] = useState(theme);
  const valid = (value: string | null) => value === null || hexColorSchema.safeParse(value).success;
  const invalid = fields.some(({ key }) => !valid(draft[key]));
  const colors = deriveColorTheme(invalid ? theme : draft, useAppearanceMode());
  const patch = Object.fromEntries(fields.filter(({ key }) => draft[key] !== theme[key]).map(({ key }) => [key, draft[key]]));
  const apply = async () => {
    if (!await save({ theme: patch })) setDraft(theme);
  };
  return (
    <div className="orf-theme-custom">
      {fields.map(({ key, label, fallback }) => {
        const value = draft[key];
        const edit = (next: string | null) => setDraft(current => ({ ...current, [key]: next }));
        return (
          <div className="orf-theme-field" key={key}>
            <span>{label}</span>
            <input type="color" aria-label={label + "取色"} value={value && valid(value) ? value : fallback}
              disabled={disabled} onChange={event => edit(event.target.value)} />
            <input type="text" aria-label={label + " HEX"} value={value ?? ""} placeholder={fallback}
              spellCheck={false} aria-invalid={!valid(value)} disabled={disabled}
              onChange={event => edit(event.target.value.trim() || null)} />
            <button type="button" aria-label={"重置" + label} onClick={() => edit(null)} disabled={disabled}>
              <RotateCcw size={14} />
            </button>
          </div>
        );
      })}
      {invalid && <small role="alert">请输入 # 和六位十六进制颜色值，例如 #5e6ad2。</small>}
      <div className="orf-theme-sample" style={{ background: colors.canvas }}>
        <span style={{ background: colors.panel, color: colors.primary }}>
          <b style={{ background: colors.accent, color: colors.onAccent }}>主按钮</b>
          <span style={{ background: colors.selected, color: colors.link }}>已选中</span>
          <u style={{ color: colors.link }}>查看详情</u>
        </span>
      </div>
      <Button type="button" variant="primary" disabled={disabled || invalid || !Object.keys(patch).length}
        onClick={() => void apply()}>应用自定义配色</Button>
    </div>
  );
}
