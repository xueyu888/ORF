# 公网 IP 基础设施约定

> 状态：生效 | 权威范围：公网网关端口暴露边界、本机与容器数据库访问隔离、TLS 证书与安全约束 | 代码入口：`docker-compose.public.yml`、`docker-compose.ory.yml`、`docker-compose.minio.yml`、`scripts/prepare-public-ip-infra.mjs` | 最后核验：2026-12-24

本文记录 ORF 在动态公网 IP + DuckDNS 域名场景下的网关、PostgreSQL、Ory 和 MinIO 网络与证书部署约定。本文所有地址均使用占位符表达，真实 IP 与密钥只保存在部署主机私有 `.env` 或 `~/.config/orf/orf.env` 中，不得写入仓库文档。

## 1. 公网端口暴露边界

当前日常公网映射只允许以下入口：

| 用途 | 公网端口 | 内部端口 | 说明 |
| --- | ---: | ---: | --- |
| ORF Web | `8443` | `8443` | ORF 前端稳定入口，使用域名 TLS 证书；Nginx 直接服务构建产物，`/api` 同源转发到本机后端。 |
| PostgreSQL | `<PUBLIC_DB_PORT>`（示例 `54321`） | `5432` | 经授权的远程开发机连接共享数据库；必须使用 TLS、最小权限账号和 PostgreSQL `pg_hba.conf` 访问控制。 |

基础设施上传承载上限由 `ORF_INFRA_UPLOAD_MAX_BYTES` 统一配置，默认 `10737418240`（10GiB）。`scripts/prepare-public-ip-infra.mjs` 会用它生成 ORF Web `/api` 入口的 `client_max_body_size`。聊天和反馈附件业务上限属于各自系统设置，不能超过基础设施承载上限。

本机与容器访问规则：

- 路由器公网 IP 由环境变量 `ORF_PUBLIC_IP` 配置（占位 `<PUBLIC_IP>`），DuckDNS A 记录指向该公网 IP。
- 当路由器不支持稳定 NAT 回环时，宿主机与局域网环境不要指向 `<PUBLIC_IP>`。
- 在 WSL mirrored 宿主机上：ORF 本机后端通过 `DATABASE_URL=...@127.0.0.1:5432/...` 连接 PostgreSQL，避免容器出口端口转换冲突；Ory 容器通过显式 `ORY_DATABASE_URL=...@<LAN_HOST_IP>:5432/...` 访问同一数据库，宿主迁移探针通过 `ORY_DATABASE_PROBE_URL=...@127.0.0.1:5432/...` 访问。三者共享同一数据库、schema、权限账号与完整 TLS 证书校验；证书 SAN 必须覆盖各自连接地址。
- Ory Public（`127.0.0.1:4433`）与 MinIO S3（`127.0.0.1:9000`）仅在本机监听，供同宿主 ORF 后端访问。
- `80` 和 `443` 不作为日常入口，仅在手工执行 ACME HTTP/TLS-ALPN 证书验证时由 `acme-http-gateway` 临时监听。

明确禁止公网映射或通过 `public-gateway` 暴露的端口：

| 端口 | 服务 | 原因 |
| ---: | --- | --- |
| `4433` / `18443` | Ory Public | 已从 `public-gateway` 关闭；仅由本机 ORF 后端经 `127.0.0.1:4433` 访问。 |
| `4434` | Ory Admin | 管理口，只允许本机访问。 |
| `9000` / `19443` | MinIO 原始 API | 已从 `public-gateway` 关闭；仅由本机 ORF 后端经 `127.0.0.1:9000` 访问。 |
| `9001` | MinIO Console | 管理后台，不常驻公网。 |

## 2. 服务边界与容器日志

`docker-compose.ory.yml` 和 `docker-compose.minio.yml` 只把原始服务端口绑定到 `127.0.0.1`。公网网关 `docker-compose.public.yml` 的 `public-gateway` 只暴露 `8443`：

```text
public-gateway:8443 -> ORF immutable web/dist in Nginx + /api backend on host
router:<PUBLIC_DB_PORT> -> PostgreSQL on <LAN_HOST_IP>:5432 (TLS + pg_hba.conf)
acme-http-gateway:80/443 -> ACME challenge only (temporary)
```

`docker-compose.public.yml` 保留 `acme-http-gateway`，仅在运行证书脚本时临时启用，结束后自动移除。

公网组合中的每个容器使用 Docker `json-file` 日志，每份上限 50 MiB，最多保留 5 份（含当前文件）。改动轮转配置后需要重建对应容器。网关对 `/api` 代理响应禁用临时文件缓冲，避免大文件下载占用容器磁盘。

## 3. 初始化与启动

配置公网 IP 和本地密钥：

```bash
npm run infra:public:env -- --public-ip <PUBLIC_IP>
```

宿主机运行时的典型本地/LAN 依赖配置结构（真实值只写入私有 `.env`）：

