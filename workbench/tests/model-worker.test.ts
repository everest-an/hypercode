import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { createDemoModel, demoModel } from "../apps/server/src/demo/model.ts";
import { MdhubClient } from "../apps/server/src/mdhub.ts";
import type { ActionProposal } from "../packages/domain/src/index.ts";
import { browserFixture } from "./helpers/browser.ts";
import { fixture as computerFixture, ok } from "./helpers/computer.ts";
import { modelFixture } from "./helpers/model.ts";

test("CopilotKit model worker executes server tools and persists the confirmed outcome", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-"));
  const db = await createStore();
  const calls: { name: string; arguments: object }[] = [
    {
      name: "set_plan",
      arguments: { steps: ["Inspect available sources", "Save a practical plan"] },
    },
    { name: "read_workspace", arguments: { section: "files" } },
    {
      name: "run_computer_command",
      arguments: { operationId: "check-working-directory", command: "pwd", cwd: "/workspace" },
    },
    {
      name: "save_artifact",
      arguments: {
        kind: "plan",
        title: "Weekend plan",
        summary: "A walk and time to read",
        data: { steps: ["Take a walk", "Read for 30 minutes"] },
      },
    },
    { name: "finish_task", arguments: { summary: "Saved your weekend plan with two steps." } },
  ];
  const { requests } = await modelFixture(t, (index) => calls[index]);
  const server = await createApp(
    db,
    {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "model",
      intelligenceApiKey: "test-project-key-never-sent",
      model: "openai/fixture",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: [],
      computerEnabled: true,
    },
    { docker: computerFixture().runner },
  );
  try {
    const task = await server.agent.createTask("owner", {
      prompt: "Make a weekend plan",
      kind: "plan",
    });
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.error ?? result.task.question);
    assert.equal(result.task.result, "Saved your weekend plan with two steps.");
    assert.ok(result.artifacts.some((a) => a.title === "Weekend plan"));
    assert.ok(
      result.events.some((event) => event.title === "Read the authorized workspace sources"),
    );
    assert.ok(requests.length >= 4 && requests.length <= 6);
    assert.ok(requests.every((request) => request.path === "/v1/responses"));
    assert.ok(requests[0].body.includes('"name":"prepare_email"'));
    assert.ok(requests[0].body.includes('"name":"run_computer_command"'));
    assert.ok(
      requests.some(
        (request) => request.body.includes("succeeded") && request.body.includes("hello"),
      ),
    );
    const receipt = (await server.computer.snapshot("owner")).commands[0];
    assert.equal(receipt?.status, "succeeded");
    assert.equal(receipt?.cwd, `/workspace/tasks/${task.id}`);
    assert.ok(!requests[0].body.includes('"name":"approve"'));
    requests.length = 0;
    calls.splice(0, calls.length, {
      name: "prepare_event",
      arguments: {
        title: "Sample walk",
        start: "2026-10-10T10:00:00-07:00",
        end: "2026-10-10T11:00:00-07:00",
      },
    });
    const appointment = await server.agent.createTask("owner", {
      prompt: "Prepare a sample walk on my calendar",
    });
    await server.agent.worker.tick();
    const pending = await server.agent.getTask("owner", appointment.id);
    assert.equal(pending.status, "waiting_approval", pending.error ?? pending.question);
    assert.ok(pending.actionId);
    const proposal = await db.get<ActionProposal>("owner", "actions", pending.actionId);
    assert.ok(proposal);
    await server.actions.decide("owner", proposal.id, proposal.hash, "approve");
    requests.length = 0;
    calls.splice(0, calls.length, {
      name: "finish_task",
      arguments: { summary: "The reviewed sample event is on the calendar." },
    });
    await server.agent.worker.tick();
    const finished = await server.agent.getTask("owner", appointment.id);
    assert.equal(finished.status, "succeeded", finished.error ?? finished.question);
    assert.equal(finished.actionId, null);
    assert.ok(requests[0].body.includes("approvalResult"));
    assert.equal(
      (await db.list<ActionProposal>("owner", "actions")).filter((a) => a.taskId === appointment.id)
        .length,
      1,
    );
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the model worker keeps the text a model replies with when it calls no tool", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-text-"));
  const db = await createStore();
  const mock = createDemoModel({ latency: 0, firstByteDelay: 0 });
  await mock.start();
  const previousBase = process.env.OPENAI_BASE_URL;
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_BASE_URL = `${mock.url}/v1`;
  process.env.OPENAI_API_KEY = "local-demo-test";
  t.after(async () => {
    if (previousBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousBase;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    await mock.stop();
  });
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    intelligenceApiKey: "test-project-key-never-sent",
    model: demoModel,
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  });
  try {
    const task = await server.agent.createTask("owner", { prompt: "Plan my week" });
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "waiting_input");
    assert.match(String(result.task.state.lastUpdate), /awareness\.market deals board/);
    assert.ok(
      result.events.some(
        (event) =>
          event.title === "Agent update" && /awareness\.market deals board/.test(event.detail),
      ),
      "the reply is recorded in the task timeline",
    );
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("replaying a completed prepared action returns its receipt without reopening approval", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-replay-"));
  const db = await createStore();
  const draft = {
    title: "Sample walk",
    start: "2026-10-10T10:00:00-07:00",
    end: "2026-10-10T11:00:00-07:00",
  };
  let calls: ({ name: string; arguments: object } | undefined)[] = [
    { name: "prepare_event", arguments: draft },
  ];
  const { requests } = await modelFixture(t, (index) => calls[index]);
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    intelligenceApiKey: "test-project-key-never-sent",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  });
  try {
    const task = await server.agent.createTask("replay-owner", {
      prompt: "Put a sample walk on my calendar",
    });
    await server.agent.worker.tick();
    const pending = await server.agent.getTask("replay-owner", task.id);
    assert.equal(pending.status, "waiting_approval");
    assert.ok(pending.actionId);
    const proposal = await db.get<ActionProposal>("replay-owner", "actions", pending.actionId);
    assert.ok(proposal);
    const completed = await server.actions.decide(
      "replay-owner",
      proposal.id,
      proposal.hash,
      "approve",
    );
    assert.equal(completed.status, "succeeded");

    requests.length = 0;
    calls = [
      { name: "prepare_event", arguments: draft },
      { name: "finish_task", arguments: { summary: "The reviewed event is already complete." } },
    ];
    await server.agent.worker.tick();

    const finished = await server.agent.getTask("replay-owner", task.id);
    assert.equal(finished.status, "succeeded", finished.error ?? finished.question);
    assert.equal(finished.actionId, null);
    assert.equal(finished.state.approvalResult, completed.result);
    const actions = (await db.list<ActionProposal>("replay-owner", "actions")).filter(
      (action) => action.taskId === task.id,
    );
    assert.equal(actions.length, 1);
    assert.equal(actions[0].status, "succeeded");
    assert.ok(requests.some((request) => request.body.includes(String(completed.result))));
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser reads keep observation identity distinct while reusing one session", async (t) => {
  let currentUrl = "https://example.com/one";
  const sessionIds = new Set<string>();
  const browser = await browserFixture(t, (path, body) => {
    if (path === "/sessions") {
      const id = String(body.id);
      currentUrl = String(body.url);
      sessionIds.add(id);
      return {
        data: {
          id,
          title: currentUrl,
          url: currentUrl,
          status: "active",
          updatedAt: new Date().toISOString(),
        },
      };
    }
    if (path.endsWith("/read")) {
      return {
        data: {
          url: currentUrl,
          title: currentUrl.endsWith("/one") ? "Source one" : "Source two",
          text: `Evidence from ${currentUrl}`,
          truncated: false,
        },
      };
    }
    throw new Error(`Unexpected browser path: ${path}`);
  });
  const calls: { name: string; arguments: object }[] = [
    { name: "read_web", arguments: { url: "https://example.com/one" } },
    { name: "read_web", arguments: { url: "https://example.com/two" } },
    { name: "finish_task", arguments: { summary: "Compared both public sources." } },
  ];
  await modelFixture(t, (index) => calls[index]);
  const app = await createApp(browser.db, {
    ...browser.config,
    agentBackend: "model",
    model: "openai/fixture",
  });
  t.after(() => app.agent.stop());

  const task = await app.agent.createTask("owner", {
    prompt: "Read both public sources and compare them.",
  });
  await app.agent.worker.tick();

  const saved = await app.agent.getTask("owner", task.id);
  assert.equal(saved.status, "succeeded", saved.error ?? saved.question);
  const webEvidence = saved.evidence.filter((item) => item.kind === "web");
  assert.equal(webEvidence.length, 2);
  assert.deepEqual(
    webEvidence.map((item) => item.url),
    ["https://example.com/one", "https://example.com/two"],
  );
  assert.equal(sessionIds.size, 1, "both reads should reuse the same browser session");
  assert.equal(new Set(webEvidence.map((item) => item.id)).size, 2);
});

