# `@orf/feedback-module`

[Linear 问题管理](../../docs/domains/反馈中心/反馈中心-规范.md)负责问题、收件箱和协作流程。通过公开接口接入[项目与里程碑](../../docs/domains/项目管理/项目里程碑-规范.md)、[GitLab Issue 双向同步与代码关联](../../docs/domains/聊天与消息/GitLab聊天集成-后端.md#项目仓库纳管与问题双向同步)。模块划分见 [ADR-0002](../../docs/decisions/ADR-0002-反馈中心模块化重建.md)。

## 公开子路径

包外只允许使用 [package.json](./package.json) 的以下四个导出。无默认入口，禁止深层导入。

| 子路径 | 允许调用方 | 职责 |
| --- | --- | --- |
| [`@orf/feedback-module/contracts`](./src/public/contracts.ts) | 前后端与测试 | 共享类型、校验、查询与链接规则 |
| [`@orf/feedback-module/server`](./src/public/server.ts) | `server/app.ts`、`server/feedback/` | 模块注册、引用查询协议、数据库检查、通知回执、离线导入、GitLab 同步与代码关联命令、仓库健康查询 |
| [`@orf/feedback-module/web`](./src/public/web.ts) | `src/feedback/` | 页面与命令装配工厂、宿主协议和问题命令上下文 |
| [`@orf/feedback-module/testing`](./src/public/testing.ts) | 仅 `tests/`、`testd/` | 测试数据与契约验证工具 |

变更导出、宿主适配、数据库结构装配或问题规范后，须通过 `npm run check:feedback-boundaries` 和 `npm run check:docs`。
