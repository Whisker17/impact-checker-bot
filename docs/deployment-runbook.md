# 部署手册（Deployment Runbook）

面向运维：从零在一台主机上部署 **Impact Checker Bot**，以及日常更新、回滚、备份。
排查线上运行问题请看 [`docs/ops-runbook.md`](./ops-runbook.md)。

> 一句话原理：这是一个常驻服务，启动后注册定时任务（croner），按计划跑「采集上游 PR → LLM 分析 → 影响检查 → 生成报告 → 投递 Lark」。没有 CI/CD，部署=在主机上拉取 `origin/main` 并用 Docker Compose 重建。

---

## 1. 前置条件

### 1.1 主机与软件
- 一台 Linux 主机（VPS 即可），建议 **2 vCPU / 2GB+ 内存 / 20GB+ 磁盘**。
  - 磁盘要点：下游 Mantle 仓库会被 clone 到 `data/mantle-repos/`，上限由 `settings.json` 的 `impactCheck.maxCloneDiskGB` 控制（默认 10GB），加上 SQLite/diff/报告，预留 15GB 以上更稳妥。
- **Docker** + **Docker Compose v2 插件**（命令是 `docker compose`，不是老的 `docker-compose`）。
  - 验证：`docker --version && docker compose version`
- **git**（`deploy.sh` 会执行 `git pull origin main`）。

### 1.2 网络出站（egress）
主机需要能访问：
- `github.com` / `api.github.com` —— 采集上游 PR、clone 下游 Mantle 仓库。
- **LLM 网关地址**（即 `LLM_BASE_URL`）—— 跑分析与影响检查。
- **Lark webhook 域名**（`open.larksuite.com` / `open.feishu.cn` 等，取决于你的 webhook）—— 投递报告卡片。

### 1.3 需要准备的密钥/凭证
| 凭证 | 用途 | 获取方式 |
|------|------|----------|
| GitHub Token | 读取上游仓库 PR/diff、clone 下游仓库 | GitHub → Settings → Developer settings → Token。跟踪的都是公开仓库，最小权限即可（classic 勾 `public_repo`，或 fine-grained 给目标仓库只读 Contents + Pull requests）。**若任何下游 Mantle 目标是私有库，Token 必须能 clone 它们。** |
| LLM 网关 Base URL + API Key | 调用 Anthropic 兼容网关 | 由你的 LLM 网关提供方给出 |
| Lark webhook URL | 投递报告 | Lark/飞书群机器人 → 添加自定义机器人 → 复制 webhook 地址 |

---

## 2. 获取代码

```bash
# 选一个部署目录，例如 /opt
cd /opt
git clone git@github.com:Whisker17/impact-checker-bot.git
cd impact-checker-bot

# 部署指定的发布版本（推荐先打到某个 tag 验证，再切回 main 常态运行）
git checkout v0.1.1     # 或保持在 main 跑最新
```

> `deploy.sh` 默认跟踪 `origin/main`。如果你想固定在某个 tag 上线，部署后留在 detached HEAD 即可，但注意之后 `deploy.sh` 的 `git pull origin main` 会把你拉回 main —— 固定版本时改用第 7 节的「手动重建」流程。

---

## 3. 配置密钥（`.env`）

`.env` **不在仓库里**（已被 gitignore），需要手动创建在项目根目录。`docker-compose.yml` 通过 `env_file: .env` 注入容器。

启动时 `validateEnv()` 会**硬性校验**这三个变量，缺一个就直接退出：

```bash
# /opt/impact-checker-bot/.env
GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx
LLM_BASE_URL=https://your-llm-gateway.example.com
LLM_API_KEY=sk-xxxxxxxxxxxxxxxxxxxx

# 可选但强烈建议：没有它报告能生成但无法投递到 Lark
LARK_WEBHOOK_URL=https://open.larksuite.com/open-apis/bot/v2/hook/xxxxxxxx
```

| 变量 | 必填 | 缺失后果 |
|------|------|----------|
| `GITHUB_TOKEN` | ✅ | 启动失败 |
| `LLM_BASE_URL` | ✅ | 启动失败 |
| `LLM_API_KEY` | ✅ | 启动失败 |
| `LARK_WEBHOOK_URL` | ⬜（建议填） | 启动正常，但 dispatch 阶段没有投递目标，报告发不出去 |

