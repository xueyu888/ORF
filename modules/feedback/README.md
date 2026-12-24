# `@orf/feedback-module`

本目录是 ORF 反馈中心的自我完备纵向工作区模块，拥有反馈领域模型、正交生命周期 `(stage, resolution)`、数据库表与持久化、HTTP 路由、通知 outbox、CSV 导入导出以及前端页面贡献。

## 规范文档

- **权威业务与技术规范**：[反馈中心-规范.md](../../docs/domains/反馈中心/反馈中心-规范.md)
- **架构决策记录**：[ADR-0002-反馈中心模块化重建.md](../../docs/decisions/ADR-0002-反馈中心模块化重建.md)
- **全局架构总览**：[ARCHITECTURE.md](../../ARCHITECTURE.md)

## 四个唯一公开子路径

本包在 `package.json` 中显式禁止默认 `.` 导出，外部代码只能按层级导入以下四个子路径（禁止任何 `modules/feedback/src/...` 相对路径深层导入）：

| 子路径 | 源文件 | 允许调用方 | 职责 |
| --- | --- | --- | --- |
| `@orf/feedback-module/contracts` | `./src/public/contracts.ts` | 前后端与测试 | 可序列化 DTO、Zod schema、错误码、路由路径辅助与纯领域类型（零框架/DB 依赖） |
| `@orf/feedback-module/server` | `./src/public/server.ts` | `server/app.ts` 与 `server/feedback/*` | 服务端注册入口 `registerFeedbackServerModule`、运行句柄与只读查询协议 |
| `@orf/feedback-module/web` | `./src/public/web.ts` | `src/feedback/*` | Web 声明式贡献工厂 `createFeedbackWebContribution` 与宿主协议类型 |
| `@orf/feedback-module/testing` | `./src/public/testing.ts` | `tests/*` 与 `testd/*` | 测试 fixture 与契约测试工具（生产代码禁止导入） |

## 边界门禁

任何涉及本模块导出、宿主适配器、Drizzle schema 组合或反馈规范的变更，都必须通过：

```bash
npm run check:feedback-boundaries
npm run check:docs
```
