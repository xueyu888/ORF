import { useState, type ReactNode } from "react";
import {
  type OrfAttachmentReference,
  type OrfInlineMarkdownNode,
  type OrfMarkdownBlock,
  type OrfMarkdownList,
  type OrfMentionReference,
  hrefForOrfAutolink,
  normalizeSafeOrfRichTextHref,
  orfInlineNodesToPlainText,
  parseOrfInlineMarkdown,
  parseOrfMarkdownBlocks,
} from "./orfRichTextMarkdown";

const autolinkCandidatePattern = /\b(?:https?:\/\/|www\.)[^\s<>"']+/i;

export type OrfRichTextViewerUser = {
  email?: string | null;
  name: string;
};

export type OrfRichTextResolvedLink = {
  href: string;
  label: ReactNode;
};

export type OrfRichTextAttachmentPlacement = "block" | "inline";

export type OrfRichTextMarkdownViewerProps = {
  body: string;
  compact?: boolean;
  onToggleTaskItem?: (taskIndex: number) => void;
  enableTitleAutolinks?: boolean;
  renderAttachment?: (
    reference: OrfAttachmentReference,
    key: string,
    token: string,
    placement: OrfRichTextAttachmentPlacement,
  ) => ReactNode;
  renderLink?: (href: string, children: ReactNode, key: string) => ReactNode;
  renderMention?: (reference: OrfMentionReference, key: string) => ReactNode;
  renderPlainText?: (text: string, keyPrefix: string) => ReactNode[];
  resolveLink?: (href: string, label: ReactNode) => OrfRichTextResolvedLink | null;
  usersById?: ReadonlyMap<string, OrfRichTextViewerUser>;
};

const markdownClassNamePrefix = "orf-rich-text-markdown";

function isLikelyAutolinkTitle(label: string, href: string) {
  const trimmed = label.trim();
  if (trimmed.length < 3) return false;
  if (autolinkCandidatePattern.test(trimmed)) return false;

  try {
    const url = new URL(href);
    return trimmed !== url.hostname && trimmed !== url.toString();
  } catch {
    return true;
  }
}

function bareAutolinkHrefFor(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const nodes = parseOrfInlineMarkdown(trimmed);
  if (nodes.length === 1 && nodes[0]?.kind === "autolink" && nodes[0].text === trimmed && !nodes[0].text.startsWith("/")) {
    return hrefForOrfAutolink(nodes[0].text);
  }
  return null;
}

function containsNonTitleNode(nodes: readonly OrfInlineMarkdownNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "link" || node.kind === "autolink" || node.kind === "externalImage"
      || node.kind === "mention" || node.kind === "attachment" || node.kind === "hardBreak") {
      return true;
    }
    if ((node.kind === "bold" || node.kind === "italic" || node.kind === "strike") && containsNonTitleNode(node.children)) {
      return true;
    }
  }
  return false;
}

function trimTrailingHorizontalSpaces(value: string) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === " " || value[end - 1] === "\t")) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function endsWithHorizontalSpace(value: string) {
  const last = value[value.length - 1];
  return last === " " || last === "\t";
}

function trimTrailingWhitespaceNodes(nodes: readonly OrfInlineMarkdownNode[]): OrfInlineMarkdownNode[] {
  const result = [...nodes];
  while (result.length > 0) {
    const last = result[result.length - 1];
    if (!last || last.kind !== "text") break;
    const trimmed = trimTrailingHorizontalSpaces(last.text);
    if (!trimmed) {
      result.pop();
      continue;
    }
    result[result.length - 1] = { kind: "text", text: trimmed };
    break;
  }
  return result;
}

function titlePlainText(nodes: readonly OrfInlineMarkdownNode[]) {
  return orfInlineNodesToPlainText(nodes, {
    attachmentText: (reference) => reference.alt,
    hardBreakText: " ",
    redactCodeTokens: false,
  });
}

