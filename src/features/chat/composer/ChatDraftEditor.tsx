import { clsx } from "clsx";
import { AtSign, Edit3, Eye, Smile } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { isImeComposingEvent } from "../../../components/primitives/overlayUtils";
import type { ChatUser } from "../../../types/orf";
import {
  OrfRichTextEditor,
  orfRichTextHasMeaningfulContent,
  type OrfRichTextEditorActions,
  type OrfRichTextMentionInsert,
} from "../../rich-text/OrfRichTextEditor";
import { emptyComposerHistory, recallComposerHistory, recordSentComposerDraft } from "./chatComposerModel";
import { matchesChatShortcutKey } from "./chatKeyboardShortcuts";
import { ChatMarkdown } from "../references/chatMarkdown";
import { reconcileMentions, serializeDraft, type ChatDraft, type ChatFeedbackReference, type DraftMention } from "../feed/chatModels";
import {
  chatMentionPlainTextUserIds,
  chatRichTextMentionableUsers,
} from "./chatRichTextDraftModel";
import { ChatReactionPicker } from "../feed/ChatReactionPicker";
import { displayChatReactionEmoji } from "../feed/chatReactions";
import type { OrfTextChange } from "../../rich-text/orfRichTextEditorModel";

type ChatDraftEditorToolbarState = {
  submit: () => void;
  submitting: boolean;
};

type ChatDraftEditorProps = {
  autoFocus?: boolean;
  autoGrow?: boolean;
  className?: string;
  disabled?: boolean;
  draft: ChatDraft;
  feedbackItems?: readonly ChatFeedbackReference[];
  focusSignal?: number;
  mentionableUsers: ChatUser[];
  onCancel?: () => void;
  onChange: (draft: ChatDraft) => void;
  onEditLatest?: () => void;
  onEditorInteract?: () => void;
  onFilesInsert?: (files: File[]) => void;
  onReactToLatest?: () => void;
  onReplyToLatest?: () => void;
  onSubmit?: (draft: ChatDraft) => Promise<boolean | void> | boolean | void;
  onTyping?: () => void;
  placeholder?: string;
  quoteRef?: Ref<(text: string) => void>;
  recordHistoryOnSubmit?: boolean;
  resetKey?: string;
  submitDisabled?: boolean;
  toolbarControls?: ReactNode;
  toolbarEnd?: (state: ChatDraftEditorToolbarState) => ReactNode;
  transformPastedText?: (text: string) => string;
};

function matchesPreviewShortcut(event: KeyboardEvent) {
  const primary = event.ctrlKey || event.metaKey;
  return (
    primary &&
    matchesChatShortcutKey(event, { code: "KeyP", key: "p" }) &&
    !event.isComposing &&
    ((event.altKey && !event.shiftKey) || (!event.altKey && event.shiftKey))
  );
}

function draftForEditorText(previousDraft: ChatDraft, nextText: string, changes?: readonly OrfTextChange[]): ChatDraft {
  return {
    text: nextText,
    mentions: reconcileMentions(previousDraft.text, nextText, previousDraft.mentions, changes),
  };
}

function sortedMentions(mentions: DraftMention[]) {
  return [...mentions].sort((left, right) => left.start - right.start);
}

function withInsertedMention(draft: ChatDraft, insert: OrfRichTextMentionInsert): ChatDraft {
  if (chatMentionPlainTextUserIds.has(insert.user.id)) return draft;

  const mentionText = `@${insert.label}`;
  const start = insert.range.from;
  const end = start + mentionText.length;
  if (draft.text.slice(start, end) !== mentionText) return draft;

  const nextMention: DraftMention = {
    end,
    label: insert.label,
    start,
    userId: insert.user.id,
  };
  const mentions = draft.mentions.filter((mention) => mention.end <= start || mention.start >= end);
  return { ...draft, mentions: sortedMentions([...mentions, nextMention]) };
}

function currentEditorDraft(actions: OrfRichTextEditorActions | null, fallbackDraft: ChatDraft) {
  return draftForEditorText(fallbackDraft, actions?.getMarkdown() ?? fallbackDraft.text);
}

