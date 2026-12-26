<p align="center">
  <img src="./src/assets/brand/orf-mark.png" width="128" alt="ORF logo" />
</p>

<h1 align="center">ORF</h1>

<p align="center">
  <strong>把目标、结果和反馈放进同一个执行闭环。</strong><br />
  从发现问题、分诊和处理，到验证结果，在同一个工作台协作。
</p>

<p align="center">
  <a href="https://github.com/xueyu888/ORF/releases/latest"><img src="https://img.shields.io/github/v/release/xueyu888/ORF?style=flat-square&label=release" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22.12 or newer" />
  <img src="https://img.shields.io/badge/platform-Web%20%C2%B7%20Windows%20%C2%B7%20Android-2563eb?style=flat-square" alt="Web, Windows and Android" />
</p>

<p align="center">
  <a href="https://orf-xueyu.duckdns.org:8443">打开 Web 版</a>
  ·
  <a href="https://github.com/xueyu888/ORF/releases/latest">下载客户端</a>
  ·
  <a href="./ARCHITECTURE.md">架构总览</a>
  ·
  <a href="./docs/README.md">阅读文档</a>
  ·
  <a href="https://github.com/xueyu888/ORF/issues">提交问题</a>
</p>

ORF 是团队协作工作台。在聊天中发现问题后，可以确认要公开的内容、创建问题并将编号发回原对话。负责人处理后提交验证，验收人能在同一条时间线上看到原始报告、讨论、处理结论和后续反馈。

## 核心体验

| 入口 | 用途 |
| --- | --- |
| 收件箱 | 按问题汇总指派、提及和关注动态。已读后仍能在「我的工作」找到待验事项。 |
| 我的工作 | 查看我负责、待我验证、我创建和我关注的问题。 |
| 待分诊 | 集中处理团队收到的新问题，区分待采纳和存量复核。 |
| 全部问题 | 用编号、项目、负责人和状态检索，在列表与看板之间切换并保存常用视图。 |
| 项目 | 查看负责人、进展、相关问题、动态和资源。 |
| 工作日志 | 独立记录每天的工作，也可关联问题，保留日志原有可见范围。 |
| 聊天 | 在频道、私信和话题中讨论，通过问题编号查看引用卡片。 |
| 团队资源 | 管理文件、版本和回收站，按项目、问题、日志或聊天上下文查找资料。 |

旧目标与结算体系已退役。历史链接与积分查询见[归档说明](./docs/domains/旧目标与结算归档.md)。

ORF 背后的完整方法见 [ORF.md](./ORF.md)，系统架构总览见 [ARCHITECTURE.md](./ARCHITECTURE.md)，产品设计原则见 [产品设计原则.md](./docs/design/产品设计原则.md)。

## 直接体验

- [打开 ORF Web 版](https://orf-xueyu.duckdns.org:8443)
- [下载最新 Windows 11 安装包或 Android APK](https://github.com/xueyu888/ORF/releases/latest)
- [查看版本历史](https://github.com/xueyu888/ORF/releases)

当前版本处于 `0.1.x` 持续迭代阶段。界面、接口和自部署流程仍可能演进，升级前请阅读对应版本说明。

## 自部署

### 环境要求

- Node.js `>= 22.12.0`
- npm `>= 10.8.0`
- PostgreSQL
- Ory Kratos
- S3 兼容对象存储（推荐 MinIO）
- Docker（本地运行 Ory / MinIO 时需要）

### 获取源码

```bash
git clone https://github.com/xueyu888/ORF.git
cd ORF
npm ci
npm run cli:link
cp .env.example .env
```

在 `.env` 中配置 PostgreSQL、Ory 和对象存储后，初始化数据库并启动开发运行时：

```bash
node scripts/verify-db.mjs
npm run db:migrate
orf up --dev
```

启动完成后访问 `http://127.0.0.1:5173`。运行状态和日志可以通过以下命令检查：

```bash
orf status --dev
orf logs --dev backend
orf logs --dev frontend
```

完整环境变量、服务边界和运行方式见 [开发环境说明.md](./docs/operations/开发环境说明.md)。生产环境请使用不可变构建产物与独立持久目录，详见 [生产发布执行手册.md](./docs/operations/生产发布执行手册.md)。

## 技术栈

| 层 | 实现 |
| --- | --- |
| Web | React 19、TypeScript、Vite 8、Tailwind CSS 4 |
| API | Fastify 5、Zod |
| 数据 | PostgreSQL、Drizzle ORM |
| 身份与文件 | Ory Kratos、S3 / MinIO |
| 桌面端 | Electron |
| Android | Capacitor |
| 验证 | Node.js Test Runner、Playwright |

前端只通过同源 `/api` 访问服务端，桌面端、Web 和移动端共享业务契约。系统设计强调显式状态、单一事实源和模块边界，不在页面组件里复制业务状态机。

## 仓库结构

```text
src/            Web 前端、领域模型和功能模块
server/         API、读模型、数据库访问和系统集成
modules/        自我完备的纵向业务模块（如 @orf/feedback-module）
packages/       共享契约、富文本模型与跨模块基础协议
clients/        Windows 桌面客户端
android/        Android 客户端工程
deploy/         不可变生产运行脚本与本地数据库迁移工具
docs/           六大支柱文档体系：architecture / domains / design / decisions / operations / archive
```

从 [文档目录](./docs/README.md) 可按**平台架构、垂直业务域、产品与视觉设计、架构决策记录（ADR）、运维与测试、只读归档**六大支柱进入，并查阅“修改某能力 -> 必改规范文档”所有权矩阵。视觉系统见 [前端视觉系统.md](./docs/design/前端视觉系统.md)。

## 开发与验证

```bash
npm run check:docs
npm run check:boundaries
npm run check:feedback-boundaries
npm run build
npm test
```

完整数据化端到端验证：

```bash
npx playwright install chromium
npm run testd
```

## 参与项目

如果你正在寻找一种比“任务堆积”更重视结果与反馈的协作方式，欢迎：

- 在 [Issues](https://github.com/xueyu888/ORF/issues) 中报告问题或描述真实使用场景。
- 提交改动前先阅读 [ARCHITECTURE.md](./ARCHITECTURE.md) 与 [文档目录](./docs/README.md)，确认对应业务契约和模块边界。
- 在 Pull Request 中说明目标、预期结果、影响范围和验证方式。

ORF 仍很年轻。真实团队场景、可复现问题和具体改进建议，比泛泛的功能清单更有价值。
