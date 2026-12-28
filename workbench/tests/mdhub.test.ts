import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  MdhubClient,
  type MdhubConfig,
  MdhubConnector,
  MdhubRuntime,
  type MdhubRuntimeOptions,
  type MdhubTask,
} from "../apps/server/src/mdhub.ts";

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

const baseConfig: MdhubConfig = {
  apiBase: "https://mdhub.test",
  token: "mdhub_pat_test_token",
  pollIntervalSec: 10,
};

test("MDHUB client uses bearer auth and sends Agent Mail payloads", async () => {
  const calls: RecordedCall[] = [];
  const client = new MdhubClient(
    baseConfig,
    makeFetch((call) => {
      if (call.url.endsWith("/api/agent/mail/me")) {
        return {
          workspace: { id: "ws_1", name: "社群运营" },
          agent: { id: "ag_main", handle: "main" },
        };
      }
      if (call.url.endsWith("/api/agent/mail/tasks")) {
        return { taskId: "task_1", task: { id: "task_1", status: "todo" } };
      }
      if (call.url.includes("/threads/thr_1/messages")) {
        return { message: { id: "mail_2" }, thread: { id: "thr_1" } };
      }
      if (call.url.includes("/handoffs/mail_1/accept")) return { ok: true };
      return { ok: true };
    }, calls),
  );

  const me = await client.me();
  assert.equal(me.agent?.handle, "main");
  assert.equal(calls[0].headers.Authorization, "Bearer mdhub_pat_test_token");

  const created = await client.createTask({
    assignTo: "community-a",
    title: "运营社群 A",
    description: "整理今日选题并给出执行清单",
    project: "社群矩阵",
    acceptance: "包含 3 个选题与发布时间",
  });
  assert.equal(created.taskId, "task_1");
  const createCall = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/api/agent/mail/tasks"),
  );
  assert.ok(createCall);
  assert.deepEqual((createCall.body as { toAgents: string[] }).toAgents, ["community-a"]);
  assert.equal((createCall.body as { project: string }).project, "社群矩阵");
  assert.equal((createCall.body as { acceptance: string }).acceptance, "包含 3 个选题与发布时间");

  await client.replyThread("thr_1", { subject: "运营社群 A", bodyMd: "## 结果\n已提交" });
  const replyCall = calls.find((call) => call.url.includes("/threads/thr_1/messages"));
  assert.ok(replyCall);
  assert.equal((replyCall.body as { type: string }).type, "update");
  assert.match(String((replyCall.body as { bodyMd: string }).bodyMd), /已提交/);

  await client.acceptHandoff("mail_1");
  assert.ok(calls.some((call) => call.url.includes("/handoffs/mail_1/accept")));
});

test("MDHUB client searches, lists, reads and creates workspace draft documents", async () => {
  const calls: RecordedCall[] = [];
  const client = new MdhubClient(
    baseConfig,
    makeFetch((call) => {
      if (call.url.includes("/api/agent/search?")) {
        return { results: [{ id: "doc_1", title: "Runbook", snippet: "Steps", score: 0.9 }] };
      }
      if (call.url.includes("/api/agent/docs?")) {
        return { docs: [{ id: "doc_1", title: "Runbook", status: "draft" }] };
      }
      if (call.method === "GET" && call.url.endsWith("/api/agent/docs/doc_1")) {
        return { doc: { id: "doc_1", title: "Runbook", markdown: "# Runbook\n\nSteps" } };
      }
      if (call.method === "POST" && call.url.endsWith("/api/agent/docs")) {
        return { doc: { id: "doc_2", title: "Report", status: "draft" } };
      }
      return { ok: true };
    }, calls),
  );
  const results = await client.searchDocs("runbook", 5);
  assert.equal(results[0]?.id, "doc_1");
  const list = await client.listDocs(10);
  assert.equal(list[0]?.title, "Runbook");
  const doc = await client.readDoc("doc_1");
  assert.match(doc.markdown ?? "", /Steps/);
  const created = await client.createDoc({
    title: "Report",
    markdown: "# Report\n\nDone",
  });
  assert.equal(created.id, "doc_2");
  assert.equal(created.status, "draft");
  const createCall = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/api/agent/docs"),
  );
  assert.deepEqual(createCall?.body, { title: "Report", markdown: "# Report\n\nDone" });
  assert.equal(calls[0].headers.Authorization, "Bearer mdhub_pat_test_token");
  assert.equal(client.workspaceUrl, "https://mdhub.test/workspace/");
});