function paragraphTitleLinkFor(lines: string[]): { href: string; labelNodes: OrfInlineMarkdownNode[] } | null {
  if (lines.length === 2) {
    const href = bareAutolinkHrefFor(lines[1] ?? "");
    const rawLabel = (lines[0] ?? "").trim();
    if (!href || !rawLabel) return null;
    const labelNodes = parseOrfInlineMarkdown(rawLabel);
    if (containsNonTitleNode(labelNodes)) return null;
    if (!isLikelyAutolinkTitle(titlePlainText(labelNodes), href)) return null;
    return { href, labelNodes };
  }

  if (lines.length !== 1) return null;
  const parsedNodes = trimTrailingWhitespaceNodes(parseOrfInlineMarkdown(lines[0] ?? ""));
  if (parsedNodes.length < 2) return null;

  const lastNode = parsedNodes[parsedNodes.length - 1];
  if (!lastNode || lastNode.kind !== "autolink" || lastNode.text.startsWith("/")) return null;
  const href = hrefForOrfAutolink(lastNode.text);
  if (!href) return null;

  const prefixNodes = parsedNodes.slice(0, -1);
  const beforeAutolink = prefixNodes[prefixNodes.length - 1];
  if (!beforeAutolink || beforeAutolink.kind !== "text" || !endsWithHorizontalSpace(beforeAutolink.text)) return null;

  const labelNodes = trimTrailingWhitespaceNodes(prefixNodes);
  if (labelNodes.length === 0 || containsNonTitleNode(labelNodes)) return null;
  if (!isLikelyAutolinkTitle(titlePlainText(labelNodes), href)) return null;
  return { href, labelNodes };
}

function defaultRenderPlainText(text: string, keyPrefix: string) {
  return [<span key={`${keyPrefix}:text`}>{text}</span>];
}

