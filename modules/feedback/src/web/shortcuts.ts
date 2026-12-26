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
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || (event.shiftKey && event.key !== "?")) return null;
  const target = event.target as Element | null;
  if (target?.closest?.(editable) || target?.closest?.(overlay)) return null;
  if (target?.ownerDocument?.querySelector(overlay)) return null;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey) return key === "k" ? "mod+k" : null;
  if ((event.repeat && key !== "j" && key !== "k") || (key === "enter" && target?.closest?.("a,button"))) return null;
  return key;
}
