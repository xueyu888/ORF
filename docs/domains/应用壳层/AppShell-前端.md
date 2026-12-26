# AppShell-前端

> 状态：生效 | 权威范围：登录后全局外壳结构、导航树、预取与缓存边界、命令菜单、待我处理、客户端更新提示与全局浮层 | 代码入口：`src/components/AppShell.tsx`、`src/components/Sidebar.tsx`、`src/components/MobileBottomNav.tsx`、`src/components/CommandMenu.tsx`、`src/routing/routeModules.ts`、`src/routing/routePreload.ts` | 最后核验：2026-12-26

AppShell 的视觉层级、主题、背景消费、组件几何和响应式验收统一遵守 [前端视觉系统.md](../../design/前端视觉系统.md)，显隐控制 key 见 [前端显隐配置.md](../../architecture/前端显隐配置.md)。本文只描述外壳结构、入口和前端状态，不另行定义材质或控件造型。

## 1. 页面目录

AppShell 是登录后页面共享的全局外壳。未登录认证入口由 [登录页面-前端.md](./登录页面-前端.md)（`/auth`）独立承载；注册成功但尚未审核通过、被拒绝或已停用的用户不进入 AppShell，仅展示对应状态说明页。当前产品只有一个默认作用域，不提供团队切换入口。

页面切换采用“路由模块预取 + 会话级读模型缓存 + 背景图片预热 + 后台失效刷新”：

- `src/routing/routeModules.ts` 是生产页面代码分包和按路由预取的唯一注册表；`src/routing/routePreload.ts` 基于导航意图（侧边栏悬停/聚焦、移动端底栏与抽屉触控）按目标路由精确预取代码分包、对应读模型与目标页个性化背景预解码（`preloadRouteExperience`），避免登录空闲期盲目拉取全部路由与读模型。目标页有个性化背景时，预取链由 `visualBackgrounds.ts` 准备并由页面一次性消费同一图片选择。
- 登录后独立加载当前用户权限、成员目录和项目目录。切换页面复用会话，后台预取不加载任务管理快照。进入旧目标路由组才按角色加载快照，离开该组即卸载。
- 服务端 API 和数据库仍是业务事实源；`src/state/readModelCache.ts` 只保存当前登录会话内可丢弃的读模型投影。已有缓存立即渲染，过期或收到 `orf.read-model.invalidated` 后后台刷新；退出登录或切换身份必须同时清空通用读模型缓存和聊天消息窗口缓存。

### 1.1 页面关系

```text
ORF
├─ 登录页 (/auth)                        [登录页面-前端.md]
└─ AppShell                              ← 当前文档
   ├─ 悬赏大厅 (/bounties)               nav.bounties
   ├─ 我的挑战 (/tasks)                  nav.tasks
   ├─ 工作日志 (/work-logs)              nav.workLogs
   ├─ 团队资源 / 云盘 (/resources)       nav.drive
   ├─ 聊天 (/chat)                       nav.chat
   ├─ 反馈 (/feedback)                   nav.feedback
   ├─ 统计 (/reports)                    nav.reports
   ├─ 系统管理 (/system)                 nav.systemManagement (管理员)
   │  ├─ 成员管理 (/system/members)      page.systemMembers
   │  ├─ 权限管理 (/system/permissions)  page.systemPermissions
   │  └─ 系统设置 (/system/settings)     page.systemSettings
   ├─ 待我处理（条件注意力入口）
   └─ 用户区菜单
      └─ 个人设置 (/settings)            nav.personalSettings
```

### 1.2 页面清单

