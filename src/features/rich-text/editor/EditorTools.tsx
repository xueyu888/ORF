import {
  AlignCenter, AlignLeft, AlignRight, AtSign, Bold, Check, Code, Columns2, Heading2, Italic, Link,
  List, ListChecks, Paperclip, Plus, Rows2, Strikethrough, Table2, TableColumnsSplit, TableRowsSplit,
  Trash2, Type, Unlink, X, type LucideIcon,
} from "lucide-react";
import { TextSelection, type EditorState, type SelectionBookmark, type Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { type Ref, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isImeComposingEvent } from "../../../components/primitives/overlayUtils";
import { orfRichTextMentionLabel } from "@orf/rich-text/tokens";
import { orfSchema } from "@orf/rich-text/document";
import type { EditorMentions, MentionMember } from "@orf/rich-text/editor";
import { applyLink, canFormat, type EditorCommandId, isInTable, linkHref, runEditorCommand } from "./commands";
import { FloatingTools, useTouchControls } from "./FloatingTools";
import { indexMembers, slashCommands, triggerAt, type EditorRange } from "./suggestions";

type Tool = [EditorCommandId | "link", string, LucideIcon];
const formats: Tool[] = [
  ["strong", "加粗", Bold], ["em", "斜体", Italic], ["strike", "删除线", Strikethrough],
  ["code", "行内代码", Code], ["link", "链接", Link],
  ["heading2", "二级标题", Heading2], ["bulletList", "无序列表", List], ["taskList", "任务清单", ListChecks],
];
const tableTools: Tool[] = [
  ["addRow", "下方插入行", TableRowsSplit], ["deleteRow", "删除行", Rows2],
  ["addColumn", "右侧插入列", TableColumnsSplit], ["deleteColumn", "删除列", Columns2],
  ["alignLeft", "左对齐", AlignLeft], ["alignCenter", "居中", AlignCenter], ["alignRight", "右对齐", AlignRight],
  ["deleteTable", "删除表格", Trash2],
];
type Command = EditorCommandId | "attachment" | "mention" | "link";
type Choice = { id: Command; title: string; icon: LucideIcon } | { member: MentionMember };
type LinkTarget = { bookmark: SelectionBookmark; slash: boolean; href: string };
type Mode = "insert" | "format" | "closed" | LinkTarget;
export type ToolsHandle = {
  keyDown: (event: KeyboardEvent) => boolean;
  map: (transaction: Transaction) => void;
  openLink: () => void;
};
type Props = {
  ref: Ref<ToolsHandle>;
  state: EditorState;
  view: EditorView;
  mentions?: EditorMentions;
  upload: boolean;
  pickFiles: (range?: EditorRange) => void;
  hint: (message: string) => void;
};

function LinkEditor({ target, view, close }: { target: LinkTarget; view: EditorView; close: () => void }) {
  const [value, setValue] = useState(target.href);
  const [error, setError] = useState(false);
  const commit = (href: string) => {
    if (applyLink(view, target.bookmark, href, target.slash ? target.bookmark.resolve(view.state.doc) : undefined)) close();
    else setError(true);
  };
  return (
    <div className="orf-editor-link" role="dialog" aria-label="编辑链接">
      <input autoFocus aria-label="链接地址" placeholder="粘贴或输入链接" value={value} type="url"
        onFocus={event => event.currentTarget.select()} onChange={event => { setValue(event.target.value); setError(false); }}
        onKeyDown={event => {
          event.stopPropagation();
          if (isImeComposingEvent(event)) return;
          if (event.key === "Escape") close();
          if (event.key === "Enter") { event.preventDefault(); if (value.trim()) commit(value.trim()); }
        }} />
      <button type="button" aria-label="应用链接" disabled={!value.trim()} onClick={() => commit(value.trim())}><Check /></button>
      {target.href && <button type="button" aria-label="移除链接" onClick={() => commit("")}><Unlink /></button>}
      <button type="button" aria-label="取消" onClick={close}><X /></button>
      {error && <span role="alert">请输入有效的链接地址</span>}
    </div>
  );
}

export function EditorTools({ ref, state, view, mentions, upload, pickFiles, hint }: Props) {
  const touch = useTouchControls();
  const [mode, setMode] = useState<Mode>();
  const [index, setIndex] = useState(0);
  const menu = useRef<HTMLDivElement>(null);
  const { selection } = state;
  const trigger = mode === undefined ? triggerAt(state) : undefined;
  const candidates = trigger?.kind === "mention" ? mentions?.candidates : undefined;
  const members = useMemo(() => candidates ? indexMembers(candidates) : [], [candidates]);
  const { query = "" } = trigger ?? {};
  const inCode = Boolean(selection.$from.parent.type.spec.code);
  const choices: Choice[] = trigger?.kind === "mention" ? members.filter(item => item.search.includes(query)).slice(0, 50)
    : mode === "insert" || trigger?.kind === "slash" ? slashCommands.filter(item => {
      if (!(item.title + item.id + item.keywords).toLowerCase().includes(query)) return false;
      if (item.id === "attachment") return upload;
      if (item.id === "mention") return Boolean(mentions);
      return canFormat(state, item.id);
    }) : [];
  const current = index < choices.length ? index : 0;
  const inTable = isInTable(state);
  const textSelected = selection instanceof TextSelection && !selection.empty;
  const link = typeof mode === "object" ? mode : undefined;
  const close = () => { setMode("closed"); view.focus(); };
  const openLink = (range?: EditorRange) => {
    const selected = range ? TextSelection.create(state.doc, range.from, range.to) : selection;
    setMode({ bookmark: selected.getBookmark(), slash: Boolean(range), href: range ? "" : linkHref(state) });
  };
  const execute = (command: Command, range?: EditorRange) => {
    if (command === "link") return openLink(range);
    setMode("closed");
    if (command === "attachment") return pickFiles(range);
    if (command === "mention") {
      const { from, to } = range ?? selection;
      const before = state.doc.resolve(from).nodeBefore?.text;
      const prefix = before && /[\w@./:]$/.test(before) ? " @" : "@";
      view.dispatch(state.tr.insertText(prefix, from, to).scrollIntoView());
    } else if (!runEditorCommand(view, command, range)) {
      hint("当前位置不支持此格式");
    }
    view.focus();
  };
  const choose = (choice: Choice) => {
    if ("id" in choice) return execute(choice.id, trigger);
    const { userId, name } = choice.member;
    const atom = orfSchema.nodes.mention.create({ userId, label: orfRichTextMentionLabel(name) });
    if (trigger) view.dispatch(state.tr.replaceWith(trigger.from, trigger.to, atom).scrollIntoView());
    view.focus();
  };

  useLayoutEffect(() => {
    if (!link) setMode(undefined);
    setIndex(0);
  }, [selection, state.doc]);
  useLayoutEffect(() => {
    menu.current?.children[current]?.scrollIntoView({ block: "nearest" });
  }, [current, query]);
  useImperativeHandle(ref, () => ({
    openLink,
    map(transaction) {
      if (link && transaction.docChanged) {
        setMode(current => typeof current === "object"
          ? { ...current, bookmark: current.bookmark.map(transaction.mapping) } : current);
      }
    },
    keyDown(event) {
      if (event.key === "Escape" && (choices.length || link || mode === "format" || (textSelected && !mode))) {
        close();
        return true;
      }
      if (!choices.length || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        setIndex((current + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
        return true;
      }
      if (event.key !== "Enter" && event.key !== "Tab") return false;
      choose(choices[current]);
      return true;
    },
  }));
  const showFormats = !inCode && (mode === "format" || (textSelected && mode !== "closed"));
  if (!touch && !link && !choices.length && !showFormats && !inTable) return null;
  return (
    <FloatingTools view={view} touch={touch}
      anchor={choices.length ? "caret" : inTable && !showFormats && !link ? "table" : "selection"}>
      {link ? <LinkEditor target={link} view={view} close={close} /> : choices.length ? (
        <div ref={menu} className="orf-editor-menu" role="listbox" aria-label={trigger?.kind === "mention" ? "提及成员" : "插入内容"}>
          {choices.map((item, i) => {
            const member = "member" in item ? item.member : undefined;
            const Icon = "icon" in item ? item.icon : AtSign;
            return (
              <button key={"id" in item ? item.id : item.member.userId} type="button" role="option"
                aria-selected={i === current} onPointerMove={() => setIndex(i)} onClick={() => choose(item)}>
                <Icon />{"title" in item ? item.title : item.member.name}
                {member?.email && <small>{member.email}</small>}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="orf-editor-bar" role="toolbar" aria-label="编辑工具">
          {touch && !showFormats && !inTable && <button type="button" aria-label="更多插入" disabled={inCode} onClick={() => setMode("insert")}><Plus /></button>}
          {showFormats || inTable ? (showFormats ? formats : tableTools).map(([id, title, Icon]) => {
            const disabled = !canFormat(state, id);
            const boundary = disabled && (id === "strong" || id === "em" || id === "strike");
            const mark = orfSchema.marks[id];
            return (
              <button key={id} type="button" title={boundary ? "请选中完整单词" : title} aria-label={title}
                disabled={disabled} aria-pressed={mark ? state.doc.rangeHasMark(selection.from, selection.to, mark) : undefined}
                onClick={() => execute(id)}><Icon /></button>
            );
          }) : (
            <>
              <button type="button" aria-label="文字格式" disabled={inCode} onClick={() => setMode("format")}><Type /></button>
              {mentions && <button type="button" aria-label="提及成员" disabled={inCode} onClick={() => execute("mention")}><AtSign /></button>}
              {upload && <button type="button" aria-label="上传附件" disabled={inCode} onClick={() => pickFiles()}><Paperclip /></button>}
              <button type="button" aria-label="插入表格" disabled={!canFormat(state, "table")} onClick={() => execute("table")}><Table2 /></button>
            </>
          )}
        </div>
      )}
    </FloatingTools>
  );
}
