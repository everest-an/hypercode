# HyperCode 自建 Agent 链路（去 CopilotKit）+ 计费闭环 实施计划

> 决策：**B 方案** —— 移除 `@copilotkit/*` 依赖，自建对话线程与工具循环，模型统一走 DeepSeek 官方 API。
> 目标：**软件层全自动**（注册 → 开通 → 赠送额度 → 用完拦截 → 付费 → 续期），不依赖人工跑脚本。

---

## 0. 已确认的基线（实测）

| 项 | 实测值 |
|---|---|
| 模型 | `deepseek-flash` = **DeepSeek-V4.1-Flash**，1M 上下文 / 393k 输出 |
| 端点 | `https://api.deepseek.com/v1` |
| 余额 | ¥301.99（可用） |
| 单次成本 | 168 tokens 请求 < ¥0.005（低于余额两位小数精度） |
| 估算成本 | 一次典型任务（20k in + 2k out）≈ **¥0.014** |
| 现有阻塞 | `CPK_INTELLIGENCE_API_KEY` 为空 → agent 404（本次改造要彻底移除该依赖） |

### 免费额度（按实测成本定）
- **每租户每月：200 次对话 + 50 万 tokens**，先到先限
- 成本上限 ≈ **¥3/租户/月**（按 ¥0.014/次估算）
- 现有 ¥300 余额 ≈ 支撑 **100 个租户·月**的免费额度（或 ~2 万次免费任务）
- 超出 → 402 + 升级引导（跳 trust3 充值）

---

## 1. 服务端改造（apps/server）

### 1.1 移除 CopilotKit
- 删除/替换：`src/engine/tanstack-agent.ts`（300 行）、`src/engine/model.ts`（366 行）中 aimock 相关部分
- `src/engine/conversation.ts`（285 行）保留业务语义，改为直接调用模型
- `src/app.ts` 中 `/api/agent`（CopilotKit runtime）改为 `/api/chat`（自建 SSE）
- 移除 `CPK_INTELLIGENCE_API_KEY` 必需校验（`src/config.ts` / `src/demo/entry.ts`）

### 1.2 自建对话（新）
```
POST /api/chat            SSE 流式：{messages[]} → token 流 → 结束帧含 usage
GET  /api/threads         线程列表（自建表，替代 Intelligence）
POST /api/threads         新建线程
GET  /api/threads/:id     历史消息
```
- 模型：DeepSeek OpenAI 兼容接口（`fetch` + SSE 解析）
- 工具循环：最多 N 轮，工具 = `read_file / write_file / run_shell / list_dir`（作用域限定在租户工作区）
- 落库：`threads / messages / model_calls`（见 1.3）

### 1.3 计量（计费地基，必须先做）
```sql
create table model_calls (
  id bigserial primary key,
  tenant_id int not null,
  thread_id uuid,
  model text not null,
  prompt_tokens int not null default 0,
  completion_tokens int not null default 0,
  reasoning_tokens int not null default 0,
  cost_cny numeric(12,6) not null default 0,
  created_at timestamptz not null default now()
);
create index on model_calls (tenant_id, created_at);
```
- 每次模型调用结束写一行（含 reasoning tokens）
- 价格表放配置：`MODEL_PRICE_JSON`（in/out 每 M token 单价），便于调价
- 汇总视图：`v_tenant_usage_monthly`

### 1.4 额度与拦截
```sql
create table quotas (
  tenant_id int primary key,
  plan text not null default 'free',        -- free | paid
  period_start date not null,
  monthly_requests int not null default 200,
  monthly_tokens bigint not null default 500000,
  used_requests int not null default 0,
  used_tokens bigint not null default 0,
  updated_at timestamptz not null default now()
);
```
- 中间件：请求前校验 `used_* < monthly_*`，超限返回 **402** + `{ upgrade_url }`
- 每月 1 日自动重置（cron 或 lazy reset，按 period_start 判断）

---

## 2. 移动端改造（apps/mobile）

- `src/chat.tsx`：去掉 `useCopilotKit`（`@copilotkit/react-native/headless`）
- 新增 `src/use-chat-stream.ts`：`fetch('/api/chat')` + `ReadableStream` 解析 SSE
- 保留现有 UI 组件（消息气泡、工具卡片），只换数据源
- 新增 **账户页**：套餐 / 本月已用 / 剩余 / 到期 / 充值按钮

---

## 3. 计费与支付（trust3）

- 模型调用**全部经过** trust3 网关？→ 否。**HyperCode 直连 DeepSeek**，由本地 `model_calls` 计量
- 每月汇总 → 推送 trust3（`POST /api/v1/usage/report`，2× 倍率在 trust3 侧配置一次）
- 付费：App「充值」→ 打开 trust3 `/purchase`（微信）→ 回调后 hypercode 侧 `plan=paid` + 额度提升
- **不在 HyperCode 内重复乘倍率**（避免双重计费）

---

## 4. 自动开通（卖客户的关键）

```
POST /api/signup {email, plan}
  → 建租户记录 (status=provisioning)
  → 队列任务：docker compose -p hc-<slug> up -d
  → 生成 access key（随机 48 位）+ 写入租户 env
  → 等 /api/health 200
  → status=active，返回 key + 连接二维码
```
- 复用现有 `deploy/tenant/docker-compose.tenant.yml` 模板
- 每租户独立：server + worker + postgres + rootless docker（隔离已实现）
- 失败回滚：删除容器 + 记录错误

---

## 5. 验收标准（每个阶段可独立验收）

| 阶段 | 验收 |
|---|---|
| S1 计量 | 跑一次对话，`model_calls` 有新行，token 数与 DeepSeek 返回一致 |
| S2 自建对话 | App 发消息 → 流式回复 → 工具执行（读/写文件）→ 结果落库；**无 CPK 依赖** |
| S3 额度 | 把 monthly_requests 设为 1，第二次请求返回 402 且带充值链接 |
| S4 自动开通 | 调 `/api/signup` → 5 分钟内新租户可登录并跑通一次对话 |
| S5 计费 | 月度用量推送 trust3，2× 倍率在 trust3 账单可见；超额按量 |

---

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 自建工具循环安全性（命令执行） | 工具限制在租户工作区；危险动作走审批（现有 approvals 机制复用） |
| 迁移期新旧并存 | 新 `/api/chat` 与旧 `/api/agent` 并行，客户端开关切换，稳定后删旧 |
| 计量漏记 | 模型调用统一走一个 `callModel()` 包装函数，禁止绕过 |
| DeepSeek 限流/故障 | 保留智谱 `glm-4.5-flash` 作为 fallback provider |
