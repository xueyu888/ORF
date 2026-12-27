import { Check, ChevronDown, Palette, Pipette, RotateCcw } from "lucide-react";
import { useId, useState } from "react";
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
        {COLOR_THEME_PRESETS.map(({ preset, label }) => {
          const colors = deriveColorTheme({ ...theme, preset }, appearance);
          const selected = theme.preset === preset;
          return (
            <button key={preset} type="button" className="orf-theme-option" aria-pressed={selected}
              disabled={disabled} onClick={() => void save({ theme: { preset } })}>
              <span className="orf-theme-swatch" aria-hidden="true" style={{ background: colors.canvas }}>
                <i style={{ background: colors.accent }} />
                <span style={{ background: colors.panel, color: colors.primary }}>
                  <i style={{ background: colors.accent }} />
                </span>
              </span>
              <span>{label}{selected && <Check size={14} />}</span>
            </button>
          );
        })}
      </div>
      <CustomColors theme={theme} disabled={disabled} save={save} />
      <div className="orf-theme-wallpaper">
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
      </div>
    </section>
  );
}

const fields = [
  { key: "accentColor", label: "强调色" },
  { key: "baseTint", label: "基底色调" },
] as const;
const quickAccents = [
  { label: "靛蓝", color: COLOR_THEME_PRESETS[0].accentColor },
  { label: "海蓝", color: "#2563eb" },
  { label: "湖青", color: "#0891b2" },
  { label: "松绿", color: "#059669" },
  { label: "琥珀", color: "#d97706" },
  { label: "珊瑚", color: "#ea580c" },
  { label: "玫红", color: "#db2777" },
  { label: "紫晶", color: "#9333ea" },
];

type ColorEdits = Partial<Pick<UserColorTheme, "accentColor" | "baseTint">>;

function CustomColors({ theme, disabled, save }: { theme: UserColorTheme; disabled: boolean; save: SaveDisplay }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState<ColorEdits>({});
  const draft: UserColorTheme = { ...theme, ...edits, preset: "custom" };
  const valid = (value: string | null) => value === null || hexColorSchema.safeParse(value).success;
  const invalid = fields.some(({ key }) => !valid(draft[key]));
  const colors = deriveColorTheme(invalid ? theme : draft, useAppearanceMode());
  const active = theme.preset === "custom";
  const patch: Partial<UserColorTheme> = active ? {} : { preset: "custom" };
  for (const { key } of fields) {
    if (draft[key] !== theme[key]) patch[key] = draft[key];
  }
  const edit = (key: keyof ColorEdits, value: string | null) => setEdits(current => ({ ...current, [key]: value }));
  const apply = async () => {
    if (await save({ theme: patch })) setEdits({});
  };
  return (
    <div>
      <button type="button" className="orf-theme-custom-toggle" data-selected={active}
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <Pipette size={15} />自定义配色
        {active && <Check size={14} aria-label="已应用" />}
        <ChevronDown size={16} />
      </button>
      <div id={id} className="orf-theme-custom" hidden={!open}>
        <div className="orf-theme-quick" role="group" aria-label="快捷强调色">
          {quickAccents.map(({ label, color }) => (
            <button key={color} type="button" aria-label={label} title={label + " " + color}
              aria-pressed={draft.accentColor?.toLowerCase() === color} disabled={disabled}
              onClick={() => edit("accentColor", color)}>
              <span style={{ background: color }} />
            </button>
          ))}
        </div>
        {fields.map(({ key, label }) => {
          const value = draft[key];
          const fallback = COLOR_THEME_PRESETS[0][key];
          return (
            <div className="orf-theme-field" key={key}>
              <span>{label}</span>
              <input type="color" aria-label={label + "取色"} value={value && valid(value) ? value : fallback}
                disabled={disabled} onChange={event => edit(key, event.target.value)} />
              <input type="text" aria-label={label + " HEX"} value={value ?? ""} placeholder={fallback}
                spellCheck={false} aria-invalid={!valid(value)} disabled={disabled}
                onChange={event => edit(key, event.target.value.trim() || null)} />
              <button type="button" aria-label={"重置" + label} onClick={() => edit(key, null)} disabled={disabled}>
                <RotateCcw size={14} />
              </button>
            </div>
          );
        })}
        {invalid && <small role="alert">请输入 # 和六位十六进制颜色值，例如 #5e6ad2。</small>}
        <div className="orf-theme-apply">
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
      </div>
    </div>
  );
}
