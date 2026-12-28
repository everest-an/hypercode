import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type AwarenessAgent,
  type AwarenessAgentTarget,
  AwarenessClient,
  type AwarenessConfig,
  AwarenessConnector,
  AwarenessRuntime,
  type AwarenessTrigger,
} from "../apps/server/src/awareness.ts";

type RecordedCall = { url: string; method: string; headers: Record<string, string>; body: unknown };

function makeFetch(handler: (call: RecordedCall) => unknown, calls: RecordedCall[]) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const headers = Object.fromEntries(
      Object.entries((init?.headers as Record<string, string>) ?? {}),
    );
    let body: unknown;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call = { url, method, headers, body };
    calls.push(call);
    const result = await handler(call);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result ?? {}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

const baseConfig: AwarenessConfig = {
  apiBase: "https://awareness.test/api/v1",
  deviceId: "hypercode-acme",
  deviceName: "HyperCode Cloud",
  pollIntervalSec: 10,
  heartbeatIntervalSec: 30,
  triggerTimeoutSec: 60,
};

test("connect token is exchanged for api key + memory and reused for recall/record", async () => {
  const calls: RecordedCall[] = [];
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/onboarding/connect")) {
      return { api_key: "aw_test_key", memory_id: "mem_test" };
    }
    if (call.url.endsWith("/memories/mem_test/retrieve")) {
      return { results: [{ content: "星云计划将在 2027 年上线", score: 0.9 }] };
    }
    if (call.url.endsWith("/memories/mem_test/content")) {
      return { ok: true };
    }
    return {};
  }, calls);
  const client = new AwarenessClient(
    { ...baseConfig, connectToken: "awc.signed-token" },
    fetchImpl,
  );
  const hits = await client.recall("星云计划", 3);
  assert.equal(hits.length, 1);
  assert.match(hits[0].content, /星云计划/);

  const connect = calls.find((call) => call.url.endsWith("/onboarding/connect"));
  assert.ok(connect);
  assert.equal(connect.method, "POST");
  assert.deepEqual(connect.body, { token: "awc.signed-token" });
  assert.equal(connect.headers.Authorization, undefined);

  const retrieve = calls.find((call) => call.url.endsWith("/memories/mem_test/retrieve"));
  assert.ok(retrieve);
  assert.equal(retrieve.headers.Authorization, "Bearer aw_test_key");
  assert.equal((retrieve.body as { query: string }).query, "星云计划");

  await client.record("已完成营销方案", "方案");
  const save = calls.find((call) => call.url.endsWith("/memories/mem_test/content"));
  assert.ok(save);
  assert.equal(save.headers.Authorization, "Bearer aw_test_key");
  assert.deepEqual(save.body, {
    content: "已完成营销方案",
    kwargs: { source: "hypercode-cloud", title: "方案" },
  });
});