| 页面 / 入口 | 类型 | 路由 / 入口 | 规范文档 | 说明 |
| --- | --- | --- | --- | --- |
| 登录页 | 公共认证页 | `/auth` | [登录页面-前端.md](./登录页面-前端.md) | 注册、密码登录、本机凭据与登录页背景展示 |
| AppShell | 全局外壳 | 登录后所有页面 | 当前文档 | 侧边栏、顶部栏、移动底栏、全局搜索、更新提示与全局浮层 |
| `routeModules` / `routePreload` | 路由预取 | 登录后生产页面 | 当前文档 | 统一拥有生产路由模块注册与意图驱动按需预取（代码分包、目标读模型与背景预解码）；导航组件不重复维护 import 清单 |
| `readModelCache` / `readModelQueries` | 会话读模型缓存 | 各核心读模型 | [接口与认证约定.md](../../architecture/接口与认证约定.md) | 请求去重、短期缓存、失效和后台静默刷新；不拥有业务事实 |
| 悬赏大厅 | 主页面 | `/bounties`（`nav.bounties`） | [悬赏目标流程-前端.md](../悬赏与挑战/悬赏目标流程-前端.md) | 所有已通过用户可见的公开目标生命周期看板 |
| 我的挑战 | 主页面 | `/tasks`（`nav.tasks`） | [我的挑战-前端.md](../悬赏与挑战/我的挑战-前端.md) | 挑战执行树与候选目标管理工作台 |
| 工作日志 | 主页面 | `/work-logs`（`nav.workLogs`） | [工作日志-前端.md](../工作日志/工作日志-前端.md) | 个人每日日志填写、团队动态与日志统计 |
| 团队资源 / 云盘 | 主页面 | `/resources`（`nav.drive`） | [团队云盘-前端.md](../团队云盘/团队云盘-前端.md) | 团队文件树、预览、版本、回收站与上下文管理 |
| 聊天 | 主页面 | `/chat`（`nav.chat`） | [消息系统-架构与事件.md](../聊天与消息/消息系统-架构与事件.md) | 普通频道、私信、话题、投票与系统通知投影统一入口 |
| 反馈 | 主页面 | `/feedback`（`nav.feedback`） | [反馈中心-规范.md](../反馈中心/反馈中心-规范.md) | 内部反馈工作队列、详情跟进与 CSV 导入导出 |
| 统计 | 主页面 | `/reports`（`nav.reports`） | [统计页面-前端.md](../积分与统计/统计页面-前端.md) | 公开积分排行榜、成果周期筛选与完成率 |
| 待我处理 | 全局注意力入口 | 侧边栏条件入口 / 移动顶部角标与抽屉 | [注意力系统方案.md](../../architecture/注意力系统方案.md) | 仅在 `AttentionState.count > 0` 时展示提醒摘要；点击展开按紧急度分组的待办抽屉，空态隐藏 |
| 系统管理 | 管理容器页 | `/system`（`nav.systemManagement`） | 当前文档 + 各子页文档 | 聚合管理子页面，默认进入成员管理 |
| 成员管理 | 系统管理子页 | `/system/members` | [用户管理-前端.md](../用户与权限/用户管理-前端.md) | 成员维护与注册审核 |
| 权限管理 | 系统管理子页 | `/system/permissions` | [权限管理-前端.md](../用户与权限/权限管理-前端.md) | 非管理员角色权限配置 |
| 系统设置 | 系统管理子页 | `/system/settings` | [设置页面-前端.md](../系统与个人设置/设置页面-前端.md) | 全站默认视觉、附件上限与集成配置 |
| 个人设置 | 设置页面 | `/settings`（侧边栏用户菜单） | [设置页面-前端.md](../系统与个人设置/设置页面-前端.md) | 当前用户偏好、显示尺度、外观与个人皮肤 |

## 2. 页面结构

AppShell 由外壳皮肤层、显示偏好投射层、侧边栏、顶部栏、页面内容出口、移动导航和全局浮层组成。

### 2.1 页面结构示意图

```text
┌─────────────────┬────────────────────────────────────────────────────────────┐
│ Sidebar         │ Topbar                                                     │
│ 悬赏大厅        │ 当前路径              全局搜索      新建反馈*  新建目标*   │
│ 我的挑战        ├────────────────────────────────────────────────────────────┤
│ 工作日志        │ PageOutlet / 当前路由页面内容                              │
│ 团队资源 / 云盘 │                                                            │
│ 聊天            │                                                            │
│ 反馈            │                                                            │
│ 统计            │                                                            │
│ 系统管理*       │                                                            │
│ 待我处理*       ├────────────────────────────────────────────────────────────┤
│ 用户区菜单      │ GlobalLayer                                                │
│ (个人设置/退出) │ CommandMenu / GlobalModals / Toasts      shown as needed   │
└─────────────────┴────────────────────────────────────────────────────────────┘
```

`*` 悬赏大厅路由不展示顶部栏新建反馈；`系统管理` 仅对具备 `nav.systemManagement` 的管理员展示（内部承载成员管理、权限管理、系统设置三个子页）；`待我处理` 仅在 `AttentionState.count > 0` 时展示。

### 2.2 页面区域说明