> 这些变量名是 `config/settings.json` 里 `llm.apiKeyEnvVar` / `lark.webhookUrlEnvVar` 等字段间接指定的。**除非你改了 settings.json 里的 `*EnvVar` 字段，否则就用上面这几个名字。**

设置权限：`chmod 600 .env`。

---

## 4. 检查业务配置（`config/`）

`config/` 目录会被挂载进容器（`./config:/app/config`），修改后**重启容器即可生效**，无需重建镜像。三个文件：

### 4.1 `config/settings.json` —— 运行参数
重点字段（部署时通常**保持默认**，按需调整）：

```jsonc
{
  "llm": { "model": "claude-opus-4-6", ... },   // 网关上要支持的模型名
  "schedule": {
    "dailyCron":   "0 9 * * *",      // 每天 09:00 跑日报
    "weeklyCron":  "30 9 * * 1",     // 每周一 09:30 跑周报
    "monthlyCron": "0 10 1 * *",     // 每月 1 号 10:00 跑月报
    "timezone":    "Asia/Shanghai"   // 所有 cron 和报告窗口的时区
  },
  "budget": { "monthlyCap": 150, "warningThreshold": 0.8, "cutoffThreshold": 1.0 },  // 月度 LLM 预算(美元)
  "impactCheck": {
    "enabled": true,            // 关掉则影响检查阶段空跑
    "maxChecksPerDay": 40,
    "monthlySubCap": 50,        // 影响检查的月度预算子额度(美元)
    "maxCloneDiskGB": 10,       // 下游仓库 clone 磁盘上限
    "clonesDir": "data/mantle-repos"
  }
}
```
- 时区与 `docker-compose.yml` 的 `TZ=Asia/Shanghai` 保持一致。
- `model` 必须是你的 LLM 网关实际支持的模型名。

### 4.2 `config/projects.json` —— 跟踪哪些上游仓库
数组，每项 `{ url, tags, notes }`：
```jsonc
[
  { "url": "https://github.com/ethereum/go-ethereum", "tags": ["l1","execution-client"], "notes": "..." }
]
```
新增/移除上游仓库就改这里。

### 4.3 `config/mantle-config.json` —— 下游目标 + 上下游关系
- `mantleTargets`：要 clone 的下游仓库（`projectId` / `repoUrl` / `branch` / `architectureNotes`）。
- `counterpartRelationships`：上游 `source` → 下游 `targets`，`relationship` 取 `fork_of` / `depends_on` / `protocol_dependency` / `manual`（`manual` 仅配置、不入队检查）。

> 改完任意 config 后用 JSON 校验一下（`bun -e "JSON.parse(require('fs').readFileSync('config/settings.json'))"`）。settings.json 解析失败时服务会回退到上一次缓存的配置并告警。

---

## 5. 首次部署

```bash
cd /opt/impact-checker-bot
# 确认 .env 已就位、config 已检查
ls -l .env && docker compose config -q && echo "compose OK"

# 一键部署（推荐）：拉代码 + 建目录 + 构建 + 轮询健康
./scripts/deploy.sh
```

`deploy.sh` 做的事：
1. `git pull origin main`
2. `mkdir -p data/mantle-repos data/impact-checks`
3. `docker compose up -d --build`
4. 轮询容器健康状态，最长 180s；`healthy` 则退出 0 并打印 `docker compose ps`，`unhealthy` 或超时则退出非 0 并 dump 最近 200 行日志。

> 首次启动会 clone 所有下游 Mantle 目标到 `data/mantle-repos/`，可能耗时几分钟、占数 GB 磁盘，属正常。

---

## 6. 部署后验证

```bash
# 1. 容器状态应为 Up + healthy
docker compose ps

# 2. 启动日志应出现 "Service started: SQLite initialized, scheduler registered..."
docker compose logs --tail=50 monitor

# 3. 健康文件应 status=ready 且 updatedAt 是最近 30s 内（心跳每 30s 写一次）
docker compose exec monitor cat data/readiness.json

# 4.（可选）冒烟测试：手动跑一次日报但不投递 Lark
docker compose exec monitor bun run src/e2e-run.ts --mode daily --no-dispatch

# 5.（可选）真发一张卡片确认 Lark 链路（预览不带 --yes，确认无误再加 --yes）
docker compose exec monitor bun run cli -- report send daily --date $(date -d 'yesterday' +%F)
docker compose exec monitor bun run cli -- report send daily --date $(date -d 'yesterday' +%F) --yes
```