test("cloud connector registers, claims a trigger, runs a HyperCode task and reports result", async () => {
  const calls: RecordedCall[] = [];
  const trigger: AwarenessTrigger = {
    id: "trg_1",
    prompt: "写一篇新品发布文案，突出星云计划",
    title: "新品发布",
    trigger_type: "hypercode",
    session_id: "machine2-wechat",
    context: { channel: "wechat" },
    payload: { tone: "专业" },
  };
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/memories/mem_test/retrieve")) {
      return { results: [{ content: "星云计划将在 2027 年 1 月上线", score: 0.8 }] };
    }
    if (call.url.endsWith("/agent-devices/register") || call.url.includes("/agent-devices/")) {
      return { ok: true };
    }
    if (call.url.endsWith("/agent-triggers/claim")) {
      return { triggers: [trigger] };
    }
    if (call.url.includes("/agent-triggers/")) {
      return { ok: true };
    }
    return {};
  }, calls);
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_test" },
    fetchImpl,
  );

  let createdPrompt = "";
  let createdKey = "";
  let polls = 0;
  const agent: AwarenessAgent = {
    async createTask(_owner, raw, idempotencyKey) {
      createdPrompt = String((raw as { prompt: string }).prompt);
      createdKey = String(idempotencyKey ?? "");
      return { id: "task_1" };
    },
    async getTask() {
      polls += 1;
      if (polls === 1) {
        return {
          id: "task_1",
          status: "running",
          plan: [{ title: "撰写文案", status: "running" }],
        };
      }
      return { id: "task_1", status: "succeeded", result: "新品发布文案已完成" };
    },
  };
  const connector = new AwarenessConnector(client, agent, "u-owner", {
    logger: { log: () => undefined, warn: () => undefined },
    pollTaskMs: 1,
  });

  await connector.pollOnce();
  await connector.whenIdle();
  const claim = calls.find((call) => call.url.endsWith("/agent-triggers/claim"));
  assert.ok(claim);
  assert.deepEqual(claim.body, { device_id: "hypercode-acme", limit: 3 });
  assert.equal(createdKey, "awareness-trigger:trg_1");
  assert.match(createdPrompt, /星云计划将在 2027 年 1 月上线/);
  assert.match(createdPrompt, /whatsapp|wechat|channel/);
  assert.match(createdPrompt, /"channel": "wechat"/);

  const progress = calls.filter((call) => call.url.endsWith("/agent-triggers/trg_1/progress"));
  assert.ok(progress.length >= 2);
  assert.equal((progress[0].body as { message?: string }).message, "HyperCode cloud task starting");
  const lastProgress = progress.at(-1);
  assert.ok(lastProgress);
  assert.equal((lastProgress.body as { message?: string }).message, "撰写文案");

  const result = calls.find((call) => call.url.endsWith("/agent-triggers/trg_1/result"));
  assert.ok(result);
  assert.equal((result.body as { status: string }).status, "done");
  assert.equal((result.body as { result: string }).result, "新品发布文案已完成");

  await connector.heartbeat();
  assert.ok(calls.some((call) => call.url.endsWith("/agent-devices/register")));
  assert.ok(calls.some((call) => call.url.endsWith("/agent-devices/hypercode-acme/heartbeat")));
  await connector.stop();
});

test("cloud connector claims up to its concurrency limit and runs triggers in parallel", async () => {
  const calls: RecordedCall[] = [];
  const triggers: AwarenessTrigger[] = [
    { id: "trg_a", prompt: "task a", title: "A" },
    { id: "trg_b", prompt: "task b", title: "B" },
  ];
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/agent-triggers/claim")) return { triggers: triggers.splice(0) };
    if (call.url.includes("/agent-triggers/")) return { ok: true };
    return {};
  }, calls);
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_test" },
    fetchImpl,
  );
  const created: string[] = [];
  let resolveBoth: () => void = () => undefined;
  const bothCreated = new Promise<void>((resolve) => {
    resolveBoth = resolve;
  });
  let concurrentObserved = false;
  const agent: AwarenessAgent = {
    async createTask(_owner, _raw, idempotencyKey) {
      created.push(String(idempotencyKey ?? ""));
      if (created.length === 2) resolveBoth();
      return { id: `task_${created.length}` };
    },
    async getTask(_owner, id) {
      await Promise.race([bothCreated, new Promise((resolve) => setTimeout(resolve, 600))]);
      if (created.length === 2) concurrentObserved = true;
      return { id, status: "succeeded", result: `done:${id}` };
    },
  };
  const connector = new AwarenessConnector(client, agent, "u-owner", {
    logger: { log: () => undefined, warn: () => undefined },
    pollTaskMs: 1,
    maxConcurrent: 2,
  });
  await connector.pollOnce();
  await connector.whenIdle();
  const claim = calls.find((call) => call.url.endsWith("/agent-triggers/claim"));
  assert.deepEqual(claim?.body, { device_id: "hypercode-acme", limit: 2 });
  assert.equal(concurrentObserved, true);
  assert.deepEqual(created.sort(), ["awareness-trigger:trg_a", "awareness-trigger:trg_b"]);
  const results = calls.filter((call) => call.url.endsWith("/result"));
  assert.equal(results.length, 2);
  assert.ok(results.every((call) => (call.body as { status: string }).status === "done"));
  await connector.stop();
});

