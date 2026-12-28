import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { EditorState } from "prosemirror-state";
import { ValidationError } from "prosemirror-model";
import { history, undo } from "prosemirror-history";
import { extractEffectiveOrfAttachmentReferences, extractEffectiveOrfMentionReferences } from "@orf/rich-text";
import {
  decodeOrfMarkdownToDocument, documentsSemanticallyEqual, encodeOrfDocumentToMarkdown,
  isDocumentEmpty, orfDocumentNormalizationPlugin, orfSchema, toggleTaskItemInDocument,
} from "@orf/rich-text/document";
import { renderToStaticMarkup } from "react-dom/server";
import { stripChatNotificationMarkdown } from "@orf/contracts/domain/chatNotificationPresentation";
import { feedbackIssueBodyPreview } from "@orf/feedback-module/contracts";
import { OrfRichTextMarkdownViewer } from "../src/features/rich-text/OrfRichTextMarkdownViewer";
import { ChatMarkdown } from "../src/features/chat/chatMarkdown";
import { chatMessageClipboardPayload, writeChatMessageClipboard } from "../src/features/chat/chatMessageClipboard";
import { normalizePastedOrfRichText } from "../src/features/rich-text/orfRichTextClipboard";
import {
  applyOrfMarkdownLink,
  applyOrfMarkdownLinkInDocument,
  extractOrfMentionReferences,
  formatOrfMarkdownLinkToken,
  isSafeOrfRichTextHref,
  matchOrfAttachmentMarkdownTokens,
  orfMentionMarkdown,
  orfRichTextMarkdownToPlainText,
  orfRichTextMarkdownToPortableMarkdown,
  parseOrfInlineMarkdown,
  parseOrfMarkdownBlocks,
  parseOrfMarkdownLinkToken,
  removeOrfMarkdownLink,
  removeOrfMarkdownLinkInDocument,
  resolveOrfMarkdownLinkSelection,
  type OrfInlineMarkdownNode,
} from "../src/features/rich-text/orfRichTextMarkdown";
import {
  applyOrfLineMarkdown,
  continueOrfMarkdownListOnEnter,
  editOrfEditorLink,
  getOrfRichTextBlockState,
  inferOrfTextChange,
  type OrfTextChange,
  replaceOrfEditorText,
} from "../src/features/rich-text/orfRichTextEditorModel";
import { draftFromStoredBody, reconcileMentions, serializeDraft, type ChatDraft } from "../src/features/chat/feed/chatModels";
import type { ChatMessage } from "../src/types/orf";

test("rich text paste normalizes external ordered list markers and continuations", () => {
  const normalized = normalizePastedOrfRichText([
    "1、A 端问题确认",
    "A 端 15:54 后新对象曾卡在 PENDING",
    "  • rule_id=A-primary",
    "1) A 端修正",
    "A outbound rule 当前保持",
    "（2）A->B 新增验证",
  ].join("\n"));

  assert.equal(normalized, [
    "1. A 端问题确认",
    "    A 端 15:54 后新对象曾卡在 PENDING",
    "  - rule_id=A-primary",
    "1. A 端修正",
    "    A outbound rule 当前保持",
    "2. A->B 新增验证",
  ].join("\n"));
});

test("rich text paste keeps blank-line-separated bold sections outside list continuations", () => {
  const normalized = normalizePastedOrfRichText([
    "**今日完成： **",
    "",
    "- 把反馈处理人体系重新理顺了。",
    "- 评论通知能带上正文和图片。",
    "",
    "**当前问题： **",
    "",
    "- 无。",
  ].join("\n"));

  assert.equal(normalized, [
    "**今日完成： **",
    "",
    "- 把反馈处理人体系重新理顺了。",
    "- 评论通知能带上正文和图片。",
    "",
    "**当前问题： **",
    "",
    "- 无。",
  ].join("\n"));

  const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, {
    body: normalized,
    compact: true,
  }));

  assert.doesNotMatch(html, /orf-rich-text-markdown-code-block/);
  assert.match(html, /<strong><span>当前问题： <\/span><\/strong>/);
});

test("rich text viewer keeps list continuations and nested lists inside one ordered list", () => {
  const body = [
    "1. A 端问题确认",
    "    A 端 15:54 后新对象曾卡在 PENDING",
    "  - rule_id=A-primary",
    "1. A 端修正",
    "    A outbound rule 当前保持",
  ].join("\n");
  const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body }));

  assert.match(html, /<ol class="orf-rich-text-markdown-list">/);
  assert.equal((html.match(/<ol /g) ?? []).length, 1);
  assert.equal((html.match(/<li/g) ?? []).length, 3);
  assert.match(html, /A 端 15:54 后新对象曾卡在 PENDING/);
  assert.match(html, /<ul class="orf-rich-text-markdown-list">/);
});

test("rich text viewer renders headings with shared markdown classes", () => {
  const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, {
    body: "## 二级\n\n#### 四级",
    compact: true,
  }));

  assert.match(html, /<h4 class="orf-rich-text-markdown-heading orf-rich-text-markdown-heading-2 orf-rich-text-markdown-heading-compact">/);
  assert.match(html, /<h4 class="orf-rich-text-markdown-heading orf-rich-text-markdown-heading-4 orf-rich-text-markdown-heading-compact">/);
  for (const prefix of ["chat", "work-log", "comment", "drive"]) {
    assert.doesNotMatch(html, new RegExp(`orf-${prefix}-markdown`));
  }
});

test("rich text compact heading styles preserve markdown heading levels", () => {
  const css = readFileSync("src/styles/controls.css", "utf8");
  assert.match(css, /\.orf-rich-text-markdown-heading-2\.orf-rich-text-markdown-heading-compact\s*\{[^}]*font-size:\s*1\.28em;/s);
  assert.match(css, /\.orf-rich-text-markdown-heading-4\.orf-rich-text-markdown-heading-compact,[^}]*\{[^}]*font-size:\s*1\.08em;/s);
});

test("chat notification images keep inline attachments inside valid paragraph markup", () => {
  const html = renderToStaticMarkup(React.createElement(ChatMarkdown, {
    body: "证据：![截图](orf-attachment:attachment-1)",
    commentImageAttachmentIds: ["attachment-1"],
    usersById: new Map(),
  }));

  assert.match(html, /data-attachment-placement="inline"/);
  assert.doesNotMatch(html, /<p[^>]*>[^]*<figure/);
  assert.doesNotMatch(html, /<figcaption>/);
});

test("chat message clipboard keeps portable markdown and rich html from one projection", async () => {
  const message = {
    attachments: [{ fileName: "验收记录.md" }],
    body: [
      "## 验收结论",
      "",
      "- **通过** @[冯成](orf-user:user-1)",
      "- [查看反馈](/feedback/fb-1)",
      "",
      "![现场截图](orf-attachment:attachment-1)",
    ].join("\n"),
  } as Pick<ChatMessage, "attachments" | "body">;

  assert.equal(
    orfRichTextMarkdownToPortableMarkdown(message.body),
    [
      "## 验收结论",
      "",
      "- **通过** @冯成",
      "- [查看反馈](/feedback/fb-1)",
      "",
      "[附件] 现场截图",
    ].join("\n"),
  );

  const payload = chatMessageClipboardPayload(message);
  assert.equal(payload.text, [
    "## 验收结论",
    "",
    "- **通过** @冯成",
    "- [查看反馈](/feedback/fb-1)",
    "",
    "[图片] 现场截图",
    "",
    "[附件] 验收记录.md",
  ].join("\n"));
  assert.match(payload.html, /<strong><span>通过<\/span><\/strong>/);
  assert.match(payload.html, /<a href="\/feedback\/fb-1"/);
  assert.match(payload.html, /\[图片\] 现场截图/);
  assert.match(payload.html, /\[附件\] 验收记录.md/);
  assert.doesNotMatch(payload.html, /orf-user:user-1|orf-attachment:attachment-1/);

  const writtenItems: ClipboardItem[] = [];
  class TestClipboardItem {
    constructor(readonly items: Record<string, Blob>) {}
  }
  await writeChatMessageClipboard(
    payload,
    {
      write: async (items) => {
        writtenItems.push(...items);
      },
      writeText: async () => {
        assert.fail("rich clipboard should not use plain fallback");
      },
    },
    TestClipboardItem as unknown as typeof ClipboardItem,
  );
  assert.equal(writtenItems.length, 1);
  const written = writtenItems[0] as unknown as TestClipboardItem;
  assert.equal(await written.items["text/plain"]?.text(), payload.text);
  assert.equal(await written.items["text/html"]?.text(), payload.html);
});

test("chat message clipboard falls back to the same portable markdown", async () => {
  const payload = { html: "<strong>重点</strong>", text: "**重点**" };
  let fallbackText = "";
  class TestClipboardItem {
    constructor(readonly items: Record<string, Blob>) {}
  }

  await writeChatMessageClipboard(
    payload,
    {
      write: async () => {
        throw new Error("rich clipboard unavailable");
      },
      writeText: async (text) => {
        fallbackText = text;
      },
    },
    TestClipboardItem as unknown as typeof ClipboardItem,
  );

  assert.equal(fallbackText, payload.text);
});

test("rich text viewer renders explicit hard breaks inside table cells from the shared inline model", () => {
  const body = [
    "| 标题<br>补充 | 说明 |",
    "| --- | --- |",
    "| 第一行<br/>第二行 | **重点**<br />结束 |",
    "| `<br>` | <br class=\"ignored\"> |",
  ].join("\n");

  const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body }));
  assert.match(html, /<th><span>标题<\/span><br\/><span>补充<\/span><\/th>/);
  assert.match(html, /<td><span>第一行<\/span><br\/><span>第二行<\/span><\/td>/);
  assert.match(html, /<td><strong><span>重点<\/span><\/strong><br\/><span>结束<\/span><\/td>/);
  assert.match(html, /<td><code>&lt;br&gt;<\/code><\/td>/);
  assert.match(html, /<td><span>&lt;br class=&quot;ignored&quot;&gt;<\/span><\/td>/);
  assert.equal((html.match(/<br\/>/g) ?? []).length, 3);
});

test("inline markdown keeps intraword, spaced, wildcard, and mask symbols literal across viewer and plain text", () => {
  const literalCases = [
    "sk*xxx*ddd",
    "sk**xxx**ddd",
    "2*3*4",
    "foo_bar_baz",
    "a__b__c",
    "a~~b~~c",
    "_private_var",
    "my_var_",
    "*foo*bar",
    "foo*bar*",
    "a * b * c",
    "2 * 3 + 4 * 5",
    "a ** b ** c",
    "a _ b _ c",
    "*.ts 和 *.tsx",
    "*.ts、*.tsx",
    "*.ts,*.tsx",
    "包含*.ts和*.tsx文件",
    "文件 *.ts/*.tsx",
    "**/*.ts 和 **/*.tsx",
    "src/**/a 和 src/**/b",
    "*.ts 和 dir/*",
    "*.ts、src/*",
    "**/*.ts 和 src/**",
    "*.ts 和 数据/**",
    "目录/*和图片/*",
    "数据/**和源文件/**",
    "dir/*和*.ts",
    "查看目录/*下的文件和图片/*",
    "dir/*、other/*",
    "*.*",
    "*.* 和 *.*",
    "目录/*、图片/*",
    "数据/**,源文件/**",
    "*.{ts,tsx}、*.{js,jsx}",
    "**.ts 和 **.tsx",
    "**.ts、**.tsx",
    "*foo **",
    "138****5678 和 139****9999",
    "手机 ****1234 和 ****5678",
    "姓名：____，部门：____",
    "大约 ~100 ~200 元",
  ];

  for (const sample of literalCases) {
    const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: sample }));
    assert.doesNotMatch(html, /<(?:em|strong|del)>/, `expected literal rendering for: ${sample}`);
    assert.equal(html, `<p class="orf-rich-text-markdown-paragraph"><span>${sample}</span></p>`);
    assert.equal(orfRichTextMarkdownToPlainText(sample), sample);
    assert.equal(stripChatNotificationMarkdown(sample), sample);
    assert.equal(feedbackIssueBodyPreview(sample), sample);
  }
});

