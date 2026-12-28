import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { GithubClient, GithubService } from "../apps/server/src/github.ts";
import { decryptSecret } from "../packages/integrations/src/vault.ts";

type RecordedCall = { url: string; method: string; headers: Record<string, string>; body: unknown };

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFetch(
  handler: (call: RecordedCall) => unknown | Promise<unknown>,
  calls: RecordedCall[],
) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const headers = Object.fromEntries(
      Object.entries((init?.headers as Record<string, string>) ?? {}),
    );
    let body: unknown;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    const call = { url, method, headers, body };
    calls.push(call);
    const result = await handler(call);
    if (result instanceof Response) return result;
    return json(result ?? {});
  }) as typeof fetch;
}

test("GitHub client creates a private repo, commits files atomically and updates branches", async () => {
  const calls: RecordedCall[] = [];
  let repoExists = false;
  let targetRefSha: string | undefined;
  let commitCount = 0;
  const fetchImpl = makeFetch((call) => {
    const path = new URL(call.url).pathname;
    if (call.method === "GET" && path === "/user") {
      return { login: "octo", name: "Octo Cat" };
    }
    if (call.method === "GET" && path === "/repos/octo/demo") {
      if (!repoExists) return json({ message: "Not Found" }, 404);
      return {
        name: "demo",
        full_name: "octo/demo",
        private: true,
        html_url: "https://github.com/octo/demo",
        default_branch: "main",
      };
    }
    if (call.method === "POST" && path === "/user/repos") {
      repoExists = true;
      return { ...(call.body as object), html_url: "https://github.com/octo/demo", default_branch: "main" };
    }
    if (call.method === "GET" && path === "/repos/octo/demo/git/ref/heads/main") {
      if (!targetRefSha) return json({ message: "Git Repository is empty." }, 409);
      return { ref: "refs/heads/main", object: { sha: targetRefSha } };
    }
    if (call.method === "GET" && path.startsWith("/repos/octo/demo/git/commits/")) {
      const sha = path.split("/").at(-1);
      return { sha, tree: { sha: `tree-for-${sha}` } };
    }
    if (call.method === "PUT" && path.startsWith("/repos/octo/demo/contents/")) {
      targetRefSha = "seed-commit";
      return { commit: { sha: "seed-commit" } };
    }
    if (call.method === "POST" && path === "/repos/octo/demo/git/blobs") {
      return { sha: `blob-${calls.filter((entry) => entry.url.endsWith("/git/blobs")).length}` };
    }
    if (call.method === "POST" && path === "/repos/octo/demo/git/trees") {
      return { sha: "tree-1" };
    }
    if (call.method === "POST" && path === "/repos/octo/demo/git/commits") {
      commitCount += 1;
      return { sha: `commit-${commitCount}` };
    }
    if (call.method === "POST" && path === "/repos/octo/demo/git/refs") {
      const body = call.body as { ref: string; sha: string };
      if (body.ref === "refs/heads/main") targetRefSha = body.sha;
      return { ref: body.ref, object: { sha: body.sha } };
    }
    if (call.method === "PATCH" && path === "/repos/octo/demo/git/refs/heads/main") {
      const body = call.body as { sha: string };
      targetRefSha = body.sha;
      return { ref: "refs/heads/main", object: { sha: body.sha } };
    }
    return json({ message: `unexpected ${call.method} ${path}` }, 404);
  }, calls);

  const client = new GithubClient(
    { apiBase: "https://api.github.test", token: "github_pat_test_token" },
    fetchImpl,
  );
  const first = await client.publishFiles({
    repo: "demo",
    message: "Initial site",
    files: [
      { path: "index.html", bytes: Buffer.from("<h1>Hello</h1>") },
      { path: "assets/app.js", bytes: Buffer.from("console.log('hi')") },
    ],
  });
  assert.equal(first.createdRepo, true);
  assert.equal(first.branch, "main");
  assert.equal(first.commit, "commit-1");
  assert.equal(first.url, "https://github.com/octo/demo");
  assert.equal(first.commitUrl, "https://github.com/octo/demo/commit/commit-1");
  assert.equal(first.files, 2);
  const createRepo = calls.find((call) => call.url.endsWith("/user/repos"));
  assert.deepEqual(createRepo?.body, {
    name: "demo",
    private: true,
    auto_init: false,
  });
  const seedCall = calls.find(
    (call) => call.method === "PUT" && call.url.includes("/contents/index.html"),
  );
  assert.ok(seedCall);
  assert.equal(
    Buffer.from((seedCall.body as { content: string }).content, "base64").toString(),
    "<h1>Hello</h1>",
  );
  const firstTree = calls.find((call) => call.url.endsWith("/git/trees"));
  const firstTreeBody = firstTree?.body as {
    base_tree?: string;
    tree: { path: string; sha: string; mode: string; type: string }[];
  };
  assert.equal(firstTreeBody.base_tree, "tree-for-seed-commit");
  assert.deepEqual(
    firstTreeBody.tree.map((entry) => entry.path),
    ["index.html", "assets/app.js"],
  );
  assert.ok(firstTreeBody.tree.every((entry) => entry.mode === "100644" && entry.type === "blob"));
  const firstCommit = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/git/commits"),
  );
  assert.deepEqual(firstCommit?.body, {
    message: "Initial site",
    tree: "tree-1",
    parents: ["seed-commit"],
  });
  const firstRef = calls.find(
    (call) => call.method === "PATCH" && call.url.endsWith("/git/refs/heads/main"),
  );
  assert.deepEqual(firstRef?.body, { sha: "commit-1", force: false });
  const blobs = calls.filter((call) => call.url.endsWith("/git/blobs"));
  assert.equal(blobs.length, 2);
  const blobPayloads = blobs.map((call) => {
    const body = call.body as { content: string; encoding: string };
    assert.equal(body.encoding, "base64");
    return Buffer.from(body.content, "base64").toString();
  });
  assert.deepEqual(blobPayloads.sort(), ["<h1>Hello</h1>", "console.log('hi')"]);

  const second = await client.publishFiles({
    repo: "demo",
    message: "Update site",
    files: [{ path: "index.html", bytes: Buffer.from("<h1>Updated</h1>") }],
  });
  assert.equal(second.createdRepo, false);
  assert.equal(second.commit, "commit-2");
  const treeCalls = calls.filter((call) => call.url.endsWith("/git/trees"));
  const secondTree = treeCalls[1]?.body as { base_tree?: string };
  assert.equal(secondTree.base_tree, "tree-for-commit-1");
  const commitCalls = calls.filter((call) => call.url.endsWith("/git/commits"));
  assert.deepEqual(commitCalls[1]?.body, {
    message: "Update site",
    tree: "tree-1",
    parents: ["commit-1"],
  });
  const patchRef = calls.filter((call) => call.method === "PATCH").at(-1);
  assert.ok(patchRef?.url.endsWith("/git/refs/heads/main"));
  assert.deepEqual(patchRef?.body, { sha: "commit-2", force: false });

  await client.publishFiles({
    repo: "demo",
    branch: "feature/new",
    message: "Fresh branch",
    replace: true,
    files: [{ path: "index.html", bytes: Buffer.from("<h1>Fresh</h1>") }],
  });
  const thirdTree = calls.filter((call) => call.url.endsWith("/git/trees"))[2]
    ?.body as { base_tree?: string };
  assert.equal(thirdTree.base_tree, undefined);
  const newBranchRef = calls.find(
    (call) =>
      call.method === "POST" &&
      call.url.endsWith("/git/refs") &&
      (call.body as { ref: string }).ref === "refs/heads/feature/new",
  );
  assert.ok(newBranchRef);
  assert.equal(calls[0].headers.Authorization, "Bearer github_pat_test_token");
});

