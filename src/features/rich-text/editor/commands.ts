import { isOrfWordBoundary, orfSchema, serializeMarkdownLinkHref } from "@orf/rich-text/document";
import { baseKeymap, chainCommands, exitCode, newlineInCode, toggleMark } from "prosemirror-commands";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import { closeHistory, history, redo, undo } from "prosemirror-history";
import { undoInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { liftListItem, sinkListItem, splitListItemKeepMarks } from "prosemirror-schema-list";
import {
  TextSelection, type Command, type EditorState, type Plugin,
  type Selection, type SelectionBookmark,
} from "prosemirror-state";
import { goToNextCell, isInTable, tableEditing } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { clipboardPlugin } from "./clipboard";
import { blockCommands, markdownInputRules, replaceTrigger } from "./inputRules";
import { nextCell, tableCommands } from "./tables";

export { isInTable };
const { listItem, hardBreak } = orfSchema.nodes;
const { strong, em, strike, code, link } = orfSchema.marks;
type Range = { from: number; to: number };

function textOnly(selection: Selection) {
  const { $from, $to } = selection;
  return selection instanceof TextSelection && $from.sameParent($to) && !$from.parent.type.spec.code &&
    (selection.empty || $from.parent.cut($from.parentOffset, $to.parentOffset).children.every(node => node.isText));
}

const commands = {
  ...blockCommands,
  ...tableCommands,
  strong: toggleMark(strong),
  em: toggleMark(em),
  strike: toggleMark(strike),
  code: (state, dispatch) => textOnly(state.selection) && toggleMark(code)(state, dispatch),
} satisfies Record<string, Command>;
export type EditorCommandId = keyof typeof commands;

function splitsWord(state: EditorState, id: EditorCommandId) {
  if (id !== "em" && id !== "strong" && id !== "strike") return false;
  const { from, to, empty } = state.selection;
  return empty
    ? !isOrfWordBoundary(state.doc, from)
    : !isOrfWordBoundary(state.doc, from, "start") || !isOrfWordBoundary(state.doc, to, "end");
}

export function canFormat(state: EditorState, id: EditorCommandId | "link"): boolean {
  if (id === "link") return textOnly(state.selection);
  const command: Command = commands[id];
  return !splitsWord(state, id) && command(state);
}

export function runEditorCommand(view: EditorView, id: EditorCommandId, range?: Range): boolean {
  if (!view.editable || view.composing) return false;
  if (range) {
    const tr = replaceTrigger(view.state, range.from, range.to, commands[id]);
    if (!tr) return false;
    view.dispatch(tr);
    return true;
  }
  return !splitsWord(view.state, id) && commands[id](view.state, view.dispatch);
}

// A link can span several runs of text with different emphasis.
function selectionLink({ $from, to, empty }: Selection) {
  const { parent } = $from;
  let index = $from.index();
  let mark = link.isInSet(parent.maybeChild(index)?.marks ?? []);
  if (!mark && empty && !$from.textOffset && index > 0) mark = link.isInSet(parent.child(--index).marks);
  if (!mark) return;
  let from = $from.posAtIndex(index);
  let end = from + parent.child(index).nodeSize;
  for (let i = index - 1; i >= 0 && mark.isInSet(parent.child(i).marks); i--) from -= parent.child(i).nodeSize;
  for (let i = index + 1; i < parent.childCount && mark.isInSet(parent.child(i).marks); i++) end += parent.child(i).nodeSize;
  if (to <= end) return { from, to: end, href: mark.attrs.href as string };
}

export function linkHref(state: EditorState): string {
  return selectionLink(state.selection)?.href ?? "";
}

export function applyLink(view: EditorView, bookmark: SelectionBookmark, href: string, range?: Range): boolean {
  if (!view.editable || view.composing) return false;
  const { state } = view;
  const selection = bookmark.resolve(state.doc);
  if (!textOnly(selection)) return false;
  const existing = range ? undefined : selectionLink(selection);
  const { from, to } = range ?? (selection.empty ? existing : null) ?? selection;
  const tr = closeHistory(state.tr.setSelection(selection));
  if (!href.trim()) {
    if (!existing) return false;
    tr.removeMark(from, to, link);
  } else {
    const safe = serializeMarkdownLinkHref(href);
    if (!safe) return false;
    const mark = link.create({ href: safe });
    if (from === to || range) {
      tr.replaceWith(from, to, orfSchema.text(safe, [mark]));
      tr.setSelection(TextSelection.create(tr.doc, from + safe.length));
    } else {
      tr.addMark(from, to, mark);
    }
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

const liftItem = liftListItem(listItem);
const listEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if ($from.node(-1)?.type !== listItem) return false;
  if (empty && !$from.parent.content.size) return liftItem(state, dispatch);
  const checked = $from.node(-1).attrs.checked === null ? null : false;
  return splitListItemKeepMarks(listItem, { checked })(state, dispatch);
};
const listBackspace: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  return empty && !$from.parentOffset && $from.node(-1)?.type === listItem &&
    !$from.index(-1) && liftItem(state, dispatch);
};

const insertBreak: Command = (state, dispatch) => {
  if (!state.selection.$from.parent.type.contentMatch.matchType(hardBreak)) return false;
  dispatch?.(state.tr.replaceSelectionWith(hardBreak.create(), false).scrollIntoView());
  return true;
};

type EditorPluginOptions = {
  onFiles(files: File[], pos?: number): void;
  openLink(): void;
  onHint(message: string): void;
};

export function editorPlugins({ onFiles, openLink, onHint }: EditorPluginOptions): Plugin[] {
  const mark = (id: "strong" | "em" | "strike" | "code"): Command => (state, dispatch) => {
    if (splitsWord(state, id)) onHint("请选中完整单词");
    else if (!commands[id](state, dispatch)) onHint("请选中可格式化的文字");
    return true;
  };
  return [
    history(),
    markdownInputRules(),
    clipboardPlugin(onFiles, onHint, applyLink),
    keymap({
      "Mod-a": (state, dispatch) => {
        const { doc } = state;
        if (doc.childCount !== 1 || !doc.firstChild?.isTextblock) return false;
        dispatch?.(state.tr.setSelection(TextSelection.create(doc, 1, doc.content.size - 1)));
        return true;
      },
      "Mod-b": mark("strong"), "Mod-i": mark("em"), "Mod-Shift-x": mark("strike"), "Mod-e": mark("code"),
      "Mod-k": state => {
        if (canFormat(state, "link")) openLink();
        else onHint("请在同一段文字中添加链接");
        return true;
      },
      "Mod-z": undo, "Mod-Shift-z": redo, "Mod-y": redo,
      Tab: chainCommands(nextCell, sinkListItem(listItem)),
      "Shift-Tab": chainCommands(goToNextCell(-1), liftItem),
      Enter: chainCommands(listEnter, (state, dispatch) => isInTable(state) && insertBreak(state, dispatch)),
      "Shift-Enter": chainCommands(newlineInCode, insertBreak),
      Backspace: chainCommands(undoInputRule, listBackspace),
      ArrowDown(state, dispatch) {
        const { $from, empty } = state.selection;
        return empty && Boolean($from.parent.type.spec.code) && $from.pos === $from.end() &&
          $from.after() === $from.end(-1) && exitCode(state, dispatch);
      },
    }),
    dropCursor({ color: "currentColor", width: 2 }),
    gapCursor(),
    tableEditing(),
    keymap(baseKeymap),
  ];
}
