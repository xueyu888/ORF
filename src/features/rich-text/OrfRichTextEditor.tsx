import { clsx } from "clsx";
import { Bold, Check, Code, Heading3, ImagePlus, Italic, Link as LinkIcon, List, ListOrdered, Paperclip, Quote, Strikethrough, Unlink, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { UserAvatar } from "../../components/UserAvatar";
import {
  applyOrfLineMarkdown,
  continueOrfMarkdownListOnEnter,
  editOrfEditorLink,
  getOrfRichTextBlockState,
  inferOrfTextChange,
  isOrfMarkdownCodePosition,
  type OrfTextChange,
  nextOrfBlockMarkdownInsert,
  replaceOrfEditorText,
  replaceOrfMarkdownRange,
  type OrfRichTextLineMarkdownKind,
  type OrfRichTextTextRange,
} from "./orfRichTextEditorModel";
import {
  type OrfAttachmentReference,
  normalizeOrfMarkdownLineEndings,
  orfMentionMarkdown,
  orfRichTextHasMeaningfulContent,
  orfRichTextMentionLabel,
  parseOrfAttachmentMarkdownToken,
  resolveOrfMarkdownLinkSelection,
} from "./orfRichTextMarkdown";
import type { OrfRichTextDraftRange } from "./orfRichTextDraft";
import { normalizePastedOrfRichText } from "./orfRichTextClipboard";

export type OrfRichTextMentionUser = {
  avatarUrl?: string | null;
  email?: string | null;
  id: string;
  name: string;
  searchText?: string;
  status?: string;
};

export type OrfRichTextMentionInsert = {
  label: string;
  range: {
    from: number;
    to: number;
  };
  text: string;
  user: OrfRichTextMentionUser;
};

type MentionRange = {
  from: number;
  query: string;
  to: number;
};

export type OrfRichTextImageUploadResult = {
  markdown: string;
  previewUrl?: string | null;
};
export type OrfRichTextAttachmentUploadResult = OrfRichTextImageUploadResult;

export type OrfRichTextAttachmentInsert = {
  range: {
    from: number;
    to: number;
  };
  reference: OrfAttachmentReference;
  text: string;
  upload: OrfRichTextAttachmentUploadResult;
};

export type OrfRichTextEditorActions = {
  focus: () => void;
  focusEnd: () => void;
  focusStart: () => void;
  getMarkdown: () => string;
  insertMarkdown: (markdown: string) => void;
  insertText: (text: string) => void;
  isEmpty: () => boolean;
  isSelectionAtEnd: () => boolean;
  isSelectionAtStart: () => boolean;
  setMarkdown: (markdown: string) => void;
};

export type OrfRichTextEditorProps = {
  actionsRef?: MutableRefObject<OrfRichTextEditorActions | null>;
  autoGrow?: boolean;
  autoFocus?: boolean;
  className?: string;
  currentUserId: string;
  disabled?: boolean;
  excludeCurrentUserFromMentions?: boolean;
  formatAttachmentText?: (reference: OrfAttachmentReference, upload: OrfRichTextAttachmentUploadResult) => string;
  footer?: ReactNode;
  formatMentionText?: (user: OrfRichTextMentionUser, label: string) => string;
  idleHint?: string;
  mentionPlainTextUserIds?: ReadonlySet<string>;
  mentionableUsers: OrfRichTextMentionUser[];
  onBusyChange?: (busy: boolean) => void;
  onChange: (markdown: string, changes: readonly OrfTextChange[]) => void;
  referenceRanges?: readonly OrfRichTextDraftRange[];
  onEditorInteract?: () => void;
  onErrorChange?: (message: string) => void;
  onAttachmentInsert?: (insert: OrfRichTextAttachmentInsert) => void;
  onFilesInsert?: (files: File[]) => boolean | void;
  onKeyDown?: (event: KeyboardEvent, actions: OrfRichTextEditorActions) => boolean | void;
  onMentionInsert?: (insert: OrfRichTextMentionInsert) => void;
  onSubmitRequest?: () => void;
  onUploadAttachment?: (file: File) => Promise<OrfRichTextAttachmentUploadResult | null>;
  onUploadImage?: (file: File) => Promise<OrfRichTextImageUploadResult | null>;
  placeholder: string;
  submitOnEnter?: boolean;
  toolbarControls?: ReactNode;
  transformPastedText?: (text: string) => string;
  value: string;
};

const supportedImageTypes = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

function isImageFile(file: File) {
  return file.type.startsWith("image/") && (supportedImageTypes.has(file.type) || file.type === "");
}

function mentionRangeForMarkdown(markdown: string, cursor: number): MentionRange | null {
  const prefix = markdown.slice(0, cursor);
  const match = /(^|[\s(（])@([^\s@()[\]]{0,40})$/u.exec(prefix);
  if (!match) return null;
  const query = match[2] ?? "";
  return {
    from: cursor - query.length - 1,
    query,
    to: cursor,
  };
}

function textRangeForTextarea(textarea: HTMLTextAreaElement | null): OrfRichTextTextRange {
  return {
    from: textarea?.selectionStart ?? 0,
    to: textarea?.selectionEnd ?? 0,
  };
}

function mentionUserMatchesQuery(user: OrfRichTextMentionUser, query: string) {
  return (
    !query ||
    user.name.toLowerCase().includes(query) ||
    (user.email ?? "").toLowerCase().includes(query) ||
    (user.searchText ?? "").toLowerCase().includes(query)
  );
}

function listVisibleMentionUsers(input: {
  currentUserId: string;
  excludeCurrentUser: boolean;
  mentionRange: MentionRange | null;
  users: OrfRichTextMentionUser[];
}) {
  if (!input.mentionRange) return [];
  const query = input.mentionRange.query.trim().toLowerCase();
  return input.users
    .filter((user) => !input.excludeCurrentUser || user.id !== input.currentUserId)
    .filter((user) => user.status === undefined || user.status === "active")
    .filter((user) => mentionUserMatchesQuery(user, query));
}

export function OrfRichTextEditor({
  actionsRef,
  autoGrow = false,
  autoFocus = false,
  className,
  currentUserId,
  disabled = false,
  excludeCurrentUserFromMentions = true,
  formatAttachmentText,
  footer,
  formatMentionText,
  idleHint,
  mentionPlainTextUserIds,
  mentionableUsers,
  onBusyChange,
  onChange,
  onEditorInteract,
  onErrorChange,
  onAttachmentInsert,
  onFilesInsert,
  onKeyDown,
  onMentionInsert,
  onSubmitRequest,
  onUploadAttachment,
  onUploadImage,
  placeholder,
  referenceRanges,
  submitOnEnter = true,
  toolbarControls,
  transformPastedText,
  value: rawValue,
}: OrfRichTextEditorProps) {
  const value = useMemo(() => normalizeOrfMarkdownLineEndings(rawValue), [rawValue]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const linkInputRef = useRef<HTMLInputElement | null>(null);
  const mentionOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const beforeInputRange = useRef<OrfRichTextTextRange | null>(null);
  const suppressEditorInteractFocusRef = useRef(false);
  const disabledRef = useRef(disabled);
  const formatAttachmentTextRef = useRef(formatAttachmentText);
  const formatMentionTextRef = useRef(formatMentionText);
  const markdownRef = useRef(value);
  const lastAppliedMarkdownRef = useRef(value);
  const mentionPlainTextUserIdsRef = useRef(mentionPlainTextUserIds);
  const onBusyChangeRef = useRef(onBusyChange);
  const onChangeRef = useRef(onChange);
  const onErrorChangeRef = useRef(onErrorChange);
  const onAttachmentInsertRef = useRef(onAttachmentInsert);
  const onFilesInsertRef = useRef(onFilesInsert);
  const onKeyDownRef = useRef(onKeyDown);
  const onMentionInsertRef = useRef(onMentionInsert);
  const onSubmitRequestRef = useRef(onSubmitRequest);
  const onUploadAttachmentRef = useRef(onUploadAttachment);
  const onUploadImageRef = useRef(onUploadImage);
  const submitOnEnterRef = useRef(submitOnEnter);
  const transformPastedTextRef = useRef(transformPastedText);
  const uploadAttachmentRef = useRef<(file: File) => void>(() => undefined);
  const [markdown, setMarkdown] = useState(value);
  const [mentionRange, setMentionRange] = useState<MentionRange | null>(null);
  const [selectionRange, setSelectionRange] = useState<OrfRichTextTextRange>({ from: 0, to: 0 });
  const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
  const [linkDraft, setLinkDraft] = useState<{ error: string; open: boolean; url: string }>({ error: "", open: false, url: "" });
  const [uploadingAttachment, setUploadingAttachment] = useState(false);

  const filteredMentionUsers = useMemo(() => {
    return listVisibleMentionUsers({
      currentUserId,
      excludeCurrentUser: excludeCurrentUserFromMentions,
      mentionRange,
      users: mentionableUsers,
    });
  }, [currentUserId, excludeCurrentUserFromMentions, mentionRange, mentionableUsers]);

  const activeBlockState = useMemo(() => getOrfRichTextBlockState(markdown, selectionRange), [markdown, selectionRange]);
  const activeBlockKind = activeBlockState.kind;
  const uploadButtonLabel = onUploadAttachment ? "添加图片或附件" : "添加图片";
  const footerHint = uploadingAttachment
    ? "附件上传中..."
    : activeBlockKind === "paragraph"
      ? idleHint
      : activeBlockState.label;

  const resizeAutoGrowTextarea = useCallback(() => {
    if (!autoGrow) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [autoGrow]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (!autoGrow) {
      textarea.style.removeProperty("height");
      return;
    }
    resizeAutoGrowTextarea();
  }, [autoGrow, markdown, resizeAutoGrowTextarea]);

  useEffect(() => {
    if (!autoGrow) return undefined;
    const syncTextareaHeight = () => resizeAutoGrowTextarea();
    window.addEventListener("resize", syncTextareaHeight);
    const container = textareaRef.current?.parentElement;
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncTextareaHeight);
    if (container) resizeObserver?.observe(container);
    return () => {
      window.removeEventListener("resize", syncTextareaHeight);
      resizeObserver?.disconnect();
    };
  }, [autoGrow, resizeAutoGrowTextarea]);

  const refreshEditorContext = useCallback((nextMarkdown = markdownRef.current, range = textRangeForTextarea(textareaRef.current)) => {
    const textarea = textareaRef.current;
    setSelectionRange(range);
    if (!textarea || range.from !== range.to) {
      setMentionRange(null);
      return;
    }
    setMentionRange(mentionRangeForMarkdown(nextMarkdown, range.to));
  }, []);

  const focusTextareaProgrammatically = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    suppressEditorInteractFocusRef.current = true;
    try {
      textarea.focus();
    } finally {
      suppressEditorInteractFocusRef.current = false;
    }
  }, []);

  const focusSelection = useCallback((from: number, to = from) => {
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      focusTextareaProgrammatically();
      textarea.setSelectionRange(from, to);
      refreshEditorContext(markdownRef.current, { from, to });
    });
  }, [focusTextareaProgrammatically, refreshEditorContext]);

  const applyLocalMarkdown = useCallback((nextMarkdown: string, selection?: OrfRichTextTextRange | number) => {
    markdownRef.current = nextMarkdown;
    lastAppliedMarkdownRef.current = nextMarkdown;
    setMarkdown(nextMarkdown);
    if (selection !== undefined) {
      const range = typeof selection === "number" ? { from: selection, to: selection } : selection;
      focusSelection(range.from, range.to);
    }
  }, [focusSelection]);

  const emitMarkdown = useCallback((
    nextMarkdown: string,
    selection: OrfRichTextTextRange | number | undefined,
    changes: readonly OrfTextChange[],
  ) => {
    applyLocalMarkdown(nextMarkdown, selection);
    onChangeRef.current(nextMarkdown, changes);
  }, [applyLocalMarkdown]);

  const insertRawText = useCallback((text: string, range = textRangeForTextarea(textareaRef.current)) => {
    const next = replaceOrfEditorText(markdownRef.current, range, text);
    emitMarkdown(next.markdown, next.selection, next.changes);
  }, [emitMarkdown]);

  const actions = useMemo<OrfRichTextEditorActions>(() => ({
    focus: focusTextareaProgrammatically,
    focusEnd: () => focusSelection(markdownRef.current.length),
    focusStart: () => focusSelection(0),
    getMarkdown: () => markdownRef.current,
    insertMarkdown: insertRawText,
    insertText: insertRawText,
    isEmpty: () => !orfRichTextHasMeaningfulContent(markdownRef.current),
    isSelectionAtEnd: () => (textareaRef.current?.selectionEnd ?? markdownRef.current.length) >= markdownRef.current.length,
    isSelectionAtStart: () => (textareaRef.current?.selectionStart ?? 0) <= 0,
    setMarkdown: (nextMarkdown: string) => {
      applyLocalMarkdown(nextMarkdown);
      refreshEditorContext(nextMarkdown);
    },
  }), [applyLocalMarkdown, focusSelection, focusTextareaProgrammatically, insertRawText, refreshEditorContext]);

  useEffect(() => {
    if (!actionsRef) return undefined;
    actionsRef.current = actions;
    return () => {
      if (actionsRef.current === actions) actionsRef.current = null;
    };
  }, [actions, actionsRef]);

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  }, [onBusyChange]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onErrorChangeRef.current = onErrorChange;
  }, [onErrorChange]);

  useEffect(() => {
    formatAttachmentTextRef.current = formatAttachmentText;
  }, [formatAttachmentText]);

  useEffect(() => {
    onAttachmentInsertRef.current = onAttachmentInsert;
  }, [onAttachmentInsert]);

  useEffect(() => {
    onFilesInsertRef.current = onFilesInsert;
  }, [onFilesInsert]);

  useEffect(() => {
    onKeyDownRef.current = onKeyDown;
  }, [onKeyDown]);

  useEffect(() => {
    formatMentionTextRef.current = formatMentionText;
  }, [formatMentionText]);

  useEffect(() => {
    onMentionInsertRef.current = onMentionInsert;
  }, [onMentionInsert]);

  useEffect(() => {
    onSubmitRequestRef.current = onSubmitRequest;
  }, [onSubmitRequest]);

  useEffect(() => {
    onUploadAttachmentRef.current = onUploadAttachment;
  }, [onUploadAttachment]);

  useEffect(() => {
    onUploadImageRef.current = onUploadImage;
  }, [onUploadImage]);

  useEffect(() => {
    submitOnEnterRef.current = submitOnEnter;
  }, [submitOnEnter]);

  useEffect(() => {
    transformPastedTextRef.current = transformPastedText;
  }, [transformPastedText]);

  useEffect(() => {
    mentionPlainTextUserIdsRef.current = mentionPlainTextUserIds;
  }, [mentionPlainTextUserIds]);

  useEffect(() => {
    if (value === lastAppliedMarkdownRef.current) return;
    applyLocalMarkdown(value);
    refreshEditorContext(value);
  }, [applyLocalMarkdown, refreshEditorContext, value]);

  useEffect(() => {
    setSelectedMentionIndex(0);
  }, [mentionRange?.query, filteredMentionUsers.length]);

  useEffect(() => {
    if (!mentionRange || filteredMentionUsers.length === 0) return;
    mentionOptionRefs.current[selectedMentionIndex]?.scrollIntoView({ block: "nearest" });
  }, [filteredMentionUsers.length, mentionRange, selectedMentionIndex]);

  useEffect(() => {
    if (autoFocus && !disabled) focusSelection(markdownRef.current.length);
  }, [autoFocus, disabled, focusSelection]);

  const uploadAttachment = useCallback(async (file: File, selectionOverride?: OrfRichTextTextRange) => {
    if (disabledRef.current) return;
    const uploadAttachmentHandler = onUploadAttachmentRef.current;
    const uploadImageHandler = onUploadImageRef.current;
    const uploadHandler = uploadAttachmentHandler ?? uploadImageHandler;
    if (!uploadHandler) return;
    if (!uploadAttachmentHandler && !isImageFile(file)) {
      onErrorChangeRef.current?.("只能上传 PNG、JPEG、GIF 或 WebP 图片");
      return;
    }

    setUploadingAttachment(true);
    onBusyChangeRef.current?.(true);
    onErrorChangeRef.current?.("");
    try {
      const original = markdownRef.current;
      const upload = await uploadHandler(file);
      const attachment = upload ? parseOrfAttachmentMarkdownToken(upload.markdown) : null;
      if (!upload || !attachment) {
        onErrorChangeRef.current?.(uploadAttachmentHandler ? "附件上传失败" : "图片上传失败");
        return;
      }
      const attachmentText = formatAttachmentTextRef.current?.(attachment, upload) ?? upload.markdown;
      const range = selectionOverride && original === markdownRef.current ? selectionOverride : textRangeForTextarea(textareaRef.current);
      const next = nextOrfBlockMarkdownInsert(markdownRef.current, range, attachmentText);
      emitMarkdown(next.markdown, next.selection, [{
        ...range, insertedLength: next.markdown.length - markdownRef.current.length + range.to - range.from,
      }]);
      onAttachmentInsertRef.current?.({
        range: next.insertedRange,
        reference: attachment,
        text: attachmentText,
        upload,
      });
      return { from: next.selection, to: next.selection };
    } finally {
      setUploadingAttachment(false);
      onBusyChangeRef.current?.(false);
    }
  }, [emitMarkdown]);

  useEffect(() => {
    uploadAttachmentRef.current = (file: File) => {
      void uploadAttachment(file);
    };
  }, [uploadAttachment]);

  const uploadAttachments = useCallback(async (files: File[]) => {
    let selection = textRangeForTextarea(textareaRef.current);
    for (const file of files.filter((item) => item.size > 0)) {
      const nextSelection = await uploadAttachment(file, selection);
      if (nextSelection) {
        selection = nextSelection;
      }
    }
  }, [uploadAttachment]);

  const wrapInlineMarkdown = useCallback((prefix: string, suffix = prefix) => {
    const range = textRangeForTextarea(textareaRef.current);
    const current = markdownRef.current;
    const selected = current.slice(range.from, range.to);
    if (selected.length >= prefix.length + suffix.length && selected.startsWith(prefix) && selected.endsWith(suffix)) {
      const inner = selected.slice(prefix.length, selected.length - suffix.length);
      emitMarkdown(replaceOrfMarkdownRange(current, range, inner), { from: range.from, to: range.from + inner.length }, [
        { from: range.from, to: range.from + prefix.length, insertedLength: 0 },
        { from: range.to - suffix.length, to: range.to, insertedLength: 0 },
      ]);
      return;
    }
    const nextText = `${prefix}${selected}${suffix}`;
    const nextRange = selected
      ? { from: range.from, to: range.from + nextText.length }
      : { from: range.from + prefix.length, to: range.from + prefix.length };
    emitMarkdown(replaceOrfMarkdownRange(current, range, nextText), nextRange, [
      { from: range.from, to: range.from, insertedLength: prefix.length },
      { from: range.to, to: range.to, insertedLength: suffix.length },
    ]);
  }, [emitMarkdown]);

  const applyLineMarkdown = useCallback((kind: OrfRichTextLineMarkdownKind) => {
    const next = applyOrfLineMarkdown(markdownRef.current, textRangeForTextarea(textareaRef.current), kind);
    emitMarkdown(next.markdown, next.selection, next.changes);
  }, [emitMarkdown]);

  const openLinkEditor = useCallback(() => {
    const range = textRangeForTextarea(textareaRef.current);
    const resolved = resolveOrfMarkdownLinkSelection(markdownRef.current, range);
    const link = resolved.ok ? resolved.existing : null;
    setLinkDraft({ error: "", open: true, url: link?.href ?? "https://" });
    window.requestAnimationFrame(() => {
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
    });
  }, []);

  const closeLinkEditor = useCallback(() => {
    setLinkDraft({ error: "", open: false, url: "" });
    focusTextareaProgrammatically();
  }, [focusTextareaProgrammatically]);

  const editLink = useCallback((href: string | null) => {
    const range = textRangeForTextarea(textareaRef.current);
    const next = editOrfEditorLink(markdownRef.current, range, referenceRanges, href);
    if (!next.ok) {
      setLinkDraft((draft) => ({ ...draft, error: next.error }));
      return;
    }
    emitMarkdown(next.markdown, next.selection, next.changes);
    setLinkDraft({ error: "", open: false, url: "" });
  }, [emitMarkdown, referenceRanges]);

  const applyLinkDraft = (event: FormEvent) => {
    event.preventDefault();
    const url = linkDraft.url.trim();
    if (url) editLink(url);
    else closeLinkEditor();
  };

  const insertMention = useCallback((user: OrfRichTextMentionUser) => {
    if (!mentionRange) return;
    const label = orfRichTextMentionLabel(user.name);
    const plainText = Boolean(mentionPlainTextUserIdsRef.current?.has(user.id));
    const defaultText = plainText ? `@${label}` : orfMentionMarkdown({ label, userId: user.id });
    const mentionText = formatMentionTextRef.current?.(user, label) ?? defaultText;
    const valueWithTrailingSpace = `${mentionText} `;
    insertRawText(valueWithTrailingSpace, mentionRange);
    onMentionInsertRef.current?.({
      label,
      range: { from: mentionRange.from, to: mentionRange.to },
      text: mentionText,
      user,
    });
    setMentionRange(null);
  }, [insertRawText, mentionRange]);

  // A native replacement may share characters with the selected mention.
  // Capture the original selection before the browser collapses it to a caret.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const captureSelection = () => {
      beforeInputRange.current = textRangeForTextarea(textarea);
    };
    textarea.addEventListener("beforeinput", captureSelection);
    return () => textarea.removeEventListener("beforeinput", captureSelection);
  }, []);

  const handleMarkdownChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const range = beforeInputRange.current;
    beforeInputRange.current = null;
    const previous = markdownRef.current;
    const { value, selectionEnd } = event.target;
    const insertedLength = range ? value.length - previous.length + range.to - range.from : -1;
    const change = range && insertedLength >= 0 && selectionEnd === range.from + insertedLength
      && value.startsWith(previous.slice(0, range.from)) && value.endsWith(previous.slice(range.to))
      ? { ...range, insertedLength }
      : inferOrfTextChange(previous, value, selectionEnd);
    emitMarkdown(value, undefined, [change]);
    refreshEditorContext(event.target.value, {
      from: event.target.selectionStart,
      to: event.target.selectionEnd,
    });
  };

  const handleDrop = (event: DragEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.size > 0);
    const filesHandled = files.length > 0 ? onFilesInsertRef.current?.(files) : false;
    if (filesHandled) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (files.length > 0 && onUploadAttachmentRef.current) {
      event.preventDefault();
      event.stopPropagation();
      void uploadAttachments(files);
      return;
    }
    const image = files.find(isImageFile);
    if (!image || !onUploadImageRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    uploadAttachmentRef.current(image);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.size > 0);
    const filesHandled = files.length > 0 ? onFilesInsertRef.current?.(files) : false;
    if (filesHandled) {
      event.preventDefault();
      return;
    }
    if (files.length > 0 && onUploadAttachmentRef.current) {
      event.preventDefault();
      void uploadAttachments(files);
      return;
    }
    const image = files.find(isImageFile);
    if (image && onUploadImageRef.current) {
      event.preventDefault();
      uploadAttachmentRef.current(image);
      return;
    }
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!text) return;
    const transform = transformPastedTextRef.current;
    const nextText = isOrfMarkdownCodePosition(markdownRef.current, event.currentTarget.selectionStart)
      ? normalizeOrfMarkdownLineEndings(text)
      : normalizePastedOrfRichText(transform ? transform(text) : text);
    if (nextText === text) return;
    event.preventDefault();
    insertRawText(nextText);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (disabledRef.current) return;
    const isComposing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (isComposing && event.key === "Enter") return;
    const currentMentionUsers = filteredMentionUsers;
    if (mentionRange && currentMentionUsers.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedMentionIndex((index) => (index + 1) % currentMentionUsers.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedMentionIndex((index) => (index - 1 + currentMentionUsers.length) % currentMentionUsers.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const selectedUser = currentMentionUsers[selectedMentionIndex] ?? currentMentionUsers[0];
        if (selectedUser) insertMention(selectedUser);
        return;
      }
    }

    if (mentionRange && event.key === "Escape") {
      event.preventDefault();
      setMentionRange(null);
      return;
    }

    const currentSubmit = onSubmitRequestRef.current;
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const continuedList = continueOrfMarkdownListOnEnter(markdownRef.current, textRangeForTextarea(textareaRef.current));
      if (continuedList) {
        event.preventDefault();
        emitMarkdown(continuedList.markdown, continuedList.selection, continuedList.changes);
        return;
      }
    }

    if (
      currentSubmit &&
      event.key === "Enter" &&
      ((submitOnEnterRef.current && !event.shiftKey && !event.altKey) || event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      currentSubmit();
      return;
    }

    if (onKeyDownRef.current?.(event.nativeEvent, actions)) return;

    if (!isComposing && event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.code === "Digit7") {
        event.preventDefault();
        applyLineMarkdown("ordered");
        return;
      }
      if (event.code === "Digit8") {
        event.preventDefault();
        applyLineMarkdown("bullet");
        return;
      }
      if (event.code === "Digit9") {
        event.preventDefault();
        applyLineMarkdown("quote");
        return;
      }
    }

    const primary = event.ctrlKey || event.metaKey;
    if (!primary || event.altKey || isComposing) return;
    if (event.key.toLowerCase() === "b") {
      event.preventDefault();
      wrapInlineMarkdown("**");
      return;
    }
    if (event.key.toLowerCase() === "i") {
      event.preventDefault();
      wrapInlineMarkdown("_");
      return;
    }
    if (event.key.toLowerCase() === "k") {
      event.preventDefault();
      openLinkEditor();
    }
  };

  return (
    <div
      className={clsx(
        "orf-rich-text-editor",
        `orf-rich-text-editor-block-${activeBlockKind}`,
        className,
        disabled && "orf-rich-text-editor-disabled",
      )}
    >
      <div className="orf-rich-text-toolbar" aria-label="Markdown 编辑工具">
        <ToolbarButton disabled={disabled} label="加粗" onClick={() => wrapInlineMarkdown("**")}>
          <Bold className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton disabled={disabled} label="斜体" onClick={() => wrapInlineMarkdown("_")}>
          <Italic className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton disabled={disabled} label="删除线" onClick={() => wrapInlineMarkdown("~~")}>
          <Strikethrough className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton disabled={disabled} label="代码" onClick={() => wrapInlineMarkdown("`")}>
          <Code className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton active={activeBlockKind === "heading"} disabled={disabled} label="标题" onClick={() => applyLineMarkdown("heading")}>
          <Heading3 className="h-4 w-4" />
        </ToolbarButton>
        <span className="orf-rich-text-toolbar-divider" />
        <ToolbarButton active={activeBlockKind === "bullet"} disabled={disabled} label="无序列表" onClick={() => applyLineMarkdown("bullet")}>
          <List className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton active={activeBlockKind === "ordered"} disabled={disabled} label="有序列表" onClick={() => applyLineMarkdown("ordered")}>
          <ListOrdered className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton active={activeBlockKind === "quote"} disabled={disabled} label="引用" onClick={() => applyLineMarkdown("quote")}>
          <Quote className="h-4 w-4" />
        </ToolbarButton>
        <span className="orf-rich-text-toolbar-divider" />
        <ToolbarButton disabled={disabled} label="链接" onClick={openLinkEditor}>
          <LinkIcon className="h-4 w-4" />
        </ToolbarButton>
        {(onUploadAttachment || onUploadImage) && (
          <>
            <ToolbarButton disabled={disabled || uploadingAttachment} label={uploadButtonLabel} onClick={() => fileInputRef.current?.click()}>
              {onUploadAttachment ? <Paperclip className="h-4 w-4" /> : <ImagePlus className="h-4 w-4" />}
            </ToolbarButton>
            <input
              ref={fileInputRef}
              accept={onUploadAttachment ? undefined : "image/gif,image/jpeg,image/png,image/webp"}
              className="hidden"
              multiple={Boolean(onUploadAttachment)}
              type="file"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (files.length > 0) void uploadAttachments(files);
              }}
            />
          </>
        )}
        {toolbarControls}
      </div>
      {linkDraft.open && (
        <form className="orf-rich-text-link-editor" onSubmit={applyLinkDraft}>
          <LinkIcon className="h-4 w-4" aria-hidden="true" />
          <input
            ref={linkInputRef}
            aria-label="链接地址"
            placeholder="https://"
            value={linkDraft.url}
            onChange={(event) => setLinkDraft((draft) => ({ ...draft, error: "", url: event.target.value }))}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                closeLinkEditor();
              }
            }}
          />
          {linkDraft.error && <span className="orf-rich-text-link-error">{linkDraft.error}</span>}
          <button type="submit" aria-label="应用链接" title="应用链接">
            <Check className="h-4 w-4" />
          </button>
          <button type="button" aria-label="移除链接" title="移除链接" onClick={() => editLink(null)}>
            <Unlink className="h-4 w-4" />
          </button>
          <button type="button" aria-label="关闭链接编辑" title="关闭" onClick={closeLinkEditor}>
            <X className="h-4 w-4" />
          </button>
        </form>
      )}
      <div className="orf-rich-text-editor-shell">
        <textarea
          ref={textareaRef}
          aria-label={placeholder}
          aria-multiline="true"
          className="orf-rich-text-editor-content"
          disabled={disabled}
          placeholder={placeholder}
          value={markdown}
          onChange={handleMarkdownChange}
          onClick={() => {
            refreshEditorContext();
            onEditorInteract?.();
          }}
          onDrop={handleDrop}
          onFocus={() => {
            if (suppressEditorInteractFocusRef.current) return;
            onEditorInteract?.();
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={() => refreshEditorContext()}
          onPaste={handlePaste}
          onSelect={() => refreshEditorContext()}
        />
        {mentionRange && mentionableUsers.length > 0 && (
          <div className="orf-comment-mention-menu orf-rich-text-mention-menu" role="listbox" aria-label="提及成员">
            {filteredMentionUsers.length > 0 ? (
              filteredMentionUsers.map((user, index) => (
                <button
                  key={user.id}
                  ref={(element) => {
                    mentionOptionRefs.current[index] = element;
                  }}
                  type="button"
                  role="option"
                  aria-selected={index === selectedMentionIndex}
                  className={clsx("orf-comment-mention-option", index === selectedMentionIndex && "orf-comment-mention-option-active")}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertMention(user);
                  }}
                >
                  <UserAvatar avatarUrl={user.avatarUrl} className="orf-rich-text-mention-avatar" frame={false} name={user.name} size="md" />
                  <span>
                    <span className="orf-comment-mention-name">{user.name}</span>
                    <span className="orf-comment-mention-email">{user.email}</span>
                  </span>
                </button>
              ))
            ) : (
              <div className="orf-comment-mention-empty">没有匹配成员</div>
            )}
          </div>
        )}
      </div>
      <div className="orf-rich-text-footer">
        <span className="orf-comment-hint">{footerHint}</span>
        {footer}
      </div>
    </div>
  );
}

function ToolbarButton({
  active = false,
  children,
  disabled = false,
  label,
  onClick,
}: {
  active?: boolean;
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={clsx("orf-rich-text-tool-button", active && "orf-rich-text-tool-button-active")}
      disabled={disabled}
      aria-label={label}
      aria-pressed={active}
      title={label}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export { orfRichTextHasMeaningfulContent };