test("waiting approval/input keeps the trigger waiting instead of failing, then reports completion", async () => {
  const calls: RecordedCall[] = [];
  const trigger: AwarenessTrigger = {
    id: "trg_wait",
    prompt: "send the report",
    title: "Report",
  };
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/agent-triggers/claim")) return { triggers: [trigger] };
    if (call.url.includes("/agent-triggers/")) return { ok: true };
    return {};
  }, calls);
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_test" },
    fetchImpl,
  );
  let polls = 0;
  const agent: AwarenessAgent = {
    async createTask() {
      return { id: "task_wait" };
    },
    async getTask() {
      polls += 1;
      if (polls === 1) {
        return {
          id: "task_wait",
          status: "running",
          plan: [{ title: "Draft", status: "running" }],
        };
      }
      if (polls <= 3) {
        return {
          id: "task_wait",
          status: "waiting_approval",
          question: "Approve sending the email?",
        };
      }
      return { id: "task_wait", status: "succeeded", result: "sent after approval" };
    },
  };
  const connector = new AwarenessConnector(client, agent, "u-owner", {
    logger: { log: () => undefined, warn: () => undefined },
    pollTaskMs: 1,
  });
  await connector.pollOnce();
  await connector.whenIdle();
  const resultCalls = calls.filter((call) => call.url.endsWith("/result"));
  assert.equal(resultCalls.length, 1);
  assert.equal((resultCalls[0].body as { status: string }).status, "done");
  assert.equal((resultCalls[0].body as { result: string }).result, "sent after approval");
  const waiting = calls.filter(
    (call) =>
      call.url.endsWith("/progress") && (call.body as { status?: string }).status === "waiting",
  );
  assert.equal(waiting.length, 1);
  assert.equal((waiting[0].body as { message?: string }).message, "Approve sending the email?");
  const waitingProgress =
    (waiting[0].body as { progress?: Record<string, unknown> }).progress ?? {};
  assert.equal(waitingProgress.waiting_for, "approval");
  assert.equal(waitingProgress.task_status, "waiting_approval");
  await connector.stop();
});

test("a task that stays waiting past the waiting budget fails without cancelling it", async () => {
  const calls: RecordedCall[] = [];
  const trigger: AwarenessTrigger = { id: "trg_stuck", prompt: "needs input", title: "Stuck" };
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/agent-triggers/claim")) return { triggers: [trigger] };
    if (call.url.includes("/agent-triggers/")) return { ok: true };
    return {};
  }, calls);
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_test" },
    fetchImpl,
  );
  let controls = 0;
  const agent: AwarenessAgent = {
    async createTask() {
      return { id: "task_stuck" };
    },
    async getTask() {
      return { id: "task_stuck", status: "waiting_input", question: "Which file should I use?" };
    },
    async control() {
      controls += 1;
      return { ok: true };
    },
  };
  const connector = new AwarenessConnector(client, agent, "u-owner", {
    logger: { log: () => undefined, warn: () => undefined },
    pollTaskMs: 1,
    waitingTimeoutMs: 120,
  });
  await connector.pollOnce();
  await connector.whenIdle();
  const result = calls.find((call) => call.url.endsWith("/result"));
  assert.ok(result);
  assert.equal((result.body as { status: string }).status, "failed");
  assert.equal((result.body as { error: string }).error, "Which file should I use?");
  assert.equal(controls, 0);
  await connector.stop();
});