export function ChatDraftEditor({
  autoFocus,
  autoGrow,
  className,
  disabled,
  draft,
  feedbackItems,
  focusSignal,
  mentionableUsers,
  onCancel,
  onChange,
  onEditLatest,
  onEditorInteract,
  onFilesInsert,
  onReactToLatest,
  onReplyToLatest,
  onSubmit,
  onTyping,
  placeholder,
  quoteRef,
  recordHistoryOnSubmit,
  resetKey,
  submitDisabled,
  toolbarControls,
  toolbarEnd,
  transformPastedText,
}: ChatDraftEditorProps) {
  const actionsRef = useRef<OrfRichTextEditorActions | null>(null);
  const emojiAnchorRef = useRef<HTMLButtonElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const draftRef = useRef(draft);
  const submittingRef = useRef(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [history, setHistory] = useState(emptyComposerHistory);
  const [previewing, setPreviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const usersById = useMemo(() => new Map(mentionableUsers.map((user) => [user.id, user])), [mentionableUsers]);
  const editorTextValue = draft.text;
  const serializedDraftValue = useMemo(() => serializeDraft(draft), [draft]);
  const richMentionableUsers = useMemo(
    () => chatRichTextMentionableUsers(mentionableUsers),
    [mentionableUsers],
  );

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    setEmojiOpen(false);
    setFormatting(false);
    setHistory(emptyComposerHistory);
    setPreviewing(false);
    setSubmitting(false);
    submittingRef.current = false;
  }, [resetKey]);

  useEffect(() => {
    if (disabled) {
      setEmojiOpen(false);
      setPreviewing(false);
    }
  }, [disabled]);

  useEffect(() => {
    if (!previewing || disabled) return;
    window.requestAnimationFrame(() => previewRef.current?.focus());
  }, [disabled, previewing]);

  useEffect(() => {
    if (focusSignal === undefined || disabled) return;
    window.requestAnimationFrame(() => actionsRef.current?.focusEnd());
  }, [disabled, focusSignal]);

  useEffect(() => {
    if (!autoFocus || disabled) return;
    window.requestAnimationFrame(() => actionsRef.current?.focusEnd());
  }, [autoFocus, disabled, resetKey]);

  const applyDraftToEditor = useCallback((nextDraft: ChatDraft, focus: "end" | "start" | null = null) => {
    draftRef.current = nextDraft;
    onChange(nextDraft);
    actionsRef.current?.setMarkdown(nextDraft.text);
    if (focus) {
      window.requestAnimationFrame(() => {
        if (focus === "start") actionsRef.current?.focusStart();
        if (focus === "end") actionsRef.current?.focusEnd();
      });
    }
  }, [onChange]);

  useImperativeHandle(quoteRef, () => (text) => {
    const current = currentEditorDraft(actionsRef.current, draftRef.current);
    // Quoted mentions, including plain-text broadcasts, must not notify anyone again.
    const quote = text.replace(/(^|[^\w@.])@/g, "$1＠").replace(/^/gm, "> ");
    setPreviewing(false);
    applyDraftToEditor({ ...current, text: `${current.text}${current.text ? "\n\n" : ""}${quote}\n\n` }, "end");
  }, [applyDraftToEditor]);

  const handleEditorTextChange = useCallback((nextText: string, changes: readonly OrfTextChange[]) => {
    const nextDraft = draftForEditorText(draftRef.current, nextText, changes);
    draftRef.current = nextDraft;
    onChange(nextDraft);
    setHistory((item) => item.cursorIndex === null ? item : { ...item, cursorIndex: null, restoreDraft: null });
    onTyping?.();
  }, [onChange, onTyping]);

  const handleMentionInsert = useCallback((insert: OrfRichTextMentionInsert) => {
    const nextDraft = withInsertedMention(draftRef.current, insert);
    draftRef.current = nextDraft;
    onChange(nextDraft);
  }, [onChange]);

  const submit = useCallback(async (overrideDraft?: ChatDraft) => {
    if (disabled || submitDisabled || submittingRef.current || !onSubmit) return;
    const nextDraft = overrideDraft ?? currentEditorDraft(actionsRef.current, draftRef.current);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const submitted = await onSubmit(nextDraft);
      if (submitted !== false && recordHistoryOnSubmit) {
        setHistory((item) => recordSentComposerDraft(item, nextDraft));
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [disabled, onSubmit, recordHistoryOnSubmit, submitDisabled]);

  const focusEditor = useCallback(() => {
    window.requestAnimationFrame(() => actionsRef.current?.focusEnd());
  }, []);

  const togglePreview = useCallback(() => {
    setEmojiOpen(false);
    setPreviewing((value) => {
      if (value) focusEditor();
      return !value;
    });
  }, [focusEditor]);

  const insertEmoji = useCallback((emojiName: string) => {
    setEmojiOpen(false);
    actionsRef.current?.insertText(displayChatReactionEmoji(emojiName));
  }, []);

  const insertAtSign = useCallback(() => {
    actionsRef.current?.insertText("@");
  }, []);

  const handleFilesInsert = useCallback((files: File[]) => {
    if (files.length === 0 || !onFilesInsert) return false;
    onFilesInsert(files);
    return true;
  }, [onFilesInsert]);

  const handleRichTextKeyDown = useCallback((event: KeyboardEvent, actions: OrfRichTextEditorActions) => {
    const currentEditorText = actions.getMarkdown();
    const currentDraft = draftForEditorText(draftRef.current, currentEditorText);
    const empty = !orfRichTextHasMeaningfulContent(currentEditorText);

    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
      if (onCancel) {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return true;
      }
    }

    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const recalled = recallComposerHistory(history, currentDraft, event.key === "ArrowUp" ? "older" : "newer");
      if (recalled) {
        event.preventDefault();
        event.stopPropagation();
        applyDraftToEditor(recalled.draft, event.key === "ArrowUp" ? "start" : "end");
        setHistory(recalled.history);
        return true;
      }
    }

    if (event.key === "ArrowUp" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && empty) {
      if (onReplyToLatest) {
        event.preventDefault();
        event.stopPropagation();
        onReplyToLatest();
        return true;
      }
    }

    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      (event.key === "\\" || event.code === "Backslash") &&
      !event.isComposing
    ) {
      if (onReactToLatest) {
        event.preventDefault();
        event.stopPropagation();
        onReactToLatest();
        return true;
      }
    }

    if (!empty && matchesPreviewShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      togglePreview();
      return true;
    }

    if (event.key === "ArrowUp" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && actions.isSelectionAtStart()) {
      if (onEditLatest && empty) {
        event.preventDefault();
        event.stopPropagation();
        onEditLatest();
        return true;
      }
      if (history.cursorIndex !== null || empty) {
        const recalled = recallComposerHistory(history, currentDraft, "older");
        if (recalled) {
          event.preventDefault();
          event.stopPropagation();
          applyDraftToEditor(recalled.draft, "start");
          setHistory(recalled.history);
          return true;
        }
      }
    }

    if (event.key === "ArrowDown" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && history.cursorIndex !== null && actions.isSelectionAtEnd()) {
      const recalled = recallComposerHistory(history, currentDraft, "newer");
      if (recalled) {
        event.preventDefault();
        event.stopPropagation();
        applyDraftToEditor(recalled.draft, "end");
        setHistory(recalled.history);
        return true;
      }
    }

    if (
      (event.ctrlKey || event.metaKey) &&
      ((event.altKey && !event.shiftKey) || (!event.altKey && event.shiftKey)) &&
      matchesChatShortcutKey(event, { code: "KeyE", key: "e" }) &&
      !event.isComposing
    ) {
      event.preventDefault();
      event.stopPropagation();
      setEmojiOpen((open) => !open);
      return true;
    }

    return false;
  }, [
    applyDraftToEditor,
    history,
    onCancel,
    onEditLatest,
    onReactToLatest,
    onReplyToLatest,
    togglePreview,
  ]);

  const handlePreviewKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) return;
    if (matchesPreviewShortcut(event.nativeEvent) || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (previewing) togglePreview();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      void submit();
    }
  };

  const tools = (
    <span className="orf-chat-composer-tools">
      <button
        className={clsx("orf-rich-text-tool-button", formatting && "orf-rich-text-tool-button-active")}
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setFormatting((open) => !open)}
        title="文本格式"
        aria-label="文本格式"
        aria-expanded={formatting}
      >
        Aa
      </button>
      {toolbarControls}
      <button
        className="orf-rich-text-tool-button"
        disabled={disabled}
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={insertAtSign}
        title="提及成员 @"
        aria-label="提及成员"
      >
        <AtSign className="h-4 w-4" />
      </button>
      <button
        className="orf-rich-text-tool-button"
        disabled={disabled}
        type="button"
        ref={emojiAnchorRef}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setEmojiOpen((open) => !open)}
        title="表情"
        aria-label="表情"
        aria-haspopup="dialog"
        aria-expanded={emojiOpen}
      >
        <Smile className="h-4 w-4" />
      </button>
      {emojiOpen && (
        <ChatReactionPicker
          anchorRef={emojiAnchorRef}
          emptyLabel="没有匹配表情"
          label="插入表情"
          onClose={() => setEmojiOpen(false)}
          onSelect={insertEmoji}
          searchPlaceholder="搜索表情"
        />
      )}
    </span>
  );

  if (previewing) {
    return (
      <div className={clsx("orf-chat-draft-editor", className)}>
        <div
          className="orf-chat-draft-preview"
          onDoubleClick={togglePreview}
          onKeyDown={handlePreviewKeyDown}
          ref={previewRef}
          role="region"
          tabIndex={0}
        >
          {serializedDraftValue.trim() ? (
            <ChatMarkdown body={serializedDraftValue} feedbackItems={feedbackItems} usersById={usersById} />
          ) : (
            <span className="orf-chat-draft-preview-empty">{placeholder}</span>
          )}
        </div>
        <div className="orf-rich-text-footer">
          <button
            type="button"
            className="orf-rich-text-tool-button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={togglePreview}
            title="继续编辑"
            aria-label="继续编辑"
          >
            <Edit3 className="h-4 w-4" />
          </button>
          <span className="orf-chat-composer-end-actions">
            {toolbarEnd?.({ submit: () => void submit(), submitting })}
          </span>
        </div>
      </div>
    );
  }

  return (
    <OrfRichTextEditor
      actionsRef={actionsRef}
      autoGrow={autoGrow}
      className={clsx("orf-chat-draft-editor", formatting && "is-formatting", className)}
      currentUserId=""
      disabled={disabled}
      excludeCurrentUserFromMentions={false}
      footer={(
        <>
          {tools}
          {toolbarEnd && (
            <span className="orf-chat-composer-end-actions">
              {toolbarEnd({ submit: () => void submit(), submitting })}
            </span>
          )}
        </>
      )}
      idleHint=""
      formatMentionText={(_user, label) => `@${label}`}
      mentionPlainTextUserIds={chatMentionPlainTextUserIds}
      mentionableUsers={richMentionableUsers}
      onChange={handleEditorTextChange}
      onEditorInteract={onEditorInteract}
      onFilesInsert={handleFilesInsert}
      onKeyDown={handleRichTextKeyDown}
      onMentionInsert={handleMentionInsert}
      onSubmitRequest={() => void submit()}
      placeholder={placeholder ?? ""}
      toolbarControls={(
        <button
          className="orf-rich-text-tool-button"
          disabled={!orfRichTextHasMeaningfulContent(editorTextValue)}
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={togglePreview}
          title="预览 Markdown"
          aria-label="预览 Markdown"
        >
          <Eye className="h-4 w-4" />
        </button>
      )}
      transformPastedText={transformPastedText}
      referenceRanges={draft.mentions}
      value={editorTextValue}
    />
  );
}
