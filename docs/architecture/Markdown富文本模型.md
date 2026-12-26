# Markdown 富文本模型

> 状态：生效 | 权威范围：ORF Markdown 业务 token、编辑态 Draft 模型、共享渲染器与剪贴板投影 | 代码入口：`src/features/rich-text/` | 最后核验：2026-12-26

本文档记录 ORF 内部 Markdown 编辑与展示的统一业务模型。实现入口在 `src/features/rich-text/`；架构示意参见 [富文本架构图](../design/assets/富文本架构图.png)（交互版源码：[富文本架构图.html](../design/assets/富文本架构图.html)）。

## 状态链

```text
业务正文 body（ORF Markdown）
  -> token codec 解析业务 token
  -> 粘贴规范化把外部列表和编号转换为 ORF Markdown
  -> OrfRichTextDraft（用户可见 text + mentions + attachments）
  -> Draft 编辑器按光标和选区派生当前块状态
  -> 工具栏、快捷键、列表 Enter 和上传行为只修改 Draft
  -> Draft 序列化回 ORF Markdown body
  -> 交给评论、反馈或聊天业务接口持久化
  -> 通过共享 Markdown viewer 渲染为页面展示
  -> 用户复制时由共享投影生成可携带 Markdown，业务适配层再生成对应 HTML 和附件说明
  -> 剪贴板同时写入 text/html 与 text/plain；不支持富剪贴板时回退写入可携带 Markdown
```

必须保持的不变量：

1. 持久化事实源是 `body` 字符串，不是 Tiptap JSON。
2. 编辑态事实源是 `OrfRichTextDraft`；`draft.text` 是用户可见文本，`draft.mentions` 和 `draft.attachments` 是可序列化的业务引用。
3. textarea、选区、提及候选、上传状态和链接草稿只是临时 UI 状态；当前块类型始终从 `draft.text` 和选区派生。
4. `@[显示名](orf-user:{userId})` 是用户提及事实，业务只信 token 里的 `userId`。
5. 评论附件正文使用 `![alt](orf-attachment:{id})`；反馈原始报告创建阶段可以临时使用 `orf-pending-attachment:{clientId}` 表达报告附件位置，但该附件最终属于反馈报告附件事实源，不属于评论附件事实源。
6. Chat 文件附件不是正文 token，仍由 Chat 的 `attachmentIds` 和 `message.attachments` 管理。
7. `attachment.contentUrl`、`attachment.previewUrl`、`attachment.downloadUrl`、本地 object URL 和图片 `src` 都只是展示状态，不写入正文。
8. Chat 的 `@所有人` 是广播纯文本，服从后端广播匹配规则，不伪装成 `orf-user` token。
9. 复制是持久化正文的只读投影：标准 Markdown 结构必须保留，`orf-user` / `orf-attachment` 等内部 token 必须降级为可携带文本，不能把复制结果反写为消息事实。
10. Chat 消息的 HTML 和 Markdown 剪贴板载荷必须由同一次复制投影生成；浏览器不支持 `ClipboardItem` 或富格式写入失败时，只允许回退同一份 Markdown 文本，不能回退到另一套内容规则。

## 模块边界

共享模型位于 `packages/rich-text/src/`。`src/features/rich-text/` 通过包入口复用模型，并将 DOM 选区和用户操作转换为模型输入。

