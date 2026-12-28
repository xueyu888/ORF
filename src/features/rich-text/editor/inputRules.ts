import { orfSchema } from "@orf/rich-text/document";
import { lift, setBlockType, wrapIn } from "prosemirror-commands";
import { closeHistory } from "prosemirror-history";
import { InputRule, inputRules } from "prosemirror-inputrules";
import type { Node } from "prosemirror-model";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, Selection, TextSelection, type Command } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import { emptyTable } from "./tables";

const { paragraph, heading, bulletList, orderedList, listItem, blockquote, codeBlock, horizontalRule } = orfSchema.nodes;

function listCommand(kind: "task" | "bullet" | "ordered", start = 1): Command {
  const type = kind === "ordered" ? orderedList : bulletList;
  const attrs = type === orderedList ? { start } : null;
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    if ($from.node(-1)?.type === listItem) {
      const depth = $from.depth - 2;
      if ($to.depth < depth || $to.node(depth) !== $from.node(depth)) return false;
      if (dispatch) {
        const tr = state.tr;
        const list = $from.node(depth);
        if (kind !== "task" && type !== list.type) tr.setNodeMarkup($from.before(depth), type, attrs);
        list.forEach((item, offset, index) => {
          if (index < $from.index(depth) || index > $to.index(depth)) return;
          const checked = kind === "task" ? item.attrs.checked ?? false : null;
          if (checked !== item.attrs.checked) tr.setNodeAttribute($from.start(depth) + offset, "checked", checked);
        });
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    if (isInTable(state)) return false;
    return wrapInList(type, attrs)(state, dispatch && (tr => {
      if (kind === "task") {
        tr.doc.nodesBetween(tr.selection.from, tr.selection.to, (node, pos) => {
          if (node.type !== listItem) return;
          tr.setNodeAttribute(pos, "checked", false);
          return false;
        });
      }
      dispatch(tr);
    }));
  };
}

function insertBlock(create: () => Node): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    if (!$from.sameParent($to) || !$from.parent.isTextblock || $from.parent.type === codeBlock ||
        $from.node(-1)?.type === listItem || isInTable(state)) return false;
    if (!dispatch) return true;
    const block = create();
    const tr = state.tr.replaceSelectionWith(block);
    const from = tr.mapping.map($from.pos, -1);
    const to = tr.mapping.map($to.pos);
    tr.doc.nodesBetween(from, to, (node, pos) => {
      if (node !== block) return;
      if (node.type === horizontalRule) {
        const after = pos + node.nodeSize;
        if (!tr.doc.resolve(after).nodeAfter) tr.insert(after, paragraph.create());
        tr.setSelection(Selection.near(tr.doc.resolve(after)));
      } else {
        tr.setSelection(TextSelection.create(tr.doc, pos + 3));
      }
      return false;
    });
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export const blockCommands = {
  paragraph(state, dispatch) {
    const { $from } = state.selection;
    if ($from.node(-1)?.type === listItem) return liftListItem(listItem)(state, dispatch);
    if ($from.node(-1)?.type === blockquote) return lift(state, dispatch);
    return setBlockType(paragraph)(state, dispatch) || $from.parent.type === paragraph;
  },
  heading1: setBlockType(heading, { level: 1 }),
  heading2: setBlockType(heading, { level: 2 }),
  heading3: setBlockType(heading, { level: 3 }),
  bulletList: listCommand("bullet"),
  orderedList: listCommand("ordered"),
  taskList: listCommand("task"),
  blockquote: wrapIn(blockquote),
  codeBlock(state, dispatch) {
    // setBlockType would otherwise silently delete inline atoms.
    let compatible = true;
    state.doc.nodesBetween(state.selection.from, state.selection.to, node => {
      if (node.isTextblock && node.children.some(child => !child.isText)) compatible = false;
    });
    return compatible && setBlockType(codeBlock)(state, dispatch);
  },
  horizontalRule: insertBlock(() => horizontalRule.create()),
  table: insertBlock(emptyTable),
} satisfies Record<string, Command>;

// Run the command against the text after its trigger is removed. Only the
// combined transaction reaches plugins, history and the business consumer.
export function replaceTrigger(state: EditorState, from: number, to: number, command: Command) {
  const tr = closeHistory(state.tr.delete(from, to));
  const after = EditorState.create({ doc: tr.doc, selection: tr.selection });
  const applied = command(after, change => {
    for (const step of change.steps) tr.step(step);
    if (change.selectionSet) tr.setSelection(change.selection.getBookmark().resolve(tr.doc));
  });
  return applied ? tr.scrollIntoView() : null;
}

function rule(pattern: RegExp, command: (match: RegExpMatchArray) => Command) {
  return new InputRule(pattern, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parentOffset || $start.parent.type !== paragraph) return null;
    return replaceTrigger(state, start, end, command(match));
  }, { inCodeMark: false });
}

export function markdownInputRules() {
  return inputRules({ rules: [
    rule(/^(#{1,6}) $/, match => setBlockType(heading, { level: match[1].length })),
    rule(/^[-*+] $/, () => blockCommands.bulletList),
    rule(/^(\d{1,9})\. $/, match => listCommand("ordered", Number(match[1]))),
    rule(/^\[ ?\] $/, () => blockCommands.taskList),
    rule(/^> $/, () => blockCommands.blockquote),
    rule(/^```$/, () => blockCommands.codeBlock),
    rule(/^---$/, () => blockCommands.horizontalRule),
  ] });
}