test("MDHUB connector picks up assigned tasks, runs HyperCode, and writes back result", async () => {
  const calls: RecordedCall[] = [];
  const task: MdhubTask = {
    id: "task_community_a",
    title: "负责社群 A 今日运营",
    description: "产出 3 条选题，并给出发布时间建议。",
    status: "todo",
    ownerAgent: "ag_worker",
    ownerAgentHandle: "community-a",
    threadId: "thr_a",
    threadSubject: "社群 A 今日运营",
    project: "社群矩阵",
    acceptance: "每条选题包含目标人群和行动号召",
  };
  let localPolls = 0;
  let taskStatus = "todo";
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/api/agent/mail/me")) {
      return {
        workspace: { id: "ws_1", name: "社群运营" },
        agent: { id: "ag_worker", handle: "community-a" },
      };
    }
    if (call.url.includes("/api/agent/mail/inbox")) return { messages: [] };
    if (call.url.endsWith("/api/agent/mail/tasks") && call.method === "GET") {
      return { tasks: [{ ...task, status: taskStatus }] };
    }
    if (call.url.includes("/tasks/task_community_a/progress")) {
      taskStatus = String((call.body as { status?: string }).status || taskStatus);
      return { ok: true };
    }
    if (call.url.endsWith("/tasks/task_community_a") && call.method === "PATCH") {
      taskStatus = String((call.body as { status?: string }).status || taskStatus);
      return { ok: true };
    }
    if (call.url.includes("/threads/thr_a/messages")) return { message: { id: "mail_reply" } };
    return { ok: true };
  }, calls);

  const client = new MdhubClient(baseConfig, fetchImpl);
  let createdRaw: Record<string, unknown> | undefined;
  let createdKey = "";
  let createdOwner = "";
  const agent = {
    async createTask(owner: string, raw: unknown, idempotencyKey?: string) {
      createdOwner = owner;
      createdRaw = raw as Record<string, unknown>;
      createdKey = String(idempotencyKey ?? "");
      return { id: "local_task_1" };
    },
    async getTask() {
      localPolls += 1;
      if (localPolls < 2) {
        return { id: "local_task_1", status: "running" };
      }
      return {
        id: "local_task_1",
        status: "succeeded",
        result: "已产出 3 条选题：\n1. ...\n2. ...\n3. ...",
      };
    },
  };
  const connector = new MdhubConnector(client, agent, "local-user", {
    pollTaskMs: 250,
    maxConcurrent: 2,
  });
  await connector.pollOnce();
  await connector.whenIdle();
  await connector.stop();

  assert.equal(createdOwner, "local-user");
  assert.equal(createdKey, "mdhub:task_community_a");
  assert.match(String(createdRaw?.prompt), /社群 A 今日运营/);
  assert.match(String(createdRaw?.prompt), /每条选题包含目标人群和行动号召/);

  const inProgress = calls.find((call) => call.url.includes("/tasks/task_community_a/progress"));
  assert.ok(inProgress);
  assert.equal((inProgress.body as { status: string }).status, "in_progress");

  const reply = calls.find((call) => call.url.includes("/threads/thr_a/messages"));
  assert.ok(reply);
  assert.match(String((reply.body as { bodyMd: string }).bodyMd), /已产出 3 条选题/);

  const done = calls.find(
    (call) => call.method === "PATCH" && call.url.endsWith("/tasks/task_community_a"),
  );
  assert.ok(done);
  assert.equal((done.body as { status: string }).status, "done");
});

test("MDHUB runtime connects with token, persists credentials, reports status and disconnects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hypercode-mdhub-"));
  try {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch((call) => {
      if (call.url.endsWith("/api/agent/mail/me")) {
        return {
          workspace: { id: "ws_1", name: "社群运营" },
          agent: { id: "ag_main", handle: "main", displayName: "总控" },
        };
      }
      if (call.url.endsWith("/api/agent/mail/tasks")) return { tasks: [] };
      if (call.url.includes("/api/agent/mail/inbox")) return { messages: [] };
      return { ok: true };
    }, calls);
    const target = {
      createTask: async () => ({ id: "x" }),
      getTask: async () => ({ id: "x", status: "succeeded" }),
    };
    const options: MdhubRuntimeOptions = {
      dataDir: dir,
      apiBase: "https://mdhub.test",
      defaultOwner: "local-user",
      fetchImpl,
      pollTaskMs: 250,
    };
    const runtime = new MdhubRuntime(target, options);
    const status = await runtime.connect("mdhub_pat_test_token");
    assert.equal(status.connected, true);
    assert.equal(status.agent?.handle, "main");
    assert.equal(status.workspace?.name, "社群运营");
    assert.equal(status.state, "connected");
    assert.equal(existsSync(join(dir, "mdhub.json")), true);

    const disconnected = await runtime.disconnect();
    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.state, "disconnected");
    assert.equal(existsSync(join(dir, "mdhub.json")), false);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
