import { useEffect, useEffectEvent } from "react";
import { registerOverlayEscape } from "../../../components/primitives/overlayUtils";
import { matchesChatShortcutKey } from "../composer/chatKeyboardShortcuts";

export function useChatPageShortcuts({
  canSearch,
  onEscape,
  openSearchPanel,
}: {
  canSearch: boolean;
  onEscape?: () => void;
  openSearchPanel: () => void;
}) {
  const close = useEffectEvent(() => onEscape?.());
  const hasDismissibleLayer = Boolean(onEscape);
  useEffect(() => {
    if (hasDismissibleLayer) return registerOverlayEscape(close);
  }, [hasDismissibleLayer]);

  useEffect(() => {
    if (!canSearch) return;
    const handleSearchShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        !matchesChatShortcutKey(event, { code: "KeyF", key: "f" })
      ) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable], [aria-modal=true]")) return;
      event.preventDefault();
      openSearchPanel();
    };
    document.addEventListener("keydown", handleSearchShortcut);
    return () => document.removeEventListener("keydown", handleSearchShortcut);
  }, [canSearch, openSearchPanel]);
}