| 模块 | 职责 | 不负责 |
| --- | --- | --- |
| `tokens.ts` | ORF 提及、已上传附件与待上传附件的生成、解析、匹配与替换 | 业务权限和上传接口 |
| `draft.ts` | 存储正文与可见文本互转，按文本变更迁移提及和附件范围，判断引用有效性 | React 状态、DOM 选区、上传副作用 |
| `blocks.ts` | 解析块、列表与表格，记录围栏和行内文本在原文中的范围 | 行内强调配对、React 渲染 |
| `inlineHref.ts` | URL 校验、反引号索引、显式链接扫描与转义、选区规范化和单段链接生成 | 文档结构与 AST 校验 |
| `inlineDelimiters.ts` | 分隔符分类、通配符前瞻、分桶索引与逐行配对 | URL 扫描、构造 AST |
| `inlineAutolink.ts` | 裸链接和反馈路径扫描、中段边界与尾部分隔符拆分 | 提交强调配对 |
| `inlineParser.ts` | 行内词法切分、AST 构造、嵌套深度与源码区间事件，供链接编辑和复制共用 | 改写文档与剪贴板输出 |
| `documentLinks.ts` | 解包链接并校验标签语义，验证文档级增删前后的块、行内 AST 和业务引用 | DOM 选区和 Draft 可见引用 |
| `inlineMarkdown.ts` | 汇总行内 API，按原文顺序收集可携带 Markdown 的替换范围 | 重新解析链接或决定替换文案 |
| `markdown.ts`（经 `orfRichTextMarkdown.ts` 导出） | 纯文本、可携带 Markdown、摘要与提及提取，统一导出解析 API | 具体剪贴板 MIME 和页面交互 |
| `orfRichTextClipboard.ts` | 外部剪贴板文本规范化：全角/中文有序编号、符号列表、列表项连续正文统一进入 ORF Markdown | 决定评论、反馈或 Chat 的业务提交 |
| `orfRichTextEditorModel.ts` | 复用 `editorModel.ts` 的行级编辑与列表续列，组装文本和链接替换范围，保护 Draft 可见引用 | React 状态、业务持久化、附件上传 |
| `OrfRichTextEditor.tsx` | 通用 Markdown 编辑器外壳、工具栏、提及菜单、链接编辑、附件上传插槽、文件插入回调 | 决定附件属于评论还是 Chat |
| `OrfRichTextDraftEditor.tsx` | Draft 编辑适配：用户只编辑可见文本，提及和附件插入同步写入 Draft 引用 | 业务提交流程、附件文件持久化 |
| `OrfRichTextMarkdownViewer.tsx` | 通用 Markdown block 渲染与共享行内 AST 展示、链接/提及/附件渲染插槽、可选标题链接兼容 | 重复维护行内解析正则，或决定聊天反馈链接、评论附件预览等业务行为 |
| `CommentPanel.tsx` | 评论草稿状态、回复/编辑状态、评论提交；在反馈详情中只承担后续讨论输入，不拥有反馈原始报告 | 重复维护 token 正则或接管 Draft 内部引用 |
| `chatRichTextDraftModel.ts` | Chat 草稿和 ORF Markdown 的转换、广播提及候选和纯文本提及边界 | UI 事件、发送副作用 |
| `ChatDraftEditor.tsx` | Chat 专用编辑适配：广播提及、表情、历史召回、最近消息快捷键、预览和发送状态 | 重复实现富文本编辑器 |
| `chatMarkdown.tsx` | Chat 专用展示适配：反馈链接、站内路由链接、系统广播提及 | 重复实现 Markdown block/inline 解析 |
| `chatMessageClipboard.tsx` | 把消息正文与独立附件组合为同源 HTML/Markdown 剪贴板载荷，并执行富格式写入和纯文本回退 | 消息持久化、编辑器状态、重新上传附件或复制内部业务 token |

## 接入面

评论：

- 草稿事实源是 `OrfRichTextDraft`，不是裸 `body` 字符串。
- 附件上传成功后，编辑区显示 `附件：文件名`，Draft 记录 attached 或 pending 引用；提交时统一序列化为正文中的附件 token。
- 编辑历史评论时，正文 token 反解析为可读文本和 Draft 引用；已上传附件的预览 URL 来自 `message.attachments`。
- 展示历史评论时，正文通过共享 viewer 渲染；评论层只注入成员提及、外链点击、标题链接兼容和附件预览/下载行为。

反馈原始报告：

- 可复用 Draft 编辑体验和 pending 附件位置模型，但提交给反馈模块的是 `description` 与报告附件文件。
- 报告附件提交后归 `feedback_report_attachments`，后续展示使用反馈报告附件投影；不能把原始报告伪装成评论首消息，也不能从 `comment_attachments` 回填反馈报告。
- 新建反馈只按 Draft 中仍有效的 pending 附件引用提交文件，不再用 `body.includes(...)` 判断附件是否被引用。

Chat：