test("long task pauses for browser sign-in and resumes with the same signed-in profile", async (t) => {
  let readCount = 0;
  const sessionIds = new Set<string>();
  const browser = await browserFixture(t, (path, body) => {
    if (path === "/sessions") {
      const id = String(body.id);
      sessionIds.add(id);
      return {
        data: {
          id,
          title: readCount ? "Account" : "Sign in",
          url: String(body.url),
          status: "active",
          updatedAt: new Date().toISOString(),
        },
      };
    }
    if (path.endsWith("/read")) {
      readCount += 1;
      return {
        data: readCount === 1
          ? {
              url: "https://example.org/login",
              title: "Sign in",
              text: "Sign in to continue",
              truncated: false,
              loginRequired: true,
            }
          : {
              url: "https://example.org/account",
              title: "Account",
              text: "Private account page",
              truncated: false,
              loginRequired: false,
            },
      };
    }
    throw new Error(`Unexpected browser path: ${path}`);
  });
  const calls: { name: string; arguments: object }[] = [
    { name: "read_web", arguments: { url: "https://example.org/account" } },
  ];
  const { requests } = await modelFixture(t, (index) => calls[index]);
  const app = await createApp(browser.db, {
    ...browser.config,
    agentBackend: "model",
    model: "openai/fixture",
  });
  t.after(() => app.agent.stop());

  const task = await app.agent.createTask("owner", {
    prompt: "Read my private account page and summarize it.",
  });
  await app.agent.worker.tick();
  const waiting = await app.agent.getTask("owner", task.id);
  assert.equal(waiting.status, "waiting_input");
  assert.match(String(waiting.question), /Sign-in required/);
  assert.equal(waiting.state.pendingBrowserSignIn, true);
  assert.ok(typeof waiting.state.browserId === "string");
  assert.equal(sessionIds.size, 1);

  await app.agent.answer("owner", task.id, "continue");
  requests.length = 0;
  calls.splice(0, calls.length, {
    name: "read_web",
    arguments: { url: "https://example.org/account" },
  }, {
    name: "finish_task",
    arguments: { summary: "Summarized the signed-in account page." },
  });
  await app.agent.worker.tick();
  const finished = await app.agent.detail("owner", task.id);
  assert.equal(finished.task.status, "succeeded", finished.task.error ?? finished.task.question);
  assert.equal(finished.task.state.pendingBrowserSignIn, undefined);
  assert.equal(sessionIds.size, 1, "resume reuses the same task browser profile");
  assert.ok(
    finished.task.evidence.some(
      (item) => item.kind === "web" && item.url === "https://example.org/account",
    ),
  );
  assert.ok(requests.some((request) => request.body.includes("pendingBrowserSignIn")));
});

