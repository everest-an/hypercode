import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { backgroundFailure } from "./log.ts";

type Row = { data: Record<string, unknown> };
interface Database {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;
  close: () => Promise<void>;
}

export class Store {
  constructor(private readonly db: Database) {}
  async get<T = Record<string, unknown>>(
    owner: string,
    kind: string,
    id: string,
  ): Promise<T | null> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 AND id=$3",
      [owner, kind, id],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async list<T = Record<string, unknown>>(owner: string, kind: string): Promise<T[]> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 ORDER BY updated_at DESC,id",
      [owner, kind],
    );
    return result.rows.map((row) => row.data as T);
  }
  async put<T extends { id: string }>(owner: string, kind: string, value: T): Promise<T> {
    await this.db.query(
      "INSERT INTO records(owner,kind,id,data) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(owner,kind,id) DO UPDATE SET data=excluded.data,updated_at=now()",
      [owner, kind, value.id, JSON.stringify(value)],
    );
    return value;
  }
  async remove(owner: string, kind: string, id: string): Promise<void> {
    await this.db.query("DELETE FROM records WHERE owner=$1 AND kind=$2 AND id=$3", [
      owner,
      kind,
      id,
    ]);
  }
  async compareAndSwap<T>(
    owner: string,
    kind: string,
    id: string,
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<T | null> {
    const result = await this.db.query(
      "UPDATE records SET data=data || $5::jsonb,updated_at=now() WHERE owner=$1 AND kind=$2 AND id=$3 AND data @> $4::jsonb RETURNING data",
      [owner, kind, id, JSON.stringify(expected), JSON.stringify(patch)],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async insertIfAbsent<T extends { id: string }>(
    owner: string,
    kind: string,
    value: T,
  ): Promise<T | null> {
    const result = await this.db.query(
      "INSERT INTO records(owner,kind,id,data) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING RETURNING data",
      [owner, kind, value.id, JSON.stringify(value)],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async scan<T>(kind: string): Promise<{ owner: string; value: T }[]> {
    const result = await this.db.query(
      "SELECT jsonb_build_object('owner',owner,'value',data) AS data FROM records WHERE kind=$1 ORDER BY updated_at ASC",
      [kind],
    );
    return result.rows.map((row) => row.data as { owner: string; value: T });
  }
  /** Bytes occupied by an owner's Files/Documents artifacts. */
  async storageBytes(owner: string): Promise<number> {
    const result = await this.db.query(
      "SELECT coalesce(sum((data->>'size')::bigint),0)::bigint AS data FROM records WHERE owner=$1 AND kind='files'",
      [owner],
    );
    return Number(result.rows[0]?.data ?? 0);
  }
  /**
   * Everything a person can reasonably receive as their own data. Session IDs,
   * OAuth verifiers, provider credentials and inbox cursors are deliberately
   * excluded: they are live secrets, not user content, and exporting them would
   * hand an attacker the account.
   */
  async exportOwner(owner: string) {
    const excluded = new Set([
      "sessions",
      "credentials",
      "oauth",
      "emailit-state",
      "push_tokens",
    ]);
    const recordsResult = (await this.db.query(
      "SELECT kind,data FROM records WHERE owner=$1 ORDER BY kind,updated_at,id",
      [owner],
    )) as unknown as { rows: { kind: string; data: Record<string, unknown> }[] };
    const records: Record<string, Record<string, unknown>[]> = {};
    for (const row of recordsResult.rows) {
      if (excluded.has(row.kind)) continue;
      (records[row.kind] ??= []).push(row.data);
    }
    const accountResult = (await this.db.query(
      "SELECT email,plan,created_at,expires_at,iap_product_id,iap_environment FROM accounts WHERE owner=$1",
      [owner],
    )) as unknown as { rows: Record<string, unknown>[] };
    const quotaResult = (await this.db.query(
      "SELECT plan,monthly_requests,monthly_tokens,period_start,expires_at FROM quotas WHERE owner=$1",
      [owner],
    )) as unknown as { rows: Record<string, unknown>[] };
    const usageResult = (await this.db.query(
      `SELECT count(*)::int AS requests,
              coalesce(sum(prompt_tokens+completion_tokens),0)::bigint AS tokens
       FROM model_calls WHERE owner=$1 AND created_at>=date_trunc('month',now())`,
      [owner],
    )) as unknown as { rows: Record<string, unknown>[] };
    const billingResult = (await this.db.query(
      "SELECT kind,payload,created_at FROM billing_events WHERE owner=$1 ORDER BY created_at",
      [owner],
    )) as unknown as { rows: Record<string, unknown>[] };
    return {
      format: "hypercode-export/v1",
      exportedAt: new Date().toISOString(),
      owner,
      account: accountResult.rows[0] ?? null,
      quota: quotaResult.rows[0] ?? null,
      usage: usageResult.rows[0] ?? { requests: 0, tokens: 0 },
      billingEvents: billingResult.rows,
      records,
    };
  }
  async claim<T>(owner: string, id: string, status: string, now: string): Promise<T | null> {
    const result = await this.db.query(
      `UPDATE records AS action SET data=jsonb_set(data,'{status}',$4::jsonb),updated_at=now()
       WHERE owner=$1 AND kind='actions' AND id=$2 AND data->>'status'='awaiting_review'
       AND (data->>'expiresAt')::timestamptz>$3::timestamptz
       AND ($4::jsonb <> '"executing"'::jsonb OR data->>'taskId' IS NULL OR EXISTS (
         SELECT 1 FROM records task WHERE task.owner=action.owner AND task.kind='tasks'
         AND task.id=action.data->>'taskId' AND task.data->>'status' IN ('running','waiting_approval')
       )) RETURNING data`,
      [owner, id, now, JSON.stringify(status)],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async recoverInterruptedActions(): Promise<void> {
    await this.db.query(
      `UPDATE records SET data=data || '{"status":"outcome_unknown","error":"Server restarted during execution. Check the provider before creating another action."}'::jsonb WHERE kind='actions' AND data->>'status'='executing'`,
    );
  }
  async take<T>(owner: string, kind: string, id: string): Promise<T | null> {
    const result = await this.db.query(
      "DELETE FROM records WHERE owner=$1 AND kind=$2 AND id=$3 RETURNING data",
      [owner, kind, id],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  close(): Promise<void> {
    return this.db.close();
  }
  async updateCredential(owner: string, connectionId: string, secret: string): Promise<boolean> {
    const result = await this.db.query(
      "UPDATE records SET data=jsonb_set(data,'{secret}',$3::jsonb),updated_at=now() WHERE owner=$1 AND kind='credentials' AND id='google' AND data->>'connectionId'=$2 RETURNING data",
      [owner, connectionId, JSON.stringify(secret)],
    );
    return result.rows.length === 1;
  }
  /**
   * Shared-mode account lookup. The account table is the control plane for a
   * shared server: one Postgres, many owners, no per-user database or process.
   */
  async listPaidAccountOwners(): Promise<string[]> {
    const result = await this.db.query(
      "SELECT owner FROM accounts WHERE plan='paid' AND disabled_at IS NULL AND (expires_at IS NULL OR expires_at > now())",
    );
    return result.rows.map((row) => (row as unknown as { owner: string }).owner);
  }

  async accountByOwner(
    owner: string,
  ): Promise<{ email: string; plan: string } | null> {
    const result = await this.db.query(
      "SELECT email,plan,expires_at FROM accounts WHERE owner=$1 AND disabled_at IS NULL",
      [owner],
    );
    const row = result.rows[0] as unknown as
      | { email: string; plan: string; expires_at: string | null }
      | undefined;
    if (!row) return null;
    const expired =
      !!row.expires_at && new Date(row.expires_at).getTime() <= Date.now();
    return { email: row.email, plan: expired ? "free" : row.plan };
  }

  async accountByAccessKeyHash(
    accessKeyHash: string,
  ): Promise<{ owner: string; email: string } | null> {
    const result = await this.db.query(
      "SELECT owner,email FROM accounts WHERE access_key_hash=$1 AND disabled_at IS NULL",
      [accessKeyHash],
    );
    const row = result.rows[0] as unknown as { owner: string; email: string } | undefined;
    return row ? { owner: row.owner, email: row.email } : null;
  }

  /** Erase every row this owner owns. Used by in-app account deletion. */
  async deleteOwner(owner: string): Promise<void> {
    await this.deleteSessionsForOwner(owner);
    await this.db.query("DELETE FROM records WHERE owner=$1", [owner]);
    await this.db.query("DELETE FROM model_calls WHERE owner=$1", [owner]);
    await this.db.query("DELETE FROM quotas WHERE owner=$1", [owner]);
    await this.db.query("DELETE FROM billing_events WHERE owner=$1", [owner]);
    await this.db.query("DELETE FROM accounts WHERE owner=$1", [owner]);
  }

  /** Revoke every bearer session belonging to an owner (used after a password reset). */
  async deleteSessionsForOwner(owner: string): Promise<void> {
    await this.db.query(
      "DELETE FROM records WHERE owner='system' AND kind='sessions' AND data->>'owner'=$1",
      [owner],
    );
  }

  /** Rotate an account's long-lived workspace key without touching plan or expiry. */
  async rotateAccessKey(
    email: string,
    owner: string,
    accessKeyHash: string,
  ): Promise<boolean> {
    const result = await this.db.query(
      "UPDATE accounts SET access_key_hash=$3, disabled_at=NULL WHERE email=$1 AND owner=$2 RETURNING owner",
      [email, owner, accessKeyHash],
    );
    return result.rows.length === 1;
  }

  async upsertAccount(input: {
    email: string;
    owner: string;
    accessKeyHash: string;
    plan?: string;
    expiresAt?: string | null;
  }): Promise<void> {
    await this.db.query(
      "INSERT INTO accounts(email,owner,access_key_hash,plan,expires_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(email) DO UPDATE SET owner=excluded.owner,access_key_hash=excluded.access_key_hash,plan=excluded.plan,expires_at=excluded.expires_at,disabled_at=NULL",
      [
        input.email,
        input.owner,
        input.accessKeyHash,
        input.plan ?? "free",
        input.expiresAt ?? null,
      ],
    );
  }

  /** 记录一次模型调用的用量与成本（计费地基） */
  async recordModelCall(call: {
    owner: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
    reasoningTokens?: number;
    costCny: number;
  }): Promise<void> {
    await this.db.query(
      "INSERT INTO model_calls(owner,model,prompt_tokens,completion_tokens,reasoning_tokens,cost_cny) VALUES($1,$2,$3,$4,$5,$6)",
      [
        call.owner,
        call.model,
        Math.max(0, Math.trunc(call.promptTokens)),
        Math.max(0, Math.trunc(call.completionTokens)),
        Math.max(0, Math.trunc(call.reasoningTokens ?? 0)),
        call.costCny.toFixed(6),
      ],
    );
  }

  /** 某 owner 自 since 起的用量汇总 */
  async usageSince(owner: string, since: Date): Promise<{
    requests: number;
    promptTokens: number;
    completionTokens: number;
    costCny: number;
  }> {
    const result = await this.db.query(
      "SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS p, COALESCE(SUM(completion_tokens),0) AS c, COALESCE(SUM(cost_cny),0) AS cost FROM model_calls WHERE owner=$1 AND created_at >= $2",
      [owner, since],
    );
    const row = (result.rows[0] ?? {}) as Record<string, unknown>;
    return {
      requests: Number(row.requests ?? 0),
      promptTokens: Number(row.p ?? 0),
      completionTokens: Number(row.c ?? 0),
      costCny: Number(row.cost ?? 0),
    };
  }
  /** 读取额度配置（缺省为免费档） */
  async getQuota(owner: string): Promise<{ plan: string; monthlyRequests: number; monthlyTokens: number }> {
    const r = await this.db.query(
      "SELECT plan, monthly_requests, monthly_tokens, expires_at FROM quotas WHERE owner=$1",
      [owner],
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return {
        plan: "free",
        monthlyRequests: Number(process.env.FREE_MONTHLY_REQUESTS ?? 200),
        monthlyTokens: Number(process.env.FREE_MONTHLY_TOKENS ?? 500000),
      };
    }
    const expired = row.expires_at ? new Date(String(row.expires_at)).getTime() < Date.now() : false;
    if (expired) {
      // 到期自动回落免费档（避免过期仍按付费额度放行）
      return {
        plan: "free",
        monthlyRequests: Number(process.env.FREE_MONTHLY_REQUESTS ?? 200),
        monthlyTokens: Number(process.env.FREE_MONTHLY_TOKENS ?? 500000),
      };
    }
    return {
      plan: String(row.plan ?? "free"),
      monthlyRequests: Number(row.monthly_requests ?? 200),
      monthlyTokens: Number(row.monthly_tokens ?? 500000),
    };
  }

  /** 写入/更新额度（运营或支付回调调用） */
  async setQuota(
    owner: string,
    plan: string,
    monthlyRequests: number,
    monthlyTokens: number,
    expiresAt?: Date | null,
  ): Promise<void> {
    await this.db.query(
      "INSERT INTO quotas(owner,plan,monthly_requests,monthly_tokens,period_start,expires_at,updated_at) VALUES($1,$2,$3,$4,date_trunc('month', now()),$5,now()) ON CONFLICT(owner) DO UPDATE SET plan=excluded.plan, monthly_requests=excluded.monthly_requests, monthly_tokens=excluded.monthly_tokens, expires_at=excluded.expires_at, updated_at=now()",
      [
        owner,
        plan,
        Math.max(0, Math.trunc(monthlyRequests)),
        Math.max(0, Math.trunc(monthlyTokens)),
        expiresAt ? expiresAt.toISOString() : null,
      ],
    );
  }

  /** Apply an App Store subscription entitlement to both the account and quota rows. */
  async setIapEntitlement(
    owner: string,
    input: {
      productId: string;
      expiresAt: string;
      originalTransactionId: string;
      environment: string;
      monthlyRequests: number;
      monthlyTokens: number;
    },
  ): Promise<void> {
    await this.db.query(
      "UPDATE accounts SET plan='paid', expires_at=$2, iap_original_transaction_id=$3, iap_product_id=$4, iap_environment=$5 WHERE owner=$1",
      [
        owner,
        input.expiresAt,
        input.originalTransactionId,
        input.productId,
        input.environment,
      ],
    );
    await this.setQuota(
      owner,
      "paid",
      input.monthlyRequests,
      input.monthlyTokens,
      new Date(input.expiresAt),
    );
    await this.recordBillingEvent(owner, "appstore.subscription", input);
  }

  /** 记录计费事件（支付回调审计） */
  async recordBillingEvent(owner: string, kind: string, payload: unknown): Promise<void> {
    await this.db.query(
      "INSERT INTO billing_events(owner,kind,payload) VALUES($1,$2,$3::jsonb)",
      [owner, kind, JSON.stringify(payload ?? {})],
    );
  }

  /** 本月额度状态：用量来自 model_calls，上限来自 quotas */
  async quotaStatus(owner: string, since: Date): Promise<{
    plan: string;
    usedRequests: number;
    usedTokens: number;
    limitRequests: number;
    limitTokens: number;
    exceeded: boolean;
    reason?: "requests" | "tokens";
  }> {
    const quota = await this.getQuota(owner);
    const usage = await this.usageSince(owner, since);
    const usedTokens = usage.promptTokens + usage.completionTokens;
    const byRequests = usage.requests >= quota.monthlyRequests;
    const byTokens = usedTokens >= quota.monthlyTokens;
    return {
      plan: quota.plan,
      usedRequests: usage.requests,
      usedTokens,
      limitRequests: quota.monthlyRequests,
      limitTokens: quota.monthlyTokens,
      exceeded: byRequests || byTokens,
      reason: byRequests ? "requests" : byTokens ? "tokens" : undefined,
    };
  }
}

/** Idle clients can be disconnected by a database restart; without a listener pg's `error` event crashes the process. */
export function createPool(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on("error", (error) => backgroundFailure("postgres pool", error));
  return pool;
}

export async function createStore(
  options: { dataDir?: string; databaseUrl?: string } = {},
): Promise<Store> {
  let database: Database;
  if (options.databaseUrl) {
    const pool = createPool(options.databaseUrl);
    database = { query: async (sql, params) => pool.query(sql, params), close: () => pool.end() };
  } else {
    if (options.dataDir) await mkdir(dirname(options.dataDir), { recursive: true, mode: 0o700 });
    const embedded = new PGlite(options.dataDir);
    await embedded.waitReady;
    database = {
      query: (sql, params) => embedded.query<Row>(sql, params),
      close: () => embedded.close(),
    };
  }
  await database.query(
    "CREATE TABLE IF NOT EXISTS records(owner text NOT NULL,kind text NOT NULL,id text NOT NULL,data jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner,kind,id))",
  );
  await database.query(
    "CREATE TABLE IF NOT EXISTS model_calls(id bigserial PRIMARY KEY,owner text NOT NULL,model text NOT NULL,prompt_tokens integer NOT NULL DEFAULT 0,completion_tokens integer NOT NULL DEFAULT 0,reasoning_tokens integer NOT NULL DEFAULT 0,cost_cny numeric(12,6) NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now())",
  );
  await database.query(
    "CREATE INDEX IF NOT EXISTS model_calls_owner_time ON model_calls(owner, created_at DESC)",
  );
  await database.query(
    "CREATE TABLE IF NOT EXISTS quotas(owner text PRIMARY KEY,plan text NOT NULL DEFAULT 'free',monthly_requests integer NOT NULL DEFAULT 200,monthly_tokens bigint NOT NULL DEFAULT 500000,period_start timestamptz NOT NULL DEFAULT date_trunc('month', now()),updated_at timestamptz NOT NULL DEFAULT now())",
  );
  await database.query("ALTER TABLE quotas ADD COLUMN IF NOT EXISTS expires_at timestamptz");
  await database.query(
    "CREATE TABLE IF NOT EXISTS billing_events(id bigserial PRIMARY KEY, owner text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now())",
  );
  await database.query(
    "CREATE TABLE IF NOT EXISTS accounts(email text PRIMARY KEY, owner text NOT NULL UNIQUE, access_key_hash text NOT NULL UNIQUE, plan text NOT NULL DEFAULT 'free', created_at timestamptz NOT NULL DEFAULT now(), disabled_at timestamptz)",
  );
  await database.query(
    "CREATE INDEX IF NOT EXISTS accounts_owner ON accounts(owner)",
  );
  await database.query(
    "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS expires_at timestamptz",
  );
  await database.query(
    "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS iap_original_transaction_id text",
  );
  await database.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS iap_product_id text");
  await database.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS iap_environment text");
  return new Store(database);
}
