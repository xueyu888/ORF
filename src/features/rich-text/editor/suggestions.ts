import {
  AtSign, CodeXml, Heading1, Heading2, Heading3, Link, List, ListChecks, ListOrdered, Minus,
  Paperclip, Pilcrow, Quote, Table2, type LucideIcon,
} from "lucide-react";
import type { EditorState } from "prosemirror-state";
import pinyin from "tiny-pinyin";
import type { MentionMember } from "@orf/rich-text/editor";
import type { EditorCommandId } from "./commands";

type SlashItem = {
  id: EditorCommandId | "attachment" | "link" | "mention";
  title: string;
  keywords: string;
  icon: LucideIcon;
};
export const slashCommands: SlashItem[] = [
  { id: "paragraph", title: "正文", keywords: "text", icon: Pilcrow },
  { id: "heading1", title: "一级标题", keywords: "h1", icon: Heading1 },
  { id: "heading2", title: "二级标题", keywords: "h2", icon: Heading2 },
  { id: "heading3", title: "三级标题", keywords: "h3", icon: Heading3 },
  { id: "bulletList", title: "无序列表", keywords: "ul", icon: List },
  { id: "orderedList", title: "有序列表", keywords: "ol", icon: ListOrdered },
  { id: "taskList", title: "任务清单", keywords: "todo check", icon: ListChecks },
  { id: "blockquote", title: "引用", keywords: "quote", icon: Quote },
  { id: "codeBlock", title: "代码块", keywords: "pre", icon: CodeXml },
  { id: "horizontalRule", title: "分隔线", keywords: "divider hr", icon: Minus },
  { id: "table", title: "表格", keywords: "grid", icon: Table2 },
  { id: "attachment", title: "图片或附件", keywords: "image file", icon: Paperclip },
  { id: "link", title: "链接", keywords: "url", icon: Link },
  { id: "mention", title: "提及成员", keywords: "@", icon: AtSign },
];

export function indexMembers(members: readonly MentionMember[]) {
  return members.map((member) => {
    const syllables = pinyin.convertToPinyin(member.name, " ", true).split(" ");
    return {
      member,
      search: [member.name, member.email, syllables.join(""), syllables.map(part => part[0]).join("")].join(" ").toLowerCase(),
    };
  });
}

export type EditorRange = { from: number; to: number };
export function triggerAt(state: EditorState) {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.inlineContent || $from.parent.type.spec.code ||
    (state.storedMarks ?? $from.marks()).some(mark => mark.type.name === "link" || mark.type.spec.code)) return;
  const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 68), $from.parentOffset, "", "\ufffc");
  const match = /(?:^|\s)(\/[^\s/:\\\ufffc]{0,64})$|(?:^|[^\w@./:])(@[^\s@/:\ufffc]{0,64})$/u.exec(before);
  const token = match?.[1] ?? match?.[2];
  if (!token) return;
  return {
    kind: token[0] === "/" ? "slash" as const : "mention" as const,
    query: token.slice(1).toLowerCase(),
    from: $from.pos - token.length,
    to: $from.pos,
  };
}