function defaultRenderLink(href: string, children: ReactNode, key: string) {
  return (
    <a href={href} key={key} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

function defaultRenderMention(reference: OrfMentionReference, key: string, usersById: ReadonlyMap<string, OrfRichTextViewerUser>) {
  const user = usersById.get(reference.userId);
  const label = user?.name ?? reference.label;
  return (
    <span className="orf-rich-text-viewer-mention" key={key} title={user?.email || label}>
      @{label}
    </span>
  );
}

function defaultRenderAttachment(reference: OrfAttachmentReference, key: string) {
  return (
    <span key={key} className="orf-rich-text-viewer-attachment-missing">
      附件不可用：{reference.alt}
    </span>
  );
}

type InlineRenderContext = Required<Pick<OrfRichTextMarkdownViewerProps, "renderPlainText">> & {
  nextTaskAction?: () => () => void;
  renderAttachment: NonNullable<OrfRichTextMarkdownViewerProps["renderAttachment"]>;
  renderLink: NonNullable<OrfRichTextMarkdownViewerProps["renderLink"]>;
  renderMention: NonNullable<OrfRichTextMarkdownViewerProps["renderMention"]>;
  resolveLink?: OrfRichTextMarkdownViewerProps["resolveLink"];
  usersById: ReadonlyMap<string, OrfRichTextViewerUser>;
};

function resolvedLinkFor(
  href: string,
  label: ReactNode,
  resolveLink: OrfRichTextMarkdownViewerProps["resolveLink"],
): OrfRichTextResolvedLink {
  const resolved = resolveLink?.(href, label);
  const target = resolved && normalizeSafeOrfRichTextHref(resolved.href);
  return target ? { href: target, label: resolved.label } : { href, label };
}

function appendAllNodes(target: ReactNode[], items: readonly ReactNode[]) {
  for (const item of items) target.push(item);
}

function renderInlineNodes(
  inlineNodes: readonly OrfInlineMarkdownNode[],
  context: InlineRenderContext,
  keyPrefix: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  inlineNodes.forEach((node, index) => {
    const key = `${keyPrefix}:${index}`;
    switch (node.kind) {
      case "text":
        appendAllNodes(nodes, context.renderPlainText(node.text, `${key}:plain`));
        break;
      case "attachment":
        nodes.push(context.renderAttachment(node.reference, `${key}:attachment`, node.token, "inline"));
        break;
      case "mention":
        nodes.push(context.renderMention(node.reference, `${key}:mention`));
        break;
      case "link": {
        const children = renderInlineNodes(node.children, context, `${key}:md-link-label`);
        const link = resolvedLinkFor(node.href, children, context.resolveLink);
        nodes.push(context.renderLink(link.href, link.label, `${key}:md-link`));
        break;
      }
      case "externalImage": {
        if (node.children.length > 0) {
          appendAllNodes(nodes, context.renderPlainText("!", `${key}:ext-img-bang`));
          const children = renderInlineNodes(node.children, context, `${key}:ext-img-label`);
          const link = resolvedLinkFor(node.href, children, context.resolveLink);
          nodes.push(context.renderLink(link.href, link.label, `${key}:ext-img-link`));
        } else {
          appendAllNodes(nodes, context.renderPlainText(node.raw, `${key}:ext-img-raw`));
        }
        break;
      }
      case "autolink": {
        const href = hrefForOrfAutolink(node.text);
        if (!href) {
          appendAllNodes(nodes, context.renderPlainText(node.text, key));
          break;
        }
        const link = resolvedLinkFor(href, node.text, context.resolveLink);
        nodes.push(context.renderLink(link.href, link.label, `${key}:link`));
        break;
      }
      case "code":
        nodes.push(<code key={`${key}:code`}>{node.text}</code>);
        break;
      case "bold":
        nodes.push(<strong key={`${key}:bold`}>{renderInlineNodes(node.children, context, `${key}:bold-inner`)}</strong>);
        break;
      case "strike":
        nodes.push(<del key={`${key}:strike`}>{renderInlineNodes(node.children, context, `${key}:strike-inner`)}</del>);
        break;
      case "italic":
        nodes.push(<em key={`${key}:italic`}>{renderInlineNodes(node.children, context, `${key}:italic-inner`)}</em>);
        break;
      case "hardBreak":
        nodes.push(<br key={`${key}:explicit-br`} />);
        break;
    }
  });
  return nodes;
}

function renderInlineFragments(body: string, context: InlineRenderContext, keyPrefix: string): ReactNode[] {
  return renderInlineNodes(parseOrfInlineMarkdown(body), context, keyPrefix);
}

function renderLineBreakJoined(lines: string[], context: InlineRenderContext, keyPrefix: string) {
  const nodes: ReactNode[] = [];
  lines.forEach((line, lineIndex) => {
    appendAllNodes(nodes, renderInlineFragments(line, context, `${keyPrefix}:${lineIndex}`));
    if (lineIndex < lines.length - 1) nodes.push(<br key={`${keyPrefix}:br:${lineIndex}`} />);
  });
  return nodes;
}

function MarkdownCodeBlock({
  compact,
  content,
  language,
}: {
  compact: boolean;
  content: string;
  language: string | null;
}) {
  const [copied, setCopied] = useState(false);
  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  };

  return (
    <pre className={`${markdownClassNamePrefix}-code-block`}>
      {(language || !compact) && (
        <span className={`${markdownClassNamePrefix}-code-header`}>
          <small>{language ?? "code"}</small>
          {!compact && <button type="button" onClick={copyCode}>{copied ? "已复制" : "复制"}</button>}
        </span>
      )}
      <code>{content || " "}</code>
    </pre>
  );
}

function renderMarkdownList(list: OrfMarkdownList, context: InlineRenderContext, nodeKey: string) {
  const ListTag = list.ordered ? "ol" : "ul";
  return (
    <ListTag key={nodeKey} className={`${markdownClassNamePrefix}-list`} start={list.start && list.start !== 1 ? list.start : undefined}>
      {list.items.map((item, index) => (
        <li
          className={item.checked === null ? undefined : `${markdownClassNamePrefix}-task-item`}
          key={`${nodeKey}:item:${index}`}
        >
          {item.checked !== null && (
            <input
              aria-label={item.text || "任务"}
              checked={item.checked}
              disabled={!context.nextTaskAction}
              onChange={context.nextTaskAction?.()}
              onClick={(event) => event.stopPropagation()}
              type="checkbox"
            />
          )}
          {renderInlineFragments(item.text, context, `${nodeKey}:item:${index}`)}
          {item.segments.map((segment, segmentIndex) => (
            segment.kind === "continuation" ? (
              <span className={`${markdownClassNamePrefix}-list-continuation`} key={`${nodeKey}:item:${index}:continuation:${segmentIndex}`}>
                {renderLineBreakJoined(segment.lines, context, `${nodeKey}:item:${index}:continuation:${segmentIndex}`)}
              </span>
            ) : (
              renderMarkdownList(segment.list, context, `${nodeKey}:item:${index}:child:${segmentIndex}`)
            )
          ))}
        </li>
      ))}
    </ListTag>
  );
}

function renderMarkdownBlocks(
  blocks: readonly OrfMarkdownBlock[],
  context: InlineRenderContext,
  options: { compact: boolean; enableTitleAutolinks: boolean },
): ReactNode[] {
  return blocks.map((block) => {
    if (block.kind === "attachment") {
      return context.renderAttachment(block.reference, block.key, block.token, "block");
    }
    if (block.kind === "code") {
      return <MarkdownCodeBlock compact={options.compact} content={block.content} key={block.key} language={block.language} />;
    }
    if (block.kind === "heading") {
      const Tag = `h${Math.min(options.compact ? 4 : block.level, 6)}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      const headingClassName = [
        `${markdownClassNamePrefix}-heading`,
        `${markdownClassNamePrefix}-heading-${block.level}`,
        options.compact ? `${markdownClassNamePrefix}-heading-compact` : null,
      ].filter(Boolean).join(" ");
      return (
        <Tag className={headingClassName} key={block.key}>
          {renderInlineFragments(block.text, context, block.key)}
        </Tag>
      );
    }
    if (block.kind === "divider") {
      return <hr className={`${markdownClassNamePrefix}-divider`} key={block.key} />;
    }
    if (block.kind === "quote") {
      return (
        <blockquote className={`${markdownClassNamePrefix}-quote`} key={block.key}>
          {renderMarkdownBlocks(block.blocks, context, { compact: options.compact, enableTitleAutolinks: false })}
        </blockquote>
      );
    }
    if (block.kind === "list") {
      return renderMarkdownList(block.list, context, block.key);
    }
    if (block.kind === "table") {
      const headerCount = block.table.headers.length;
      return (
        <div className={`${markdownClassNamePrefix}-table-wrap`} key={block.key}>
          <table className={`${markdownClassNamePrefix}-table`}>
            <thead>
              <tr>
                {block.table.headers.map((header, index) => (
                  <th style={{ textAlign: block.table.alignments[index] ?? undefined }} key={`${block.key}:header:${index}`}>
                    {renderInlineFragments(header, context, `${block.key}:header:${index}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.table.rows.map((row, rowIndex) => {
                const missingColumns = headerCount - row.length;
                return (
                  <tr key={`${block.key}:row:${rowIndex}`}>
                    {row.map((cell, cellIndex) => (
                      <td style={{ textAlign: block.table.alignments[cellIndex] ?? undefined }} key={`${block.key}:cell:${rowIndex}:${cellIndex}`}>
                        {renderInlineFragments(cell, context, `${block.key}:cell:${rowIndex}:${cellIndex}`)}
                      </td>
                    ))}
                    {missingColumns > 0 && (
                      <td colSpan={missingColumns > 1 ? missingColumns : undefined} key={`${block.key}:pad:${rowIndex}`} />
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      );
    }
    if (options.enableTitleAutolinks && block.kind === "paragraph") {
      const titleLink = paragraphTitleLinkFor(block.lines);
      if (titleLink) {
        const link = resolvedLinkFor(
          titleLink.href,
          renderInlineNodes(titleLink.labelNodes, context, `${block.key}:title-link-label`),
          context.resolveLink,
        );
        return (
          <p className={`${markdownClassNamePrefix}-paragraph`} key={block.key}>
            {context.renderLink(link.href, link.label, `${block.key}:title-link`)}
          </p>
        );
      }
    }
    return (
      <p className={`${markdownClassNamePrefix}-paragraph`} key={block.key}>
        {renderLineBreakJoined(block.lines, context, block.key)}
      </p>
    );
  });
}

export function OrfRichTextMarkdownViewer({
  body,
  compact = false,
  onToggleTaskItem,
  enableTitleAutolinks = false,
  renderAttachment,
  renderLink = defaultRenderLink,
  renderMention,
  renderPlainText = defaultRenderPlainText,
  resolveLink,
  usersById = new Map(),
}: OrfRichTextMarkdownViewerProps) {
  const blocks = parseOrfMarkdownBlocks(body);
  if (blocks.length === 0) return null;

  let taskIndex = 0;
  const context: InlineRenderContext = {
    nextTaskAction: onToggleTaskItem && (() => {
      const index = taskIndex++;
      return () => onToggleTaskItem(index);
    }),
    renderAttachment: renderAttachment ?? defaultRenderAttachment,
    renderLink,
    renderMention: renderMention ?? ((reference, key) => defaultRenderMention(reference, key, usersById)),
    renderPlainText,
    resolveLink,
    usersById,
  };

  return <>{renderMarkdownBlocks(blocks, context, { compact, enableTitleAutolinks })}</>;
}
