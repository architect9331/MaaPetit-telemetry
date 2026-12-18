# MaaPetit Telemetry

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=0b0b0b)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)

面向 [MaaPetit](https://github.com/architect9331/MaaPetit) 开发者的全栈遥测与视觉数据平台：聚合线上遥测指标与运行诊断信息，提供视觉采样清洗、多人协同打标能力，并通过远程 MCP 服务让 AI Agent 参与数据整理与预标注。

当前仓库为 v3 模块化重构版本，后端、前端与数据库迁移已统一到 `backend/` 与 `frontend/`；容器构建与部署使用 `backend/Containerfile` + `compose.yaml`，同时兼容 Docker Compose v2 与 Podman Compose。

## 功能概览

### 遥测与诊断

- 官方正式版筛选与增量 JSONL 遥测入库，客户端标识匿名哈希处理。
- 总览、功能表现、功能详情、双版本对比与环境画像面板。
- 异常与结构化日志看板：代理 GlitchTip 问题列表与堆栈详情，支持脱敏展示。
- 诊断包在线浏览与下载、玩家反馈看板与协同分诊。

### 数据清洗与协同打标

- **采样清洗**：SHA-256 精确去重与 pHash 视觉相似聚类，键盘速审（保留 / 丢弃 / 隔离），保留样本可晋升至 YOLO 或分割数据集。
- **数据集整理**：按 Split 与标注状态筛选，支持按比例与随机种子自动划分 `train / val / test`、批量调整 Split、审核与移出。
- **打标工作台**：统一的 LabelImg 风格工作台，支持 YOLO 矩形框与 Seg 多边形分割编辑、标签管理、快捷键、自动保存、版本历史回滚。
- **并发保护**：标注独占租约锁（默认 180 秒，带心跳与会话隔离）、`base_version` 乐观锁防覆盖、409 版本冲突合并，以及原子「领空闲图」派单。
- **导出与快照**：YOLO / Seg 均支持标准训练包、YOLO / YOLO-Seg 文本格式、COCO JSON、仅标注轻量包，以及带 SHA-256 校验的版本快照；原始样本支持 ZIP / CSV 导出。

### 远程 MCP 服务

- 在 `/mcp` 提供 Streamable HTTP（JSON-RPC 2.0）服务端。
- 个人 Token 支持有效期、5 组细粒度 Scope、数据集白名单、暂停 / 恢复、轮换与调用审计。
- AI 安全护栏：AI 提交的标注只能进入 `in_review` 或 `ai_draft`，不会直接审批通过；受人工标注保护与 Owner 全局写入熔断开关约束。

### 账号与权限

- GitHub OAuth 2.0 登录，支持中继代理与多 IP 故障转移。
- 四级 RBAC：`L1 贡献者`、`L2 核心协作者`、`L3 视觉维护者`、`Owner`。
- Owner 管理台：成员名单与提权审批、全站 MCP Token 管控与写入熔断、数据同步、强制解锁、隔离区清理与安全审计导出。

## 技术栈

| 层次 | 技术 |
| --- | --- |
| 后端 | Python 3.12、FastAPI、SQLAlchemy 2.0（异步）、Alembic、Pydantic Settings、Pillow |
| 数据库 | PostgreSQL 16（生产）；SQLite `aiosqlite`（本地与测试） |
| 前端 | React 19、TypeScript、Vite 6、Tailwind CSS 4、React Router 7、TanStack Query、ECharts |
| 部署 | 容器多阶段构建（`backend/Containerfile`）、Compose 编排（`compose.yaml`，兼容 Docker Compose v2 与 Podman Compose：PostgreSQL + 一次性迁移服务 + 后端） |
| CI | GitHub Actions：SQLite 测试、PostgreSQL 16 迁移与测试、前端类型检查与构建 |

前端遵循 Arc 风格视觉规范，支持深色 / 浅色双主题，详见 [DESIGN.md](DESIGN.md)。

## 目录结构

```text
.
├── backend/                     # FastAPI 后端服务
│   ├── alembic/versions/        # 数据库迁移（0001 ~ 0007）
│   ├── app/
│   │   ├── api/                 # REST 路由（auth / telemetry / diagnostics / curation / datasets / mcp / admin）
│   │   ├── core/                # 配置、RBAC、安全与 CSRF 校验
│   │   ├── data/                # 遥测面板目录（静态 JSON）
│   │   ├── db/                  # 异步 ORM 模型与会话
│   │   ├── mcp/                 # MCP 工具定义与 JSON-RPC 2.0 分发器
│   │   └── services/            # 业务逻辑、GitHub / GlitchTip / 反馈桥接、图像处理
│   ├── scripts/                 # 旧版数据迁移与演示数据脚本
│   ├── tests/                   # pytest 异步测试套件
│   ├── config.example.json      # 配置模板
│   ├── .env.example             # 环境变量模板
│   └── Containerfile            # 多阶段构建（前端构建 + 后端运行时），供 Docker / Podman 使用
├── frontend/                    # React 前端
│   └── src/
│       ├── api/                 # 类型定义与请求封装
│       ├── components/          # 通用壳层与 UI 组件
│       ├── features/            # 业务页面（auth / telemetry / diagnostics / curation / labeling / mcp / admin）
│       ├── hooks/
│       └── styles/              # 设计令牌与主题
├── compose.yaml                 # Compose 编排（postgres / migrate / backend），兼容 Docker Compose v2 与 Podman Compose
├── compose.selinux.override.yaml # SELinux 主机（Fedora / RHEL）可选覆盖：共享 `:ro,z` 标签
├── .dockerignore                # 构建上下文忽略规则（Docker Compose v2 与 Podman/Buildah 共用）
├── DESIGN.md                    # 前端设计规范
└── LICENSE                      # AGPL-3.0
```

## 模块化架构

### 后端分层

- `app/api/` 只处理协议与鉴权依赖，业务规则集中在 `app/services/`；`core/` 持有配置、RBAC、MCP Scope 与安全校验，`db/` 持有异步 ORM 模型与会话，`mcp/` 负责 MCP 工具与 JSON-RPC 分发。
- 数据集服务按职责拆分：`services/dataset/datasets.py`（数据集 CRUD / 类别 / 概览）、`items.py`（样本分页、筛选与空闲图领取）、`leases.py`（独占租约与心跳 / 释放）、`mutations.py`（标注写回、审核与并发版本校验）、`locking.py`（行锁与租约辅助逻辑）；公共读写、导出与整理分别保留在 `dataset_common.py`、`dataset_export.py`、`dataset_curation.py`。
- 标注持久化包含多边形 / 框与 `brush_masks` 位图掩码（RLE 编码，迁移 `0008_annotation_brush_masks`）；写回使用 `base_version` 乐观锁与预期状态校验，冲突返回 409 并区分状态冲突与版本冲突。
- 架构边界由 `backend/tests/architecture/` 守卫；容器部署中 `migrate` 服务单独执行 `alembic upgrade head`，`backend` 服务设置 `MP_RUN_MIGRATIONS=0`，避免多实例重复迁移。

### 前端工作台分层

`frontend/src/features/labeling/workbench/` 以 `LabelingWorkbenchPage.tsx` 为组合根，按职责拆分：

| 目录 | 职责 |
| --- | --- |
| `session/` | 会话 ID、租约状态机（含 `leaseInvalid` 终态）、心跳同步与租约状态 Hook |
| `dataset/` | 数据集详情查询、缓存键与常量 |
| `navigation/` | 切图、领取下一张空闲图、通过审核并进入下一张、图片列表与提交审核动作 |
| `draft/` | 草稿状态、RLE 编解码、保存预检与错误翻译、自动保存、标注写回与版本冲突处理 |
| `canvas/` | 画布渲染、指针 / 多边形编辑交互、画笔与橡皮绘制、位图缓存与区域几何计算 |
| `shortcuts/` | 全局键盘快捷键、输入控件 / 弹窗焦点守卫与只读态限制 |
| `ui/` | 工具栏、右侧标注与图片列表、快捷键弹窗、版本历史、标签选择器与冲突 / 切换确认弹窗 |

模块导入边界由 `workbench/__tests__/importBoundaries.test.ts` 校验；租约同步、保存预检、冲突隔离、只读界面与快捷键守卫均有对应 Vitest 回归测试。

## 快速开始

### 环境要求

- Python 3.12（`>=3.12,<3.14`）与 [uv](https://docs.astral.sh/uv/)
- Node.js 22 与 pnpm 10
- Docker Compose v2 或 Podman + Compose provider（用于 PostgreSQL 16；`podman compose` 需要可用的 Compose provider，例如单独安装的 `podman-compose`）

### 1. 准备配置

```bash
cp backend/config.example.json config.json
```

按需修改 `config.json` 中的 `database_url`、`public_origin`、`owner_logins`、GitHub OAuth、GlitchTip、反馈服务与存储目录等字段：

- `config.json` 通过环境变量 `CONFIG_PATH` 指定路径加载；未指定时使用内置默认值。
- 所有配置项均可由 `MP_*` 环境变量覆盖（优先级高于 JSON），嵌套配置使用双下划线，例如 `MP_DATABASE_URL`、`MP_FEEDBACK__BASE_URL`。列表类变量使用 JSON 数组格式，例如 `MP_CORS_ORIGINS='["https://a.example"]'`、`MP_OWNER_LOGINS='["your-github-username"]'`。
- **会话密钥与 `public_origin` 必须匹配**：模板的 `public_origin` 为 `https://telemetry.example.com` 且 `session_secret` 为空，非本地 origin 下缺失或占位 `session_secret` 会拒绝启动（避免使用临时随机密钥）；本地开发请将 `public_origin` 改为 `http://127.0.0.1:19426`，或显式提供 `session_secret` / `MP_SESSION_SECRET`。
- 本地联调可在 `config.json` 或环境变量中配置 `dev_bypass_login` 与 `dev_bypass_tier` 跳过 OAuth（仅当 `public_origin` 为本地地址时生效），**切勿在公网环境启用**；`backend/.env.example` 中相关项默认已注释关闭，模板 `config.example.json` 也不包含 dev bypass 字段。
- 环境变量字段说明可参考 [backend/.env.example](backend/.env.example)。

### 2. 启动数据库与后端

```bash
cat > .env <<EOF
# 与 config.example.json 默认 database_url（maapetit:maapetit@127.0.0.1:5432/maapetit_telemetry）保持一致
POSTGRES_PASSWORD=maapetit
MP_SESSION_SECRET=$(openssl rand -hex 32)
EOF

podman compose up -d postgres   # 或 docker compose up -d postgres

# 若修改了 .env 中的 POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB，请同步更新
# config.json 的 database_url（或导出 MP_DATABASE_URL 覆盖），否则迁移会连接认证失败。

cd backend
uv sync --python 3.12 --extra dev
# 宿主机直接运行的 alembic / uvicorn 不会自动读取根目录 .env，需显式导出其中的 MP_* 变量
set -a; source ../.env; set +a
CONFIG_PATH="$PWD/../config.json" uv run --python 3.12 alembic upgrade head
CONFIG_PATH="$PWD/../config.json" uv run --python 3.12 uvicorn app.main:app --host 127.0.0.1 --port 19426 --reload
```

> `podman compose up -d postgres`（或 `docker compose up -d postgres`）只启动数据库容器；请用 `podman compose down` / `docker compose down` 停止，或保留数据卷以便继续使用。若本地未安装 Compose provider，可改用直接 `podman run`（或 `docker run`）启动临时 PostgreSQL 容器，并在测试结束后停止、删除该容器。

> 本地开发若沿用模板的 `public_origin=https://telemetry.example.com`，需确保上面已导出 `MP_SESSION_SECRET`；否则请把 `config.json` 的 `public_origin` 改为 `http://127.0.0.1:19426`，以匹配本地前端代理来源。

后端默认监听 `http://127.0.0.1:19426`，健康检查为 `GET /health`。本地也可将 `database_url` 指向 `sqlite+aiosqlite:///./dev.db` 进行快速调试，生产环境请使用 PostgreSQL 16。

### 3. 启动前端开发服务

```bash
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

开发服务器默认运行在 `http://127.0.0.1:5178`，并将 `/api`、`/auth`、`/mcp`、`/health` 代理至 `http://127.0.0.1:19426`。

## 容器部署（Docker Compose / Podman Compose）

`compose.yaml` 与 `backend/Containerfile` 兼容 Docker Compose v2 与 Podman Compose。先确认工具可用（Docker Compose v2，或 `podman` 与 Compose provider，例如单独安装的 `podman-compose`，让 `podman compose` 能调用它），然后在仓库根目录执行：

```bash
cp backend/.env.example .env                 # 将 POSTGRES_PASSWORD 替换为强密码
openssl rand -hex 32                         # 生成随机值，填入 .env 的 MP_SESSION_SECRET
cp backend/config.example.json config.json   # 填写真实配置（同步 database_url 与 .env 的 POSTGRES_*）

podman compose up -d --build                 # 或：docker compose up -d --build
```

> `.env` 中的 `MP_SESSION_SECRET` 为必填项（`compose.yaml` 通过 `${MP_SESSION_SECRET:?…}` 校验），`backend/.env.example` 已取消注释该行但使用会安全失败（非本地 `public_origin`）的占位值；部署前请替换为 `openssl rand -hex 32` 生成的随机值。`POSTGRES_PASSWORD` 请替换为强密码，并同步修改 `config.json` 的 `database_url` 或通过 `MP_DATABASE_URL` 覆盖；密码会原样拼入连接串，请使用 URL 安全字符（或自行百分号编码）。

`compose.yaml` 使用 `backend/Containerfile` 构建镜像，基础镜像均完全限定为 `docker.io/library/...`（避免 Fedora / RHEL 上 Podman 非交互解析歧义）。构建上下文忽略规则统一放在 `.dockerignore`（Docker Compose v2 与 Podman/Buildah 都会读取），排除 `.git`、`.github`、`**/.venv`、`**/node_modules`、`frontend/dist`、`backend/tests`、`.env*`、`config.json`、`data`、`*.db`、`*.zip` 等，避免宿主依赖或敏感文件进入镜像，也防止 `COPY frontend ./` 拷入宿主 `node_modules`。也可以单独构建：

```bash
podman build -f backend/Containerfile -t maapetit-telemetry-backend:local .   # 或：docker build ...
```

常用运维命令：

```bash
podman compose ps
podman compose logs -f backend
podman compose down        # 停止并移除容器，保留命名数据卷
```

> **SELinux 主机说明**：`compose.yaml` 默认对 `config.json` 挂载使用 `:ro`，兼容非 SELinux 主机与多副本扩展。若在 Fedora / RHEL 等启用 SELinux 的 Podman 主机上因标签无法读取 `config.json`，叠加 `compose.selinux.override.yaml` 使用共享标签 `:ro,z`（不要使用私有 `:ro,Z`，否则多副本会相互冲突）：
>
> ```bash
> podman compose -f compose.yaml -f compose.selinux.override.yaml up -d --build
> ```

> 公网部署请将 `POSTGRES_PASSWORD` 与 `MP_SESSION_SECRET` 替换为强随机值，并同步修改 `config.json` 的 `database_url` 或通过 `MP_DATABASE_URL` 覆盖；`.env` 位于仓库根目录，用于 Compose 替换 `POSTGRES_*`，同时通过 `compose.yaml` 的 `env_file`（`required: false`，可省略）整体传入 `backend` 容器（因此 `.env` 中定义的 `MP_*` 均会生效；未定义的变量不会以空字符串覆盖 `config.json`）。不创建 `.env` 而直接由宿主机 / systemd 环境变量注入 `POSTGRES_*` 与 `MP_*` 同样可启动。若需设置 `MP_CORS_ORIGINS`，请在 `.env` 中写成 JSON 数组格式。
>
> `backend` 容器以非 root UID `10001` 运行，而 `./config.json` 以只读方式挂载进容器：请确保该文件对 UID `10001` 可读（例如 `chown 10001 ./config.json && chmod 600 ./config.json` 或 `chmod 644 ./config.json`），不要保留仅 root 可读的 `0600` 权限，否则后端启动会因读取配置失败报 `PermissionError`。`telemetry_storage` 数据卷已由镜像创建为 UID `10001` 可写。

编排包含三个服务：

- `postgres`：PostgreSQL 16（`docker.io/library/postgres:16-alpine`），数据持久化到 `pg_data` 卷。
- `migrate`：一次性运行 `alembic upgrade head`，成功后退出。
- `backend`：基于 `backend/Containerfile` 构建前端静态产物后由 FastAPI 统一托管，监听 `127.0.0.1:19426`，以 UID `10001` 运行，运行时业务数据挂载到 `telemetry_storage` 卷；挂载的 `config.json` 需对该 UID 可读。

启动后访问 `http://127.0.0.1:19426/`（前端）与 `http://127.0.0.1:19426/health`。通过 `CONFIG_PATH` 或 `MP_*` 环境变量可覆盖配置；若代理服务需要传递 `X-Forwarded-*`，请为后端设置合适的 `FORWARDED_ALLOW_IPS`。

## 权限矩阵

### 账号等级

| 等级 | 标识 | 主要权限 |
| --- | --- | --- |
| 贡献者 | `L1` | 遥测总览、功能健康、环境画像、基础遥测 MCP、提交提权申请 |
| 核心协作者 | `L2` | + 双版本 Diff、专项面板、脱敏异常与日志、只读反馈看板 |
| 视觉维护者 | `L3` | + 样本清洗、数据中心、YOLO / Seg 在线打标与审核、多格式导出、诊断包、AI 清洗 / 预标注 MCP |
| 所有者 | `Owner` | + 系统管理台、成员与白名单、提权审批、全站 MCP Token 管控、全局 AI 写入熔断、审计导出 |

### MCP Scopes

| Scope | 最低等级 | 涵盖工具 |
| --- | --- | --- |
| `telemetry:read` | `L1+` | `platform_whoami`、`platform_request_access`、`telemetry_query` |
| `diagnostics:read` | `L2+` | `diagnostics_inspect` |
| `dataset:read` | `L3+` | `dataset_overview`、`dataset_export_url`、`curation_next_batch`、`labeling_next_batch` |
| `curation:write` | `L3+` | `curation_triage`、`dataset_promote_samples` |
| `labeling:write` | `L3+` | `labeling_lock`、`labeling_submit` |

## MCP 客户端接入

登录平台后进入 `/mcp` 页面，选择所需 Scope、有效期与限定数据集，签发个人 Token（前缀 `mpt_`）。

> 说明：`/mcp` 在浏览器中由前端 SPA 页面承载（`GET /mcp` 返回前端页面），MCP 协议端点仅接受 `POST /mcp`（`DELETE /mcp` 返回 405 + `Allow: POST`）。v3 的 MCP 工具名与 v2 不兼容，从 v2 接入的客户端需按上表重新配置。

**通用 JSON（Cursor / Codex / 其他兼容客户端）：**

```json
{
  "mcpServers": {
    "maapetit-telemetry": {
      "url": "https://<YOUR_DOMAIN>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MPT_TOKEN>"
      }
    }
  }
}
```

**Claude Code CLI：**

```bash
claude mcp add --transport http maapetit-telemetry "https://<YOUR_DOMAIN>/mcp" \
  --header "Authorization: Bearer <YOUR_MPT_TOKEN>"
```

## 测试与质量检查

```bash
# 后端测试（默认 SQLite）
cd backend
uv run --python 3.12 pytest -v

# 前端类型检查与生产构建
cd ../frontend
pnpm run build
```

针对真实 PostgreSQL 16（行锁 `FOR UPDATE` / `SKIP LOCKED` 等并发场景），设置 `TEST_DATABASE_URL` 运行测试：

```bash
cd backend
TEST_DATABASE_URL='postgresql+asyncpg://maapetit:<password>@127.0.0.1:5432/maapetit_telemetry_test' \
  uv run --python 3.12 pytest -v
```

CI（`.github/workflows/ci.yml`）包含三个任务：SQLite 下的迁移 SQL 校验、在线 `upgrade / downgrade / upgrade` 与测试（含 Python 语法检查），PostgreSQL 16 下的 `upgrade / downgrade / upgrade` 与测试，以及前端类型检查与构建。

## 运维脚本

以下脚本在 `backend/` 目录下执行：

```bash
# 生成可浏览完整 UI 的本地演示数据（SQLite）
uv run --python 3.12 python -m scripts.seed_demo --dir ../data/demo

# 从旧版 v2 数据目录迁移遥测、样本、数据集、名单与 MCP Token
uv run --python 3.12 python -m scripts.migrate_legacy --config ../config.json
```

## 开源协议

本项目基于 [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE) 开源。