- 对外仍兼容现有 `ChatDraft`，以免改动发送、历史、localStorage 和乐观消息链路。
- 编辑器内部以 ORF Markdown 字符串驱动 textarea 编辑；`ChatDraft` 和 Markdown 之间通过 `serializeDraft` / `draftFromStoredBody` 适配。
- 普通成员提及序列化为 `orf-user` token。
- 广播提及插入普通 `@所有人` 文本。
- 粘贴或拖放文件交给 Chat 附件上传，不插入评论附件 token。
- Chat 图片查看器只由同一条消息的 `message.attachments` 中 `image/*` 附件派生；桌面和桌面浏览器优先把当前图片组写入 `orf:chat-image-popout:*` 临时展示 payload 并打开 `/chat/image-popout/:popoutId` 独立窗口，弹窗被拦截或移动端视口才回落到 AppShell 下的内嵌浮窗。窗口位置、窗口尺寸、最大化/还原、图片缩放、旋转、适应/原图、缩略图、上一张/下一张和下载都不写入正文 token、附件存储字段或用户设置。
- Chat 文件附件预览类型由聊天附件投影的 `previewKind` 统一表达；`.md/.markdown` 与 `text/markdown` 必须进入共享 Markdown viewer，纯文本进入文本预览，PDF 进入浏览器 PDF 预览，视频进入浏览器原生播放，HTML、SVG、XML 和未知类型保持下载。预览弹窗只消费服务端投影和临时加载状态，不在组件内按 MIME 重建另一套判断。
- Chat 消息展示通过共享 viewer 渲染；Chat 层只注入反馈链接、站内路由、系统广播提及样式，以及系统反馈评论通知允许展示的评论图片快照。评论图片仍归 `comment_attachments` 所有，不复制为 Chat 附件。
- Chat 的“复制消息”保留标准 Markdown 结构；成员提及复制为可读 `@名称`，正文附件 token 和独立 Chat 附件复制为文字说明，不把对象存储地址或内部 ID 放入剪贴板。支持富剪贴板的环境同时写入共享 viewer 生成的 `text/html` 与可携带 Markdown `text/plain`，因此粘贴到富文本应用保留视觉格式，粘贴回 ORF 仍能恢复 Markdown 结构；只支持纯文本写入的环境使用同一份 Markdown 回退。
- Chat 通知、反馈列表和搜索预览只消费共享模型提供的 token 和纯文本投影，不再各自复制 Markdown stripping 或 `orf-user` 正则。

## Markdown 结构范围

共享模型当前负责以下结构的双向转换：