test("inline markdown preserves valid emphasis, CJK wrapping, nesting, escapes, links, and code isolation", () => {
  const render = (body: string) => renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body }));

  assert.equal(
    render("sk*xxx*ddd *斜体*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>sk*xxx*ddd </span><em><span>斜体</span></em></p>',
  );
  assert.equal(
    render("a * b *斜体*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>a * b </span><em><span>斜体</span></em></p>',
  );
  assert.equal(
    render("foo_bar _italic_"),
    '<p class="orf-rich-text-markdown-paragraph"><span>foo_bar </span><em><span>italic</span></em></p>',
  );
  assert.equal(
    render("**sk*xxx*ddd**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>sk*xxx*ddd</span></strong></p>',
  );
  assert.equal(
    render("这是**重点**内容，这是*斜体*，这是_斜体2_，这是~~删除线~~。"),
    '<p class="orf-rich-text-markdown-paragraph"><span>这是</span><strong><span>重点</span></strong><span>内容，这是</span><em><span>斜体</span></em><span>，这是</span><em><span>斜体2</span></em><span>，这是</span><del><span>删除线</span></del><span>。</span></p>',
  );
  assert.equal(
    render("(*斜体*)"),
    '<p class="orf-rich-text-markdown-paragraph"><span>(</span><em><span>斜体</span></em><span>)</span></p>',
  );
  assert.equal(
    render("**hello *world***"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>hello </span><em><span>world</span></em></strong></p>',
  );
  assert.equal(
    render("*hello **world***"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>hello </span><strong><span>world</span></strong></em></p>',
  );
  assert.equal(
    render("***粗斜体***"),
    '<p class="orf-rich-text-markdown-paragraph"><em><strong><span>粗斜体</span></strong></em></p>',
  );
  assert.equal(
    render("这是**加粗*斜体***内容"),
    '<p class="orf-rich-text-markdown-paragraph"><span>这是</span><strong><span>加粗</span><em><span>斜体</span></em></strong><span>内容</span></p>',
  );
  assert.equal(
    render("**注意 *.ts 文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>注意 *.ts 文件</span></strong></p>',
  );
  assert.equal(
    render("*注意 *.ts 文件*"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>注意 *.ts 文件</span></em></p>',
  );
  assert.equal(
    render("**注意 *.ts、*.tsx 文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>注意 *.ts、*.tsx 文件</span></strong></p>',
  );
  assert.equal(
    render("*注意 *.ts、*.tsx 文件* 和 *包含*.ts和*.tsx文件*"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>注意 *.ts、*.tsx 文件</span></em><span> 和 </span><em><span>包含*.ts和*.tsx文件</span></em></p>',
  );
  assert.equal(
    render("*看 *.txt* 和 *注意 dir/* 文件* 和 **注意 数据/** 文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>看 *.txt</span></em><span> 和 </span><em><span>注意 dir/* 文件</span></em><span> 和 </span><strong><span>注意 数据/** 文件</span></strong></p>',
  );
  assert.equal(
    render("**注意 *.* 文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>注意 *.* 文件</span></strong></p>',
  );
  assert.equal(
    render("**注意 目录/*、图片/* 路径**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>注意 目录/*、图片/* 路径</span></strong></p>',
  );
  assert.equal(
    render("*注意 **.ts 文件*"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>注意 **.ts 文件</span></em></p>',
  );
  assert.equal(
    render("**开**/**关** 和 *yes*/*no*"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>开</span></strong><span>/</span><strong><span>关</span></strong><span> 和 </span><em><span>yes</span></em><span>/</span><em><span>no</span></em></p>',
  );
  assert.equal(
    render("**文件**.txt 和 **.NET** 和 **.NET 项目** 和 **/api/users 配置** 和 **目录/**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>文件</span></strong><span>.txt 和 </span><strong><span>.NET</span></strong><span> 和 </span><strong><span>.NET 项目</span></strong><span> 和 </span><strong><span>/api/users 配置</span></strong><span> 和 </span><strong><span>目录/</span></strong></p>',
  );
  assert.equal(
    render("使用**.NET**开发 和 **.NET 项目**内容 和 **/api/users/** 和 **https://example.com/**内容"),
    '<p class="orf-rich-text-markdown-paragraph"><span>使用</span><strong><span>.NET</span></strong><span>开发 和 </span><strong><span>.NET 项目</span></strong><span>内容 和 </span><strong><span>/api/users/</span></strong><span> 和 </span><strong><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com/</a></strong><span>内容</span></p>',
  );
  assert.equal(
    render("**请保留 dir/** 中的 *重要* 文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/** 中的 </span><em><span>重要</span></em><span> 文件</span></strong></p>',
  );
  assert.equal(
    render("[`a` **重点** `b`] 和 [`a` 和 `b`]"),
    '<p class="orf-rich-text-markdown-paragraph"><span>[</span><code>a</code><span> </span><strong><span>重点</span></strong><span> </span><code>b</code><span>] 和 [</span><code>a</code><span> 和 </span><code>b</code><span>]</span></p>',
  );
  assert.equal(
    render("*.ts和*斜体*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts和</span><em><span>斜体</span></em></p>',
  );
  assert.equal(
    render("**目录/**，**说明**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>目录/</span></strong><span>，</span><strong><span>说明</span></strong></p>',
  );
  assert.equal(
    render("**目录/** 和 **.NET 项目**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>目录/</span></strong><span> 和 </span><strong><span>.NET 项目</span></strong></p>',
  );
  assert.equal(
    render("**https://example.com/** 和 **https://example.com/foo/** 和 *https://example.com/* 和 **/feedback/fb-1**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com/</a></strong><span> 和 </span><strong><a href="https://example.com/foo/" target="_blank" rel="noreferrer noopener">https://example.com/foo/</a></strong><span> 和 </span><em><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com/</a></em><span> 和 </span><strong><a href="/feedback/fb-1" target="_blank" rel="noreferrer noopener">/feedback/fb-1</a></strong></p>',
  );
  assert.equal(
    render("**https://example.test:8443** 和 **https://[::1]** 和 **https://example.test:8443/**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.test:8443/" target="_blank" rel="noreferrer noopener">https://example.test:8443</a></strong><span> 和 </span><strong><a href="https://[::1]/" target="_blank" rel="noreferrer noopener">https://[::1]</a></strong><span> 和 </span><strong><a href="https://example.test:8443/" target="_blank" rel="noreferrer noopener">https://example.test:8443/</a></strong></p>',
  );
  assert.equal(
    render("_https://example.test/a_.png_ 和 _https://example.test/a_?q=v_ 和 *https://example.test/a*.png*"),
    '<p class="orf-rich-text-markdown-paragraph"><em><a href="https://example.test/a_.png" target="_blank" rel="noreferrer noopener">https://example.test/a_.png</a></em><span> 和 </span><em><a href="https://example.test/a_?q=v" target="_blank" rel="noreferrer noopener">https://example.test/a_?q=v</a></em><span> 和 </span><em><a href="https://example.test/a*.png" target="_blank" rel="noreferrer noopener">https://example.test/a*.png</a></em></p>',
  );
  assert.equal(
    render("\\``*x*`"),
    '<p class="orf-rich-text-markdown-paragraph"><span>`</span><code>*x*</code></p>',
  );
  assert.equal(
    render("**https://example.test/**/index** 和 _看 https://example.test/a_/b_"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.test/**/index" target="_blank" rel="noreferrer noopener">https://example.test/**/index</a></strong><span> 和 </span><em><span>看 </span><a href="https://example.test/a_/b" target="_blank" rel="noreferrer noopener">https://example.test/a_/b</a></em></p>',
  );
  assert.equal(
    render("**看 https://example.com/abc/**，请查看"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>看 </span><a href="https://example.com/abc/" target="_blank" rel="noreferrer noopener">https://example.com/abc/</a></strong><span>，请查看</span></p>',
  );
  assert.equal(
    render("**看 `a**b**c` 结束**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>看 </span><code>a**b**c</code><span> 结束</span></strong></p>',
  );
  assert.equal(
    render("**[a](https://example.com/x*y*z)**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.com/x*y*z" target="_blank" rel="noreferrer noopener"><span>a</span></a></strong></p>',
  );
  assert.equal(
    render("[foo_bar_baz](https://example.com/a_b_c)"),
    '<p class="orf-rich-text-markdown-paragraph"><a href="https://example.com/a_b_c" target="_blank" rel="noreferrer noopener"><span>foo_bar_baz</span></a></p>',
  );
  assert.equal(
    render("[https://example.test/a](https://example.test/a)"),
    '<p class="orf-rich-text-markdown-paragraph"><a href="https://example.test/a" target="_blank" rel="noreferrer noopener"><span>https://example.test/a</span></a></p>',
  );
  assert.equal(
    render("[资料](https://example.test/path_(i))"),
    '<p class="orf-rich-text-markdown-paragraph"><a href="https://example.test/path_(i)" target="_blank" rel="noreferrer noopener"><span>资料</span></a></p>',
  );
  assert.equal(
    render("[资料\\[1\\].md](/resources/r/preview)"),
    '<p class="orf-rich-text-markdown-paragraph"><a href="/resources/r/preview" target="_blank" rel="noreferrer noopener"><span>资料[1].md</span></a></p>',
  );
  // Link serialization round-trip contract (edit unchanged, edit href, create new, remove link, unbalanced parens)
  assert.equal(formatOrfMarkdownLinkToken("[资料\\[1\\].md](/a)", "/a"), "[资料\\[1\\].md](/a)");
  assert.equal(formatOrfMarkdownLinkToken("[资料\\[1\\].md](/a)", "/new"), "[资料\\[1\\].md](/new)");
  assert.equal(formatOrfMarkdownLinkToken("[\\*字面\\*](/a)", "/new"), "[\\*字面\\*](/new)");
  assert.equal(formatOrfMarkdownLinkToken("资料[1].md", "/new"), "[资料\\[1\\].md](/new)");
  assert.equal(formatOrfMarkdownLinkToken("路径\\", "/new"), "[路径\\\\](/new)");
  assert.deepEqual(parseOrfMarkdownLinkToken("[路径\\\\](/new)"), { href: "/new", label: "路径\\", labelRaw: "路径\\\\" });
  assert.equal(formatOrfMarkdownLinkToken("标题", "/docs/a)b"), "[标题](/docs/a%29b)");
  assert.deepEqual(parseOrfMarkdownLinkToken("[标题](/docs/a%29b)"), { href: "/docs/a%29b", label: "标题", labelRaw: "标题" });
  assert.equal(removeOrfMarkdownLink("[资料\\[1\\].md](/a)"), "资料[1].md");
  assert.equal(removeOrfMarkdownLink("[\\*字面\\*](/a)"), "\\*字面\\*");
  // Inline code inside link labels stays verbatim without injecting backslashes; literal links stay literal after unlink.
  const codeLink = formatOrfMarkdownLinkToken("`a[0]`", "/new");
  assert.equal(codeLink, "[`a[0]`](/new)");
  assert.equal(render(codeLink ?? ""), '<p class="orf-rich-text-markdown-paragraph"><a href="/new" target="_blank" rel="noreferrer noopener"><code>a[0]</code></a></p>');
  assert.equal(removeOrfMarkdownLink(codeLink ?? ""), "`a[0]`");
  // Unmatched double backtick before `[0]` must still escape `[0]` so the serialized link re-parses and renders cleanly.
  const unmatchedTickLink = applyOrfMarkdownLink("``a[0]`", "/new");
  assert.equal(unmatchedTickLink.ok, true);
  if (unmatchedTickLink.ok) {
    assert.ok(parseOrfMarkdownLinkToken(unmatchedTickLink.token));
    assert.match(render(unmatchedTickLink.token), /<a href="\/new"/);
    assert.equal(removeOrfMarkdownLink(unmatchedTickLink.token), "``a[0]`");
  }
  // IPv6 host brackets remain intact when encoding business-token brackets in the URL path.
  const ipv6TokenLink = applyOrfMarkdownLinkInDocument("查看", { from: 0, to: 2 }, "https://[::1]/docs/@[张](orf-user:u1)");
  assert.equal(ipv6TokenLink.ok, true);
  if (ipv6TokenLink.ok) {
    assert.equal(ipv6TokenLink.markdown, "[查看](https://[::1]/docs/@%5B张%5D(orf-user:u1))");
    assert.equal(extractOrfMentionReferences(ipv6TokenLink.markdown).length, 0);
    assert.ok(parseOrfMarkdownLinkToken(ipv6TokenLink.markdown));
    assert.match(render(ipv6TokenLink.markdown), /<a href="https:\/\/\[::1\]\/docs\/@%5B张%5D\(orf-user:u1\)"/);
  }
  const escapedLinkWrapped = formatOrfMarkdownLinkToken("\\[指南\\](/inner)", "/outer");
  assert.equal(escapedLinkWrapped, "[\\[指南\\](/inner)](/outer)");
  const escapedLinkUnwrapped = removeOrfMarkdownLink(escapedLinkWrapped ?? "");
  assert.equal(escapedLinkUnwrapped, "\\[指南\\](/inner)");
  assert.doesNotMatch(render(escapedLinkUnwrapped), /<a\b/);

  // Business reference safety: full-document selection checks reject splitting/wrapping live tokens,
  // href injection cannot create fake tokens, and unlinking never activates escaped literals.
  assert.equal(applyOrfMarkdownLink("@[张三](orf-user:u1)", "/help").ok, false);
  assert.equal(applyOrfMarkdownLink("![图](orf-attachment:a1)", "/help").ok, false);
  assert.equal(applyOrfMarkdownLink("![图](orf-pending-attachment:p1)", "/help").ok, false);
  const hrefMentionApplied = applyOrfMarkdownLink("查看", "/docs/@[张三](orf-user:u1)");
  assert.equal(hrefMentionApplied.ok, true);
  if (hrefMentionApplied.ok) {
    assert.equal(extractOrfMentionReferences(hrefMentionApplied.token).length, 0);
  }
  const docWithTokens = "前缀 @[张三](orf-user:u1) 中间 ![截图](orf-attachment:a1) 临时 ![草稿](orf-pending-attachment:p1) 尾缀";
  for (const snippet of ["张三", "u1", "@[张三](orf-user:u1)", "截图", "a1", "草稿", "p1"]) {
    const start = docWithTokens.indexOf(snippet);
    assert.ok(start >= 0);
    assert.equal(applyOrfMarkdownLinkInDocument(docWithTokens, { from: start, to: start + snippet.length }, "/help").ok, false);
    assert.equal(removeOrfMarkdownLinkInDocument(docWithTokens, { from: start, to: start + snippet.length }).ok, false);
  }
  const safePrefixEdit = applyOrfMarkdownLinkInDocument(docWithTokens, { from: 0, to: 2 }, "/help");
  assert.equal(safePrefixEdit.ok, true);
  if (safePrefixEdit.ok) {
    assert.deepEqual(extractOrfMentionReferences(safePrefixEdit.markdown), extractOrfMentionReferences(docWithTokens));
    assert.deepEqual(
      matchOrfAttachmentMarkdownTokens(safePrefixEdit.markdown).map((m) => m.reference),
      matchOrfAttachmentMarkdownTokens(docWithTokens).map((m) => m.reference),
    );
  }
  const literalMentionLinked = formatOrfMarkdownLinkToken("@\\[张三\\](orf-user:u1)", "/help");
  assert.equal(literalMentionLinked, "[@\\[张三\\](orf-user:u1)](/help)");
  assert.equal(extractOrfMentionReferences(literalMentionLinked ?? "").length, 0);
  const literalMentionUnlinked = removeOrfMarkdownLink(literalMentionLinked ?? "");
  assert.equal(extractOrfMentionReferences(literalMentionUnlinked).length, 0);
  assert.equal(orfRichTextMarkdownToPlainText(literalMentionUnlinked), "@[张三](orf-user:u1)");
  const literalAttachLinked = formatOrfMarkdownLinkToken("!\\[图\\](orf-attachment:a1)", "/help");
  assert.equal(matchOrfAttachmentMarkdownTokens(removeOrfMarkdownLink(literalAttachLinked ?? "")).length, 0);
  assert.equal(
    render("https://example.com/a_b_c/foo*bar*baz"),
    '<p class="orf-rich-text-markdown-paragraph"><a href="https://example.com/a_b_c/foo*bar*baz" target="_blank" rel="noreferrer noopener">https://example.com/a_b_c/foo*bar*baz</a></p>',
  );
  assert.equal(
    render("**https://example.com**，请查看"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com</a></strong><span>，请查看</span></p>',
  );
  assert.equal(
    render("**看*斜体* https://example.com**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>看</span><em><span>斜体</span></em><span> </span><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com</a></strong></p>',
  );
  assert.equal(
    render("这是*斜体**加粗 https://example.com***内容"),
    '<p class="orf-rich-text-markdown-paragraph"><span>这是</span><em><span>斜体</span><strong><span>加粗 </span><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com</a></strong></em><span>内容</span></p>',
  );
  assert.equal(
    render("(**https://example.com**)"),
    '<p class="orf-rich-text-markdown-paragraph"><span>(</span><strong><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com</a></strong><span>)</span></p>',
  );
  assert.equal(
    render("**a** https://example.com/foo**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>a</span></strong><span> </span><a href="https://example.com/foo**" target="_blank" rel="noreferrer noopener">https://example.com/foo**</a></p>',
  );
  assert.equal(
    render("\\*not italic\\* 和 \\\\*italic*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*not italic* 和 \\</span><em><span>italic</span></em></p>',
  );
  assert.equal(
    render("\\@[张三](orf-user:u1) \\![图](orf-attachment:a1) \\[参考](https://example.test/a)"),
    '<p class="orf-rich-text-markdown-paragraph"><span>\\@[张三](orf-user:u1) ![图](orf-attachment:a1) [参考](https://example.test/a)</span></p>',
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("\\@[张三](orf-user:u1) \\![图](orf-attachment:a1) \\[参考](https://example.test/a)"),
    "\\@[张三](orf-user:u1) ![图](orf-attachment:a1) [参考](https://example.test/a)",
  );

  // Table splitting preserves non-pipe backslashes and even/odd trailing pipe escape parity.
  const escapedTableHtml = render([
    "| 提及 | 附件\\\\|",
    "| --- | --- |",
    "| \\@[张三](orf-user:u1) | \\![图](orf-attachment:a1) |",
  ].join("\n"));
  assert.match(escapedTableHtml, /<table\b/);
  assert.match(escapedTableHtml, /<th><span>附件\\<\/span><\/th>/);
  assert.doesNotMatch(escapedTableHtml, /orf-rich-text-viewer-mention|orf-rich-text-viewer-attachment-missing/);
  assert.match(escapedTableHtml, /<td><span>\\@\[张三\]\(orf-user:u1\)<\/span><\/td>/);
  assert.match(escapedTableHtml, /<td><span>!\[图\]\(orf-attachment:a1\)<\/span><\/td>/);

  // Table cell boundaries prevent cross-cell emphasis pairing in both Viewer and plain text.
  const tableCrossCell = "| A | B |\n| --- | --- |\n| *a | b* |";
  assert.doesNotMatch(render(tableCrossCell), /<em>/);
  assert.equal(orfRichTextMarkdownToPlainText(tableCrossCell), "A | B *a | b*");

  // Security boundaries: non-ORF images never render <img>, and empty-label / rejected links stay literal without autolinking inner URLs.
  const unsafeHtml = render("![pic](https://example.com/a.png) [bad](javascript:alert(1)) [proto](//evil.test/x) [backslash](/\\evil.test/x) [ref](//www.example.test/a) ![img](//www.example.test/a.png) [](//www.example.test/a)");
  assert.doesNotMatch(unsafeHtml, /<img\b/i);
  assert.doesNotMatch(unsafeHtml, /href="javascript:/i);
  assert.doesNotMatch(unsafeHtml, /href="\/\/evil\.test/i);
  assert.doesNotMatch(unsafeHtml, /href="\/\\evil\.test/i);
  assert.doesNotMatch(unsafeHtml, /www\.example\.test\/a"[^>]*>/i);
  assert.match(unsafeHtml, /<span> \[bad\]\(javascript:alert\(1\)\) \[proto\]\(\/\/evil\.test\/x\) \[backslash\]\(\/\\evil\.test\/x\) \[ref\]\(\/\/www\.example\.test\/a\) !\[img\]\(\/\/www\.example\.test\/a\.png\) \[\]\(\/\/www\.example\.test\/a\)<\/span>/);
  assert.equal(orfRichTextMarkdownToPlainText("[bad](javascript:alert(1)) [proto](//evil.test/x) [backslash](/\\evil.test/x)"), "[bad](javascript:alert(1)) [proto](//evil.test/x) [backslash](/\\evil.test/x)");
  assert.equal(isSafeOrfRichTextHref("/\\evil.test/x"), false);
  assert.equal(isSafeOrfRichTextHref("//evil.test/x"), false);
  assert.equal(isSafeOrfRichTextHref("javascript:alert(1)"), false);
  assert.equal(isSafeOrfRichTextHref("/feedback/fb-1"), true);

  // Title autolinks must reject unsafe paths, never nest <a>, and never hijack emphasis wrapping a URL.
  const titleAutolinkHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, {
    body: [
      "示意地址",
      "//example.test/path",
      "",
      "反斜杠地址",
      "/\\example.test/path",
      "",
      "[站内链接](/doc) https://example.test",
      "",
      "示例 [查看](/a)",
      "https://example.com",
      "",
      "**看*斜体* https://example.com**",
      "",
      "需求评审文档 https://example.test/report",
      "",
      "请见文档",
      "https://a*b/",
      "",
      "两行文档标题",
      "https://example.com",
    ].join("\n"),
    enableTitleAutolinks: true,
  }));
  assert.doesNotMatch(titleAutolinkHtml, /<a\b[^>]*>(?:(?!<\/a>).)*<a\b/i);
  assert.doesNotMatch(titleAutolinkHtml, /href="https:\/\/a\*b\/"/);
  assert.match(titleAutolinkHtml, /<a href="https:\/\/example\.com\/"[^>]*><span>两行文档标题<\/span><\/a>/);
  assert.match(titleAutolinkHtml, /<strong><span>看<\/span><em><span>斜体<\/span><\/em><span> <\/span><a href="https:\/\/example\.com\/"[^>]*>https:\/\/example\.com<\/a><\/strong>/);
  assert.match(titleAutolinkHtml, /<a href="https:\/\/example\.test\/report"[^>]*><span>需求评审文档<\/span><\/a>/);

  // Bare autolinks stop on CJK/fullwidth sentence punctuation and adjacent ORF business tokens while keeping IDNs & Chinese paths.
  assert.equal(
    render("请看 https://example.com。请查看"),
    '<p class="orf-rich-text-markdown-paragraph"><span>请看 </span><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com</a><span>。请查看</span></p>',
  );
  assert.equal(
    render("请看 https://example.com，明天讨论。"),
    '<p class="orf-rich-text-markdown-paragraph"><span>请看 </span><a href="https://example.com/" target="_blank" rel="noreferrer noopener">https://example.com</a><span>，明天讨论。</span></p>',
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("请看 https://example.test/a，@[张](orf-user:u1)"),
    "请看 https://example.test/a，@张",
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("请看 https://example.test/a@[张](orf-user:u1)"),
    "请看 https://example.test/a@张",
  );
  assert.match(
    render("请看 https://example.test/a，@[张](orf-user:u1)"),
    /<a href="https:\/\/example\.test\/a"[^>]*>https:\/\/example\.test\/a<\/a><span>，<\/span><span class="orf-rich-text-viewer-mention"[^>]*>@张<\/span>/,
  );
  assert.match(
    render("https://例え.jp/中文路径"),
    /<a href="https:\/\/xn--r8jz45g\.jp\/%E4%B8%AD%E6%96%87%E8%B7%AF%E5%BE%84"[^>]*>https:\/\/例え\.jp\/中文路径<\/a>/,
  );

  // Document-level link editing rejects contexts where the inserted syntax cannot become the intended link,
  // and safely encodes overlapping mention/attachment brackets in href without losing IPv6 brackets.
  assert.equal(applyOrfMarkdownLinkInDocument("https://example.test/x", { from: 21, to: 22 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("请看 \\文档", { from: 4, to: 6 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("正文 `代码`", { from: 4, to: 6 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("a` 和 `b`", { from: 0, to: 2 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("| A | B |\n| --- | --- |\n| a | b |", { from: 26, to: 31 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("```js\nfoo\n```", { from: 6, to: 9 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("[外层文档](/old)", { from: 1, to: 3 }, "/new").ok, false);
  assert.equal(removeOrfMarkdownLinkInDocument("正文 `[文档](/old)`", { from: 4, to: 14 }).ok, false);
  assert.equal(removeOrfMarkdownLinkInDocument("[A](/old)https://example.test/x", { from: 0, to: 9 }).ok, false);
  assert.equal(removeOrfMarkdownLinkInDocument("[https://a.test](/old)https://b.test", { from: 0, to: 22 }).ok, false);
  assert.equal(removeOrfMarkdownLinkInDocument("[A](/old)/feedback/42", { from: 0, to: 9 }).ok, false);
  assert.equal(removeOrfMarkdownLinkInDocument("[A](/old) https://example.test/x", { from: 0, to: 9 }).ok, true);
  // Empty document, blank lines, self-generated links, and whitespace-padded selections round-trip cleanly.
  const emptyDocInsert = applyOrfMarkdownLinkInDocument("", { from: 0, to: 0 }, "https://example.test");
  assert.equal(emptyDocInsert.ok, true);
  if (emptyDocInsert.ok) {
    assert.equal(emptyDocInsert.markdown, "[https://example.test](https://example.test)");
    const removed = removeOrfMarkdownLinkInDocument(emptyDocInsert.markdown, emptyDocInsert.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "https://example.test");
  }
  const trailingBlankInsert = applyOrfMarkdownLinkInDocument("正文\n\n", { from: 4, to: 4 }, "https://example.test");
  assert.equal(trailingBlankInsert.ok, true);
  if (trailingBlankInsert.ok) {
    assert.equal(trailingBlankInsert.markdown, "正文\n\n[https://example.test](https://example.test)");
    const removed = removeOrfMarkdownLinkInDocument(trailingBlankInsert.markdown, trailingBlankInsert.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "正文\n\nhttps://example.test");
  }
  const middleBlankInsert = applyOrfMarkdownLinkInDocument("第一段 [a](/a)\n\n\n第三段 [b](/b)", { from: 12, to: 12 }, "https://example.test");
  assert.equal(middleBlankInsert.ok, true);
  if (middleBlankInsert.ok) {
    assert.equal(middleBlankInsert.markdown, "第一段 [a](/a)\n[https://example.test](https://example.test)\n\n第三段 [b](/b)");
    const removed = removeOrfMarkdownLinkInDocument(middleBlankInsert.markdown, middleBlankInsert.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "第一段 [a](/a)\nhttps://example.test\n\n第三段 [b](/b)");
  }
  const selfLinkInsert = applyOrfMarkdownLinkInDocument("正文 ", { from: 3, to: 3 }, "https://example.test");
  assert.equal(selfLinkInsert.ok, true);
  if (selfLinkInsert.ok) {
    assert.equal(selfLinkInsert.markdown, "正文 [https://example.test](https://example.test)");
    const removed = removeOrfMarkdownLinkInDocument(selfLinkInsert.markdown, selfLinkInsert.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "正文 https://example.test");
  }
  const paddedSelection = applyOrfMarkdownLinkInDocument("foo bar baz", { from: 3, to: 8 }, "/url");
  assert.equal(paddedSelection.ok, true);
  if (paddedSelection.ok) {
    assert.equal(paddedSelection.markdown, "foo [bar](/url) baz");
    const removed = removeOrfMarkdownLinkInDocument(paddedSelection.markdown, paddedSelection.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "foo bar baz");
  }
  // Inter-paragraph sole blank lines (LF & CRLF), leading blank lines (`\n[b](/b)`), and Unicode spaces (`\u3000`, `\u00a0`).
  const soleBlankInsert = applyOrfMarkdownLinkInDocument("甲\n\n乙", { from: 2, to: 2 }, "/new");
  assert.equal(soleBlankInsert.ok, true);
  if (soleBlankInsert.ok) {
    assert.equal(soleBlankInsert.markdown, "甲\n\n[/new](/new)\n\n乙");
    assert.equal(parseOrfMarkdownBlocks(soleBlankInsert.markdown).length, 3);
    const removed = removeOrfMarkdownLinkInDocument(soleBlankInsert.markdown, soleBlankInsert.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "甲\n\n/new\n\n乙");
  }
  const soleBlankCrlfInsert = applyOrfMarkdownLinkInDocument("甲\r\n\r\n乙", { from: 3, to: 3 }, "/new");
  assert.equal(soleBlankCrlfInsert.ok, true);
  if (soleBlankCrlfInsert.ok) {
    assert.equal(soleBlankCrlfInsert.markdown, "甲\r\n\r\n[/new](/new)\r\n\r\n乙");
  }
  const leadingBlankBeforeLink = applyOrfMarkdownLinkInDocument("\n[b](/b)", { from: 0, to: 0 }, "/new");
  assert.equal(leadingBlankBeforeLink.ok, true);
  if (leadingBlankBeforeLink.ok) {
    assert.equal(leadingBlankBeforeLink.markdown, "[/new](/new)\n[b](/b)");
  }
  const autoUnderscoreUrlInsert = applyOrfMarkdownLinkInDocument("", { from: 0, to: 0 }, "https://example.test/报告_终版_定稿.pdf");
  assert.equal(autoUnderscoreUrlInsert.ok, true);
  if (autoUnderscoreUrlInsert.ok) {
    assert.doesNotMatch(render(autoUnderscoreUrlInsert.markdown), /<em>/);
    assert.equal(orfRichTextMarkdownToPlainText(autoUnderscoreUrlInsert.markdown), "https://example.test/报告_终版_定稿.pdf");
    const removed = removeOrfMarkdownLinkInDocument(autoUnderscoreUrlInsert.markdown, autoUnderscoreUrlInsert.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "https://example.test/报告_终版_定稿.pdf");
  }
  for (const wsChar of ["\u3000", "\u00a0"]) {
    const unicodeDoc = `foo${wsChar}bar${wsChar}baz`;
    const appliedUnicode = applyOrfMarkdownLinkInDocument(unicodeDoc, { from: 3, to: 8 }, "/url");
    assert.equal(appliedUnicode.ok, true);
    if (appliedUnicode.ok) {
      assert.equal(appliedUnicode.markdown, `foo${wsChar}[bar](/url)${wsChar}baz`);
      const removedUnicode = removeOrfMarkdownLinkInDocument(appliedUnicode.markdown, appliedUnicode.selection);
      assert.equal(removedUnicode.ok, true);
      if (removedUnicode.ok) assert.equal(removedUnicode.markdown, unicodeDoc);
    }
  }
  // Round-trip contract: ordinary brackets round-trip source verbatim; already-escaped brackets & trailing backslashes preserve exact rendered HTML & plain text.
  const plainBrackets = applyOrfMarkdownLinkInDocument("[x]", { from: 0, to: 3 }, "/url");
  assert.equal(plainBrackets.ok, true);
  if (plainBrackets.ok) {
    const removed = removeOrfMarkdownLinkInDocument(plainBrackets.markdown, plainBrackets.selection);
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.markdown, "[x]");
  }
  for (const escapedSource of ["\\[x\\]", "D:\\temp\\"]) {
    const appliedEsc = applyOrfMarkdownLinkInDocument(escapedSource, { from: 0, to: escapedSource.length }, "/url");
    assert.equal(appliedEsc.ok, true);
    if (appliedEsc.ok) {
      const removedEsc = removeOrfMarkdownLinkInDocument(appliedEsc.markdown, appliedEsc.selection);
      assert.equal(removedEsc.ok, true);
      if (removedEsc.ok) {
        assert.equal(render(removedEsc.markdown), render(escapedSource));
        assert.equal(orfRichTextMarkdownToPlainText(removedEsc.markdown), orfRichTextMarkdownToPlainText(escapedSource));
      }
    }
  }
  assert.equal(applyOrfMarkdownLink("   ", "/url").ok, false);
  assert.equal(applyOrfMarkdownLink("\u3000\u00a0", "/url").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("a\nb", { from: 0, to: 3 }, "/url").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("   ", { from: 0, to: 3 }, "/url").ok, false);
  const tableCellEdit = applyOrfMarkdownLinkInDocument("| A | B |\n| --- | --- |\n| a | b |", { from: 26, to: 27 }, "/new");
  assert.equal(tableCellEdit.ok, true);
  if (tableCellEdit.ok) {
    assert.match(render(tableCellEdit.markdown), /<td><a href="\/new"/);
  }
  // Pipe characters in href are `%7C`-encoded so table structure and cell placement stay intact.
  const tablePipeHrefEdit = applyOrfMarkdownLinkInDocument("| A | B |\n| --- | --- |\n| a | b |", { from: 2, to: 3 }, "/search?fields=a|b");
  assert.equal(tablePipeHrefEdit.ok, true);
  if (tablePipeHrefEdit.ok) {
    assert.equal(parseOrfMarkdownBlocks(tablePipeHrefEdit.markdown)[0]?.kind, "table");
    assert.match(render(tablePipeHrefEdit.markdown), /<table[\s\S]*<th><a href="\/search\?fields=a%7Cb"/);
  }
  const overlappingHrefEdit = applyOrfMarkdownLinkInDocument("查看", { from: 0, to: 2 }, "/docs/@[a](orf-user:![x](orf-attachment:a1))");
  assert.equal(overlappingHrefEdit.ok, true);
  if (overlappingHrefEdit.ok) {
    assert.equal(overlappingHrefEdit.markdown, "[查看](/docs/@%5Ba%5D(orf-user:!%5Bx%5D(orf-attachment:a1)))");
    assert.match(render(overlappingHrefEdit.markdown), /<a href="\/docs\/@%5Ba%5D\(orf-user:!%5Bx%5D\(orf-attachment:a1\)\)"/);
  }
  // Round 11: semantic-preserving document link editing, internal path unlink safety, and normalized padded selection.
  for (const [doc, from, to, expectedPlain] of [
    ["sk*xxx*ddd", 2, 7, "sk*xxx*ddd"],
    ["2*3*4", 1, 4, "2*3*4"],
    ["foo_bar_baz", 3, 8, "foo_bar_baz"],
    ["https://a.test/报告_终版_定稿.pdf", 0, 29, "https://a.test/报告_终版_定稿.pdf"],
  ] as const) {
    const appliedLiteral = applyOrfMarkdownLinkInDocument(doc, { from, to }, "/new");
    assert.equal(appliedLiteral.ok, true, `expected semantic-preserving link apply on ${doc}`);
    if (appliedLiteral.ok) {
      assert.doesNotMatch(render(appliedLiteral.markdown), /<(?:em|strong|del)>/);
      assert.equal(orfRichTextMarkdownToPlainText(appliedLiteral.markdown), expectedPlain);
      const unlinkedLiteral = removeOrfMarkdownLinkInDocument(appliedLiteral.markdown, appliedLiteral.selection);
      assert.equal(unlinkedLiteral.ok, true);
      if (unlinkedLiteral.ok) {
        assert.doesNotMatch(render(unlinkedLiteral.markdown), /<(?:em|strong|del)>/);
        assert.equal(orfRichTextMarkdownToPlainText(unlinkedLiteral.markdown), expectedPlain);
      }
    }
  }
  const validEmphLinked = applyOrfMarkdownLinkInDocument("请看 *斜体* 内容", { from: 3, to: 7 }, "/new");
  assert.equal(validEmphLinked.ok, true);
  if (validEmphLinked.ok) {
    assert.match(render(validEmphLinked.markdown), /<a href="\/new"[^>]*><em><span>斜体<\/span><\/em><\/a>/);
  }
  const mixedLiteralAndBoldLinked = applyOrfMarkdownLinkInDocument("sk*xxx* 和 **重点**", { from: 2, to: 16 }, "/new");
  assert.equal(mixedLiteralAndBoldLinked.ok, true);
  if (mixedLiteralAndBoldLinked.ok) {
    assert.equal(
      render(mixedLiteralAndBoldLinked.markdown),
      '<p class="orf-rich-text-markdown-paragraph"><span>sk</span><a href="/new" target="_blank" rel="noreferrer noopener"><span>*xxx* 和 </span><strong><span>重点</span></strong></a></p>',
    );
  }
  assert.equal(applyOrfMarkdownLinkInDocument("请看 *斜体* 内容", { from: 3, to: 5 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("*前* *后*", { from: 1, to: 6 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("sk*xxx*", { from: 0, to: 2 }, "/new").ok, false);
  const insideEmphLinked = applyOrfMarkdownLinkInDocument("*a*", { from: 1, to: 2 }, "/new");
  assert.equal(insideEmphLinked.ok, true);
  if (insideEmphLinked.ok) assert.equal(insideEmphLinked.markdown, "*[a](/new)*");

  const internalUnderscoreLink = applyOrfMarkdownLinkInDocument("", { from: 0, to: 0 }, "/docs/报告_终版_定稿.pdf");
  assert.equal(internalUnderscoreLink.ok, true);
  if (internalUnderscoreLink.ok) {
    const removedInternal = removeOrfMarkdownLinkInDocument(internalUnderscoreLink.markdown, internalUnderscoreLink.selection);
    assert.equal(removedInternal.ok, true);
    if (removedInternal.ok) {
      assert.doesNotMatch(render(removedInternal.markdown), /<em>/);
      assert.equal(orfRichTextMarkdownToPlainText(removedInternal.markdown), "/docs/报告_终版_定稿.pdf");
    }
  }

  const paddedLinkDoc = "foo [x](/a) bar";
  const paddedLinkRange = { from: 3, to: 12 };
  const resolvedPaddedLink = resolveOrfMarkdownLinkSelection(paddedLinkDoc, paddedLinkRange);
  assert.equal(resolvedPaddedLink.ok, true);
  if (resolvedPaddedLink.ok) {
    assert.equal(resolvedPaddedLink.existing?.href, "/a");
    assert.equal(resolvedPaddedLink.from, 4);
    assert.equal(resolvedPaddedLink.to, 11);
  }
  const appliedPaddedLink = applyOrfMarkdownLinkInDocument(paddedLinkDoc, paddedLinkRange, "/new");
  assert.equal(appliedPaddedLink.ok, true);
  if (appliedPaddedLink.ok) assert.equal(appliedPaddedLink.markdown, "foo [x](/new) bar");
  const removedPaddedLink = removeOrfMarkdownLinkInDocument(paddedLinkDoc, paddedLinkRange);
  assert.equal(removedPaddedLink.ok, true);
  if (removedPaddedLink.ok) assert.equal(removedPaddedLink.markdown, "foo x bar");
  assert.equal(removeOrfMarkdownLinkInDocument("foo bar baz", { from: 3, to: 8 }).ok, false);

  // Degraded attachment/mention labels in clipboard projection never synthesize fake autolinks or `<br>` breaks.
  const degradedWwwAttachClip = chatMessageClipboardPayload({
    attachments: [],
    body: "![www.abc.txt](orf-attachment:a1)**https://a.test/x**",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal((degradedWwwAttachClip.html.match(/<a\b/g) ?? []).length, 1);
  assert.match(degradedWwwAttachClip.html, /https:\/\/a\.test\/x/);
  const degradedBrMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "@[张<br>三](orf-user:u1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.doesNotMatch(degradedBrMentionClip.html, /<br\b/i);
  assert.match(degradedBrMentionClip.html, /@张&lt;br&gt;三/);
  const degradedSchemeClip = chatMessageClipboardPayload({
    attachments: [],
    body: "![https://evil.test/x](orf-attachment:a1) @[/feedback/42](orf-user:u1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal((degradedSchemeClip.html.match(/<a\b/g) ?? []).length, 0);

  // Unicode horizontal spaces (`\u3000`, `\u00a0`) continue working as list & task-list marker separators.
  assert.equal(parseOrfMarkdownBlocks("1、\u3000事项")[0]?.kind, "list");
  assert.equal(parseOrfMarkdownBlocks("（2）\u3000说明")[0]?.kind, "list");
  assert.equal(parseOrfMarkdownBlocks("-\u00a0项目")[0]?.kind, "list");
  const unicodeSpaceTask = parseOrfMarkdownBlocks("- [x]\u3000已完成")[0];
  assert.equal(unicodeSpaceTask?.kind, "list");
  if (unicodeSpaceTask?.kind === "list") assert.equal(unicodeSpaceTask.list.items[0]?.checked, true);

  // URL trailing closers settle in source order before subsequent prose emphasis, mid-URL filename/query segments
  // stay intact, and closed slash-prefix emphasis (`**/api/users 配置**`) never leaks into subsequent URLs.
  for (const [input, expectedHtml] of [
    ["**https://a.test/x**，请**回复**。", '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>，请</span><strong><span>回复</span></strong><span>。</span></p>'],
    ["**请看 https://a.test/x** 或**重试**", '<p class="orf-rich-text-markdown-paragraph"><strong><span>请看 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span> 或</span><strong><span>重试</span></strong></p>'],
    ["_https://a.test/x_，请_确认_", '<p class="orf-rich-text-markdown-paragraph"><em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em><span>，请</span><em><span>确认</span></em></p>'],
    ["~~https://a.test/x~~，请~~删除~~", '<p class="orf-rich-text-markdown-paragraph"><del><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></del><span>，请</span><del><span>删除</span></del></p>'],
    ["**请保留 dir/** 中的 https://a.test/x**，请**回复**", '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/** 中的 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>，请</span><strong><span>回复</span></strong></p>'],
    ["**.NET 文档 https://a.test/x**，请**回复**", '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 文档 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>，请</span><strong><span>回复</span></strong></p>'],
    ["***https://a.test/x***，请**回复**", '<p class="orf-rich-text-markdown-paragraph"><em><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></em><span>，请</span><strong><span>回复</span></strong></p>'],
    ["~~**https://a.test/x**~~，请**回复**", '<p class="orf-rich-text-markdown-paragraph"><del><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></del><span>，请</span><strong><span>回复</span></strong></p>'],
    ["_https://a.test/x_和_说明_", '<p class="orf-rich-text-markdown-paragraph"><em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em><span>和</span><em><span>说明</span></em></p>'],
    ["_https://a.test/x_和_https://b.test/y_", '<p class="orf-rich-text-markdown-paragraph"><em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em><span>和</span><em><a href="https://b.test/y" target="_blank" rel="noreferrer noopener">https://b.test/y</a></em></p>'],
  ] as const) {
    assert.equal(render(input), expectedHtml);
  }
  for (const [input, expectedUrl] of [
    ["_https://a.test/report_初稿_终版.pdf_", "https://a.test/report_初稿_终版.pdf"],
    ["_https://a.test/report_终版2026.pdf_", "https://a.test/report_终版2026.pdf"],
    ["_https://a.test/report_终版-v2.pdf_", "https://a.test/report_终版-v2.pdf"],
    ["_https://a.test/report_终版?lang=zh_", "https://a.test/report_终版?lang=zh"],
    ["_https://a.test/report_终版#sec1_", "https://a.test/report_终版#sec1"],
    ["_https://a.test/report_终版/附录_", "https://a.test/report_终版/附录"],
    ["_https://a.test/report_%E7%BB%88%E7%89%88_", "https://a.test/report_%E7%BB%88%E7%89%88"],
  ] as const) {
    assert.equal(orfRichTextMarkdownToPlainText(input), expectedUrl);
    assert.match(render(input), /^<p[^>]*><em><a href="[^"]+"[^>]*>[^<]+<\/a><\/em><\/p>$/);
  }
  assert.equal(
    render("_https://a.test/report_初稿_终版.pdf_和_说明_"),
    `<p class="orf-rich-text-markdown-paragraph"><em><a href="${new URL("https://a.test/report_初稿_终版.pdf").href}" target="_blank" rel="noreferrer noopener">https://a.test/report_初稿_终版.pdf</a></em><span>和</span><em><span>说明</span></em></p>`,
  );
  for (const slashUrlInput of [
    "**/api/users 配置**后请看 https://a.test/报告**初稿**终版.pdf",
    "**/api/users 配置**后请看 https://a.test/报告**初稿**",
  ]) {
    const nodes = parseOrfInlineMarkdown(slashUrlInput);
    assert.equal(nodes.length, 3);
    assert.deepEqual(nodes[0], { kind: "bold", children: [{ kind: "text", text: "/api/users 配置" }] });
    assert.equal(nodes[2]?.kind, "autolink");
  }
  for (const ext of [".pdf", ".PDF", ".markdown", ".tar.gz"]) {
    assert.equal(
      render(`**文件**${ext} 和 **.NET 项目**`),
      `<p class="orf-rich-text-markdown-paragraph"><strong><span>文件</span></strong><span>${ext} 和 </span><strong><span>.NET 项目</span></strong></p>`,
    );
    assert.equal(
      render(`匹配 **/合同.pdf 后请**文件**${ext}`),
      `<p class="orf-rich-text-markdown-paragraph"><span>匹配 **/合同.pdf 后请</span><strong><span>文件</span></strong><span>${ext}</span></p>`,
    );
  }
  // Full 96-case URL emphasis x prose emphasis x 6 joiners matrix.
  const urlEmphasisSamples = [
    ["**https://a.test/x**", '<strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong>'],
    ["*https://a.test/x*", '<em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em>'],
    ["_https://a.test/x_", '<em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em>'],
    ["~~https://a.test/x~~", '<del><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></del>'],
  ] as const;
  const proseEmphasisSamples = [
    ["**回复**", "<strong><span>回复</span></strong>"],
    ["*回复*", "<em><span>回复</span></em>"],
    ["_回复_", "<em><span>回复</span></em>"],
    ["~~回复~~", "<del><span>回复</span></del>"],
  ] as const;
  for (const [uSrc, uHtml] of urlEmphasisSamples) {
    for (const [pSrc, pHtml] of proseEmphasisSamples) {
      for (const joiner of [" ", "，请", " 或", "和", "、", "，"]) {
        const combined = `${uSrc}${joiner}${pSrc}`;
        assert.equal(
          render(combined),
          `<p class="orf-rich-text-markdown-paragraph">${uHtml}<span>${joiner}</span>${pHtml}</p>`,
          `URL x prose emphasis regression: ${combined}`,
        );
      }
    }
  }
  assert.equal(
    render("*.ts，这是**加粗*斜体***内容"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts，这是</span><strong><span>加粗</span><em><span>斜体</span></em></strong><span>内容</span></p>',
  );
  assert.equal(
    render("*.ts，这是*斜体**加粗***内容"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts，这是</span><em><span>斜体</span><strong><span>加粗</span></strong></em><span>内容</span></p>',
  );
  assert.equal(
    render("**.NET 项目**和**加粗*斜体***内容"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 项目</span></strong><span>和</span><strong><span>加粗</span><em><span>斜体</span></em></strong><span>内容</span></p>',
  );

  // Round 12: full-AST semantic equivalence at true nesting depth, escape-pair protection, unlink neighbor protection,
  // reversible mid-URL breaks, balanced-paren/CJK-query URLs, host-only punctuation parity, slash-prefix URL closing,
  // and cross-token portable clipboard boundary protection.
  for (const [doc, from, to, expectedMd, expectedPlain] of [
    ["2*3和*重点*", 1, 8, "2[\\*3和*重点*](/new)", "2*3和重点"],
    ["sk*xxx和*斜体*", 2, 11, "sk[\\*xxx和*斜体*](/new)", "sk*xxx和斜体"],
    ["foo_bar和_重点_", 3, 12, "foo[\\_bar和_重点_](/new)", "foo_bar和重点"],
  ] as const) {
    const appliedMixed = applyOrfMarkdownLinkInDocument(doc, { from, to }, "/new");
    assert.equal(appliedMixed.ok, true, `expected semantic-preserving link on ${doc}`);
    if (appliedMixed.ok) {
      assert.equal(appliedMixed.markdown, expectedMd);
      assert.equal(orfRichTextMarkdownToPlainText(appliedMixed.markdown), expectedPlain);
    }
  }
  const nestInline = (text: string, count: number) => `${"*a ".repeat(count)}${text}${" a*".repeat(count)}`;
  const depth8Emph = nestInline("x", 8);
  assert.equal(applyOrfMarkdownLinkInDocument(depth8Emph, { from: 0, to: depth8Emph.length }, "/new").ok, false);
  const depth7Emph = nestInline("x", 7);
  assert.equal(applyOrfMarkdownLinkInDocument(depth7Emph, { from: 0, to: depth7Emph.length }, "/new").ok, true);
  const outer1Inner7Emph = `*outer ${nestInline("x", 7)} outer*`;
  assert.equal(
    applyOrfMarkdownLinkInDocument(outer1Inner7Emph, { from: 7, to: 7 + nestInline("x", 7).length }, "/new").ok,
    false,
  );
  const outer1Inner6Emph = `*outer ${nestInline("x", 6)} outer*`;
  assert.equal(
    applyOrfMarkdownLinkInDocument(outer1Inner6Emph, { from: 7, to: 7 + nestInline("x", 6).length }, "/new").ok,
    true,
  );
  assert.equal(removeOrfMarkdownLinkInDocument("[A](/url)**重要**", { from: 0, to: 9 }).ok, false);
  assert.equal(removeOrfMarkdownLinkInDocument("[sk](/url)*xxx*", { from: 0, to: 10 }).ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("a\\*b", { from: 0, to: 2 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("foo\\_bar", { from: 0, to: 4 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("a\\\\*b*", { from: 0, to: 2 }, "/new").ok, false);
  assert.equal(applyOrfMarkdownLinkInDocument("a\\*b", { from: 0, to: 3 }, "/new").ok, true);

  for (const crossBody of [
    "@[www](orf-user:u1).example.test",
    "@[https](orf-user:u1)://a.test",
    "![www](orf-attachment:a1).test",
    "@[h](orf-user:u1)ttps://a.test",
    "@[/](orf-user:u1)feedback/42",
    "@[<](orf-user:u1)br>",
  ]) {
    const crossClip = chatMessageClipboardPayload({ attachments: [], body: crossBody } as Pick<ChatMessage, "attachments" | "body">);
    assert.equal((crossClip.html.match(/<a\b/g) ?? []).length, 0, `unexpected cross-token link on ${crossBody}`);
    assert.doesNotMatch(crossClip.html, /<br\b/i, `unexpected cross-token <br> on ${crossBody}`);
  }
  const twoTokenPortable = orfRichTextMarkdownToPortableMarkdown("@[www](orf-user:u1)![.example.test](orf-attachment:a1)", {
    attachmentText: (ref) => ref.alt,
  });
  assert.equal((render(twoTokenPortable).match(/<a\b/g) ?? []).length, 0);

  // Reversible mid-URL breaks, balanced parens & CJK queries/fragments, host-only punct parity, and slash-prefix prose URLs.
  assert.equal(
    render("*.ts 后请*看 https://a.test/xy 文档*再看 https://b.test/a*(1).pdf"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts 后请</span><em><span>看 </span><a href="https://a.test/xy" target="_blank" rel="noreferrer noopener">https://a.test/xy</a><span> 文档</span></em><span>再看 </span><a href="https://b.test/a*(1).pdf" target="_blank" rel="noreferrer noopener">https://b.test/a*(1).pdf</a></p>',
  );
  assert.equal(
    render("*.ts 后请*看 https://a.test/x_y 文档*再看 https://b.test/a*(1).pdf"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts 后请</span><em><span>看 </span><a href="https://a.test/x_y" target="_blank" rel="noreferrer noopener">https://a.test/x_y</a><span> 文档</span></em><span>再看 </span><a href="https://b.test/a*(1).pdf" target="_blank" rel="noreferrer noopener">https://b.test/a*(1).pdf</a></p>',
  );
  assert.equal(
    render("**a** https://a/x**和**y 结束**"),
    `<p class="orf-rich-text-markdown-paragraph"><strong><span>a</span></strong><span> </span><a href="${new URL("https://a/x**和**y").href}" target="_blank" rel="noreferrer noopener">https://a/x**和**y</a><span> 结束**</span></p>`,
  );
  for (const [input, tag, expectedUrl] of [
    ["_https://a.test/report_终版(1).pdf_", "em", "https://a.test/report_终版(1).pdf"],
    ["_https://a.test/report_终版(1)(2).pdf_", "em", "https://a.test/report_终版(1)(2).pdf"],
    ["_https://a.test/report_终版?版本=一_", "em", "https://a.test/report_终版?版本=一"],
    ["_https://a.test/report_终版#第1节_", "em", "https://a.test/report_终版#第1节"],
  ] as const) {
    assert.equal(orfRichTextMarkdownToPlainText(input), expectedUrl);
    assert.equal(
      render(input),
      `<p class="orf-rich-text-markdown-paragraph"><${tag}><a href="${new URL(expectedUrl).href}" target="_blank" rel="noreferrer noopener">${expectedUrl}</a></${tag}></p>`,
    );
  }
  assert.equal(
    render("**https://a.test/x**和**v1.2 更新**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><span>v1.2 更新</span></strong></p>',
  );
  assert.equal(
    render("**https://a.test/x**和**报告.pdf 下载**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><span>报告.pdf 下载</span></strong></p>',
  );
  assert.equal(
    render("**https://a.test/x**和**目录/文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><span>目录/文件</span></strong></p>',
  );
  assert.equal(
    render("**https://a.test/x**(版本2.0)"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>(版本2.0)</span></p>',
  );
  assert.equal(
    render("_https://a.test/x_ 和 _v1.2 更新_"),
    '<p class="orf-rich-text-markdown-paragraph"><em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em><span> 和 </span><em><span>v1.2 更新</span></em></p>',
  );
  assert.equal(
    render("_https://a.test/x_ 和 _报告.pdf 下载_"),
    '<p class="orf-rich-text-markdown-paragraph"><em><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em><span> 和 </span><em><span>报告.pdf 下载</span></em></p>',
  );
  assert.equal(
    render("_请看 https://a/x_甲_乙_丙.pdf 详情_"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>请看 </span><a href="https://a/x_%E7%94%B2_%E4%B9%99_%E4%B8%99.pdf" target="_blank" rel="noreferrer noopener">https://a/x_甲_乙_丙.pdf</a><span> 详情</span></em></p>',
  );
  assert.equal(
    render("**.NET 项目**后，请检查 **/api/users 配置**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 项目</span></strong><span>后，请检查 </span><strong><span>/api/users 配置</span></strong></p>',
  );
  assert.equal(
    render("**/a 文**和**甲**和**乙/**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>/a 文</span></strong><span>和</span><strong><span>甲</span></strong><span>和</span><strong><span>乙/</span></strong></p>',
  );
  assert.equal(
    render("**a d/** ~~**.X 甲**~~ b**和**看 https://a/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>a d/** </span><del><strong><span>.X 甲</span></strong></del><span> b</span></strong><span>和</span><strong><span>看 </span><a href="https://a/x" target="_blank" rel="noreferrer noopener">https://a/x</a></strong></p>',
  );
  assert.equal(
    render("**https://a.test/x**(补充)"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>(补充)</span></p>',
  );
  assert.equal(
    render("**https://a.test**,**说明**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/" target="_blank" rel="noreferrer noopener">https://a.test</a></strong><span>,</span><strong><span>说明</span></strong></p>',
  );
  assert.equal(
    render("**https://a.test**,**https://b.test**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/" target="_blank" rel="noreferrer noopener">https://a.test</a></strong><span>,</span><strong><a href="https://b.test/" target="_blank" rel="noreferrer noopener">https://b.test</a></strong></p>',
  );
  assert.equal(
    render("**/api/users 配置 https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>/api/users 配置 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></p>',
  );
  assert.equal(
    render("**/api/users 配置 https://a.test/x**，请**回复**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>/api/users 配置 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>，请</span><strong><span>回复</span></strong></p>',
  );
  assert.equal(
    render("**/合同.pdf https://a.test/b**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/合同.pdf </span><a href="https://a.test/b**" target="_blank" rel="noreferrer noopener">https://a.test/b**</a></p>',
  );
  assert.equal(
    render("**/合同.pdf https://a.test/b**，请**回复**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/合同.pdf </span><a href="https://a.test/b**" target="_blank" rel="noreferrer noopener">https://a.test/b**</a><span>，请</span><strong><span>回复</span></strong></p>',
  );
  assert.equal(
    render("*.ts和*注意 dir/* 文件*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts和</span><em><span>注意 dir/* 文件</span></em></p>',
  );
  assert.equal(
    render("匹配 *.ts 后请*保留 *.js 文件*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 *.ts 后请</span><em><span>保留 *.js 文件</span></em></p>',
  );
  assert.equal(
    render("**注意 数据/** 文件**和**回复**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>注意 数据/** 文件</span></strong><span>和</span><strong><span>回复</span></strong></p>',
  );

  // Autolinks adjacent to business tokens preserve link boundaries in Viewer AND clipboard HTML.
  assert.match(
    render("https://example.test@[张](orf-user:u1)"),
    /<a href="https:\/\/example\.test\/"[^>]*>https:\/\/example\.test<\/a><span class="orf-rich-text-viewer-mention"[^>]*>@张<\/span>/,
  );
  const adjacentMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "请看 https://example.test/a@[张](orf-user:u1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(adjacentMentionClip.html, /<a href="https:\/\/example\.test\/a"[^>]*><span>https:\/\/example\.test\/a<\/span><\/a><span>@张<\/span>/);
  const adjacentAttachClip = chatMessageClipboardPayload({
    attachments: [],
    body: "请看 https://example.test/a![图](orf-attachment:a1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(adjacentAttachClip.html, /<a href="https:\/\/example\.test\/a"[^>]*><span>https:\/\/example\.test\/a<\/span><\/a><span>\[图片\] 图<\/span>/);
  // Bidirectional token adjacency, literal label escaping (`|`, `_`, `\`), and table cell preservation in clipboard HTML.
  const tablePipeMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "| 网址 | 备注 |\n| --- | --- |\n| https://example.test/a\\|b@[张](orf-user:u1) | 不能丢失 |",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal(
    tablePipeMentionClip.text,
    "| 网址 | 备注 |\n| --- | --- |\n| [https://example.test/a\\|b](https://example.test/a%7Cb)@张 | 不能丢失 |",
  );
  assert.match(
    tablePipeMentionClip.html,
    /<tbody><tr><td><a href="https:\/\/example\.test\/a%7Cb"[^>]*><span>https:\/\/example\.test\/a\|b<\/span><\/a><span>@张<\/span><\/td><td><span>不能丢失<\/span><\/td><\/tr><\/tbody>/,
  );
  const leftTablePipeMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "| 网址 | 备注 |\n| --- | --- |\n| @[张](orf-user:u1)https://example.test/a\\|b | 不能丢失 |",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(
    leftTablePipeMentionClip.html,
    /<tbody><tr><td><span>@张<\/span><a href="https:\/\/example\.test\/a%7Cb"[^>]*><span>https:\/\/example\.test\/a\|b<\/span><\/a><\/td><td><span>不能丢失<\/span><\/td><\/tr><\/tbody>/,
  );
  const underscoreUrlMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "https://example.test/报告_终版_定稿.pdf@[张](orf-user:u1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.doesNotMatch(underscoreUrlMentionClip.html, /<em>/);
  assert.match(
    underscoreUrlMentionClip.html,
    /<a href="https:\/\/example\.test\/报告_终版_定稿\.pdf"[^>]*><span>https:\/\/example\.test\/报告_终版_定稿\.pdf<\/span><\/a><span>@张<\/span>/,
  );
  const leftMentionUrlClip = chatMessageClipboardPayload({
    attachments: [],
    body: "@[Alice](orf-user:u1)https://example.test/x",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(leftMentionUrlClip.html, /<span>@Alice<\/span><a href="https:\/\/example\.test\/x"[^>]*><span>https:\/\/example\.test\/x<\/span><\/a>/);
  const sandwichMentionUrlClip = chatMessageClipboardPayload({
    attachments: [],
    body: "https://example.test/a@[Alice](orf-user:u1)https://example.test/b",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(
    sandwichMentionUrlClip.html,
    /<a href="https:\/\/example\.test\/a"[^>]*><span>https:\/\/example\.test\/a<\/span><\/a><span>@Alice<\/span><a href="https:\/\/example\.test\/b"[^>]*><span>https:\/\/example\.test\/b<\/span><\/a>/,
  );
  const backslashMentionUrlClip = chatMessageClipboardPayload({
    attachments: [],
    body: "@[Alice\\](orf-user:u1)https://example.test/x",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(backslashMentionUrlClip.html, /<span>@Alice\\<\/span><a href="https:\/\/example\.test\/x"[^>]*><span>https:\/\/example\.test\/x<\/span><\/a>/);
  const wrappedUrlMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "**https://example.com/**@[张](orf-user:u1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(
    wrappedUrlMentionClip.html,
    /<strong><a href="https:\/\/example\.com\/"[^>]*><span>https:\/\/example\.com\/<\/span><\/a><\/strong><span>@张<\/span>/,
  );
  const wrappedUrlCjkMentionClip = chatMessageClipboardPayload({
    attachments: [],
    body: "**https://example.com/**内容@[张](orf-user:u1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(
    wrappedUrlCjkMentionClip.html,
    /<strong><a href="https:\/\/example\.com\/"[^>]*><span>https:\/\/example\.com\/<\/span><\/a><\/strong><span>内容@张<\/span>/,
  );
  // Left-adjacent mentions/attachments before emphasized URLs, degraded attachment/mention literal escaping,
  // and canonical link-target sequence invariance across clipboard projection.
  const leftMentionBoldUrlClip = chatMessageClipboardPayload({
    attachments: [],
    body: "@[Alice](orf-user:u1)**https://a.test/x**",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(
    leftMentionBoldUrlClip.html,
    /<span>@Alice <\/span><strong><a href="https:\/\/a\.test\/x"[^>]*>https:\/\/a\.test\/x<\/a><\/strong>/,
  );
  const leftMentionItalicUrlClip = chatMessageClipboardPayload({
    attachments: [],
    body: "@[Alice](orf-user:u1)_https://example.com/_",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.match(
    leftMentionItalicUrlClip.html,
    /<span>@Alice <\/span><em><a href="https:\/\/example\.com\/"[^>]*>https:\/\/example\.com\/<\/a><\/em>/,
  );
  const attachmentUnderscoreClip = chatMessageClipboardPayload({
    attachments: [],
    body: "![报告_终版_定稿.pdf](orf-attachment:a1)https://example.test/x",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.doesNotMatch(attachmentUnderscoreClip.html, /<em>/);
  assert.match(
    attachmentUnderscoreClip.html,
    /<span>\[图片\] 报告_终版_定稿\.pdf<\/span><a href="https:\/\/example\.test\/x"[^>]*><span>https:\/\/example\.test\/x<\/span><\/a>/,
  );
  const standaloneAttachmentUnderscoreClip = chatMessageClipboardPayload({
    attachments: [],
    body: "![报告_终版_定稿.pdf](orf-attachment:a1)",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.doesNotMatch(standaloneAttachmentUnderscoreClip.html, /<em>/);
  assert.match(standaloneAttachmentUnderscoreClip.html, /<span>\[图片\] 报告_终版_定稿\.pdf<\/span>/);
  const canonicalHrefs = (html: string) => Array.from(html.matchAll(/href="([^"]+)"/g), (m) => {
    const raw = m[1]!.replace(/\|/g, "%7C");
    return raw.startsWith("/") ? raw : new URL(raw).href;
  });
  for (const clipParityBody of [
    "**https://a.test/x**@[Alice](orf-user:u1)**https://b.test/y**",
    "@[Alice](orf-user:u1)**https://a.test/x**@[Bob](orf-user:u2)",
    "@[Alice](orf-user:u1)~~**https://a.test/x**~~",
    "**https://a.test**@[张](orf-user:u1)",
    "**https://a.test/x**@[张](orf-user:u1)",
    "**https://a.test/x**和**https://b.test/y**",
    "| 网址 | 备注 |\n| --- | --- |\n| https://example.test/a\\|b@[张](orf-user:u1) | 不能丢失 |",
  ]) {
    const clipPayload = chatMessageClipboardPayload({ attachments: [], body: clipParityBody } as Pick<ChatMessage, "attachments" | "body">);
    assert.deepEqual(
      canonicalHrefs(clipPayload.html),
      canonicalHrefs(render(clipParityBody)),
      `clipboard href sequence drift on: ${clipParityBody}`,
    );
  }
  // Host-only vs path URL emphasis parity and mid-URL glued emphasis/link boundaries.
  assert.equal(
    render("**https://a.test/x**和**https://b.test/y**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><a href="https://b.test/y" target="_blank" rel="noreferrer noopener">https://b.test/y</a></strong></p>',
  );
  assert.equal(
    render("**https://example.test/a**和**说明**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></strong><span>和</span><strong><span>说明</span></strong></p>',
  );
  assert.equal(
    render("**https://example.test/a**请查看[文档](/help)"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></strong><span>请查看</span><a href="/help" target="_blank" rel="noreferrer noopener"><span>文档</span></a></p>',
  );
  assert.equal(
    render("**请看 https://a.test/x**后回复OK"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请看 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>后回复OK</span></p>',
  );
  assert.equal(
    render("**https://a.test/x**,**https://b.test/y**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>,</span><strong><a href="https://b.test/y" target="_blank" rel="noreferrer noopener">https://b.test/y</a></strong></p>',
  );
  assert.equal(
    render("~~**https://a.test/x**~~和~~**https://b.test/y**~~"),
    '<p class="orf-rich-text-markdown-paragraph"><del><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></del><span>和</span><del><strong><a href="https://b.test/y" target="_blank" rel="noreferrer noopener">https://b.test/y</a></strong></del></p>',
  );
  assert.equal(
    render("_a_ *https://a.test/x_*和*说明*"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>a</span></em><span> </span><em><a href="https://a.test/x_" target="_blank" rel="noreferrer noopener">https://a.test/x_</a></em><span>和</span><em><span>说明</span></em></p>',
  );
  assert.match(
    render("**https://a.test**@[张](orf-user:u1)"),
    /<strong><a href="https:\/\/a\.test\/"[^>]*>https:\/\/a\.test<\/a><\/strong><span class="orf-rich-text-viewer-mention"[^>]*>@张<\/span>/,
  );
  assert.equal(
    render("**.NET 文档 https://a.test**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 文档 </span><a href="https://a.test/" target="_blank" rel="noreferrer noopener">https://a.test</a></strong></p>',
  );
  assert.equal(
    render("**.NET 文档 https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 文档 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></p>',
  );
  assert.equal(
    render("**.NET 文档 https://a.test/x**和**说明**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 文档 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><span>说明</span></strong></p>',
  );
  // Nested emphasis wrapping URLs (with or without path) and strict URL invariance regardless of preceding delimiters.
  assert.equal(
    render("~~**https://example.test/a**~~"),
    '<p class="orf-rich-text-markdown-paragraph"><del><strong><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></strong></del></p>',
  );
  assert.equal(
    render("**~~https://example.test/a~~**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><del><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></del></strong></p>',
  );
  assert.equal(
    render("**_https://example.test/a_**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><em><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></em></strong></p>',
  );
  assert.equal(
    render("~~**https://example.test**~~"),
    '<p class="orf-rich-text-markdown-paragraph"><del><strong><a href="https://example.test/" target="_blank" rel="noreferrer noopener">https://example.test</a></strong></del></p>',
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("_处理 dir/* 文件_后请访问 https://example.test/report_终版.pdf"),
    [
      { kind: "italic", children: [{ kind: "text", text: "处理 dir/* 文件" }] },
      { kind: "text", text: "后请访问 " },
      { kind: "autolink", text: "https://example.test/report_终版.pdf" },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("_完成_ https://example.test/报告_初稿_终版_定稿.pdf"),
    [
      { kind: "italic", children: [{ kind: "text", text: "完成" }] },
      { kind: "text", text: " " },
      { kind: "autolink", text: "https://example.test/报告_初稿_终版_定稿.pdf" },
    ],
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("_完成_ https://example.test/报告_初稿_终版_定稿.pdf"),
    "完成 https://example.test/报告_初稿_终版_定稿.pdf",
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("_完成_ https://example.test/report_终版.pdf?url=https://site.test"),
    [
      { kind: "italic", children: [{ kind: "text", text: "完成" }] },
      { kind: "text", text: " " },
      { kind: "autolink", text: "https://example.test/report_终版.pdf?url=https://site.test" },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("_完成_ https://zh.wikipedia.org/wiki/人工智能_历史"),
    [
      { kind: "italic", children: [{ kind: "text", text: "完成" }] },
      { kind: "text", text: " " },
      { kind: "autolink", text: "https://zh.wikipedia.org/wiki/人工智能_历史" },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("_未闭合 https://example.test/报告_初稿_终版_定稿.pdf"),
    [
      { kind: "text", text: "_未闭合 " },
      { kind: "autolink", text: "https://example.test/报告_初稿_终版_定稿.pdf" },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("**.NET 项目**后请看 https://example.test/报告**初稿**终版.pdf"),
    [
      { kind: "bold", children: [{ kind: "text", text: ".NET 项目" }] },
      { kind: "text", text: "后请看 " },
      { kind: "autolink", text: "https://example.test/报告**初稿**终版.pdf" },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("**目录/** https://example.test/a**"),
    [
      { kind: "bold", children: [{ kind: "text", text: "目录/" }] },
      { kind: "text", text: " " },
      { kind: "autolink", text: "https://example.test/a**" },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("**外层 **目录/** https://example.test/a**"),
    [
      {
        kind: "bold",
        children: [
          { kind: "text", text: "外层 " },
          { kind: "bold", children: [{ kind: "text", text: "目录/" }] },
          { kind: "text", text: " " },
          { kind: "autolink", text: "https://example.test/a" },
        ],
      },
    ],
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("*.ts https://example.test/report*终版.pdf?url=https://site.test"),
    [
      { kind: "text", text: "*.ts " },
      { kind: "autolink", text: "https://example.test/report*终版.pdf?url=https://site.test" },
    ],
  );
  assert.equal(
    render("_a_ *https://example.test/a_*"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>a</span></em><span> </span><em><a href="https://example.test/a_" target="_blank" rel="noreferrer noopener">https://example.test/a_</a></em></p>',
  );
  assert.equal(
    render("_a_ *https://example.test/a_*内容"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>a</span></em><span> </span><em><a href="https://example.test/a_" target="_blank" rel="noreferrer noopener">https://example.test/a_</a></em><span>内容</span></p>',
  );
  assert.equal(
    render("**x _y https://example.test/a_**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>x </span><em><span>y </span><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></em></strong></p>',
  );
  assert.equal(
    render("**x _y https://example.test/a**_"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>x _y </span><a href="https://example.test/a" target="_blank" rel="noreferrer noopener">https://example.test/a</a></strong><span>_</span></p>',
  );
  assert.deepEqual(
    parseOrfInlineMarkdown("_a_ https://example.test/路径_第一_终版.pdf")[2],
    { kind: "autolink", text: "https://example.test/路径_第一_终版.pdf" },
  );

  // Mid-URL retry uses isolated per-attempt scan watermarks (never leaking attachment/mention tokens into href),
  // rejects `(urlStart, char:len)` for the whole URL so arbitrary underscore chains settle cleanly, and preserves
  // earlier lines' text buffers on multiline direct calls.
  const retryAttachNodes = parseOrfInlineMarkdown("_完成_ https://a.test/报告_初稿![图](orf-attachment:a1) ![示意](https://b.test/p.png)");
  assert.deepEqual(retryAttachNodes[2], { kind: "autolink", text: "https://a.test/报告_初稿" });
  assert.equal(retryAttachNodes[3]?.kind, "attachment");
  assert.equal(retryAttachNodes[5]?.kind, "externalImage");
  const retryMentionAfterNodes = parseOrfInlineMarkdown("_完成_ https://a.test/报告_初稿@[张](orf-user:u1) @[备注]");
  assert.deepEqual(retryMentionAfterNodes[2], { kind: "autolink", text: "https://a.test/报告_初稿" });
  assert.equal(retryMentionAfterNodes[3]?.kind, "mention");
  const retryMentionBeforeNodes = parseOrfInlineMarkdown("@[张](orf-user:u1) _完成_ https://a.test/报告_初稿 @[备注]");
  assert.equal(retryMentionBeforeNodes[0]?.kind, "mention");
  assert.deepEqual(retryMentionBeforeNodes[4], { kind: "autolink", text: "https://a.test/报告_初稿" });
  assert.equal(orfRichTextMarkdownToPlainText("@[张](orf-user:u1) _完成_ https://a.test/报告_初稿 @[备注]"), "@张 完成 https://a.test/报告_初稿 @[备注]");
  for (const [multiUnderInput, expectedMultiUnderUrl] of [
    ["_完成_ https://a.test/报告_初稿_终版_定稿", "https://a.test/报告_初稿_终版_定稿"],
    ["_完成_ https://a.test/报告_初稿_终版_定稿_归档_记录", "https://a.test/报告_初稿_终版_定稿_归档_记录"],
    ["__粗__ _斜_ **粗** *斜* ~~删~~ https://a.test/a_b__c*d**e***f~~g", "https://a.test/a_b__c*d**e***f~~g"],
  ] as const) {
    const nodes = parseOrfInlineMarkdown(multiUnderInput);
    const autolinks = nodes.filter((n) => n.kind === "autolink");
    assert.equal(autolinks.length, 1);
    assert.equal((autolinks[0] as { kind: "autolink"; text: string }).text, expectedMultiUnderUrl);
  }
  const mixedDeadAndLiveOpener = parseOrfInlineMarkdown("**b *a* https://a.test/x*y**中");
  assert.equal(mixedDeadAndLiveOpener[0]?.kind, "bold");
  assert.deepEqual(mixedDeadAndLiveOpener[1], { kind: "text", text: "中" });
  const multilineRetryNodes = parseOrfInlineMarkdown("第一行\n你好 **a** https://a/x**和");
  assert.deepEqual(multilineRetryNodes[0], { kind: "text", text: "第一行\n你好 " });
  assert.deepEqual(multilineRetryNodes[3], { kind: "autolink", text: "https://a/x**和" });

  // Wildcard + emphasis + URL trailing closer and dot/slash boundary isolation.
  assert.equal(
    render("匹配 *.ts 后请*查看 https://a.test/x*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 *.ts 后请</span><em><span>查看 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em></p>',
  );
  assert.equal(
    render("*.ts和*请看 https://a.test/x*"),
    '<p class="orf-rich-text-markdown-paragraph"><span>*.ts和</span><em><span>请看 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></em></p>',
  );
  assert.equal(
    render("匹配 **/合同.pdf 后请**查看 https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 **/合同.pdf 后请</span><strong><span>查看 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></p>',
  );
  assert.equal(
    render("**https://a.test/x**和**.NET 项目**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><span>.NET 项目</span></strong></p>',
  );
  assert.equal(
    render("**https://a.test/x**和**文件**.txt"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和</span><strong><span>文件</span></strong><span>.txt</span></p>',
  );
  assert.equal(
    render("**https://a.test/x**和*.ts"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong><span>和*.ts</span></p>',
  );

  // Slash-prefix URL closer eligibility counts intervening non-whitespace prose runs (invariant to double spaces and host vs path URLs).
  assert.equal(
    render("**/合同.pdf https://a.test/b**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/合同.pdf </span><a href="https://a.test/b**" target="_blank" rel="noreferrer noopener">https://a.test/b**</a></p>',
  );
  assert.equal(
    render("**/合同.pdf  https://a.test/b**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/合同.pdf  </span><a href="https://a.test/b**" target="_blank" rel="noreferrer noopener">https://a.test/b**</a></p>',
  );
  assert.equal(
    render("**/api/users https://a.test**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/api/users </span><a href="https://a.test/" target="_blank" rel="noreferrer noopener">https://a.test</a><span>**</span></p>',
  );
  assert.equal(
    render("**/api/users https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/api/users </span><a href="https://a.test/x**" target="_blank" rel="noreferrer noopener">https://a.test/x**</a></p>',
  );
  assert.equal(
    render("**/api/users 配置 https://a.test**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>/api/users 配置 </span><a href="https://a.test/" target="_blank" rel="noreferrer noopener">https://a.test</a></strong></p>',
  );
  assert.equal(
    render("**/api/users 配置 https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>/api/users 配置 </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></p>',
  );

  // Prefix bucket separation (ineligible `**/合同.pdf` never shadows earlier `**.NET` / eligible `**/api/users`),
  // per-run URL delimiter rejection (`_好_ **https://a/x_中**_`), and independent-segment AST composition contract.
  assert.equal(
    render("**.NET 项目 **/合同.pdf https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET 项目 **/合同.pdf </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></p>',
  );
  assert.equal(
    render("**/api/users 配置 **/合同.pdf https://a.test/x**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>/api/users 配置 **/合同.pdf </span><a href="https://a.test/x" target="_blank" rel="noreferrer noopener">https://a.test/x</a></strong></p>',
  );
  assert.equal(
    render("_好_ **https://a/x_中**_"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>好</span></em><span> </span><strong><a href="https://a/x_%E4%B8%AD" target="_blank" rel="noreferrer noopener">https://a/x_中</a></strong><span>_</span></p>',
  );
  assert.equal(
    render("_好_ **https://a/x_中**_和**回复**"),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>好</span></em><span> </span><strong><a href="https://a/x_%E4%B8%AD" target="_blank" rel="noreferrer noopener">https://a/x_中</a></strong><span>_和</span><strong><span>回复</span></strong></p>',
  );
  assert.equal(
    render("**a dir/** https://a/x**和**看 https://b/y**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>a dir/** </span><a href="https://a/x" target="_blank" rel="noreferrer noopener">https://a/x</a></strong><span>和</span><strong><span>看 </span><a href="https://b/y" target="_blank" rel="noreferrer noopener">https://b/y</a></strong></p>',
  );
  assert.equal(
    render("**注意 数据/**，~~**.NET 项目**~~ 文件**"),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>注意 数据/**，</span><del><strong><span>.NET 项目</span></strong></del><span> 文件</span></strong></p>',
  );

  const concatInlineNodes = (...lists: readonly (readonly OrfInlineMarkdownNode[])[]): OrfInlineMarkdownNode[] => {
    const out: OrfInlineMarkdownNode[] = [];
    for (const list of lists) {
      for (const node of list) {
        const last = out[out.length - 1];
        if (node.kind === "text" && last?.kind === "text") {
          out[out.length - 1] = { kind: "text", text: last.text + node.text };
        } else {
          out.push(node);
        }
      }
    }
    return out;
  };
  const independentSegments = [
    "**说明**",
    "*斜体*",
    "_完成_",
    "~~删除~~",
    "**加粗*斜体***",
    "~~**.NET 项目**~~",
    "**.NET 项目**",
    "**.NET**",
    "**/api/users 配置**",
    "**/api/orders 配置**",
    "**/api/users/**",
    "**目录/**",
    "**文件**.txt",
    "*注意 dir/* 文件*",
    "**注意 数据/** 文件**",
    "**保留 **/index.ts 文件**",
    "**https://a.test/x**",
    "_https://a.test/x_",
    "**看 https://b.test/y**",
    "**注意 数据/**，看 https://a.test/x**",
    "**.NET 文档 https://a.test/x**",
    "**/api/users 配置 https://a.test/x**",
    "**.NET 项目 **/合同.pdf https://a.test/x**",
    "**v1.2 更新**",
    "**报告.pdf 下载**",
    "**目录/文件**",
    "_https://a.test/report_初稿_终版.pdf_",
  ];
  for (const leftSeg of independentSegments) {
    const astLeft = parseOrfInlineMarkdown(leftSeg);
    const plainLeft = orfRichTextMarkdownToPlainText(leftSeg);
    for (const rightSeg of independentSegments) {
      const astRight = parseOrfInlineMarkdown(rightSeg);
      const plainRight = orfRichTextMarkdownToPlainText(rightSeg);
      for (const joiner of ["和", " 和 ", "，"]) {
        const composed = `${leftSeg}${joiner}${rightSeg}`;
        assert.deepEqual(
          parseOrfInlineMarkdown(composed),
          concatInlineNodes(astLeft, [{ kind: "text", text: joiner }], astRight),
          `independent segment composition AST drift: ${composed}`,
        );
        assert.equal(
          orfRichTextMarkdownToPlainText(composed),
          `${plainLeft}${joiner}${plainRight}`,
          `independent segment composition plain text drift: ${composed}`,
        );
      }
    }
  }

  // Mixed prose + bare URL link apply -> immediate remove round-trip restores unescaped autolinks while keeping non-autolink escapes,
  // including escaped backticks, pipe URLs (in paragraphs and table cells), and mixed literal links.
  for (const roundTripSource of [
    "请看 https://a.test/报告_终版_定稿.pdf",
    "\\` https://a/甲_乙_丙 \\`",
    "看 https://a/甲_乙_丙?x=a|b",
    "看 https://a/甲_乙_丙 \\[x\\](/b)",
    "看 [note] https://a/甲_乙_丙 \\[x\\](/b)",
    "https://a/甲_乙_丙?x=a|b",
  ]) {
    const appliedRoundTrip = applyOrfMarkdownLinkInDocument(roundTripSource, { from: 0, to: roundTripSource.length }, "/new");
    assert.equal(appliedRoundTrip.ok, true, `apply failed for ${roundTripSource}`);
    if (appliedRoundTrip.ok) {
      const removedRoundTrip = removeOrfMarkdownLinkInDocument(appliedRoundTrip.markdown, appliedRoundTrip.selection);
      assert.equal(removedRoundTrip.ok, true, `remove failed for ${roundTripSource}: ${appliedRoundTrip.markdown}`);
      if (removedRoundTrip.ok) {
        assert.deepEqual(parseOrfInlineMarkdown(removedRoundTrip.markdown), parseOrfInlineMarkdown(roundTripSource));
      }
    }
  }
  const tablePipeDoc = "| 列A | 列B |\n| --- | --- |\n| 看 https://a/甲_乙_丙?x=a\\|b | 2 |";
  const tableCellFrom = tablePipeDoc.indexOf("看 https");
  const tableCellTo = tablePipeDoc.indexOf(" | 2 |");
  const appliedTablePipe = applyOrfMarkdownLinkInDocument(tablePipeDoc, { from: tableCellFrom, to: tableCellTo }, "/new");
  assert.equal(appliedTablePipe.ok, true);
  if (appliedTablePipe.ok) {
    const removedTablePipe = removeOrfMarkdownLinkInDocument(appliedTablePipe.markdown, appliedTablePipe.selection);
    assert.equal(removedTablePipe.ok, true);
    if (removedTablePipe.ok) assert.equal(removedTablePipe.markdown, tablePipeDoc);
  }
  const mixedProseInternal = "请看 /docs/报告\\_终版\\_定稿.pdf";
  const appliedMixedInternal = applyOrfMarkdownLinkInDocument(mixedProseInternal, { from: 0, to: mixedProseInternal.length }, "/new");
  assert.equal(appliedMixedInternal.ok, true);
  if (appliedMixedInternal.ok) {
    const removedMixedInternal = removeOrfMarkdownLinkInDocument(appliedMixedInternal.markdown, appliedMixedInternal.selection);
    assert.equal(removedMixedInternal.ok, true);
    if (removedMixedInternal.ok) {
      assert.equal(removedMixedInternal.markdown, mixedProseInternal);
      assert.equal(orfRichTextMarkdownToPlainText(removedMixedInternal.markdown), "请看 /docs/报告_终版_定稿.pdf");
    }
  }

  // Portable Markdown / clipboard projection neutralizes unbounded `<br   >`, retroactive left-chunk joins,
  // bare prefix joins, and empty-string attachment boundaries (`attachmentText: ""`).
  const longBrClipboard = chatMessageClipboardPayload({
    attachments: [],
    body: `@[<](orf-user:u1)br${" ".repeat(14)}>`,
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.doesNotMatch(longBrClipboard.html, /<br\b/);
  for (const [joinInput, opts, expectedPlain] of [
    ["@[https:](orf-user:u1)![//a.test](orf-attachment:a1)", { attachmentText: (ref: { alt: string }) => ref.alt }, "@https://a.test"],
    ["@[<](orf-user:u1)![br>](orf-attachment:a1)", { attachmentText: (ref: { alt: string }) => ref.alt }, "@<br>"],
    ["@[/](orf-user:u1)![feedback/42](orf-attachment:a1)", { attachmentText: (ref: { alt: string }) => ref.alt }, "@/feedback/42"],
    ["/feedback/@[42](orf-user:u1)", {}, "/feedback/@42"],
    ["/feedback/![图](orf-attachment:a1)", {}, "/feedback/[附件] 图"],
    ["https://![a.test](orf-attachment:a1)", { attachmentText: (ref: { alt: string }) => ref.alt }, "https://a.test"],
    ["www.![a.test](orf-attachment:a1)", { attachmentText: (ref: { alt: string }) => ref.alt }, "www.a.test"],
    ["https![x](orf-attachment:a)://a.test", { attachmentText: "" }, "https://a.test"],
    ["www![x](orf-attachment:a).example.test", { attachmentText: "" }, "www.example.test"],
    ["<b![x](orf-attachment:a)r>", { attachmentText: "" }, "<br>"],
    ["/feedback/![x](orf-attachment:a)42", { attachmentText: "" }, "/feedback/42"],
    ["https://![x](orf-attachment:a)a.test", { attachmentText: "" }, "https://a.test"],
  ] as const) {
    const portable = orfRichTextMarkdownToPortableMarkdown(joinInput, opts);
    assert.doesNotMatch(render(portable), /<a\b|<br\b/, `portable join leaked syntax: ${joinInput} -> ${portable}`);
    assert.equal(orfRichTextMarkdownToPlainText(portable), expectedPlain);
  }
});

function maxInlineContainerDepth(nodes: readonly OrfInlineMarkdownNode[]): number {
  let maxDepth = 0;
  for (const node of nodes) {
    if (node.kind === "bold" || node.kind === "italic" || node.kind === "strike" || node.kind === "link" || node.kind === "externalImage") {
      maxDepth = Math.max(maxDepth, 1 + maxInlineContainerDepth(node.children));
    }
  }
  return maxDepth;
}

test("inline markdown enforces multiline isolation, block code parity, depth cap, and linear worst-case runtime", () => {
  // Direct multiline calls to parseOrfInlineMarkdown must never pair emphasis across newlines (including `<br\n>`).
  assert.deepEqual(parseOrfInlineMarkdown("*a\nb*"), [{ kind: "text", text: "*a\nb*" }]);
  assert.deepEqual(parseOrfInlineMarkdown("*a<br\n>b*"), [{ kind: "text", text: "*a<br\n>b*" }]);

  // Heading parsing preserves trailing non-whitespace `#` (e.g. `# C#`) and avoids backtracking.
  assert.equal(orfRichTextMarkdownToPlainText("# C#"), "C#");
  assert.match(renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "# C#" })), /<h1[^>]*><span>C#<\/span><\/h1>/);
  assert.equal(orfRichTextMarkdownToPlainText("# 标题 ##"), "标题");

  // Top-level indented code (including mixed space+tab >= 4 cols) takes precedence over top-level lists and standalone attachments.
  assert.equal(parseOrfMarkdownBlocks("    - **a**")[0]?.kind, "code");
  assert.equal(parseOrfMarkdownBlocks(" \t- **x**")[0]?.kind, "code");
  assert.equal(parseOrfMarkdownBlocks("    ![图](orf-attachment:a1)")[0]?.kind, "code");

  // 4-backtick fences are not prematurely closed by inner 3-backtick examples; quote nesting caps at exact depth 4.
  const fourTickFence = "````md\n```js\n**x**\n```\n````";
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: fourTickFence })), /<strong>/);
  assert.equal(orfRichTextMarkdownToPlainText(fourTickFence), "```js **x** ```");
  const deepQuoteHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "> > > > > > 深层引用" }));
  assert.equal((deepQuoteHtml.match(/<blockquote\b/g) ?? []).length, 4);
  // The 4th quote level still parses code blocks and tables cleanly instead of flattening to raw paragraphs.
  const fourthQuoteCode = "> > > > ```js\n> > > > **x**\n> > > > ```";
  const fourthQuoteCodeHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: fourthQuoteCode }));
  assert.equal((fourthQuoteCodeHtml.match(/<blockquote\b/g) ?? []).length, 4);
  assert.match(fourthQuoteCodeHtml, /<code>\*\*x\*\*<\/code>/);
  assert.equal(orfRichTextMarkdownToPlainText(fourthQuoteCode), "**x**");
  const fourthQuoteTable = "> > > > | A | B |\n> > > > | --- | --- |\n> > > > | *a | b* |";
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: fourthQuoteTable })), /<em>/);

  // Blank lines before filtered blocks (`---` or empty-text attachments) are preserved under `preserveWhitespace`.
  assert.equal(orfRichTextMarkdownToPlainText("a\n\n---\nb", { preserveWhitespace: true }), "a\n\nb");
  assert.equal(orfRichTextMarkdownToPlainText("a\n---\n\nb", { preserveWhitespace: true }), "a\n\nb");
  assert.equal(
    orfRichTextMarkdownToPlainText("a\n\n![图](orf-attachment:a1)\nb", { attachmentText: "", preserveWhitespace: true }),
    "a\n\nb",
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("    ```text\n**重点**\n- 说明"),
    "```text 重点 说明",
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("    **a**<br>**b**"),
    "**a**<br>**b**",
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("    a\n    - **x**\n    **y**", { preserveWhitespace: true }),
    "a\n- **x**\n**y**",
  );

  // Nested lists preserve exact interleaved source order across Viewer, clipboard HTML, and plain text.
  const interleavedList = "- 准备\n    - 先备份\n    再删除";
  const interleavedHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: interleavedList }));
  assert.ok(interleavedHtml.indexOf("准备") < interleavedHtml.indexOf("先备份"));
  assert.ok(interleavedHtml.indexOf("先备份") < interleavedHtml.indexOf("再删除"));
  assert.equal(orfRichTextMarkdownToPlainText(interleavedList), "准备 先备份 再删除");
  assert.equal(orfRichTextMarkdownToPlainText("- 父\n    - 子\n    **回到父**"), "父 子 回到父");

  // Quote blocks share identical nested block semantics between Viewer and plain text.
  const quoteWithCode = "> ```js\n> **字面**\n> ```";
  const quoteWithCodeHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: quoteWithCode }));
  assert.match(quoteWithCodeHtml, /<blockquote[^>]*>[\s\S]*<pre[^>]*>[\s\S]*<code>\*\*字面\*\*<\/code>/);
  assert.equal(orfRichTextMarkdownToPlainText(quoteWithCode), "**字面**");
  const quoteWithTable = "> | A | B |\n> | --- | --- |\n> | *a | b* |";
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: quoteWithTable })), /<em>/);
  assert.equal(orfRichTextMarkdownToPlainText(quoteWithTable), "A | B *a | b*");

  // Plain text preserves task list markers and original inter-block line separation under `preserveWhitespace`.
  assert.equal(orfRichTextMarkdownToPlainText("- [x] 通过\n- [ ] 待办"), "[x] 通过 [ ] 待办");
  assert.equal(orfRichTextMarkdownToPlainText("# 标题\n正文", { preserveWhitespace: true }), "标题\n正文");
  assert.equal(orfRichTextMarkdownToPlainText("# 标题\n\n正文", { preserveWhitespace: true }), "标题\n\n正文");

  // Wide tables with short rows do not pad empty cells into quadratic memory or output amplification.
  const wideHeader = `| ${Array.from({ length: 128 }, (_, i) => `c${i}`).join(" | ")} |`;
  const wideDelim = `| ${Array.from({ length: 128 }, () => "---").join(" | ")} |`;
  const shortRows = Array.from({ length: 128 }, () => "| x |").join("\n");
  const wideTableBody = `${wideHeader}\n${wideDelim}\n${shortRows}`;
  const wideTableBlock = parseOrfMarkdownBlocks(wideTableBody)[0];
  assert.equal(wideTableBlock?.kind, "table");
  if (wideTableBlock?.kind === "table") {
    const totalDataCells = wideTableBlock.table.rows.reduce((sum, row) => sum + row.length, 0);
    assert.equal(totalDataCells, 128);
  }
  assert.ok(feedbackIssueBodyPreview(wideTableBody).length < wideTableBody.length * 2);

  assert.equal(
    orfRichTextMarkdownToPlainText("`@[张三](orf-user:u1)` `![图](orf-attachment:a1)`", { attachmentText: "[附件]" }),
    "@张三 [附件]",
  );
  assert.equal(
    feedbackIssueBodyPreview("sk*xxx*ddd 2*3*4 foo_bar_baz 138****5678 **重点**"),
    "sk*xxx*ddd 2*3*4 foo_bar_baz 138****5678 重点",
  );

  // Portable markdown & clipboard HTML preserve leading semantic code indentation.
  const indentedCodeClipboard = chatMessageClipboardPayload({
    attachments: [],
    body: "    **a**<br>**b**",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal(indentedCodeClipboard.text, "    **a**<br>**b**");
  assert.match(indentedCodeClipboard.html, /orf-rich-text-markdown-code-block/);
  assert.doesNotMatch(indentedCodeClipboard.html, /<strong>/);
  assert.equal(
    orfRichTextMarkdownToPortableMarkdown("    ```text\n**重点**\n- 说明"),
    "    ```text\n**重点**\n- 说明",
  );

  // Combined AST depth (outer emphasis + link + inner emphasis) stays capped at <= 8 (or <= 9 when link sits at depth 8).
  const nest = (text: string, count: number) => `${"*a ".repeat(count)}${text}${" a*".repeat(count)}`;
  assert.ok(maxInlineContainerDepth(parseOrfInlineMarkdown(nest(`[${nest("x", 8)}](/help)`, 4))) <= 8);
  assert.ok(maxInlineContainerDepth(parseOrfInlineMarkdown(nest(`[${nest("x", 8)}](/help)`, 8))) <= 9);

  // Deeply nested emphasis within the 20,000-char chat limit must never overflow the stack in Viewer, clipboard, or plain text.
  const deepNested = nest("x", 3000);
  const deepHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: deepNested }));
  assert.equal((deepHtml.match(/<em>/g) ?? []).length, 8);
  const deepClipboard = chatMessageClipboardPayload({ attachments: [], body: deepNested } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal((deepClipboard.html.match(/<em>/g) ?? []).length, 8);
  assert.match(orfRichTextMarkdownToPlainText(deepNested), /\*a .*x.* a\*/);

  // Deeply nested lists cap nesting depth while preserving all items, same-level list type switches, and source order.
  const deepListBody = Array.from({ length: 180 }, (_, index) => `${" ".repeat(index)}- ${index}`).join("\n");
  const deepListClipboard = chatMessageClipboardPayload({ attachments: [], body: deepListBody } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal((deepListClipboard.html.match(/<li\b/g) ?? []).length, 180);
  for (let index = 0; index < 180; index += 1) {
    assert.ok(deepListClipboard.html.includes(`<span>${index}</span>`), `missing deep list item ${index}`);
  }
  const depth8TypeSwitch = `${Array.from({ length: 8 }, (_, index) => `${" ".repeat(index)}- ${index}`).join("\n")}\n       7. 同层有序`;
  assert.match(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: depth8TypeSwitch })),
    /<ol class="orf-rich-text-markdown-list" start="7"><li><span>同层有序<\/span><\/li><\/ol>/,
  );
  // Long flat lines with > 130,000 inline nodes (e.g. `<br>` in `.md` previews) must not overflow the call stack.
  const manyBreaksHtml = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "<br>".repeat(130000) }));
  assert.equal((manyBreaksHtml.match(/<br\/>/g) ?? []).length, 130000);

  // Pairwise combination contract: any two literal wildcard/mask/intraword samples (including Chinese filenames)
  // joined with spaced, punctuated, OR unspaced Chinese connectors (` 和 `, `、`, `，`, `和`) stay 100% literal.
  const pairwiseLiteralSamples = [
    "sk*xxx*ddd",
    "2*3*4",
    "foo_bar_baz",
    "a * b * c",
    "*.ts",
    "*.tsx",
    "*.中文",
    "dir/*",
    "src/*",
    "目录/*",
    "数据/**",
    "**/*.ts",
    "src/**/a",
    "**/index.ts",
    "**/合同.pdf",
    "*/foo",
    "*/合同.pdf",
    "**.ts",
    "*.*",
    "*.{ts,tsx}",
    "138****5678",
    "姓名：____",
  ];
  for (const joiner of [" 和 ", "、", "，", "和"]) {
    for (const left of pairwiseLiteralSamples) {
      for (const right of pairwiseLiteralSamples) {
        const combined = `${left}${joiner}${right}`;
        const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: combined }));
        assert.doesNotMatch(html, /<(?:em|strong|del)>/, `pairwise literal regression (${joiner}): ${combined}`);
        assert.equal(orfRichTextMarkdownToPlainText(combined), combined, `pairwise plainText regression (${joiner}): ${combined}`);
      }
    }
  }

  // Independent complete emphasis spans (including uppercase/multi-dot extensions & cross-length nested emphasis)
  // joined across ALL 4 joiners (` 和 `, `、`, `，`, `和`), plus all 3-term chains.
  const emphasisSamples = [
    ["**目录/**", "<strong><span>目录/</span></strong>"],
    ["**.NET 项目**", "<strong><span>.NET 项目</span></strong>"],
    ["**说明**", "<strong><span>说明</span></strong>"],
    ["*斜体*", "<em><span>斜体</span></em>"],
    ["**文件**.txt", "<strong><span>文件</span></strong><span>.txt</span>"],
    ["**文件**.PDF", "<strong><span>文件</span></strong><span>.PDF</span>"],
    ["**加粗*斜体***", "<strong><span>加粗</span><em><span>斜体</span></em></strong>"],
    ["*斜体**加粗***", "<em><span>斜体</span><strong><span>加粗</span></strong></em>"],
  ] as const;
  for (const joiner of [" 和 ", "、", "，", "和"]) {
    for (const [leftSrc, leftHtml] of emphasisSamples) {
      for (const [rightSrc, rightHtml] of emphasisSamples) {
        const combined = `${leftSrc}${joiner}${rightSrc}`;
        const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: combined }));
        const expected = `<p class="orf-rich-text-markdown-paragraph">${leftHtml}<span>${joiner}</span>${rightHtml}</p>`.replace(/<\/span><span>/g, "");
        assert.equal(html, expected, `pairwise emphasis regression (${joiner}): ${combined}`);
      }
    }
  }
  const coreTripleEmphasisSamples = emphasisSamples.slice(0, 6);
  for (const joiner of [" 和 ", "、", "，", "和"]) {
    for (const [s1, h1] of coreTripleEmphasisSamples) {
      for (const [s2, h2] of coreTripleEmphasisSamples) {
        for (const [s3, h3] of coreTripleEmphasisSamples) {
          const combined = `${s1}${joiner}${s2}${joiner}${s3}`;
          const expected = `<p class="orf-rich-text-markdown-paragraph">${h1}<span>${joiner}</span>${h2}<span>${joiner}</span>${h3}</p>`.replace(/<\/span><span>/g, "");
          assert.equal(
            renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: combined })),
            expected,
            `triple emphasis regression (${joiner}): ${combined}`,
          );
        }
      }
    }
  }

  // Full cross-combinations (all 4 joiners, zero skipped): emphasis x literal, literal x emphasis,
  // mixed 3-part chains (`emph+lit+lit`, `lit+emph+lit`, `lit+lit+emph`, `emph+lit+emph`), and natural Chinese prose.
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "匹配*.ts和*指定*文件" })),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配*.ts和</span><em><span>指定</span></em><span>文件</span></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**/合同.pdf和**其他**文件" })),
    '<p class="orf-rich-text-markdown-paragraph"><span>**/合同.pdf和</span><strong><span>其他</span></strong><span>文件</span></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "匹配 *.ts 后请*立即*处理" })),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 *.ts 后请</span><em><span>立即</span></em><span>处理</span></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "匹配 **/合同.pdf 后请**立即**处理" })),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 **/合同.pdf 后请</span><strong><span>立即</span></strong><span>处理</span></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "*目录/* 和 **.NET 项目**" })),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>目录/</span></em><span> 和 </span><strong><span>.NET 项目</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**目录/**和***重点***" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>目录/</span></strong><span>和</span><em><strong><span>重点</span></strong></em></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**目录/** 和 数据/** 和 **.NET 项目**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>目录/</span></strong><span> 和 数据/** 和 </span><strong><span>.NET 项目</span></strong></p>',
  );
  for (const joiner of [" 和 ", "、", "，", "和"]) {
    for (const lit of pairwiseLiteralSamples) {
      for (const [emphSrc, emphHtml] of emphasisSamples) {
        const emphThenLit = `${emphSrc}${joiner}${lit}`;
        const expectedEmphLit = `<p class="orf-rich-text-markdown-paragraph">${emphHtml}<span>${joiner}${lit}</span></p>`.replace(/<\/span><span>/g, "");
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: emphThenLit })),
          expectedEmphLit,
          `emphasis x literal regression (${joiner}): ${emphThenLit}`,
        );
        const litThenEmph = `${lit}${joiner}${emphSrc}`;
        const expectedLitEmph = `<p class="orf-rich-text-markdown-paragraph"><span>${lit}${joiner}</span>${emphHtml}</p>`.replace(/<\/span><span>/g, "");
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: litThenEmph })),
          expectedLitEmph,
          `literal x emphasis regression (${joiner}): ${litThenEmph}`,
        );
      }
      for (const [emphSrc, emphHtml] of emphasisSamples.slice(6)) {
        const litNested = `${lit}${joiner}这是${emphSrc}内容`;
        const expectedLitNested = `<p class="orf-rich-text-markdown-paragraph"><span>${lit}${joiner}这是</span>${emphHtml}<span>内容</span></p>`;
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: litNested })),
          expectedLitNested,
          `literal x nested emphasis regression (${joiner}): ${litNested}`,
        );
        const nestedLit = `这是${emphSrc}内容${joiner}${lit}`;
        const expectedNestedLit = `<p class="orf-rich-text-markdown-paragraph"><span>这是</span>${emphHtml}<span>内容${joiner}${lit}</span></p>`;
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: nestedLit })),
          expectedNestedLit,
          `nested emphasis x literal regression (${joiner}): ${nestedLit}`,
        );
      }
    }
    for (const [e1, h1] of emphasisSamples) {
      for (const lit of pairwiseLiteralSamples) {
        for (const [e2, h2] of emphasisSamples) {
          const triple = `${e1}${joiner}${lit}${joiner}${e2}`;
          const expectedTriple = `<p class="orf-rich-text-markdown-paragraph">${h1}<span>${joiner}${lit}${joiner}</span>${h2}</p>`.replace(/<\/span><span>/g, "");
          assert.equal(
            renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: triple })),
            expectedTriple,
            `emphasis x literal x emphasis regression (${joiner}): ${triple}`,
          );
        }
      }
    }
  }
  for (const lit1 of pairwiseLiteralSamples) {
    for (const [emphSrc, emphHtml] of emphasisSamples) {
      const proseTemplates: Array<[string, string, string]> = [
        ["unspaced prefix+suffix", `匹配${lit1}和${emphSrc}文件`, `<span>匹配${lit1}和</span>${emphHtml}<span>文件</span>`],
        ["spaced prose", `匹配 ${lit1} 后请 ${emphSrc} 处理`, `<span>匹配 ${lit1} 后请 </span>${emphHtml}<span> 处理</span>`],
      ];
      // Auditable precedence contract: `匹配 **.ts 后请**目录/**处理` and `匹配 **.ts 后请**文件**.ext处理` share the exact
      // case/length-independent grammar `**.<word> <CJK>**<CJK><glob>` with `**.NET 项目**和数据/**` / `**.NET 项目**和**.ts`,
      // so without an intervening space before the tight glob they consistently close the leading `**.<word> <CJK>**` span
      // (while spaced `匹配 **.ts 后请 **目录/** 处理` and all standard globs `*.ts` / `**/*.ts` / `**/合同.pdf` bold the target).
      const isAmbiguousSpacedDoubleStarTightGlob =
        lit1 === "**.ts" && (emphSrc === "**目录/**" || emphSrc.startsWith("**文件**."));
      if (!isAmbiguousSpacedDoubleStarTightGlob) {
        proseTemplates.push([
          "tight spaced prose",
          `匹配 ${lit1} 后请${emphSrc}处理`,
          `<span>匹配 ${lit1} 后请</span>${emphHtml}<span>处理</span>`,
        ]);
      }
      for (const [label, sentence, expectedInner] of proseTemplates) {
        const expectedHtml = `<p class="orf-rich-text-markdown-paragraph">${expectedInner}</p>`.replace(/<\/span><span>/g, "");
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: sentence })),
          expectedHtml,
          `${label} regression: ${sentence}`,
        );
      }
    }
  }
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "匹配 **.ts 后请**目录/**处理" })),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 </span><strong><span>.ts 后请</span></strong><span>目录/**处理</span></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "匹配 **.ts 后请**文件**.txt处理" })),
    '<p class="orf-rich-text-markdown-paragraph"><span>匹配 </span><strong><span>.ts 后请</span></strong><span>文件**.txt处理</span></p>',
  );
  // Expanded internal-glob emphasis matrix (`lit x innerGlobEmph`, `innerGlobEmph x lit`, `lit x innerGlobEmph x sibling`,
  // `innerGlobEmph x sibling`) across all 4 joiners.
  const innerGlobEmphasisSamples = [
    ["*注意 dir/* 文件*", "<em><span>注意 dir/* 文件</span></em>"],
    ["*保留 *.js 文件*", "<em><span>保留 *.js 文件</span></em>"],
    ["**注意 数据/** 文件**", "<strong><span>注意 数据/** 文件</span></strong>"],
    ["**保留 **/index.ts 文件**", "<strong><span>保留 **/index.ts 文件</span></strong>"],
  ] as const;
  const innerGlobSiblingSamples = [
    ["**回复**", "<strong><span>回复</span></strong>"],
    ["*斜体*", "<em><span>斜体</span></em>"],
    ["**目录/**", "<strong><span>目录/</span></strong>"],
    ["**文件**.PDF", "<strong><span>文件</span></strong><span>.PDF</span>"],
    ["**.NET 项目**", "<strong><span>.NET 项目</span></strong>"],
    ["**加粗*斜体***", "<strong><span>加粗</span><em><span>斜体</span></em></strong>"],
    ["*斜体**加粗***", "<em><span>斜体</span><strong><span>加粗</span></strong></em>"],
  ] as const;
  for (const joiner of [" 和 ", "、", "，", "和"]) {
    for (const lit of pairwiseLiteralSamples) {
      for (const [eSrc, eHtml] of innerGlobEmphasisSamples) {
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: `${lit}${joiner}${eSrc}` })),
          `<p class="orf-rich-text-markdown-paragraph"><span>${lit}${joiner}</span>${eHtml}</p>`,
          `literal x internal-glob emphasis regression (${joiner}): ${lit}${joiner}${eSrc}`,
        );
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: `${eSrc}${joiner}${lit}` })),
          `<p class="orf-rich-text-markdown-paragraph">${eHtml}<span>${joiner}${lit}</span></p>`,
          `internal-glob emphasis x literal regression (${joiner}): ${eSrc}${joiner}${lit}`,
        );
        for (const [sSrc, sHtml] of innerGlobSiblingSamples) {
          assert.equal(
            renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: `${lit}${joiner}${eSrc}${joiner}${sSrc}` })),
            `<p class="orf-rich-text-markdown-paragraph"><span>${lit}${joiner}</span>${eHtml}<span>${joiner}</span>${sHtml}</p>`,
            `literal x internal-glob emphasis x sibling regression (${joiner}): ${lit}${joiner}${eSrc}${joiner}${sSrc}`,
          );
        }
      }
    }
    for (const [eSrc, eHtml] of innerGlobEmphasisSamples) {
      for (const [sSrc, sHtml] of innerGlobSiblingSamples) {
        assert.equal(
          renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: `${eSrc}${joiner}${sSrc}` })),
          `<p class="orf-rich-text-markdown-paragraph">${eHtml}<span>${joiner}</span>${sHtml}</p>`,
          `internal-glob emphasis x sibling regression (${joiner}): ${eSrc}${joiner}${sSrc}`,
        );
      }
    }
  }
  for (const joiner of [" 和 ", "、", "，", "和"]) {
    for (const lit1 of pairwiseLiteralSamples) {
      for (const lit2 of pairwiseLiteralSamples) {
        for (const [emphSrc, emphHtml] of emphasisSamples) {
          const emphLitLit = `${emphSrc}${joiner}${lit1}${joiner}${lit2}`;
          const expectedEmphLitLit = `<p class="orf-rich-text-markdown-paragraph">${emphHtml}<span>${joiner}${lit1}${joiner}${lit2}</span></p>`.replace(/<\/span><span>/g, "");
          assert.equal(
            renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: emphLitLit })),
            expectedEmphLitLit,
            `emphasis + literal + literal triple regression (${joiner}): ${emphLitLit}`,
          );
          const litEmphLit = `${lit1}${joiner}${emphSrc}${joiner}${lit2}`;
          const expectedLitEmphLit = `<p class="orf-rich-text-markdown-paragraph"><span>${lit1}${joiner}</span>${emphHtml}<span>${joiner}${lit2}</span></p>`.replace(/<\/span><span>/g, "");
          assert.equal(
            renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: litEmphLit })),
            expectedLitEmphLit,
            `literal + emphasis + literal triple regression (${joiner}): ${litEmphLit}`,
          );
          const litLitEmph = `${lit1}${joiner}${lit2}${joiner}${emphSrc}`;
          const expectedLitLitEmph = `<p class="orf-rich-text-markdown-paragraph"><span>${lit1}${joiner}${lit2}${joiner}</span>${emphHtml}</p>`.replace(/<\/span><span>/g, "");
          assert.equal(
            renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: litLitEmph })),
            expectedLitLitEmph,
            `literal + literal + emphasis triple regression (${joiner}): ${litLitEmph}`,
          );
        }
      }
    }
  }

  // Outer emphasis containing multiple distinct wildcards, nested valid inner formats, prefix AST invariance, and zero crossing pairs.
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请保留 dir/** 里的 **/*.ts 文件**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/** 里的 **/*.ts 文件</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请保留 dir/** 里的 **/index.ts 文件**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/** 里的 **/index.ts 文件</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请保留 dir/** 里的 **.ts 文件**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/** 里的 **.ts 文件</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "*请保留 dir/* 里的 *.ts 文件*" })),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>请保留 dir/* 里的 *.ts 文件</span></em></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请保留 dir/**的说明**内容 和 **说明**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/**的说明</span></strong><span>内容 和 </span><strong><span>说明</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请保留 dir/**的说明**内容 和 **.NET 项目**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请保留 dir/**的说明</span></strong><span>内容 和 </span><strong><span>.NET 项目</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "~~**.NET 项目**~~" })),
    '<p class="orf-rich-text-markdown-paragraph"><del><strong><span>.NET 项目</span></strong></del></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "~~查看 **文件**.txt~~" })),
    '<p class="orf-rich-text-markdown-paragraph"><del><span>查看 </span><strong><span>文件</span></strong><span>.txt</span></del></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "_查看 **目录/** 说明_" })),
    '<p class="orf-rich-text-markdown-paragraph"><em><span>查看 </span><strong><span>目录/</span></strong><span> 说明</span></em></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请查看 *目录/* 内容**" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>请查看 </span><em><span>目录/</span></em><span> 内容</span></strong></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "~~**.NET *目录/* 说明**~~" })),
    '<p class="orf-rich-text-markdown-paragraph"><del><strong><span>.NET </span><em><span>目录/</span></em><span> 说明</span></strong></del></p>',
  );
  assert.equal(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**.NET *模块**说明 dir/*" })),
    '<p class="orf-rich-text-markdown-paragraph"><strong><span>.NET *模块</span></strong><span>说明 dir/*</span></p>',
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("包含**.ts和**.tsx文件"),
    "包含**.ts和**.tsx文件",
  );
  // Deterministic fuzz over 400 mixed delimiter strings: verify exact character conservation (proves zero crossing pairs/dropped frames) & depth <= 8.
  const fuzzPieces = ["*", "**", "***", "_", "__", "~~", "/*", "/**", "dir/*", "dir/**", "*.ts", "**.ts", "**.NET", "**/a", "**/*.ts", "**.txt", "a", "中", "和", " ", "、", "，"];
  let fuzzSeed = 20261226;
  const nextRand = () => {
    fuzzSeed = (fuzzSeed * 1664525 + 1013904223) >>> 0;
    return fuzzSeed / 4294967296;
  };
  const conservedLen = (nodes: readonly OrfInlineMarkdownNode[]): number => nodes.reduce((sum, node) => {
    if (node.kind === "text") return sum + node.text.length;
    if (node.kind === "bold" || node.kind === "strike") return sum + 4 + conservedLen(node.children);
    if (node.kind === "italic") return sum + 2 + conservedLen(node.children);
    return sum;
  }, 0);
  for (let sampleIdx = 0; sampleIdx < 400; sampleIdx += 1) {
    const pieceCount = 3 + Math.floor(nextRand() * 9);
    let sample = "";
    for (let pieceIdx = 0; pieceIdx < pieceCount; pieceIdx += 1) {
      sample += fuzzPieces[Math.floor(nextRand() * fuzzPieces.length)]!;
    }
    const parsed = parseOrfInlineMarkdown(sample);
    assert.ok(maxInlineContainerDepth(parsed) <= 8, `depth cap exceeded on fuzz sample: ${sample}`);
    assert.equal(conservedLen(parsed), sample.length, `crossing pair / character loss on fuzz sample: ${sample}`);
  }

  assert.match(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**dir/**和**说明**" })),
    /<strong><span>dir\/<\/span><\/strong><span>和<\/span><strong><span>说明<\/span><\/strong>/,
  );
  assert.match(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**目录/**和**说明**和**结尾**" })),
    /<strong><span>目录\/<\/span><\/strong><span>和<\/span><strong><span>说明<\/span><\/strong><span>和<\/span><strong><span>结尾<\/span><\/strong>/,
  );
  assert.match(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**请保留 dir/**的说明**内容" })),
    /<strong><span>请保留 dir\/\*\*的说明<\/span><\/strong><span>内容<\/span>/,
  );
  assert.match(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "**outer **请保留 dir/**的说明**内容" })),
    /<span>\*\*outer <\/span><strong><span>请保留 dir\/\*\*的说明<\/span><\/strong><span>内容<\/span>/,
  );
  assert.match(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "https://my_service.local/api" })),
    /<a href="https:\/\/my_service\.local\/api"[^>]*>https:\/\/my_service\.local\/api<\/a>/,
  );
  assert.doesNotMatch(
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: "https://[::1]x https://a*b/" })),
    /<a /,
  );
  assert.equal(orfRichTextMarkdownToPlainText("@[a](orf-user:@[b ](orf-user:u1)"), "@[a](orf-user:@b");

  // Escaped-backtick link labels round-trip cleanly without mistaking the escaped backtick for a code span.
  const escapedBacktickLink = applyOrfMarkdownLink("\\`a[0]`", "/new");
  assert.equal(escapedBacktickLink.ok, true);
  if (escapedBacktickLink.ok) {
    assert.equal(parseOrfMarkdownLinkToken(escapedBacktickLink.token)?.href, "/new");
    assert.equal(removeOrfMarkdownLink(escapedBacktickLink.token), "\\`a[0]`");
  }

  // Batched multi-scale linear growth contract (n=400 vs n=1600, calibrating batch size >= 4ms
  // and taking median of 3 batches so neither sub-ms floor masking nor single-GC spikes occur).
  const measureBatchedMs = (fn: () => void) => {
    let iters = 1;
    while (iters < 512) {
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) fn();
      if (performance.now() - t0 >= 4) break;
      iters *= 4;
    }
    const samples: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) fn();
      samples.push((performance.now() - t0) / iters);
    }
    samples.sort((a, b) => a - b);
    return samples[1]!;
  };
  const scalingRunners: Array<[string, (n: number) => () => void]> = [
    ["residual stars after crossing pairs", (n) => () => parseOrfInlineMarkdown("*.ts *a _b** c_ d* ~~a **b* c~~ d** ".repeat(n))],
    ["portable table pipes", (n) => () => orfRichTextMarkdownToPortableMarkdown("| A | B |\n| --- | --- |\n" + "| `![a](orf-attachment:x)` | y |\n".repeat(n), { attachmentText: "a|b" })],
    ["crossing delimiters after glob", (n) => () => parseOrfInlineMarkdown("*.ts **a ~~b** c~~ **a _b** c_ ".repeat(n))],
    ["projected tick runs", (n) => () => orfRichTextMarkdownToPortableMarkdown("```\n" + "`![a](orf-attachment:x)".repeat(n) + "\n```", { attachmentText: "" })],
    ["nested glob scopes", (n) => () => parseOrfInlineMarkdown("**甲/**，~~**.NET 乙**~~ 丙** ".repeat(n))],
    ["selected line states", (n) => () => getOrfRichTextBlockState("- 甲\n".repeat(n), { from: 0, to: n * 4 })],
    ["ordered Enter", (n) => () => continueOrfMarkdownListOnEnter("1. 甲\n".repeat(n), { from: 4, to: 4 })],
    ["paste interior spaces", (n) => () => normalizePastedOrfRichText("a" + " ".repeat(n * 4) + "b")],
    ["mixed delims", (n) => () => orfRichTextMarkdownToPlainText(`${"*a ".repeat(n)}${"b** ".repeat(n)}`)],
    ["trailing url parens", (n) => () => orfRichTextMarkdownToPlainText(`https://example.test/${")".repeat(n * 4)}`)],
    ["repeated [a](", (n) => () => orfRichTextMarkdownToPlainText("[a](".repeat(n))],
    ["escaped \\[", (n) => () => parseOrfInlineMarkdown("\\[".repeat(n * 2))],
    ["malformed https://a]/", (n) => () => parseOrfInlineMarkdown("https://a]/".repeat(n))],
    ["malformed https://a/>", (n) => () => parseOrfInlineMarkdown("https://a/>".repeat(n))],
    ["malformed https://a:./", (n) => () => parseOrfInlineMarkdown("https://a:./".repeat(n))],
    ["malformed https://a:80./", (n) => () => parseOrfInlineMarkdown("https://a:80./".repeat(n))],
    ["malformed www.a:./", (n) => () => parseOrfInlineMarkdown("www.a:./".repeat(n))],
    ["malformed /feedback/a\\", (n) => () => parseOrfInlineMarkdown(`${"/feedback/a".repeat(n)}\\`)],
    ["malformed https://a*b/", (n) => () => parseOrfInlineMarkdown("https://a*b/".repeat(n))],
    ["malformed https://[::1])b/", (n) => () => parseOrfInlineMarkdown("https://[::1])b/".repeat(n))],
    ["malformed https://[::1]:99999/", (n) => () => parseOrfInlineMarkdown("https://[::1]:99999/".repeat(n))],
    ["malformed https://a%/", (n) => () => parseOrfInlineMarkdown("https://a%/".repeat(n))],
    ["malformed www.a%/", (n) => () => parseOrfInlineMarkdown("www.a%/".repeat(n))],
    ["valid repeated *https://a/*，", (n) => () => parseOrfInlineMarkdown("*https://a/*，".repeat(n))],
    ["unclosed @[x]( + )", (n) => () => orfRichTextMarkdownToPlainText(`${"@[x](".repeat(n)})`)],
    ["unclosed ![x]( + )", (n) => () => orfRichTextMarkdownToPortableMarkdown(`${"![x](".repeat(n)})`)],
    ["unclosed @[x](orf-user:", (n) => () => orfRichTextMarkdownToPlainText("@[x](orf-user:".repeat(n))],
    ["empty-id @[...](orf-user:)", (n) => () => extractOrfMentionReferences(`${"@[".repeat(n)}](orf-user:)`)],
    ["empty-id ![...](orf-attachment:)", (n) => () => matchOrfAttachmentMarkdownTokens(`${"![".repeat(n)}](orf-attachment:)`)],
    ["malformed @[x](orf-user:a  + )", (n) => () => orfRichTextMarkdownToPlainText(`${"@[x](orf-user:a ".repeat(n)})`)],
    ["malformed @[x](orf-user: + space)", (n) => () => orfRichTextMarkdownToPlainText(`${"@[x](orf-user:".repeat(n)} )`)],
    ["malformed ![x](orf-attachment:a! + )", (n) => () => orfRichTextMarkdownToPortableMarkdown(`${"![x](orf-attachment:a!".repeat(n)})`)],
    ["href business-token mention encode", (n) => () => formatOrfMarkdownLinkToken("x", `https://example.com/${"@[张](orf-user:u1)/".repeat(n)}`)],
    ["href business-token attachment encode", (n) => () => formatOrfMarkdownLinkToken("x", `https://example.com/${"![图](orf-attachment:a1)/".repeat(n)}`)],
    ["link edit unclosed backticks", (n) => () => applyOrfMarkdownLink("`".repeat(n * 2), "/new")],
    ["link unlink unclosed backticks", (n) => () => removeOrfMarkdownLink(`[${"`".repeat(n * 2)}](/new)`)],
    ["doc link edit long probe-like url", (n) => () => applyOrfMarkdownLinkInDocument(`测 https://orf-link-probe.invalid/${"0".repeat(n * 4)}`, { from: 0, to: 1 }, "/new")],
    ["many short plain lines", (n) => () => orfRichTextMarkdownToPlainText("x\n".repeat(n * 4))],
    ["autolink stars", (n) => () => orfRichTextMarkdownToPlainText(`${"*a ".repeat(n)}https://example.test/${"a**-".repeat(n)}`)],
    ["autolink alternating stacked delims + z", (n) => () => parseOrfInlineMarkdown(`_x_ https://a/${"_*".repeat(n)}z`)],
    ["autolink alternating stacked delims eof", (n) => () => parseOrfInlineMarkdown(`_x_ https://a/${"_*".repeat(n)}`)],
    ["autolink alternating stacked delims doc edit", (n) => () => applyOrfMarkdownLinkInDocument(`测 _x_ https://a/${"_*".repeat(n)}z`, { from: 0, to: 1 }, "/new")],
    ["escaped mention inside url", (n) => () => parseOrfInlineMarkdown(`${"https://a/\\@[".repeat(n)}](orf-user:u)`)],
    ["escaped attachment inside url", (n) => () => parseOrfInlineMarkdown(`${"https://a/\\![".repeat(n)}](orf-attachment:a)`)],
    ["repeated mid-url **url**和", (n) => () => parseOrfInlineMarkdown("**https://a/x**和".repeat(n))],
    ["underscore cjk chain .pdf", (n) => () => parseOrfInlineMarkdown(`_https://a/${"_汉".repeat(n)}.pdf_`)],
    ["underscore cjk chain eof", (n) => () => parseOrfInlineMarkdown(`_https://a/${"_汉".repeat(n)}_`)],
    ["star opener + underscore chain", (n) => () => parseOrfInlineMarkdown(`*x https://a/${"_汉".repeat(n)}`)],
    ["*.ts + slash prefix + mid-url", (n) => () => parseOrfInlineMarkdown(`${"*.ts ".repeat(n)}${"**/api/users 配置**后请看 https://a/x**和 ".repeat(n)}`)],
    ["repeated slash prefix + mid-url", (n) => () => parseOrfInlineMarkdown("**/api/users 配置**后请看 https://a/报告**初稿**终版.pdf ".repeat(n))],
    ["repeated spaced prefix glue", (n) => () => parseOrfInlineMarkdown("**.a b**c".repeat(n))],
    ["nested emph + prefix", (n) => () => parseOrfInlineMarkdown(`*.ts ${"**a *b*** ".repeat(n)}`)],
    ["prefix + mixed single/double stars", (n) => () => parseOrfInlineMarkdown(`*.ts和*中 ${"*a ".repeat(n)}${"b** ".repeat(n)}`)],
    ["mid-url rejected cascade", (n) => () => parseOrfInlineMarkdown(`**a** ${"https://a/x**和**y ".repeat(n)}`)],
    ["mid-url no-space cascade", (n) => () => parseOrfInlineMarkdown(`**a** ${"https://a/x**和".repeat(n)}`)],
    ["mid-url many underscores", (n) => () => parseOrfInlineMarkdown(`_a_ https://a.test/p${"_段".repeat(n)}`)],
    ["non-empty stack glob stress", (n) => () => parseOrfInlineMarkdown("*a dir/* 中*后 ".repeat(n))],
    ["portable 80-char mentions", (n) => () => orfRichTextMarkdownToPortableMarkdown(`@[${"汉".repeat(80)}](orf-user:u) `.repeat(n))],
    ["portable unbounded <br spaces>", (n) => () => orfRichTextMarkdownToPortableMarkdown(`@[<](orf-user:u)br${" ".repeat(n)}> `.repeat(10))],
    ["escaped mid-run backticks O(n)", (n) => () => parseOrfInlineMarkdown(`${String.fromCharCode(92, 96, 96, 120, 96, 32).repeat(n)}`)],
    ["slash prefix bucket skip O(1)", (n) => () => parseOrfInlineMarkdown(`**/api/users 配置 ${"**/a".repeat(n)} https://a.test/x**`)],
    ["crossesGlobCloser stress", (n) => () => parseOrfInlineMarkdown(`**a ${"*b ".repeat(n)}dir/** ${"c* ".repeat(n)}`)],
    ["repeated internal-glob emph spaced", (n) => () => parseOrfInlineMarkdown("**注意 数据/** 文件**和**回复** ".repeat(n))],
    ["repeated internal-glob emph glued", (n) => () => parseOrfInlineMarkdown(`${"**注意 数据/** 文件**和**回复**和".repeat(n)}文件**`)],
    ["doc link edit passive + many emph", (n) => () => {
      const s = `sk*xxx* ${"*a* ".repeat(n)}`;
      return applyOrfMarkdownLinkInDocument(s, { from: 2, to: s.length - 1 }, "/new");
    }],
    ["fence u2028 line separator", (n) => () => parseOrfMarkdownBlocks(`${"`".repeat(n)}\u2028x`)],
    ["list u2028 line separator", (n) => () => parseOrfMarkdownBlocks(`- ${" ".repeat(n)}a\u2028x`)],
    ["task list u2028 line separator", (n) => () => parseOrfMarkdownBlocks(`- [x] ${" ".repeat(n)}a\u2028x`)],
    ["deferred dir/**", (n) => () => parseOrfInlineMarkdown(`${"**a ".repeat(n)}${"dir/** ".repeat(n)}`)],
    ["portable blank lines", (n) => () => orfRichTextMarkdownToPortableMarkdown(`a${"\n".repeat(n * 4)}b`)],
    ["preserveWhitespace spaces", (n) => () => orfRichTextMarkdownToPlainText(`a${" ".repeat(n * 4)}b`, { preserveWhitespace: true })],
    ["heading spaces", (n) => () => parseOrfMarkdownBlocks(`# a${" ".repeat(n * 2)}b`)],
    ["title autolink spaces", (n) => () => renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, {
      body: `a${" ".repeat(n * 4)}b`,
      enableTitleAutolinks: true,
    }))],
  ];
  for (const [label, makeRunner] of scalingRunners) {
    makeRunner(100)(); // warm up JIT
    const smallMs = measureBatchedMs(makeRunner(400));
    const largeMs = measureBatchedMs(makeRunner(1600));
    const growthRatio = largeMs / smallMs;
    assert.ok(largeMs < 50, `expected bounded runtime (<50ms at n=1600) for ${label}, got ${largeMs.toFixed(2)}ms`);
    assert.ok(growthRatio < 8.5, `expected sub-quadratic growth (4x input ratio <8.5x) for ${label}, got ${smallMs.toFixed(3)}ms -> ${largeMs.toFixed(3)}ms (${growthRatio.toFixed(2)}x)`);
  }
});

test("chat markdown, clipboard projection, and plain text stay consistent for intraword stars and multiline input", () => {
  const chatHtml = renderToStaticMarkup(React.createElement(ChatMarkdown, {
    body: "密钥 sk*xxx*ddd 请 @所有人 核对",
    usersById: new Map(),
  }));
  assert.doesNotMatch(chatHtml, /<em>/);
  assert.match(chatHtml, /sk\*xxx\*ddd/);
  assert.match(chatHtml, /orf-chat-system-mention-token[^>]*>@所有人<\/span>/);

  const payload = chatMessageClipboardPayload({
    attachments: [],
    body: "sk*xxx*ddd 和 **重点**",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.equal(payload.text, "sk*xxx*ddd 和 **重点**");
  assert.doesNotMatch(payload.html, /<em>/);
  assert.match(payload.html, /<span>sk\*xxx\*ddd 和 <\/span><strong><span>重点<\/span><\/strong>/);

  assert.equal(
    orfRichTextMarkdownToPlainText("第一行 *foo\n第二行 bar*\n```ts\nconst s = \"**keep**\";\n```"),
    '第一行 *foo 第二行 bar* const s = "**keep**";',
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("@[foo_bar_baz](orf-user:u1) ![screen_shot_1.png](orf-attachment:a1)", {
      attachmentText: (ref) => `[图片:${ref.alt}]`,
    }),
    "@foo_bar_baz [图片:screen_shot_1.png]",
  );
  assert.equal(
    orfRichTextMarkdownToPlainText("看 https://example.com/*test* 和 **重点**"),
    "看 https://example.com/*test* 和 重点",
  );
});

test("glob lookahead does not commit crossing strike or underscore pairs before a bold closer", () => {
  for (const marker of ["~~", "_", "__"]) {
    const source = "**a " + marker + "b** c" + marker;
    const expected: OrfInlineMarkdownNode[] = [
      { kind: "bold", children: [{ kind: "text", text: "a " + marker + "b" }] },
      { kind: "text", text: " c" + marker },
    ];
    assert.deepEqual(parseOrfInlineMarkdown(source), expected);
    assert.deepEqual(parseOrfInlineMarkdown("*.ts " + source), [{ kind: "text", text: "*.ts " }, ...expected]);
    assert.deepEqual(parseOrfInlineMarkdown(source + " *.ts"), [
      expected[0], { kind: "text", text: " c" + marker + " *.ts" },
    ]);
  }
  for (const inner of ["*符号", "**符号", "价格*9"]) {
    const label = ".NET ~~" + inner + "~~ 文件";
    assert.deepEqual(parseOrfInlineMarkdown("**" + label + "**"), [{ kind: "bold", children: parseOrfInlineMarkdown(label) }]);
  }
  for (const source of ["__a ~~b_ c~~", "**a _b* c_", "_a **b__ c**", "~~a **b~~ c**", "*a ~~b** c~~"]) {
    const expected = parseOrfInlineMarkdown(source);
    if (expected[0]?.kind === "text") expected[0].text = "*.ts " + expected[0].text;
    else expected.unshift({ kind: "text", text: "*.ts " });
    assert.deepEqual(parseOrfInlineMarkdown("*.ts " + source), expected);
  }
});

test("a filename glob cannot claim residual stars across an unmatched delimiter", () => {
  for (const source of [
    "__a *b_ c*", "~~a *b~~ c*", "*a _b** c_ d*",
    "~~a **b* c~~ d**", "_a *b~~ c_ d~~ e*", "**a ~~b*** c~~",
  ]) {
    for (const prefix of ["*.ts ", "*.tsx ", "dir/* ", "**.NET 项目** ", "**/api/users 配置** "]) {
      const expected = parseOrfInlineMarkdown(prefix);
      const rest = parseOrfInlineMarkdown(source);
      const last = expected.at(-1);
      if (last?.kind === "text" && rest[0]?.kind === "text") {
        last.text += rest[0].text;
        rest.shift();
      }
      assert.deepEqual(parseOrfInlineMarkdown(prefix + source), expected.concat(rest), prefix + source);
    }
  }
  for (const label of [".ts", ".ts 文件", ".ts **加粗**", ".ts ~~删除~~ 说明"]) {
    assert.deepEqual(parseOrfInlineMarkdown("*" + label + "*"), [{ kind: "italic", children: parseOrfInlineMarkdown(label) }]);
  }
  for (const label of [".NET", "/api/users"]) {
    const inner = "~~a **b~~ 文档";
    assert.deepEqual(parseOrfInlineMarkdown("**" + label + " " + inner + "**"), [
      { kind: "bold", children: parseOrfInlineMarkdown(label + " " + inner) },
    ]);
  }
});

test("reverse star matching respects nested scopes before reserving a prose closer", () => {
  const right = "**注意 数据/**，~~**.NET 项目**~~ 文件**";
  const expectedRight: OrfInlineMarkdownNode = { kind: "bold", children: [
    { kind: "text", text: "注意 数据/**，" },
    { kind: "strike", children: [{ kind: "bold", children: [{ kind: "text", text: ".NET 项目" }] }] },
    { kind: "text", text: " 文件" },
  ] };
  for (const left of [
    "**.NET 项目**", "**/api/users 配置**", "**/api/orders 配置**",
    "**注意 数据/** 文件**", "**.NET 项目 **/合同.pdf https://a.test/x**",
  ]) {
    for (const text of ["时，请", "和"]) {
      const pair: OrfInlineMarkdownNode[] = [...parseOrfInlineMarkdown(left), { kind: "text", text }, expectedRight];
      assert.deepEqual(parseOrfInlineMarkdown(left + text + right), pair);
      for (const tail of ["**目录/**", "**文件**.txt", "**保留 **/index.ts 文件**", "**.NET 项目 **/合同.pdf https://a.test/x**"]) {
        assert.deepEqual(parseOrfInlineMarkdown(left + text + right + text + tail), [
          ...pair, { kind: "text", text }, ...parseOrfInlineMarkdown(tail),
        ]);
      }
    }
  }
});

test("physical lines isolate tokens, inline formats, paste and document selections", () => {
  for (const newline of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    const input = "1、甲" + newline + "乙";
    assert.equal(normalizePastedOrfRichText(input), "1. 甲\n    乙");
    assert.deepEqual(parseOrfInlineMarkdown("*甲" + newline + "乙*"), [{ kind: "text", text: "*甲\n乙*" }]);
    assert.deepEqual(extractOrfMentionReferences("@[张" + newline + "三](orf-user:u)"), []);
    assert.deepEqual(matchOrfAttachmentMarkdownTokens("![图" + newline + "片](orf-attachment:a)"), []);
    assert.equal(parseOrfMarkdownLinkToken("[甲" + newline + "乙](/doc)"), null);
    assert.equal(applyOrfMarkdownLinkInDocument(input, { from: 0, to: input.length }, "/doc").ok, false);
    assert.equal(parseOrfMarkdownBlocks("甲" + newline + "> 乙")[1]?.kind, "quote");
  }
  assert.equal(applyOrfMarkdownLinkInDocument("甲\r\n乙", { from: 2, to: 2 }, "/doc").ok, false);
  const ref = { label: "张三", userId: "team(x)/成员" };
  assert.deepEqual(extractOrfMentionReferences(orfMentionMarkdown(ref)), [ref]);
});

test("paste and line tools respect actual fence lengths, indentation, parent continuations and tables", () => {
  for (const code of [
    "````md\n```\n1、变量\n- 示例\n• 字面量  \n````", "    1、变量\n\t- 示例",
    "> ```md\n> 1、变量  \n> ```",
  ]) {
    assert.equal(normalizePastedOrfRichText(code), code);
    assert.equal(getOrfRichTextBlockState(code, { from: 0, to: code.length }).kind, "paragraph");
    assert.equal(applyOrfLineMarkdown(code, { from: 0, to: code.length }, "quote").markdown, code);
    const end = code.indexOf("示例") + 2;
    if (end > 1) assert.equal(continueOrfMarkdownListOnEnter(code, { from: end, to: end }), null);
  }
  for (const body of ["- 父\n    - 子\n    回到父", "- 甲\nA | B\n--- | ---\na | b"]) {
    assert.equal(normalizePastedOrfRichText(body), body);
  }
  assert.equal(applyOrfLineMarkdown("甲\n乙", { from: 0, to: 2 }, "quote").markdown, "> 甲\n乙");
  assert.equal(applyOrfLineMarkdown("\n乙", { from: 0, to: 0 }, "bullet").markdown, "- \n乙");
  const numbered = "（2） 甲\r\n（3） 乙\r\n（4） 丙";
  assert.equal(getOrfRichTextBlockState(numbered, { from: 0, to: 1 }).kind, "ordered");
  assert.equal(continueOrfMarkdownListOnEnter(numbered, { from: 5, to: 5 })?.markdown, "（2） 甲\r\n（3） \r\n（4） 乙\r\n（5） 丙");
});

test("link edits round-trip inside real document slots without changing adjacent structure", () => {
  for (const [prefix, label, suffix] of [
    ["> - [x] ", "**甲 *乙* 文**", " 与 @[张](orf-user:u)"],
    ["- 父\n    - 子\n    ", "请看 https://a.test/报告_初稿.pdf", ""],
    ["> | A | B |\r\n> | --- | --- |\r\n> | ", "**甲\\|乙**", " | 备注 |"],
    ["甲\u2028> 1. ", "/feedback/42\\_x", " 后"],
    ["| A | B |\n| --- | --- |\n| 甲 | ", "https://a.test/x\\|y", " |"],
  ]) {
    const body = prefix + label + suffix;
    const added = applyOrfMarkdownLinkInDocument(body, { from: prefix.length, to: prefix.length + label.length }, "/a|b(");
    assert.ok(added.ok, body);
    assert.match(added.markdown, /\/a%7Cb%28/);
    const removed = removeOrfMarkdownLinkInDocument(added.markdown, added.selection);
    assert.ok(removed.ok, body);
    assert.equal(removed.markdown, body);
  }
  const table = "| A | B |\n| --- | --- |\n|  |  |";
  const cursor = table.length - 2;
  const added = applyOrfMarkdownLinkInDocument(table, { from: cursor, to: cursor }, "/doc");
  assert.ok(added.ok);
  assert.ok(added.markdown.endsWith("|  | [/doc](/doc) |"));
  assert.equal(parseOrfMarkdownLinkToken("[   ](/doc)"), null);
  assert.equal(isSafeOrfRichTextHref("/doc\u0000a"), false);
});

function applyChatEdit(draft: ChatDraft, text: string, changes: readonly OrfTextChange[]): ChatDraft {
  return { text, mentions: reconcileMentions(draft.text, text, draft.mentions, changes) };
}

test("document edits preserve atomic IDs even when visible labels match", () => {
  const source = "@[张](orf-user:a)@[张](orf-user:b) ![图](orf-attachment:x)";
  const state = EditorState.create({ doc: decodeOrfMarkdownToDocument(source) });
  const tr = state.tr.delete(1, 2);
  assert.equal(encodeOrfDocumentToMarkdown(tr.doc), "@[张](orf-user:b) ![图](orf-attachment:x)");
  tr.insert(1, orfSchema.nodes.mention.create({ label: "张", userId: "new" }));
  assert.equal(encodeOrfDocumentToMarkdown(tr.doc), "@[张](orf-user:new)@[张](orf-user:b) ![图](orf-attachment:x)");
});

test("chat draft edits preserve untouched IDs and disambiguate identical visible references", () => {
  const original = "1. @[张](orf-user:u1)\n2. ![图](orf-pending-attachment:p)\n3. @[张](orf-user:u2)";
  const draft = draftFromStoredBody(original, new Map());
  const quoted = applyOrfLineMarkdown(draft.text, { from: 0, to: draft.text.length }, "quote");
  const formatted = applyChatEdit(draft, quoted.markdown, quoted.changes);
  assert.equal(serializeDraft(formatted), "> " + original.replaceAll("\n", "\n> "));
  const continued = continueOrfMarkdownListOnEnter(draft.text, { from: 5, to: 5 });
  assert.ok(continued);
  const after = applyChatEdit(draft, continued.markdown, continued.changes);
  assert.equal(serializeDraft(after), "1. @[张](orf-user:u1)\n2. \n3. ![图](orf-pending-attachment:p)\n4. @[张](orf-user:u2)");
  const repeated = draftFromStoredBody("@[张](orf-user:u1)@[张](orf-user:u2)", new Map());
  const changes = [inferOrfTextChange(repeated.text, "@张", 0)];
  assert.equal(serializeDraft(applyChatEdit(repeated, "@张", changes)), "@[张](orf-user:u2)");
  assert.equal(reconcileMentions(repeated.text, "@张", repeated.mentions, changes)[0]?.userId, "u2");
});

test("switching lists replaces only markers and moves draft ranges without touching tasks or indentation", () => {
  for (const [source, target, kind, from, to, insertedLength] of [
    ["- @张", "1. @张", "ordered", 0, 2, 3],
    ["1. @张", "- @张", "bullet", 0, 3, 2],
    ["  - [x] @张", "  1. [x] @张", "ordered", 2, 4, 3],
    ["  （3） [ ] @张", "  - [ ] @张", "bullet", 2, 6, 2],
  ] as const) {
    const original = source.replace("@张", "@[张](orf-user:u)");
    const draft = draftFromStoredBody(original, new Map());
    const edit = applyOrfLineMarkdown(source, { from: 0, to: source.length }, kind);
    assert.equal(edit.markdown, target);
    assert.deepEqual(edit.changes, [{ from, to, insertedLength }]);
    const moved = applyChatEdit(draft, edit.markdown, edit.changes);
    assert.equal(serializeDraft(moved), target.replace("@张", "@[张](orf-user:u)"));
  }
  const body = "- [x] @[张](orf-user:a)\n- ![图](orf-attachment:p)\n- @[张](orf-user:b)";
  const draft = draftFromStoredBody(body, new Map());
  const ordered = applyOrfLineMarkdown(draft.text, { from: draft.text.length, to: 0 }, "ordered");
  const next = applyChatEdit(draft, ordered.markdown, ordered.changes);
  assert.equal(serializeDraft(next), "1. [x] @[张](orf-user:a)\n2. ![图](orf-attachment:p)\n3. @[张](orf-user:b)");
  const bullet = applyOrfLineMarkdown(next.text, ordered.selection, "bullet");
  assert.equal(serializeDraft(applyChatEdit(next, bullet.markdown, bullet.changes)), body);
  const nested = "- 父\r\n    + [ ] 子\r\n- 乙";
  const selected = applyOrfLineMarkdown(nested, { from: 6, to: 6 }, "ordered");
  assert.equal(selected.markdown, "- 父\r\n    1. [ ] 子\r\n- 乙");
  assert.equal(applyOrfLineMarkdown(selected.markdown, selected.selection, "ordered").markdown, "- 父\r\n    [ ] 子\r\n- 乙");
});

test("prepending an identical mention migrates both original IDs before binding the new mention", () => {
  const original = "@[张](orf-user:a) @[张](orf-user:b)";
  const draft = draftFromStoredBody(original, new Map());
  const typed = replaceOrfEditorText(draft.text, { from: 0, to: 0 }, "@");
  const query = applyChatEdit(draft, typed.markdown, typed.changes);
  const next = replaceOrfEditorText(query.text, { from: 0, to: 1 }, "@张 ");
  assert.deepEqual(next.changes, [{ from: 0, to: 1, insertedLength: 3 }]);
  const migrated = applyChatEdit(query, next.markdown, next.changes);
  const bound = { ...migrated, mentions: [{ start: 0, end: 2, label: "张", userId: "new" }, ...migrated.mentions] };
  assert.equal(serializeDraft(bound), "@[张](orf-user:new) " + original);
  const prepend = replaceOrfEditorText(draft.text, { from: 0, to: 0 }, "@张 ");
  assert.equal(serializeDraft(applyChatEdit(draft, prepend.markdown, prepend.changes)), "@张 " + original);
});

test("editor link edits use the normalized replacement range and preserve surrounding draft references", () => {
  const left = "@[张](orf-user:a) ";
  const right = " @[张](orf-user:b) ![图](orf-attachment:x)";
  let draft = draftFromStoredBody(left + "正文" + right, new Map());
  for (const [before, href, after] of [
    ["正文", "/one", "[正文](/one)"],
    ["[正文](/one)", "/two", "[正文](/two)"],
    ["[正文](/two)", null, "正文"],
  ] as const) {
    const refs = draft.mentions;
    const from = 3;
    const to = from + before.length;
    const next = editOrfEditorLink(draft.text, { from: from - 1, to: to + 1 }, refs, href);
    assert.ok(next.ok);
    assert.deepEqual(next.changes, [{ from, to, insertedLength: after.length }]);
    draft = applyChatEdit(draft, next.markdown, next.changes);
    assert.equal(serializeDraft(draft), left + after + right);
  }
  for (const ref of draft.mentions) {
    const cursor = ref.start + 1;
    assert.equal(editOrfEditorLink(draft.text, { from: cursor, to: cursor }, [ref], "/doc").ok, false);
    assert.equal(editOrfEditorLink(draft.text, { from: ref.end, to: ref.start }, [ref], "/doc").ok, false);
  }
  const image = draft.text.indexOf("![图]");
  assert.equal(editOrfEditorLink(draft.text, { from: image + 2, to: image + 2 }, [], "/doc").ok, false);
  const ref = { start: 1, end: 3 };
  for (const href of ["/doc", null]) {
    assert.equal(editOrfEditorLink("[@张](/one)", { from: 10, to: 0 }, [ref], href).ok, false);
  }
  const blank = editOrfEditorLink("甲\n\n乙", { from: 2, to: 2 }, [], "/doc");
  assert.ok(blank.ok);
  assert.deepEqual(blank.changes, [{ from: 2, to: 2, insertedLength: blank.selection.to - blank.selection.from + 2 }]);
});

test("portable code removes one original padding layer and adds only the padding needed after projection", () => {
  const token = "![a](orf-attachment:a1)";
  for (const [source, attachmentText, expected, content] of [
    ["`` ` " + token + "` ``", "", "`` ` ` ``", "` `"],
    ["`" + token + "`", "`", "`` ` ``", "`"],
    ["` " + token + " `", "`", "``  `  ``", " ` "],
    ["`" + token + "`", "a``b", "`a``b`", "a``b"],
    ["` " + token + " `", "a``b", "```  a``b  ```", " a``b "],
    ["``  " + token + "  ``", "x", "``  x  ``", " x "],
    ["`" + token + "`", "   ", "`   `", "   "],
    ["` " + token + " `", "   ", "`     `", "     "],
    ["`` " + token + " ``", "a``b```c", "````a``b```c````", "a``b```c"],
    ["`" + token + "`", "", "", ""],
    ["` " + token + " `", "", "`  `", "  "],
    ["`   " + token + "   `", "", "`      `", "      "],
  ] as const) {
    const portable = orfRichTextMarkdownToPortableMarkdown(source, { attachmentText });
    assert.equal(portable, expected);
    assert.deepEqual(parseOrfInlineMarkdown(portable), content ? [{ kind: "code", text: content }] : []);
  }
  for (const prefix of ["", "> ", "> > "]) {
    for (const closed of [true, false]) {
      const source = prefix + "```js\n" + prefix + "``" + token + "`" + (closed ? "\n" + prefix + "```" : "");
      const expected = prefix + "````js\n" + prefix + "```" + (closed ? "\n" + prefix + "````" : "");
      assert.equal(orfRichTextMarkdownToPortableMarkdown(source, { attachmentText: "" }), expected);
    }
  }
});

test("portable code preserves trailing whitespace, table columns and inert token text", () => {
  const token = "![a](orf-attachment:a1)";
  for (const source of ["```md\n甲\n  " + token + "  ", "```\n甲\n" + token, "> ```\n>  " + token + "  ", "    甲  "]) {
    const expected = source.replace(token, "");
    const portable = orfRichTextMarkdownToPortableMarkdown(source, { attachmentText: "" });
    assert.equal(portable, expected);
    assert.deepEqual(parseOrfMarkdownBlocks(portable), parseOrfMarkdownBlocks(expected));
  }
  for (const cell of ["`甲\\|乙" + token + "`", token]) {
    const source = "| A | B |\n| --- | --- |\n| " + cell + " | 后 |";
    const portable = orfRichTextMarkdownToPortableMarkdown(source, { attachmentText: "丙|丁" });
    assert.equal(portable, source.replace(token, "丙\\|丁"));
    const table = parseOrfMarkdownBlocks(portable)[0];
    assert.ok(table?.kind === "table");
    assert.equal(table.table.rows[0]?.[1], "后");
  }
  for (const source of [token, "`" + token + "`", "```\n" + token + "\n```"]) {
    for (const attachmentText of [token, "@[张](orf-user:u)", "![a](orf-pending-attachment:p)"]) {
      const portable = orfRichTextMarkdownToPortableMarkdown(source, { attachmentText });
      assert.deepEqual(extractOrfMentionReferences(portable), []);
      assert.deepEqual(matchOrfAttachmentMarkdownTokens(portable), []);
    }
  }
});

test("portable degradation never reinterprets surrounding code, URLs, references or file names", () => {
  const gap = "![图](orf-attachment:a)";
  for (const [left, right] of [
    ["@", "[张](orf-user:u)"], ["!", "[图](orf-attachment:b)"], ["!", "[图](orf-pending-attachment:p)"],
    ["[标题](", "/doc)"], ["[标题](", "https://a.test)"], ["<b`", "`r>"],
  ]) {
    const projected = orfRichTextMarkdownToPortableMarkdown(left + gap + right, { attachmentText: "" });
    assert.deepEqual(extractOrfMentionReferences(projected), []);
    assert.deepEqual(matchOrfAttachmentMarkdownTokens(projected), []);
    assert.equal(orfRichTextMarkdownToPlainText(projected), (left + right).replaceAll("`", ""));
    assert.doesNotMatch(renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: projected })), /<a\b|<br\b/);
  }
  assert.equal(orfRichTextMarkdownToPlainText("`![@[张](orf-user:u)](orf-attachment:a)`"), "![@张](orf-attachment:a)");
  const fence = "```md\n``" + gap + "`\n<br>https://a.test\n```";
  const portable = orfRichTextMarkdownToPortableMarkdown(fence, { attachmentText: "" });
  const blocks = parseOrfMarkdownBlocks(portable);
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0]?.kind === "code");
  assert.equal(blocks[0].content, "```\n<br>https://a.test");
  const payload = chatMessageClipboardPayload({
    attachments: [{ fileName: "www.a.test **截图** <br> @[张](orf-user:u).md" }], body: "正文",
  } as Pick<ChatMessage, "attachments" | "body">);
  assert.deepEqual(extractOrfMentionReferences(payload.text), []);
  assert.doesNotMatch(payload.html, /<a\b|<br\b|<strong>/);
  assert.ok(payload.html.includes(renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: payload.text }))));
});

test("title autolinks leave business nodes and explicit breaks outside the target", () => {
  for (const label of ["查看 **@[张](orf-user:u)**", "查看 ![图](orf-attachment:a)", "标题<br>详情"]) {
    const html = renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, {
      body: label + " https://a.test", enableTitleAutolinks: true,
    }));
    assert.match(html, />https:\/\/a.test<\/a>/);
  }
});

test("ORF document preserves nested tasks, marks, ordered starts, fences and inline business identities", () => {
  const source = [
    "# 复核", "", "3. [ ] **接口**", "  - [x] 测试", "4. 完成", "",
    "> 原因\n>\n> > 细节", "", "---", "",
    "正文 @[张三](orf-user:u1) 和 ![证据](orf-attachment:a1) [文档](https://example.com/a)", "",
    "![图片](orf-pending-attachment:local-1)", "", "````ts", "  const fence = '```';  ", "", "````",
  ].join("\n");
  const doc = decodeOrfMarkdownToDocument(source);
  const list = doc.child(1);
  assert.equal(list.attrs.start, 3);
  assert.equal(list.firstChild?.attrs.checked, false);
  assert.equal(list.firstChild?.lastChild?.firstChild?.attrs.checked, true);
  assert.equal(doc.lastChild?.attrs.language, "ts");
  assert.equal(doc.lastChild?.textContent, "  const fence = '```';  \n");
  const atoms: string[] = [];
  doc.descendants(node => {
    if (node.type === orfSchema.nodes.mention || node.type.name.startsWith("attachment")) {
      atoms.push(node.type.name);
      assert.deepEqual(Object.keys(node.attrs).sort(), node.type === orfSchema.nodes.mention ? ["label", "userId"] : ["alt", "id", "kind"]);
    }
  });
  assert.deepEqual(atoms, ["mention", "attachmentInline", "attachmentBlock"]);
  const encoded = encodeOrfDocumentToMarkdown(doc);
  const decoded = decodeOrfMarkdownToDocument(encoded);
  assert.ok(doc.eq(decoded));
  assert.equal(encodeOrfDocumentToMarkdown(decoded), encoded);
  assert.equal(isDocumentEmpty(doc), false);
  assert.equal(isDocumentEmpty(decodeOrfMarkdownToDocument("")), true);
  assert.equal(isDocumentEmpty(decodeOrfMarkdownToDocument("![图](orf-attachment:a)")), false);
});

test("task indices follow viewer order across quotes and nested lists without mutating the base document", () => {
  const source = "- 普通\n- [ ] 父\n  - [x] 子\n\n> - [ ] 引用";
  const base = decodeOrfMarkdownToDocument(source);
  const next = toggleTaskItemInDocument(base, 1);
  assert.equal(encodeOrfDocumentToMarkdown(next), source.replace("[x]", "[ ]"));
  assert.ok(documentsSemanticallyEqual(toggleTaskItemInDocument(next, 1), base));
  assert.equal(encodeOrfDocumentToMarkdown(toggleTaskItemInDocument(base, 2)), source.replace("[ ] 引用", "[x] 引用"));
  assert.throws(() => toggleTaskItemInDocument(base, 3), RangeError);
  const render = (onToggleTaskItem?: (i: number) => void) =>
    renderToStaticMarkup(React.createElement(OrfRichTextMarkdownViewer, { body: source, onToggleTaskItem }));
  assert.equal(render().match(/disabled=""/g)?.length, 3);
  assert.doesNotMatch(render(() => {}), /disabled=/);
});

test("deleting an ASCII separator expands emphasis to the whole word in the same undo step", () => {
  const doc = decodeOrfMarkdownToDocument("ab **cd** ef");
  const state = EditorState.create({ doc, plugins: [history(), orfDocumentNormalizationPlugin()] });
  let next = state.apply(state.tr.delete(3, 4));
  assert.equal(encodeOrfDocumentToMarkdown(next.doc), "**abcd** ef");
  assert.ok(undo(next, tr => { next = next.apply(tr); }));
  assert.ok(next.doc.eq(doc));
  for (const source of ["sk*xxx*ddd", "2*3*4", "ab**cd**ef"]) {
    assert.equal(decodeOrfMarkdownToDocument(source).firstChild?.firstChild?.marks.length, 0);
  }
});

test("an unmarked inline attachment becomes a block after the surrounding text is removed", () => {
  const doc = decodeOrfMarkdownToDocument("a![图](orf-attachment:x)b");
  const state = EditorState.create({ doc, plugins: [orfDocumentNormalizationPlugin()] });
  const next = state.apply(state.tr.delete(3, 4).delete(1, 2));
  assert.equal(next.doc.firstChild?.type, orfSchema.nodes.attachmentBlock);
  assert.equal(encodeOrfDocumentToMarkdown(next.doc), "![图](orf-attachment:x)");
  assert.equal(decodeOrfMarkdownToDocument("- ![图](orf-attachment:x)").firstChild?.firstChild?.firstChild?.firstChild?.type,
    orfSchema.nodes.attachmentInline);
});

test("ORF tables keep alignment, literal pipes, hard breaks and inline attachments, rejecting truncation and merges", () => {
  const source = "| A | B | C | D |\n| :--- | :---: | ---: | --- |\n| a\\|b | 上<br>下 | ![图](orf-attachment:x) | |";
  const doc = decodeOrfMarkdownToDocument(source);
  const table = doc.firstChild!;
  assert.deepEqual(table.firstChild?.children.map(cell => cell.attrs.align), ["left", "center", "right", null]);
  assert.equal(table.child(1).child(0).textContent, "a|b");
  assert.equal(table.child(1).child(1).child(1).type, orfSchema.nodes.hardBreak);
  assert.equal(table.child(1).child(2).child(0).type, orfSchema.nodes.attachmentInline);
  assert.ok(doc.eq(decodeOrfMarkdownToDocument(encodeOrfDocumentToMarkdown(doc))));
  assert.throws(() => decodeOrfMarkdownToDocument("| a | b |\n| --- | --- |\n| 1 | 2 | 3 |"), RangeError);
  const { tableRow, tableCell } = orfSchema.nodes;
  assert.throws(() => tableRow.createChecked(null, tableCell.create()), RangeError);
  assert.throws(() => tableCell.create({ colspan: 2 }).check(), ValidationError);
});

test("effective references exclude code and escaped examples, including identical tokens in live content", () => {
  const pair = "@[张](orf-user:u) ![图](orf-attachment:id)";
  const source = ["    " + pair, "", "```", pair, "```", "", "`" + pair + "`", "",
    "\\@[张](orf-user:u) \\![图](orf-attachment:id)", "", "> - " + pair, "",
    "| A | B |", "| --- | --- |", "| " + pair + " | `" + pair + "` |", "", "![文件](orf-pending-attachment:p)"].join("\n");
  assert.deepEqual(extractEffectiveOrfMentionReferences(source), Array(2).fill({ userId: "u", label: "张" }));
  assert.deepEqual(extractEffectiveOrfAttachmentReferences(source), [
    { kind: "attached", alt: "图", attachmentId: "id" }, { kind: "attached", alt: "图", attachmentId: "id" },
    { kind: "pending", alt: "文件", pendingAttachmentId: "p" },
  ]);
});

test("document import never trusts an external image, unsafe link, or lossy code fence", () => {
  const doc = decodeOrfMarkdownToDocument("![外链](https://example.com/a.png) [危险](javascript:alert(1))");
  const links: string[] = [];
  doc.descendants(node => {
    assert.notEqual(node.type, orfSchema.nodes.attachmentBlock);
    assert.notEqual(node.type, orfSchema.nodes.attachmentInline);
    for (const mark of node.marks) if (mark.type === orfSchema.marks.link) links.push(mark.attrs.href);
  });
  assert.deepEqual(links, ["https://example.com/a.png"]);
  assert.match(doc.textContent, /javascript:alert/);
  assert.throws(() => orfSchema.marks.link.create({ href: "javascript:alert(1)" }), ValidationError);
  assert.throws(() => decodeOrfMarkdownToDocument("```ts hidden-info\ncode\n```"), RangeError);
});

test("independently constructed document retains empty blocks and distinguishes text, entities, code and breaks", () => {
  const { doc, paragraph, heading, hardBreak, codeBlock } = orfSchema.nodes;
  const source = doc.create(null, [
    paragraph.create(), heading.create({ level: 6 }),
    paragraph.create(null, hardBreak.create()),
    paragraph.create(null, orfSchema.text("    &#32; 文字\t")),
    codeBlock.create({ language: "txt" }, orfSchema.text("  &#32;\n\n")),
    paragraph.create(),
  ]);
  const markdown = encodeOrfDocumentToMarkdown(source);
  assert.ok(decodeOrfMarkdownToDocument(markdown).eq(source));
  assert.equal(encodeOrfDocumentToMarkdown(doc.create(null, paragraph.create())), "");
});