test("cloud workspace runtime connects with a token, persists credentials and restores them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-awareness-"));
  const calls: RecordedCall[] = [];
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/onboarding/connect")) {
      return { api_key: "aw_cloud_key", memory_id: "mem_cloud" };
    }
    if (call.url.endsWith("/memories/mem_cloud/retrieve")) return { results: [] };
    if (call.url.endsWith("/agent-devices/register")) return { ok: true };
    if (call.url.endsWith("/agent-triggers/claim")) return { triggers: [] };
    return { ok: true };
  }, calls);
  const agent: AwarenessAgentTarget = {
    awareness: undefined,
    async createTask() {
      return { id: "task_none" };
    },
    async getTask() {
      return { id: "task_none", status: "succeeded", result: "ok" };
    },
  };
  const options = {
    dataDir: directory,
    apiBase: "https://awareness.test/api/v1",
    deviceId: "hypercode-ws-cloud",
    deviceName: "HyperCode Cloud",
    defaultOwner: "u-cloud-owner",
    fetchImpl,
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    pollTaskMs: 1,
  };
  const runtime = new AwarenessRuntime(agent, options);
  try {
    const disconnected = runtime.status();
    assert.equal(disconnected.state, "disconnected");
    assert.equal(disconnected.device_id, "hypercode-ws-cloud");

    const connected = await runtime.connect(
      { connect_token: "awc.signed-cloud-token" },
      "u-cloud-owner",
    );
    assert.equal(connected.state, "connected");
    assert.equal(connected.memory_id, "mem_cloud");
    assert.equal(connected.source, "runtime");
    assert.equal(connected.device_id, "hypercode-ws-cloud");
    assert.ok(agent.awareness);
    assert.equal(agent.awareness.memoryId, "mem_cloud");

    const raw = JSON.parse(await readFile(join(directory, "awareness.json"), "utf8"));
    assert.equal(raw.api_key, "aw_cloud_key");
    assert.equal(raw.memory_id, "mem_cloud");
    assert.equal(raw.owner, "u-cloud-owner");

    // Shared memory tools and tasks use the exchanged credentials.
    await agent.awareness.recall("team decisions", 2);
    const retrieve = calls.filter((call) => call.url.endsWith("/memories/mem_cloud/retrieve"));
    assert.equal(retrieve.at(-1)?.headers.Authorization, "Bearer aw_cloud_key");

    await runtime.disconnect();
    assert.equal(agent.awareness, undefined);
    assert.equal(runtime.status().state, "disconnected");
    await assert.rejects(readFile(join(directory, "awareness.json"), "utf8"));

    // A fresh process restores persisted credentials without another token exchange.
    const beforeRestore = calls.filter((call) => call.url.endsWith("/onboarding/connect")).length;
    await runtime.connect({ connect_token: "awc.signed-cloud-token" }, "u-cloud-owner");
    const afterConnect = calls.filter((call) => call.url.endsWith("/onboarding/connect")).length;
    assert.equal(afterConnect, beforeRestore + 1);
    await runtime.stop();

    const restoredAgent: AwarenessAgentTarget = {
      awareness: undefined,
      async createTask() {
        return { id: "task_none" };
      },
      async getTask() {
        return { id: "task_none", status: "succeeded", result: "ok" };
      },
    };
    const restored = new AwarenessRuntime(restoredAgent, options);
    try {
      assert.equal(await restored.start(), true);
      const status = restored.status();
      assert.equal(status.state, "connected");
      assert.equal(status.source, "stored");
      assert.equal(status.memory_id, "mem_cloud");
      assert.ok(restoredAgent.awareness);
      assert.equal(
        calls.filter((call) => call.url.endsWith("/onboarding/connect")).length,
        afterConnect,
      );
      const registration = calls.filter((call) => call.url.endsWith("/agent-devices/register"));
      assert.equal(registration.at(-1)?.headers.Authorization, "Bearer aw_cloud_key");
    } finally {
      await restored.stop();
    }
  } finally {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cloud workspace runtime rejects invalid credentials without saving them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-awareness-bad-"));
  const calls: RecordedCall[] = [];
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/onboarding/connect")) {
      return new Response(JSON.stringify({ detail: "invalid_token" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    return { results: [] };
  }, calls);
  const agent: AwarenessAgentTarget = {
    async createTask() {
      return { id: "task_none" };
    },
    async getTask() {
      return { id: "task_none", status: "succeeded", result: "ok" };
    },
  };
  const runtime = new AwarenessRuntime(agent, {
    dataDir: directory,
    apiBase: "https://awareness.test/api/v1",
    deviceId: "hypercode-ws-bad",
    defaultOwner: "u-owner",
    fetchImpl,
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  try {
    await assert.rejects(
      runtime.connect({ connect_token: "awc.invalid-token-value" }, "u-owner"),
      /401/,
    );
    assert.equal(runtime.status().configured, false);
    assert.equal(agent.awareness, undefined);
    await assert.rejects(readFile(join(directory, "awareness.json"), "utf8"));
  } finally {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("shared runtime keeps isolated per-owner Awareness connectors and restores them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-awareness-shared-"));
  const calls: RecordedCall[] = [];
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/onboarding/connect")) {
      const token = (call.body as { token?: string } | undefined)?.token;
      if (token === "tok-a") return { api_key: "aw_key_a", memory_id: "mem_a" };
      if (token === "tok-b") return { api_key: "aw_key_b", memory_id: "mem_b" };
      return new Response(JSON.stringify({ detail: "invalid" }), { status: 401 });
    }
    if (call.url.endsWith("/agent-devices/register")) return { ok: true };
    if (call.url.endsWith("/agent-triggers/claim")) return { triggers: [] };
    if (call.url.endsWith("/agent-devices/heartbeat")) return { ok: true };
    return { results: [] };
  }, calls);
  const scoped = new Map<string, unknown>();
  const agent: AwarenessAgentTarget = {
    awareness: undefined,
    setAwareness(owner, client) {
      if (client) scoped.set(owner, client);
      else scoped.delete(owner);
    },
    async createTask() {
      return { id: "task_none" };
    },
    async getTask() {
      return { id: "task_none", status: "succeeded", result: "ok" };
    },
  };
  const options = {
    dataDir: directory,
    apiBase: "https://awareness.test/api/v1",
    deviceId: "hypercode-shared",
    sharedAccounts: true,
    fetchImpl,
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    pollTaskMs: 1,
  };
  const runtime = new AwarenessRuntime(agent, options);
  try {
    assert.equal((await runtime.connect({ connect_token: "tok-a" }, "u-a")).memory_id, "mem_a");
    assert.equal((await runtime.connect({ connect_token: "tok-b" }, "u-b")).memory_id, "mem_b");
    assert.equal(runtime.status("u-a").state, "connected");
    assert.equal(runtime.status("u-a").owner, "u-a");
    assert.equal(runtime.status("u-b").memory_id, "mem_b");
    assert.equal(runtime.status("u-missing").state, "disconnected");
    assert.notEqual(scoped.get("u-a"), scoped.get("u-b"));
    assert.ok(scoped.get("u-a") && scoped.get("u-b"));
    const files = (await readdir(directory)).filter((name) => name.startsWith("awareness-"));
    assert.equal(files.length, 2);
    await assert.rejects(readFile(join(directory, "awareness.json"), "utf8"));

    // Disconnect only removes owner A; owner B stays connected.
    const disconnectedA = await runtime.disconnect("u-a");
    assert.equal(disconnectedA.state, "disconnected");
    assert.equal(runtime.status("u-b").state, "connected");
    assert.equal(scoped.has("u-a"), false);
    assert.equal(scoped.has("u-b"), true);
    assert.equal((await readdir(directory)).filter((name) => name.startsWith("awareness-")).length, 1);
    await runtime.stop();

    // A new shared runtime restores owner B from disk without re-exchanging the token.
    const restoredScoped = new Map<string, unknown>();
    const restoredAgent: AwarenessAgentTarget = {
      setAwareness(owner, client) {
        if (client) restoredScoped.set(owner, client);
        else restoredScoped.delete(owner);
      },
      async createTask() {
        return { id: "task_none" };
      },
      async getTask() {
        return { id: "task_none", status: "succeeded", result: "ok" };
      },
    };
    const exchangesBefore = calls.filter((call) => call.url.endsWith("/onboarding/connect")).length;
    const restored = new AwarenessRuntime(restoredAgent, options);
    try {
      assert.equal(await restored.start(), true);
      assert.equal(restored.status("u-a").state, "disconnected");
      assert.equal(restored.status("u-b").state, "connected");
      assert.equal(restored.status("u-b").source, "stored");
      assert.equal(restoredScoped.has("u-a"), false);
      assert.equal(restoredScoped.has("u-b"), true);
      assert.equal(
        calls.filter((call) => call.url.endsWith("/onboarding/connect")).length,
        exchangesBefore,
      );
    } finally {
      await restored.stop();
    }
  } finally {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("env connector reports an error instead of connected when token exchange fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-awareness-invalid-env-"));
  const agent: AwarenessAgentTarget = {
    async createTask() {
      return { id: "task_none" };
    },
    async getTask() {
      return { id: "task_none", status: "succeeded", result: "ok" };
    },
  };
  const runtime = new AwarenessRuntime(agent, {
    dataDir: directory,
    env: {
      ...baseConfig,
      connectToken: "awc.invalid-env-token",
    },
    defaultOwner: "u-env",
    fetchImpl: makeFetch((call) => {
      if (call.url.endsWith("/onboarding/connect")) {
        return new Response(JSON.stringify({ detail: "invalid_token" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return { results: [] };
    }, []),
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  try {
    await runtime.start();
    const status = runtime.status();
    assert.equal(status.connected, false);
    assert.equal(status.state, "error");
    assert.match(status.last_error ?? "", /401/);
  } finally {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("stopping the connector cancels and reports an in-flight trigger", async () => {
  const calls: RecordedCall[] = [];
  const trigger: AwarenessTrigger = { id: "trg_stop", prompt: "long running", title: "Stop" };
  let resolveCreated: () => void = () => undefined;
  const created = new Promise<void>((resolve) => {
    resolveCreated = resolve;
  });
  const controls: string[] = [];
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_test" },
    makeFetch((call) => {
      if (call.url.endsWith("/agent-triggers/claim")) return { triggers: [trigger] };
      if (call.url.includes("/agent-triggers/")) return { ok: true };
      return {};
    }, calls),
  );
  const connector = new AwarenessConnector(
    client,
    {
      async createTask() {
        resolveCreated();
        return { id: "task_stop" };
      },
      async getTask() {
        return { id: "task_stop", status: "running", plan: [] };
      },
      async control(_owner, _id, action) {
        controls.push(action);
        return { ok: true };
      },
    },
    "u-owner",
    { logger: { log: () => undefined, warn: () => undefined }, pollTaskMs: 1_000 },
  );
  await connector.pollOnce();
  await created;
  await connector.stop();
  assert.deepEqual(controls, ["cancel"]);
  const result = calls.find((call) => call.url.endsWith("/agent-triggers/trg_stop/result"));
  assert.ok(result);
  assert.equal((result.body as { status: string }).status, "cancelled");
});

test("recall caches briefly, bypasses with force, invalidates on record and backs off after failures", async () => {
  const calls: RecordedCall[] = [];
  let fail = false;
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_cache" },
    makeFetch((call) => {
      if (call.url.endsWith("/memories/mem_cache/retrieve")) {
        if (fail)
          return new Response(JSON.stringify({ error: "down" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        return { results: [{ content: "cached fact", score: 0.8 }] };
      }
      if (call.url.endsWith("/memories/mem_cache/content")) return { ok: true };
      return {};
    }, calls),
  );
  const retrieves = () => calls.filter((call) => call.url.endsWith("/memories/mem_cache/retrieve")).length;
  assert.equal((await client.recall("same question", 3))[0]?.content, "cached fact");
  assert.equal((await client.recall(" Same Question ", 3))[0]?.content, "cached fact");
  assert.equal(retrieves(), 1, "cache hit avoids a second network call");
  await client.recall("same question", 3, undefined, { force: true });
  assert.equal(retrieves(), 2, "force bypasses the cache");
  await client.record("new fact");
  await client.recall("same question", 3);
  assert.equal(retrieves(), 3, "record invalidates the recall cache");
  fail = true;
  await assert.rejects(client.recall("failing query", 3));
  fail = false;
  assert.deepEqual(await client.recall("failing query", 3), []);
  assert.equal(retrieves(), 4, "a failure opens backoff so chat does not wait again");
  await client.recall("failing query", 3, undefined, { force: true });
  assert.equal(retrieves(), 5, "explicit recall bypasses backoff");
});

test("a failed human response delivery is retried instead of being consumed", async () => {
  const calls: RecordedCall[] = [];
  const trigger: AwarenessTrigger = { id: "trg_answer", prompt: "ask me", title: "Answer" };
  let answered = false;
  let answerAttempts = 0;
  const client = new AwarenessClient(
    { ...baseConfig, apiKey: "aw_test_key", memoryId: "mem_test" },
    makeFetch((call) => {
      if (call.url.endsWith("/agent-triggers/claim")) return { triggers: [trigger] };
      if (call.url.endsWith("/agent-triggers/trg_answer")) {
        return { payload: { human_response: { id: "resp_1", answer: "yes" } } };
      }
      if (call.url.includes("/agent-triggers/")) return { ok: true };
      return { results: [] };
    }, calls),
  );
  const connector = new AwarenessConnector(
    client,
    {
      async createTask() {
        return { id: "task_answer" };
      },
      async getTask() {
        if (!answered) {
          return { id: "task_answer", status: "waiting_input", question: "Proceed?" };
        }
        return { id: "task_answer", status: "succeeded", result: "finished" };
      },
      async answer() {
        answerAttempts += 1;
        if (answerAttempts === 1) throw new Error("temporary failure");
        answered = true;
        return { ok: true };
      },
    },
    "u-owner",
    { logger: { log: () => undefined, warn: () => undefined }, pollTaskMs: 1 },
  );
  await connector.pollOnce();
  await connector.whenIdle();
  assert.equal(answerAttempts, 2);
  const result = calls.find((call) => call.url.endsWith("/agent-triggers/trg_answer/result"));
  assert.ok(result);
  assert.equal((result.body as { status: string }).status, "done");
});
