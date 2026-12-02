# HyperCode 共享 Sandbox 改造方案

日期：2026-12-02  
状态：Pilot 已跑通（本地单进程 + PGlite），线上 1.0.5 未改动

## 1. 现状

当前每个注册账户对应一套完整租户栈：

```
account -> provision.sh -> docker compose project
           postgres + worker + server + nginx + access key
```

问题：

- 注册要等 30–60 秒开通
- 每个租户约 180MB 内存，默认上限 12（现已临时提到 20）
- 账户和完整后端绑定，无法像消费级产品一样快速扩用户
- App 端要处理 workspace 地址/access key

## 2. 目标

```
account -> logical workspace (owner_id)
             |
       shared control plane
             |
   shared Postgres + server replicas
             |
   browser/computer sandbox pool
```

账户只是数据库里的一行；工作区是 `owner_id` 命名空间；算力从池子里按任务分配。注册不再创建一套后端。

## 3. Pilot 已验证

新增了 `accounts` 表和 `SHARED_ACCOUNTS=1` 模式：

- `accounts(email, owner, access_key_hash, plan, disabled_at)`
- `Auth.session()` 在 shared 模式下用 key 的 SHA-256 查 `accounts`，得到 `owner`
- 其余服务（workspace、drafts、files、quotas、usage）本来就全部按 `owner` 查询，不需要改业务逻辑

测试结果（同一 server 进程、同一 PGlite）：

| 账户 | owner | 写入 draft | 读到的 drafts |
|---|---|---|---|
| alpha@pilot.local | u-b8a4976621bc | alpha-draft | 只有 alpha-draft |
| beta@pilot.local | u-796e9dcdee6e | beta-draft | 只有 beta-draft |

说明共享数据库 + owner 作用域可以隔离账户数据，不需要每用户一个 Postgres/server。

2026-12-02 已在 VPS 上跑通同样的验证：独立 compose project `hc-shared-pilot`（server `127.0.0.1:18100`、Postgres `127.0.0.1:18101`、共享 worker），alpha/beta 两个账户分别写入 draft，读取时只能看到自己的 draft，结果为 `ISOLATION OK`。线上 1.0.5 未改动。

Pilot 相关文件：

- `apps/server/src/db.ts` — accounts 表与查询
- `apps/server/src/auth.ts` — shared key 解析
- `apps/server/src/config.ts` — `SHARED_ACCOUNTS`
- `scripts/shared-pilot-seed.ts` — 本地 PGlite 种子
- `deploy/shared/docker-compose.yml` — 共享栈模板
- `scripts/shared-pilot-seed-pg.cjs` — Postgres 种子

## 4. 目标架构

### 控制面

- 账户、密码哈希、OAuth、session、订阅、额度
- `workspaces` 表：`owner_id`, `kind` (`shared`/`dedicated`), `plan`, `region`, `storage_prefix`
- 登录返回：shared server URL + 该账户的 workspace key（或短寿命 token）
- 不再返回 `/t/<slug>` 租户地址

### 数据面

- 共享 Postgres：`records(owner, kind, id, data)`、`model_calls`、`quotas`、`billing_events`
- server 无状态，可水平扩容；所有查询必须带 `owner`
- 浏览器 worker 池：session id 随机，server 先校验 owner 再调用 worker
- computer sandbox 池：
  - 每任务一个容器/microVM（Firecracker/gVisor/Kata 或 rootless Docker）
  - 每账户一个持久 volume（或 S3 前缀），任务结束挂回存储
  - 空闲回收、CPU/内存/磁盘配额、网络 egress 策略
- 文件：对象存储 `s3://.../owners/<owner>/...`，不再用单机 `dataDir/files`

### 隔离

- 数据库：owner 作用域 + 可选 RLS
- 浏览器：每 owner 独立 browser context，禁止跨 owner session id
- computer：每任务独立 sandbox，默认无宿主 Docker socket
- 密钥：per-owner secret，加密存储；日志脱敏
- 配额：每 owner 并发任务、token、磁盘、浏览器 session 上限

## 5. 分阶段

### Phase 0：账户隔离（已完成 Pilot）

- accounts 表 + shared auth
- 单 server + 单 DB 跑通两个账户
- 不改线上租户

### Phase 1：控制面接入（下一步）

- 把 `provision-api` 的 signup/login 改成写共享 `accounts` 表
- 新账户不再调用 `provision.sh`
- 登录返回共享 server URL + workspace key
- 保留 `workspaces.kind=dedicated` 给企业客户
- 迁移：新用户走 shared；老租户继续独立栈

### Phase 2：浏览器池

- worker 增加 owner 标签/配额
- server 侧校验 owner 后再调用 worker
- 多 worker 调度与健康检查
- 移除每租户 worker

### Phase 3：Computer Sandbox 池

- 用 rootless Docker 或 microVM 池替代每租户 Docker
- 每任务创建/回收，持久 volume 按 owner 挂载
- 限制网络、CPU、内存、磁盘、运行时长
- 失败重试与快照

### Phase 4：存储、计费、迁移

- 文件迁到 S3/OSS，owner 前缀
- 统一额度与账单
- 老租户数据迁移工具（records + files + quotas）
- 专用租户作为 enterprise 档保留

## 6. 迁移策略

- `workspaces.kind` 区分 `shared` 与 `dedicated`
- 登录时按 account 找到 workspace，返回对应 server URL/key
- 老租户不强制迁移；新账户默认 shared
- 迁移一个老租户时：
  1. 导出该租户 `records`（owner 不变）
  2. 导入共享 Postgres
  3. 复制 `dataDir/files` 到对象存储
  4. 切换 `workspaces.kind=shared`，保留只读回滚窗口
- 共享 key 仍按 owner 解析，不改变业务表结构

## 7. 风险

- Docker/microVM 隔离强度：不要用宿主 Docker socket；优先 rootless 或 microVM
- 邻居噪声：必须有 CPU/内存/磁盘/并发配额
- 浏览器 cookie/登录态：每 owner 独立 context，禁止复用
- 数据删除与备份：owner 维度导出/删除
- 计费：shared 模式下按 owner 计量，不能再按租户汇总
- 安全：共享 server 的 `accounts` 表和 admin 接口必须单独鉴权

## 8. Pilot 运行方式

本地：

```bash
cd workbench
pnpm exec tsx scripts/shared-pilot-seed.ts /tmp/hc-shared-pilot
WORKSPACE_MODE=live AGENT_BACKEND=model MODEL=openai/deepseek-chat \
HYPERCODE_ACCESS_KEY=... TOKEN_ENCRYPTION_KEY=... SHARED_ACCOUNTS=1 \
PUBLIC_API_URL=http://127.0.0.1:18100 DATA_DIR=/tmp/hc-shared-pilot \
HYPERCODE_THREADS=local COMPUTER_ENABLED=false TASK_WORKER_ENABLED=false \
PORT=18100 pnpm exec tsx apps/server/src/index.ts
```

然后用 seed 输出的两个 key 分别调 `/api/session`，写入/读取 `/api/drafts`，确认互不可见。

## 9. 结论

共享化的关键不是重写业务服务，而是：

1. 把账户从「一套租户栈」提升为控制面的一行
2. 让所有业务数据继续按 `owner` 隔离
3. 把浏览器/computer 从「每租户一套」移到池子
4. 保留 dedicated 租户作为企业档

Pilot 已证明第 1、2 步可行；下一步接控制面 signup/login，再把浏览器和 computer 池化。