| 区域 | 含义 | 说明 |
| --- | --- | --- |
| `AppShellSkinLayers` | 外壳与内容皮肤层 | 侧边栏（`sidebar_background`）、顶部栏（`topbar_background`）和页面内容区（`page_*_background`）分别消费独立皮肤槽位，按“个人偏好 ?? 系统默认 ?? 内置默认”解析 |
| `DisplayPreferenceTokens` | 显示偏好投射层 | 将 `personalPreferences.display` 与 `appearanceMode` 统一派生为根字号、工作台缩放、内容字号、密度、高对比度与亮暗 token |
| `Sidebar` | 全局侧边栏 | 展示主导航（悬赏大厅、我的挑战、工作日志、团队资源、聊天、反馈、统计、系统管理）、条件“待我处理”与底部用户区菜单；桌面展开态支持拖拽右侧 1px 分隔线调整宽度并写入个人偏好 |
| `Topbar` | 顶部栏 | 展示面包屑路径、工作台后退/前进（见 [工作台导航与历史.md](../../architecture/工作台导航与历史.md)）、全局搜索入口及权限允许的全局操作 |
| `SystemBroadcastBanner` | 系统广播横幅 | 展示实时公共通知（如新悬赏发布）；点击跳至关联对象，不替代聊天系统会话 |
| `ClientUpdateNotice` | 客户端更新提示 | 进入 AppShell 后立即检查客户端更新，之后每 10 分钟检查一次，收到 `client.update.available` 实时事件时立即补查；原生客户端按“已检查 / 已展示 / 开始安装 / 已运行新版”上报幂等更新收据 |
| `AttentionWorkbar` | 待我处理入口 | 展示由注意力模型派生的可处理提醒摘要；仅通过既有通知已读接口清理注意力状态，不直接修改业务状态 |
| `PageOutlet` | 页面内容出口 | 直接渲染当前路由页面；聊天页不再承载目标/行动项右侧工作区，目标和行动项统一回到 `/tasks` 完整页 |
| `MobileBottomNav` | 移动端底部导航 | 窄屏视口下的 5 槽底栏（4 个核心工作区 + 持久“更多”入口），展开底抽屉承接次级工作区、外观切换、个人设置、更新中心与退出登录，复用同一路由、未读计数与注意力派生状态 |
| `GlobalLayer` | 全局浮层 | 承载 `CommandMenu`、非目标创建类 `GlobalModals` 和 `Toasts`（移动端避让底栏，桌面端避让页面 docked 右侧面板） |

## 3. 组件树与字段说明

```text
<AppShell>
├─ <AppShellSkinLayers>
├─ <DisplayPreferenceTokens>
├─ <Sidebar>
├─ <Topbar>
│  ├─ <BreadcrumbTitle>
│  ├─ <CommandSearchTrigger>
│  └─ <GlobalActions>
├─ <SystemBroadcastBanner>
├─ <ClientUpdateNotice>
├─ <AttentionWorkbar>
├─ <PageOutlet>
├─ <MobileBottomNav>
└─ <GlobalLayer>
   ├─ <CommandMenu>
   ├─ <GlobalModals>
   └─ <Toasts>
```

| 组件 | 字段 / 能力 | 说明 |
| --- | --- | --- |
| `<Sidebar>` | 主导航项 | 悬赏大厅、我的挑战、工作日志、团队资源/云盘、聊天（含总未读角标）、反馈、统计、系统管理（含成员/权限/系统设置子页） |
| `<Sidebar>` | 待我处理 | 仅在 `AttentionState.count > 0` 时展示数量与轻量面板；普通聊天总未读不进入此入口 |
| `<Sidebar>` | 用户区菜单 | 头像 + 用户名，打开菜单提供个人设置、关于与更新、查看头像、退出登录；展开态右对齐，折叠态从窄栏右侧弹出并留在可视区内 |
| `<Topbar>` | 路径、搜索与全局动作 | 根据当前路由显示标题（`/tasks/objectives/:objectiveId/loot` 固定显示 `目标战利品`）；全页展示搜索触发器；按权限展示 `新建目标`（跳转 `/tasks`）与非悬赏大厅的 `新建反馈`（跳转 `/feedback/new`） |
| `<CommandMenu>` | 搜索输入与结果 | 页面、全局动作、反馈各自提供搜索结果。打开菜单时才加载目标、指标和任务，加载失败不影响其他分组。快捷页排除 `/auth` |
| `<GlobalModals>` | 旧目标业务浮层 | 随旧目标路由挂载，承载指标、征召和加派等浮层 |

## 4. 核心交互、页面状态与关联文档

- **认证门禁态**：`pending` 展示等待审核页，`rejected` 展示注册未通过页，`disabled` 展示账号已停用页，均不加载业务工作台。
- **待我处理交互**：通知项点击打开前调用通知已读接口，面板提供“通知全部已读”；不提供直接改写目标/反馈/工作日志状态的“已处理”动作。
- **移动端约束**：系统广播、客户端更新提示与 Toast 均须避让底部导航和主内容，不得用非用户主动打开的全屏遮罩阻断页面。
- **后端依赖与跨模块文档**：
  - [AppShell-后端.md](./AppShell-后端.md)
  - [工作台导航与历史.md](../../architecture/工作台导航与历史.md)
  - [注意力系统方案.md](../../architecture/注意力系统方案.md)
  - [消息系统-架构与事件.md](../聊天与消息/消息系统-架构与事件.md)
