# MaaPetit Feedback 反馈收集站

面向玩家的免登录轻量反馈收集服务（线上实例：`https://feedback.maapetit.com/`），同时服务于网页填表、用户侧 AI Agent 现学现用反馈（`/skill/SKILL.md`），以及遥测主站 `backend/` 内的反馈分诊看板桥接。

整个服务仅依赖 **Python 3 标准库** + **SQLite（WAL 模式）** + 本地附件存储，无第三方运行依赖。

## 目录结构

```text
feedback/
├── server.py                      # HTTP 服务、SQLite 存储、限流与管理 API
├── build_skill_zip.py             # 打包 skill/maapetit-feedback.zip 的辅助脚本
├── config.example.json            # 运行配置模板
├── static/
│   ├── index.html                 # 免登录反馈提交页（/）
│   ├── ticket.html                # 反馈进度查询与补充材料页（/t/<ticket_id>?token=...）
│   ├── skill.html                 # Agent 现学现用提示词引导页（/skill）
│   └── admin.html                 # 独立管理员后台（/admin）
├── skill/
│   ├── SKILL.md                   # 面向用户侧 AI Agent 的在线排障与反馈指引
│   ├── submit_feedback.py         # 零依赖 CLI 辅助脚本
│   └── README.md                  # 随 zip 分发的简要说明
├── deploy/
│   ├── maapetit-feedback.service.example
│   └── nginx-feedback.conf.example
└── tests/
    └── test_feedback_server.py    # 标准库 unittest 自动化测试
```

## 快速启动

1. 复制配置模板并生成随机管理员令牌：

```bash
cd feedback
cp config.example.json config.json
openssl rand -hex 32   # 填入 config.json 的 admin_token
```

2. 按需构建可下载的 Skill 压缩包（默认输出到 `feedback/skill/maapetit-feedback.zip`，该产物被 `.gitignore` 忽略）：

```bash
python3 build_skill_zip.py
```

3. 启动服务：

```bash
python3 -u server.py ./config.json
```

也可以通过环境变量 `FEEDBACK_CONFIG=/path/to/config.json` 指定配置文件路径。服务默认监听 `http://127.0.0.1:19425`。

## 页面与接口一览

### 公开页面与 Skill 分发

| 路径 | 说明 |
| --- | --- |
| `GET /` | 免登录反馈提交表单 |
| `GET /t/<ticket_id>?token=<lookup_token>` | 提交者进度查询与补充说明 / 追加附件页 |
| `GET /skill` | 用户侧 AI Agent 现学现用提示词页 |
| `GET /skill/SKILL.md` | 在线 Agent 指引原文 |
| `GET /skill/submit_feedback.py` | 零依赖提交 CLI 脚本 |
| `GET /skill/maapetit-feedback.zip` | 打包后的 Skill 压缩包（需先运行 `build_skill_zip.py`） |
| `GET /admin` | 独立管理员 Web 后台（使用 `admin_token` 登录） |

### 公开 API

| 路径 | 说明 |
| --- | --- |
| `GET /api/v1/health` | 健康检查 |
| `GET /api/v1/meta` | 返回分类、模块、状态枚举及附件大小/格式限制 |
| `POST /api/v1/feedback` | 提交反馈（支持 `multipart/form-data` 或带 base64 附件的 `application/json`） |
| `GET /api/v1/feedback/<ticket_id>?token=<lookup_token>` | 查询单条反馈进度、维护者公开回复与关联 GitHub Issue |
| `POST /api/v1/feedback/<ticket_id>/followup?token=<lookup_token>` | 追加补充说明或附件（若工单为 `need_info`，会自动切回 `pending`） |

### 管理 API（`Authorization: Bearer <admin_token>`）

| 路径 | 说明 |
| --- | --- |
| `GET /api/v1/admin/stats` | 状态、类型、来源统计与附件磁盘占用 |
| `GET /api/v1/admin/feedbacks` | 条件筛选与分页查询（`status` / `category` / `module` / `source` / `q` / `limit` / `offset`） |
| `GET /api/v1/admin/feedbacks/<ticket_id>` | 查看工单完整详情（含 `log_excerpt`、`maintainer_note`、`status_url` 等） |
| `PATCH /api/v1/admin/feedbacks/<ticket_id>` | 更新状态、优先级、关联 GitHub Issue URL/编号、公开回复与内部备注 |
| `DELETE /api/v1/admin/feedbacks/<ticket_id>` | 永久删除工单及其附件目录 |
| `GET /api/v1/admin/attachments/<att_id>` | 下载或内联查看附件 |

## 与遥测主站（`backend/`）集成

遥测主站的反馈分诊面板通过 `backend/app/services/feedback_service.py` 桥接本服务的管理 API，支持两种配置方式（任选其一）：

- **显式配置**：在主站 `config.json` 中填写 `feedback.base_url`（如 `http://127.0.0.1:19425`）与 `feedback.admin_token`（或通过环境变量 `MP_FEEDBACK__BASE_URL`、`MP_FEEDBACK__ADMIN_TOKEN` 覆盖）。
- **同机复用配置**：将主站 `feedback.config_path` 指向本服务的 `config.json` 路径（如 `/etc/maapetit-feedback/config.json`），主站会自动读取其中的 `host`、`port` 与 `admin_token`。

## 运行测试

```bash
python3 -m unittest discover -s feedback/tests -v
```


## 日志来源验证（Attestation）

- `POST /api/v1/attest`：客户端导出诊断包时调用，提交 `{digest, client_version, integrity_state}`（`integrity_state` 只记录、不作为签发条件），换取 24 小时有效的一次性短码写入 `attestation.json`。限流为单 IP 10 次/小时 + 全局 1000 次/小时。
- 上传校验：只读根目录 `export-manifest.txt` / `attestation.json`（各 ≤64 KiB），再按实际读取字节流式重算指纹（≤200 条目、≤64 MiB；EOCD 声明的条目数与中央目录大小在解析前先校验）；预检异常降级为 `unattested`，结构不合规按 `not_client_bundle`；任何情况都不阻断提交。
- 非 ZIP 附件：网页版 `MaaPetit-logs.json` 记 `unattested`，图片等其它附件记 `not_client_bundle`。
- `GET /api/v1/admin/attest/<code>`：管理端查询单条凭证记录（自动剔除 `ip_hash`）。
- `POST /api/v1/admin/attest/inspect`：管理端离线验签诊断包（对已关联工单的 `used` 短码显示 `verified` 而非误判 `reused`）。
- 配置项：`attest_salt_secret`（每日加盐 IP 哈希；未配置时启动即以 `admin_token` 做 HMAC 域分离派生并告警）、`trusted_proxies`（可信反向代理列表；默认 `127.0.0.1`/`::1`，显式空列表表示谁都不信）。可信代理下只读 `X-Real-IP` 与 `X-Forwarded-For` 的**最后一跳**，不读 `CF-Connecting-IP`。
- 同源对账只使用 GlitchTip 日志记录（截图包只按内容哈希命名，没有 run/task 元数据，无法与工单关联）。
- 已知边界（安全天花板）：客户端自行计算与上报的任何字段，被篡改或自行编译的客户端均可伪造。本机制用于区分「官方客户端导出的包」与「手工伪造/导出后被修改的包」，并为内容提供旁证对账，**不宣称日志正文绝对为真**。
