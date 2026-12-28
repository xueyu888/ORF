export const fieldShortcuts = [
  { key: "s", label: "变更状态", field: "stage" },
  { key: "a", label: "指派负责人", field: "assignee" },
  { key: "p", label: "设置优先级", field: "priority" },
  { key: "l", label: "设置标签", field: "labels" },
] as const;
export const shortcutField = (key: string) => fieldShortcuts.find(item => item.key === key)?.field;

export const triageCommands = [
  { action: "triageAccept", key: "1", label: "采纳进入待办", shortLabel: "采纳", hint: "采纳进入待办", keywords: "triage accept todo 分诊 接受" },
  { action: "triageAcceptAndAssign", key: null, label: "采纳并指派", shortLabel: "采纳并指派", hint: "采纳并指派", keywords: "triage accept assign 分诊 负责人 分配" },
  { action: "triageDecline", key: "2", label: "拒绝（无需解决）", shortLabel: "拒绝", hint: "拒绝 / 无需解决", keywords: "triage decline reject 分诊 拒绝" },
  { action: "triageDuplicate", key: "3", label: "标记重复", shortLabel: "标记重复", hint: "标记重复", keywords: "triage duplicate 分诊 重复" },
] as const;
export const triageActions = triageCommands.map(item => item.action);
export type TriageAction = typeof triageActions[number];
export function isTriageAction(action: string): action is TriageAction {
  return triageActions.some(value => value === action);
}
export const triageShortcut = (key: string) => triageCommands.find(item => item.key === key)?.action;

const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"]';
const overlay = 'dialog[open], [aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"]';

export function issueShortcut(event: KeyboardEvent): string | null {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) return null;
  const target = event.target as Element | null;
  if (target?.closest?.(editable) || target?.closest?.(overlay)) return null;
  if (target?.ownerDocument?.querySelector(overlay)) return null;
  const key = event.key.toLowerCase();
  const navigation = ["j", "k", "arrowup", "arrowdown"].includes(key);
  if (event.metaKey || event.ctrlKey) {
    if (event.repeat) return null;
    if (event.shiftKey) {
      if (event.code === "Period" || key === "." || key === ">") return "mod+shift+.";
      if (event.code === "KeyC" || key === "c") return "mod+shift+c";
      return null;
    }
    return key === "k" || key === "a" ? "mod+" + key : null;
  }
  if (event.shiftKey && key !== "?" && !navigation) return null;
  if (event.repeat && !navigation && key !== "arrowleft" && key !== "arrowright") return null;
  if ((key === "enter" || key === " ") && target?.closest?.("a,button")) return null;
  return key;
}