健康判定逻辑（compose healthcheck）：`data/readiness.json` 存在、`status === "ready"`、且 `updatedAt` 距今 < 120s。容器内心跳每 30s 刷新一次。

---

## 7. 日常更新 / 重新部署

```bash
cd /opt/impact-checker-bot

# 常态：发布新版本后，部署最新 main
./scripts/deploy.sh

# 依赖（package.json / Dockerfile）有变更时，强制重建
docker compose down
docker compose up -d --build

# 固定到某个发布 tag（不想被 deploy.sh 拉回 main 时用手动流程）
git fetch --tags
git checkout v0.1.2
docker compose up -d --build
```

仅改了 `config/` 下的文件（未改代码）：`docker compose restart monitor` 即可，无需重建镜像。

---

## 8. 回滚

```bash
cd /opt/impact-checker-bot
git fetch --tags
git checkout v0.1.0        # 上一个正常的 tag
docker compose up -d --build
docker compose ps          # 确认 healthy
```
回滚后主机处于 detached HEAD；等修复版本发布并打 tag 后，再 `git checkout main && ./scripts/deploy.sh` 回到常态。

> 数据库迁移是单向追加的。回滚代码一般安全，但若新版本引入了改变既有行为的 migration，回滚到旧代码后旧代码不会"撤销"已应用的 schema —— 跨 migration 回滚前先确认。

---

## 9. 数据与备份

所有持久化数据都在主机的 `./data`（挂载到容器 `/app/data`，已被 gitignore）：
- `data/monitor.db`（+ `-wal`/`-shm`）—— SQLite 主库（项目、PR、分析、报告、影响检查）。
- `data/mantle-repos/` —— 下游仓库 clone。
- `data/diffs/`、`data/reports/`、`data/analysis-inputs/` —— diff、报告 JSON、分析输入快照。
- `data/readiness.json` —— 健康心跳。

备份（停机一刻或低峰期）：
```bash
docker compose stop monitor
tar czf backup-$(date +%F).tgz data/monitor.db data/monitor.db-wal data/monitor.db-shm config/ .env
docker compose start monitor
```
`data/mantle-repos/` 无需备份，丢失后下次运行会自动重新 clone。

---

## 10. 定时任务一览（Asia/Shanghai）

| 报告 | Cron | 触发时间 | 流水线 |
|------|------|----------|--------|
| 日报 | `0 9 * * *` | 每天 09:00 | collect → analyze → impact-check → report → dispatch |
| 周报 | `30 9 * * 1` | 每周一 09:30 | 同上（含周报合成） |
| 月报 | `0 10 1 * *` | 每月 1 号 10:00 | 仅报告（不跑影响检查） |

时间在 `config/settings.json` 的 `schedule` 里改，改后 `docker compose restart monitor` 生效。

---

## 11. 出问题怎么办

- 部署/健康检查失败：`deploy.sh` 会自动 dump 最近 200 行日志；先看 `docker compose logs --tail=200 monitor`。
- 常见现象（启动失败、analysis_status=failed、Lark 投递失败等）→ 查 [`docs/ops-runbook.md`](./ops-runbook.md) 的「常见问题速查」。
- 启动即退出且日志含 `Missing required environment variables` → `.env` 缺 `GITHUB_TOKEN`/`LLM_BASE_URL`/`LLM_API_KEY`。
- 健康检查一直不 healthy → 进容器看 `data/readiness.json` 是否在刷新；看启动日志有没有卡在 clone 或 migration。

---

## 附：最小部署清单（Checklist）

- [ ] 主机装好 Docker + `docker compose` + git
- [ ] 出站网络可达 GitHub / LLM 网关 / Lark
- [ ] `git clone` 仓库到部署目录
- [ ] 创建 `.env`（4 个变量，`chmod 600`）
- [ ] 核对 `config/settings.json`（时区、model、预算）、`projects.json`、`mantle-config.json`
- [ ] `docker compose config -q` 通过
- [ ] `./scripts/deploy.sh` 退出 0
- [ ] `docker compose ps` 显示 healthy
- [ ] `data/readiness.json` 为 `ready` 且在刷新
- [ ] 冒烟：`e2e-run --mode daily --no-dispatch` 正常
- [ ] Lark 链路：`report send daily ... --yes` 收到卡片