- 段落和硬换行。CRLF、CR、LF、U+2028 和 U+2029 都划分物理行，跨行不能配对行内语法或业务 token。同一 Markdown 块内的显式 `<br>`、`<br/>`、`<br />` 统一渲染为硬换行。
- 标题、无序列表、有序列表、引用。
- 外部粘贴列表规范化：`1、`、`1)`、`（1）`、全角句点和常见符号列表统一转成 Markdown 列表；列表项后紧跟的说明行归入该列表项，避免展示时拆成多个从 1 开始的新列表。粘贴保留代码与表格原文，工具栏和列表续写遵循块解析的代码边界。
- 展示层列表模型支持嵌套列表、列表项连续正文和有序列表起始编号。
- 编辑器按变更前的文本坐标记录替换区间和插入长度。Draft 只迁移未被改写的引用，同名提及按位置保留各自 ID。增删链接先规范化选区，再检查可见引用，新增段落分隔符计入变更长度。
- 光标位于列表行时，工具栏标出当前列表类型。切换有序和无序列表只替换列表标记，保留缩进、任务勾选状态和正文。再次选择同一类型移除列表标记。按 Enter 自动续列，空列表项按 Enter 退出列表。
- 加粗、斜体、删除线、行内代码和链接；共享块级与行内解析器统一执行以下规则，并同时作用于页面渲染、剪贴板 HTML、聊天通知与反馈列表/仪表盘摘要：
  - 块级单一事实源：顶层缩进代码优先于顶层列表与独立附件；列表项保留子列表与续行的原始交错顺序（嵌套列表上限 8 层、引用上限 4 层，超限按保序平铺降级防止深递归栈溢出）；引用块、表格单元格与任务勾选态（`[x]`/`[ ]`）由 `blocks.ts` 统一解析，表格短行不预填充空单元格以避免内存与输出放大。
  - ASCII 词中边界与空白侧翼：`sk*xxx*ddd`、`2*3*4`、`foo_bar_baz`、`a * b * c` 等保持原样；中文及独立边界包裹的强调与嵌套正常生效。
  - 通配符前瞻只判断候选闭符的归属。强调和删除线按原文顺序配对，同行通配符不改变交叉分隔符的闭合先后。单星文件通配符只有在下一个未配对分隔符是同层单星闭符时才可形成斜体。双星前缀需要完整的双星闭符。`*.ts`、`包含*.ts和*.tsx文件`、`*.*`、`*.{ts,tsx}`、`**/*.ts`、`src/**/a`、`dir/*`、`目录/*`、`数据/**` 等通配符与强调在配对阶段统一裁决（保留正常强调中的通配符如 `*注意 dir/* 文件*`、`**注意 数据/** 文件**`、`*看 *.txt*`，同时不误伤 `**.NET 项目**`、`**/api/users 配置**`、`**文件**.txt` 与 `**https://.../**`）；裸链接包裹在单下划线中时保留中文下划线文件名（如 `_https://a.test/report_初稿_终版.pdf_`、`_请看 https://a/x_甲_乙_丙.pdf 详情_`），而加粗链接后的 `**` 不跨段吞并后续含版本号/文件名/路径的强调（如 `**https://a.test/x**和**v1.2 更新**`、`**https://a.test/x**和**目录/文件**`、`**https://a.test/x**(版本2.0)`），未加外层 `**` 的含双星链接（如 `https://a.test/报告**初稿**终版.pdf`）仍保持完整；行内连续符号长度限制为 `*` 最多 3 个、`_` 最多 2 个、`~` 仅 2 个（行内 `****` / `____` / `~100 ~200` 保持原样，独立成行的分隔线仍渲染 `<hr>`）。
  - 行内代码解析与复制共用解码规则。单反引号保留原有空格，多反引号仅在内容不全为空格时去除一层对称填充。复制时先解码再替换业务 token，保留全空格内容，按需加宽反引号并补一层填充。围栏保留引用前缀和闭合状态，代码末尾的空格与空行属于正文。表格中的替换文本须保留单元格边界。
  - 兼容历史外部粘贴标题：行尾 `**` 前允许尾随空格（如 `**今日完成： **`）。
  - 嵌套深度上限与严格单行约束：整棵行内 AST 组合强调嵌套最多 8 层（超限保留字面分隔符），链接标签内允许强调与行内代码但禁止嵌套链接；行内强调不跨换行（`<br>` 仅匹配行内水平空白）。
  - 安全链接校验与编辑往返契约：编辑器、Markdown 链接、裸链接与标题链接共享同一校验、选区规范化（`resolveOrfMarkdownLinkSelection`）与序列化规则，仅接受 `http(s)://` 与不逃逸站内源的单斜杠相对路径（拒绝 `javascript:`、`//host`、`/\\host`，空标签及被拒绝的完整链接保持字面不再触发自动链接）；禁止对包含成员提及或附件的选区整体套链接，编辑/应用/移除链接保持原始业务引用集合、字面分隔符与相邻强调语义不变（拒绝破坏强调或行内代码的局部选区），并对未配对括号与表格管道符做 URL 编码；非 ORF 外部图片不渲染 `<img>`。
- 管道表格及列对齐；表头或单元格内不能用原始换行继续同一行，必须使用无属性的显式 `<br>` 换行。其它 HTML 标签和带属性的 `br` 不进入可执行或可渲染 HTML，只按普通文本展示。
- 嵌套行内 mark，例如加粗、斜体、删除线同时作用于同一段文本。
- ORF 用户提及节点。
- ORF 附件节点。
- 展示层兼容 `www.` 自动链接。
- 评论展示额外开启“标题 + URL”的标题链接兼容，含链接、图片、业务引用或硬换行的标题不合并；Chat 默认不继承这个行为。

这意味着工具栏产生的结构再次打开时必须仍能被编辑模型识别为对应 Markdown 结构，不能只在展示层渲染成列表、编辑时退化为不可感知的普通文本。

## 后续约束

- 新增正文能力必须先进入共享富文本模型，再由业务适配层选择是否启用。
- 不得在评论、反馈、Chat 中再次复制 `orf-user` 或 `orf-attachment` token 正则作为事实源。
- 业务页面不得直接用字符串包含判断附件或提及是否有效；必须读取 Draft 引用或共享 token 模型的解析结果。
- 不得把当前块类型保存为业务字段；列表、引用、标题状态必须始终从 Markdown 文本和选区派生。
- 如果未来要持久化 Tiptap JSON，必须先重新定义后端存储、迁移、兼容和安全边界，不能作为当前编辑器实现的副作用引入。
