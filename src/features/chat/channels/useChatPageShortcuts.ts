import { useEffect } from "react";
import { matchesChatShortcutKey } from "../composer/chatKeyboardShortcuts";

function isChatGlobalShortcutEditableTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

export function useChatPageShortcuts({
  activeChannelId,
  activePanel,
  closeAttachmentPreview,
  closeDeletingMessage,
  closeEditingMessage,
  closeModal,
  closePanel,
  hasAttachmentPreview,
  hasDeletingMessage,
  hasEditingMessage,
  hasModal,
  openSearchPanel,
}: {
  activeChannelId?: string | null;
  activePanel: string | null;
  closeAttachmentPreview: () => void;
  closeDeletingMessage: () => void;
  closeEditingMessage: () => void;
  closeModal: () => void;
  closePanel: () => void;
  hasAttachmentPreview: boolean;
  hasDeletingMessage: boolean;
  hasEditingMessage: boolean;
  hasModal: boolean;
  openSearchPanel: () => void;
}) {
  useEffect(() => {
    const handleSearchShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !activeChannelId) return;
      if (hasModal || hasAttachmentPreview || hasDeletingMessage || hasEditingMessage) return;
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        !matchesChatShortcutKey(event, { code: "KeyF", key: "f" })
      ) return;
      if (isChatGlobalShortcutEditableTarget(event.target)) return;
      event.preventDefault();
      openSearchPanel();
    };
    document.addEventListener("keydown", handleSearchShortcut);
    return () => document.removeEventListener("keydown", handleSearchShortcut);
  }, [activeChannelId, hasAttachmentPreview, hasDeletingMessage, hasEditingMessage, hasModal, openSearchPanel]);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (hasDeletingMessage) {
        event.preventDefault();
        closeDeletingMessage();
        return;
      }
      if (hasAttachmentPreview) {
        event.preventDefault();
        closeAttachmentPreview();
        return;
      }
      if (hasModal) {
        event.preventDefault();
        closeModal();
        return;
      }
      if (hasEditingMessage) {
        event.preventDefault();
        closeEditingMessage();
        return;
      }
      if (activePanel) {
        event.preventDefault();
        closePanel();
      }
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [
    activePanel,
    closeAttachmentPreview,
    closeDeletingMessage,
    closeEditingMessage,
    closeModal,
    closePanel,
    hasAttachmentPreview,
    hasDeletingMessage,
    hasEditingMessage,
    hasModal,
  ]);
}