test("long tasks track plan steps, durable notes and a verification pass", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-plan-"));
  const db = await createStore();
  const calls: { name: string; arguments: object }[] = [
    {
      name: "set_plan",
      arguments: { steps: ["Collect facts", "Prepare answer"] },
    },
    {
      name: "update_plan_step",
      arguments: { stepId: "0", status: "succeeded", detail: "Collected the facts" },
    },
    {
      name: "save_task_note",
      arguments: { key: "outcome", text: "Keep this durable fact" },
    },
    {
      name: "verify_result",
      arguments: {
        passed: true,
        checks: ["Answer matches the request", "No missing facts"],
      },
    },
    {
      name: "finish_task",
      arguments: { summary: "Done with verified answer." },
    },
  ];
  await modelFixture(t, (index) => calls[index]);
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    intelligenceApiKey: "test-project-key-never-sent",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  });
  try {
    const task = await server.agent.createTask("owner", {
      prompt: "Collect the facts and return a verified answer.",
    });
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.error ?? result.task.question);
    assert.equal(result.task.plan[0]?.status, "succeeded");
    assert.equal(result.task.plan[0]?.detail, "Collected the facts");
    const notes = result.task.state.notes as { key: string; text: string }[];
    assert.equal(notes[0]?.key, "outcome");
    assert.equal(notes[0]?.text, "Keep this durable fact");
    const verification = result.task.state.verification as { passed: boolean; checks: string[] };
    assert.equal(verification.passed, true);
    assert.equal(verification.checks.length, 2);
    assert.ok(result.events.some((event) => event.title === "Verification passed"));
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("task-scoped computer workspaces support git snapshot and restore tools", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-snapshot-"));
  const db = await createStore();
  const calls: { name: string; arguments: object }[] = [
    {
      name: "snapshot_computer_workspace",
      arguments: { message: "before risky edit" },
    },
    {
      name: "restore_computer_workspace",
      arguments: { commit: "abc1234" },
    },
    {
      name: "finish_task",
      arguments: { summary: "Snapshotted and restored." },
    },
  ];
  await modelFixture(t, (index) => calls[index]);
  const runner = computerFixture({ command: async () => ok("abc1234\n") });
  const server = await createApp(
    db,
    {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "model",
      intelligenceApiKey: "test-project-key-never-sent",
      model: "openai/fixture",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: [],
      computerEnabled: true,
    },
    { docker: runner.runner },
  );
  try {
    const task = await server.agent.createTask("owner", {
      prompt: "Snapshot the workspace, restore it, and finish.",
    });
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.error ?? result.task.question);
    const commands = (await server.computer.snapshot("owner")).commands;
    const snapshot = commands.find((command) => command.command.includes("git commit"));
    const restore = commands.find((command) => command.command.includes("git reset --hard"));
    assert.ok(snapshot, "snapshot command ran");
    assert.ok(restore, "restore command ran");
    assert.equal(snapshot.cwd, `/workspace/tasks/${task.id}`);
    assert.equal(restore.cwd, `/workspace/tasks/${task.id}`);
    assert.match(snapshot.command, /before risky edit/);
    assert.match(restore.command, /abc1234/);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("long tasks save documents to MDHUB and publish code to GitHub by default", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-publish-"));
  const db = await createStore();
  const calls: { name: string; arguments: object }[] = [
    {
      name: "mdhub_create_doc",
      arguments: { title: "Quarterly report", path: "/workspace/report.md" },
    },
    {
      name: "github_publish_repo",
      arguments: {
        path: "/workspace/site",
        repo: "demo-site",
        message: "Publish demo site",
      },
    },
    {
      name: "finish_task",
      arguments: { summary: "Saved the report to MDHUB and code to GitHub." },
    },
  ];
  const { requests } = await modelFixture(t, (index) => calls[index]);

  const files: Record<string, string> = {};
  const runner = computerFixture({ files }).runner;
  const githubCalls: { url: string; method: string; body: unknown }[] = [];
  let repoExists = false;
  const githubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    githubCalls.push({ url, method, body });
    const respond = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (method === "GET" && path === "/user") return respond({ login: "octo", name: "Octo" });
    if (method === "GET" && path === "/repos/octo/demo-site")
      return repoExists
        ? respond({
            name: "demo-site",
            full_name: "octo/demo-site",
            html_url: "https://github.com/octo/demo-site",
            default_branch: "main",
            private: true,
          })
        : respond({ message: "Not Found" }, 404);
    if (method === "POST" && path === "/user/repos") {
      repoExists = true;
      return respond({
        name: "demo-site",
        full_name: "octo/demo-site",
        html_url: "https://github.com/octo/demo-site",
        default_branch: "main",
        private: (body as { private?: boolean }).private,
      });
    }
    if (method === "GET" && path.includes("/git/ref/heads/"))
      return respond({ message: "Not Found" }, 404);
    if (method === "PUT" && path.includes("/contents/index.html"))
      return respond({ commit: { sha: "seed-1" } });
    if (method === "GET" && path.endsWith("/git/commits/seed-1"))
      return respond({ sha: "seed-1", tree: { sha: "tree-seed" } });
    if (method === "POST" && path.endsWith("/git/blobs")) return respond({ sha: "blob-1" });
    if (method === "POST" && path.endsWith("/git/trees")) return respond({ sha: "tree-1" });
    if (method === "POST" && path.endsWith("/git/commits")) return respond({ sha: "commit-1" });
    if (method === "PATCH" && path.includes("/git/refs/heads/")) return respond({ ok: true });
    if (method === "POST" && path.endsWith("/git/refs")) return respond({ ok: true });
    return respond({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  const mdhubCalls: { url: string; method: string; body: unknown }[] = [];
  const mdhubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    mdhubCalls.push({ url, method, body });
    return new Response(
      JSON.stringify({ doc: { id: "doc_1", title: "Quarterly report", status: "draft" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const server = await createApp(
    db,
    {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "model",
      intelligenceApiKey: "test-project-key-never-sent",
      model: "openai/fixture",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: [],
      computerEnabled: true,
      encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    },
    { docker: runner, githubFetch },
  );
  try {
    const task = await server.agent.createTask("owner", {
      prompt: "Write a quarterly report and publish the site source.",
    });
    files[`/workspace/tasks/${task.id}/report.md`] = "# Quarterly report\n\nFindings.";
    files[`/workspace/tasks/${task.id}/site/index.html`] = "<h1>Demo</h1>";
    files[`/workspace/tasks/${task.id}/site/assets/app.js`] = "console.log('demo')";
    assert.ok(server.agent.github);
    await server.agent.github.connect("owner", "github_pat_model_test");
    server.agent.setMdhub(
      "owner",
      new MdhubClient(
        { apiBase: "https://mdhub.test", token: "mdhub_pat_model_test", pollIntervalSec: 10 },
        mdhubFetch,
      ),
    );
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.error ?? result.task.question);
    assert.equal(result.task.state.mdhubDocId, "doc_1");
    assert.equal(result.task.state.mdhubDocTitle, "Quarterly report");
    assert.equal(result.task.state.githubRepoUrl, "https://github.com/octo/demo-site");
    assert.equal(
      result.task.state.githubCommitUrl,
      "https://github.com/octo/demo-site/commit/commit-1",
    );
    const docCall = mdhubCalls.find((call) => call.method === "POST");
    assert.deepEqual(docCall?.body, {
      title: "Quarterly report",
      markdown: "# Quarterly report\n\nFindings.",
    });
    const repoCall = githubCalls.find((call) => call.url.endsWith("/user/repos"));
    assert.deepEqual(repoCall?.body, { name: "demo-site", private: true, auto_init: false });
    const treeCall = githubCalls.find((call) => call.url.endsWith("/git/trees"));
    assert.deepEqual(
      (treeCall?.body as { tree: { path: string }[] }).tree.map((entry) => entry.path).sort(),
      ["assets/app.js", "index.html"],
    );
    assert.ok(requests[0].body.includes('"name":"mdhub_create_doc"'));
    assert.ok(requests[0].body.includes('"name":"github_publish_repo"'));
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("long tasks load an existing site, edit it, publish a new version and sync GitHub", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-site-edit-"));
  const db = await createStore();
  const calls: { name: string; arguments: object }[] = [
    { name: "site_list", arguments: {} },
    { name: "load_site", arguments: { site: "iter-demo", path: "/workspace/site" } },
    {
      name: "write_computer_file",
      arguments: { path: "/workspace/site/index.html", text: "<h1>Version 2</h1>" },
    },
    {
      name: "publish_site",
      arguments: { path: "/workspace/site", name: "iter-demo", note: "Version 2 blue" },
    },
    { name: "finish_task", arguments: { summary: "Published version 2 and synced GitHub." } },
  ];
  const { requests } = await modelFixture(t, (index) => calls[index]);
  const files: Record<string, string> = {};
  const runner = computerFixture({ files }).runner;
  const githubCalls: { url: string; method: string; body: unknown }[] = [];
  const githubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    githubCalls.push({ url, method, body });
    const respond = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (method === "GET" && path === "/user") return respond({ login: "octo" });
    if (method === "GET" && path === "/repos/octo/iter-demo")
      return respond({ message: "Not Found" }, 404);
    if (method === "POST" && path === "/user/repos")
      return respond({
        name: "iter-demo",
        full_name: "octo/iter-demo",
        html_url: "https://github.com/octo/iter-demo",
        default_branch: "main",
        private: true,
      });
    if (method === "GET" && path.includes("/git/ref/heads/"))
      return respond({ message: "Git Repository is empty." }, 409);
    if (method === "PUT" && path.includes("/contents/index.html"))
      return respond({ commit: { sha: "seed-1" } });
    if (method === "GET" && path.endsWith("/git/commits/seed-1"))
      return respond({ sha: "seed-1", tree: { sha: "tree-seed" } });
    if (method === "POST" && path.endsWith("/git/blobs")) return respond({ sha: "blob-1" });
    if (method === "POST" && path.endsWith("/git/trees")) return respond({ sha: "tree-1" });
    if (method === "POST" && path.endsWith("/git/commits")) return respond({ sha: "commit-1" });
    if (method === "PATCH" && path.includes("/git/refs/heads/")) return respond({ ok: true });
    if (method === "POST" && path.endsWith("/git/refs")) return respond({ ok: true });
    return respond({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;

  const server = await createApp(
    db,
    {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "model",
      intelligenceApiKey: "test-project-key-never-sent",
      model: "openai/fixture",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: [],
      computerEnabled: true,
      encryptionKey: Buffer.alloc(32, 9).toString("base64"),
    },
    { docker: runner, githubFetch },
  );
  try {
    const first = await server.agent.sites?.publish("owner", {
      name: "iter-demo",
      note: "Version 1",
      files: [{ path: "index.html", bytes: Buffer.from("<h1>Version 1</h1>") }],
    });
    assert.ok(first);
    const task = await server.agent.createTask("owner", {
      prompt: "Change the heading on the iter-demo site and publish a new version.",
    });
    assert.ok(server.agent.github);
    await server.agent.github.connect("owner", "github_pat_site_edit");
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.error ?? result.task.question);
    assert.equal(result.task.state.siteId, first.id);
    const site = await server.agent.sites?.get("owner", first.id);
    assert.equal(site?.versions.length, 2);
    assert.equal(site?.versions[0].note, "Version 2 blue");
    assert.equal(site?.versions[0].changes?.filesChanged, 1);
    assert.equal(site?.versions[0].changes?.filesModified, 1);
    assert.equal(site?.versions[0].changes?.additions, 1);
    assert.equal(site?.versions[0].changes?.deletions, 1);
    assert.equal(site?.versions[0].github?.repo, "octo/iter-demo");
    assert.equal(site?.versions[0].github?.commit, "commit-1");
    assert.equal(result.task.state.githubRepoUrl, "https://github.com/octo/iter-demo");
    const source = await server.agent.sites?.source("owner", first.id);
    assert.equal(Buffer.from(source?.files[0]?.bytes ?? []).toString(), "<h1>Version 2</h1>");
    const patchRef = githubCalls.find((call) => call.method === "PATCH");
    assert.ok(patchRef?.url.includes("/repos/octo/iter-demo/git/refs/heads/main"));
    const treeCall = githubCalls.find((call) => call.url.endsWith("/git/trees"));
    assert.deepEqual(
      (treeCall?.body as { tree: { path: string }[] }).tree.map((entry) => entry.path),
      ["index.html"],
    );
    assert.ok(requests[0].body.includes('"name":"load_site"'));
    assert.ok(requests[0].body.includes('"name":"publish_site"'));
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cloud trigger task treats a text-only model reply as the result instead of waiting", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-trigger-text-"));
  const db = await createStore();
  const mock = createDemoModel({ latency: 0, firstByteDelay: 0 });
  await mock.start();
  const previousBase = process.env.OPENAI_BASE_URL;
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_BASE_URL = `${mock.url}/v1`;
  process.env.OPENAI_API_KEY = "local-demo-test";
  t.after(async () => {
    if (previousBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousBase;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    await mock.stop();
  });
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    intelligenceApiKey: "test-project-key-never-sent",
    model: demoModel,
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  });
  try {
    const task = await server.agent.createTask("owner", {
      prompt: "Reply with a short status",
      input: { awareness_trigger_id: "trg_test" },
    });
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.question ?? result.task.error ?? "");
    assert.match(String(result.task.result), /awareness\.market deals board/);
    assert.ok(result.task.artifactIds.length >= 1, "text completion still saves a report artifact");
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("AgentService exposes decideAction for Awareness approval decisions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-model-decide-"));
  const db = await createStore();
  const draft = {
    title: "Sample walk",
    start: "2026-10-10T10:00:00-07:00",
    end: "2026-10-10T11:00:00-07:00",
  };
  const calls: { name: string; arguments: object }[] = [
    { name: "prepare_event", arguments: draft },
  ];
  await modelFixture(t, (index) => calls[index]);
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    intelligenceApiKey: "test-project-key-never-sent",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  });
  try {
    const task = await server.agent.createTask("owner-decide", {
      prompt: "Put a sample walk on my calendar",
    });
    await server.agent.worker.tick();
    const pending = await server.agent.getTask("owner-decide", task.id);
    assert.equal(pending.status, "waiting_approval");
    assert.equal(typeof server.agent.decideAction, "function");
    const denied = await server.agent.decideAction("owner-decide", task.id, "deny");
    assert.equal(denied.status, "denied");
    await server.agent.worker.tick();
    const failed = await server.agent.getTask("owner-decide", task.id);
    assert.equal(failed.status, "failed");
    assert.match(String(failed.error), /denied|Reviewed action/i);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
