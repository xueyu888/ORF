export const fieldShortcuts = [
  { key: "s", label: "变更状态", field: "stage" },
  { key: "a", label: "指派负责人", field: "assignee" },
  { key: "p", label: "设置优先级", field: "priority" },
  { key: "l", label: "设置标签", field: "labels" },
] as const;
export const shortcutField = (key: string) => fieldShortcuts.find(item => item.key === key)?.field;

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
  if ((event.repeat && !navigation) || ((key === "enter" || key === " ") && target?.closest?.("a,button"))) return null;
  return key;
}
