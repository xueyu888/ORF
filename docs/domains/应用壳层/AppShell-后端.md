# AppShell-后端

> 状态：生效 | 权威范围：全局外壳依赖的认证会话、权限、个人偏好与客户端更新接口边界 | 代码入口：`server/routes/currentUserAccessRoutes.ts`、`server/routes/settingsRoutes.ts`、`server/routes/clientUpdateRoutes.ts` | 最后核验：2026-12-26

AppShell 没有独立业务模型，也不拥有页面数据计算规则。

## 1. 职责边界

| 模块 | 后端职责 |
| --- | --- |
| 认证会话 | 提供当前登录用户会话 |
| 管理员判断 | 返回当前用户角色，供前端控制管理入口展示 |
| 全局搜索 | 当前由前端基于已加载数据及轻量引用接口展示，不在 AppShell 维护独立搜索模型 |
| 全局动作 | 只负责导航或打开全局浮层；目标创建属于挑战页业务接口 |
| 聊天入口 | 读取普通聊天未读和聊天内系统会话未读；业务事件由消息系统投递 |
| Toast | 前端 UI 状态，无后端职责 |

## 2. 接口依赖

| 场景 | 接口 |
| --- | --- |
| 登录态判断 | `GET /api/auth/session` |
| 登出 | `POST /api/auth/logout` |
| 项目目录 | `GET /api/projects` 按当前团队返回项目，独立注册于 `server/routes/projectRoutes.ts` |
| 命令菜单中的旧目标搜索 | 打开菜单时单独请求 `GET /api/legacy/command-targets`，仅返回当前用户可见的目标及其指标和任务的搜索字段 |
| 聊天与系统通知入口 | `GET /api/chat/unread-summary`、`GET /api/notifications` |
| 成员目录 | `GET /api/users/directory` 只返回当前团队活跃成员的 `id`、`name`、`avatarUrl`、`authLinked`。管理员使用 `GET /api/users` 并按同一规则派生目录 |
| 当前用户权限 | `GET /api/me/access` |
| 当前用户个人偏好 | `/api/settings/personal/preferences`；`sidebarWidth` 保存桌面展开态全局侧边栏宽度，服务端统一限制为 `220px～560px` |
| 客户端最新发布 | `GET /api/client-updates/latest`、`GET /api/client-updates/releases/:version` |
| 当前用户更新收据 | `POST /api/client-updates/releases/:version/receipt` |
| 管理员发布覆盖 | `GET /api/client-updates/releases/:version/coverage` |

## 3. 说明

- AppShell 后端文档只记录全局外壳依赖的接口边界；`新建目标` 只是进入挑战页的入口，不在 AppShell 后端建立独立创建模型。
- 聊天页不再启用目标/行动项右侧工作区，也不再通过 AppShell 布局偏好恢复该面板；聊天中的目标或行动项链接直接进入 `/tasks` 完整页。
- 当前用户个人偏好在前端 API 层按 `userId` 做单飞缓存；AppShell、通知 Toast、个人设置页、登录落地页和页面筛选偏好共享同一个读取入口，保存成功后以返回值更新缓存。
- 消息系统模型和投递事件见 [消息系统-架构与事件.md](../聊天与消息/消息系统-架构与事件.md)。
- 客户端发布和更新广播的操作流程见 [生产发布执行手册.md](../../operations/生产发布执行手册.md)。AppShell 只调用收据接口，不把本地提示状态或 SSE 连接数反向定义成发布覆盖事实。