test("GitHub service validates and encrypts tokens, reports status and disconnects", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-github-"));
  const db = await createStore();
  const encryptionKey = randomBytes(32).toString("base64");
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    encryptionKey,
    agentBackend: "sample",
    intelligenceApiKey: "test-project-key-never-sent",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  };
  const calls: RecordedCall[] = [];
  const fetchImpl = makeFetch((call) => {
    if (call.method === "GET" && call.url.endsWith("/user"))
      return { login: "octo", name: "Octo Cat" };
    return json({ message: "unexpected" }, 404);
  }, calls);
  const service = new GithubService(db, config, { fetchImpl });
  try {
    const initial = await service.status("owner");
    assert.equal(initial.connected, false);
    assert.equal(initial.state, "disconnected");

    const connected = await service.connect("owner", "github_pat_super_secret_token");
    assert.equal(connected.connected, true);
    assert.equal(connected.login, "octo");
    assert.equal(connected.name, "Octo Cat");
    assert.equal(connected.source, "stored");

    const stored = await db.get<{ secret?: string }>("owner", "credentials", "github");
    assert.ok(stored?.secret);
    assert.ok(!stored.secret.includes("github_pat_super_secret_token"));
    const decrypted = JSON.parse(decryptSecret(stored.secret, encryptionKey)) as {
      token: string;
      login: string;
    };
    assert.equal(decrypted.token, "github_pat_super_secret_token");
    assert.equal(decrypted.login, "octo");

    const client = await service.client("owner");
    assert.ok(client);
    const disconnected = await service.disconnect("owner");
    assert.equal(disconnected.connected, false);
    assert.equal(await db.get("owner", "credentials", "github"), null);
    assert.equal(await service.client("owner"), undefined);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitHub service supports local file credentials when no encryption key is configured", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-github-local-"));
  const db = await createStore();
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    intelligenceApiKey: "test-project-key-never-sent",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  };
  const fetchImpl = makeFetch((call) => {
    if (call.method === "GET" && call.url.endsWith("/user")) return { login: "local-user" };
    return json({ message: "unexpected" }, 404);
  }, []);
  const service = new GithubService(db, config, { fetchImpl });
  try {
    const connected = await service.connect("owner", "ghp_local_secret_token");
    assert.equal(connected.connected, true);
    assert.equal(connected.login, "local-user");
    const disconnected = await service.disconnect("owner");
    assert.equal(disconnected.connected, false);
    assert.equal(await service.client("owner"), undefined);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
