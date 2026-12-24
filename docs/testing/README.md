# ORF 测试入口

在仓库根目录运行下面的命令。依赖版本以 [package.json](../../package.json) 中的 `engines` 为准。首次使用 Playwright 时，安装项目依赖后执行 `npx playwright install chromium`。Linux 或 WSL 缺少系统库时可执行 `sudo npx playwright install-deps chromium`。

| 目的 | 命令 |
| --- | --- |
| 运行单元测试 | `npm test` |
| 检查反馈模块边界 | `npm run check:feedback-boundaries` |
| 依次运行已启用的并行组和串行组 | `npm run testd` 或 `npm run test:e2e` |
| 只运行并行组 | `npm run testd:parallel` |
| 只运行串行组 | `npm run testd:serial` |
| 构建后运行单元测试和 TestD | `npm run verify` |

## TestD 运行范围

[TestD 启动脚本](../../scripts/run-testd.mjs) 首次运行会从 [配置样例](../../testd/testd.config.ts.example) 创建本地 `testd/testd.config.ts`，已有配置保留。运行前核对目标环境和已启用用例。全部禁用时脚本会跳过执行，此时没有用例通过的证据。[用例目录](../../testd-doc/cases/测试用例集合.md) 记录各场景的条件和预期。

同一次运行的两组用例共享 `TESTD_RUN_ID`。默认命令通过[全局锁](../../testd/_tools/with-global-lock.mjs)隔离使用共享环境的测试。启动脚本在正式运行前按收集范围恢复未清理的测试资源。工作进程异常退出时，脚本在释放锁之前补做清理并保留失败退出码。

## 地址和结果

[Playwright 配置](../../playwright.config.ts) 默认在本机 5173 端口启动或复用前端。设置 `ORF_REAL_E2E=1` 时使用 5174 端口和单个工作进程。已有测试前端时可直接指定地址，此时 Playwright 不再启动前端。

```bash
PLAYWRIGHT_BASE_URL=http://127.0.0.1:5180 npm run testd
```

Playwright 输出位于 `.artifacts/playwright-test-results/`。分组、超时和用例过滤以 Playwright 配置为准。数据库连接参数见[环境样例](../../.env.example)。