```env
ORF_PUBLIC_IP=<PUBLIC_IP>
ORF_PUBLIC_GATEWAY_CERT_EXTRA_IPS=<LAN_HOST_IP>
DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:5432/orf?sslmode=verify-full&sslrootcert=<root.crt>&options=-csearch_path%3Dorf_current%2Cpublic
ORY_DATABASE_URL=postgresql://<user>:<password>@<LAN_HOST_IP>:5432/orf?sslmode=verify-full&sslrootcert=<root.crt>&options=-csearch_path%3Dorf_current%2Cpublic
ORY_DATABASE_PROBE_URL=postgresql://<user>:<password>@127.0.0.1:5432/orf?sslmode=verify-full&sslrootcert=<root.crt>&options=-csearch_path%3Dorf_current%2Cpublic
ORY_PUBLIC_URL=http://127.0.0.1:4433
OBJECT_STORAGE_ENDPOINT=http://127.0.0.1:9000
ORF_PUBLIC_CA_CERT=/abs/path/to/infra/public-ip/bootstrap-certs/fullchain.pem
MINIO_ROOT_USER=orf-root
OBJECT_STORAGE_ACCESS_KEY=orf-app
```

远程开发机如需连接共享 PostgreSQL，使用公网数据库映射端口并启用 TLS：

```env
DATABASE_URL=postgresql://<user>:<password>@<PUBLIC_IP>:<PUBLIC_DB_PORT>/orf?sslmode=verify-full&sslrootcert=<root.crt>&options=-csearch_path%3Dorf_current%2Cpublic
```

准备反向代理配置并启动：

```bash
npm run infra:public:prepare
npm run infra:public:up
```

`8443` 始终服务编译后的 Web 静态产物（生产模式挂接 `releases/current/web`），不连接 Vite 开发服务；开发态 `5173` 只用于本机调试，不得作为客户端或长期公网入口。

`dist/assets` 使用 hash 文件名和长期缓存。`npm run build:web` 先在隔离目录生成并校验当前构建，再保留当前与上一构建的 hash 资源并自动清理更旧文件。Vite 禁用 `publicDir`；`.vite` 构建清单和 `/settings/{users,system,user}` 遗留私有路径由 `public-gateway` 明确拒绝访问。

## 4. ORF Web 域名入口与证书

公网 Web 入口使用环境变量配置的 HTTPS 域名（`ORF_APP_URL=https://<PUBLIC_DOMAIN>:8443`），路由器映射规则为：

```text
orf-web-public: TCP <PUBLIC_IP>:8443 -> <LAN_HOST_IP>:8443
```

宿主机 `.env` 域名与 CORS 配置项：

```env
ORF_WEB_EXTERNAL_PORT=8443
ORF_DUCKDNS_DOMAIN=<PUBLIC_DOMAIN>
ORF_DUCKDNS_TOKEN=<DuckDNS token>
ORF_DUCKDNS_PROPAGATION_SECONDS=120
ORF_APP_URL=https://<PUBLIC_DOMAIN>:8443
CORS_ORIGIN=http://127.0.0.1:5173,http://localhost:5173,https://<PUBLIC_DOMAIN>:8443
```

`ORF_DUCKDNS_TOKEN` 只写入本机私有 `.env`，不得写入仓库、文档正文或提交信息。

DuckDNS 动态域名更新与 DNS-01 证书管理（无需常驻开放公网 `80/443`）：

```bash
npm run infra:public:duckdns:update
npm run infra:public:domain-cert:issue
npm run infra:public:domain-cert:renew
npm run infra:public:domain-cert:install-renewal
```

无域名场景下如需签发公网 IP 证书，先跑 staging 再正式签发：

```bash
npm run infra:public:cert:staging
npm run infra:public:cert:issue
npm run infra:public:cert:renew
```

未签发正式证书前，`public-gateway` 使用本地 bootstrap 自签证书（有效期 397 天，当公网 IP、`ORF_PUBLIC_GATEWAY_CERT_EXTRA_IPS` 变更或剩余有效期不足 30 天时由 `npm run infra:public:prepare` 重新生成）。

## 5. 健康检查

```bash
orf status
```

| 服务 | 检查方式 |
| --- | --- |
| PostgreSQL | 执行 `select 1`（本机优先走 `127.0.0.1:5432`，容器走 `<LAN_HOST_IP>:5432`）。 |
| Ory | 本机请求 `http://127.0.0.1:4433/health/ready`。 |
| MinIO | 本机请求 `http://127.0.0.1:9000/minio/health/live`。 |
| ORF Backend | 本机请求 `http://127.0.0.1:8787/health`。 |
| ORF Web | 请求 `https://<PUBLIC_DOMAIN>:8443/health`。 |

## 6. 安全约束

1. `public-gateway` 日常仅发布 `8443`，严禁监听或暴露 `18443`（Ory Public）和 `19443`（MinIO S3）。
2. `80/443` 仅在手工重试公网 CA 证书时临时开放。
3. PostgreSQL 必须保持 TLS、强密码、最小权限用户和 `pg_hba.conf` 限制；不得暴露超级用户账号。
4. MinIO bucket 保持私有；浏览器不直接访问对象存储。
5. ORF 使用独立 `orf-app` MinIO 用户，不使用 root 用户。
6. Ory 公网部署不使用 `--dev`。
7. 基础设施承载上限只能放在 `ORF_INFRA_UPLOAD_MAX_BYTES`，业务模块上传上限放在各自系统设置；承载层不得反向定义聊天、评论、反馈、头像或背景的业务规则。
8. `.env`、`infra/public-ip/letsencrypt/`、bootstrap 证书和运行时 Nginx 配置都不提交。
