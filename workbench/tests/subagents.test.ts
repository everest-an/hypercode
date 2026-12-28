import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { parseBingRss } from "../apps/server/src/web-search.ts";
import { modelFixture } from "./helpers/model.ts";

test("Bing RSS parser extracts clean, deduplicated web results", () => {
  const xml = `<?xml version="1.0"?><rss><channel><item>
    <title><![CDATA[HyperCode &amp; Agents]]></title>
    <link>https://example.com/a?x=1&amp;y=2</link>
    <description>Useful &lt;b&gt;summary&lt;/b&gt; &#39;quoted&#39;</description>
  </item><item>
    <title>Duplicate</title>
    <link>https://example.com/a?x=1&amp;y=2</link>
    <description>Duplicate URL should be skipped</description>
  </item><item>
    <title>Second</title>
    <link>https://example.com/b</link>
    <description>Second result</description>
  </item><item>
    <title>Bad</title>
    <link>javascript:alert(1)</link>
    <description>Should be skipped</description>
  </item></channel></rss>`;
  const results = parseBingRss(xml, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, "HyperCode & Agents");
  assert.equal(results[0].url, "https://example.com/a?x=1&y=2");
  assert.match(results[0].snippet, /Useful summary 'quoted'/);
  assert.equal(results[1].url, "https://example.com/b");
});

test("long tasks run up to 6 read-only subagents in parallel and persist their findings", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-subagents-"));
  const db = await createStore();
  let active = 0;
  let maxActive = 0;
  const { requests } = await modelFixture(t, async (index) => {
    if (index === 0)
      return {
        name: "run_subagents",
        arguments: {
          tasks: [
            { id: "alpha", title: "Alpha research", prompt: "Research alpha." },
            {
              id: "beta",
              title: "Beta research",
              prompt: "Research beta.",
              urls: ["https://example.com/seed"],
            },
          ],
        },
      };
    if (index === 1 || index === 2) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 120));
      active -= 1;
      return { text: `Finding ${index}: https://example.com/${index}` };
    }
    if (index === 3)
      return {
        name: "finish_task",
        arguments: { summary: "Combined findings from both subagents." },
      };
    return undefined;
  });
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
      prompt: "Research alpha and beta and write a combined brief.",
    });
    await server.agent.worker.tick();
    const result = await server.agent.detail("owner", task.id);
    assert.equal(result.task.status, "succeeded", result.task.error ?? result.task.question);
    assert.equal(result.task.result, "Combined findings from both subagents.");
    assert.ok(maxActive >= 2, `expected parallel subagent requests, saw maxActive=${maxActive}`);
    const runs = result.task.state.subagentRuns as {
      results: { id: string; status: string; summary: string }[];
    }[];
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0]?.results.map((entry) => entry.id).sort(), ["alpha", "beta"]);
    assert.ok(runs[0]?.results.every((entry) => entry.status === "succeeded"));
    assert.ok(runs[0]?.results.every((entry) => /Finding/.test(entry.summary)));
    assert.ok(
      result.events.some((event) => event.title === "Subagent started: Alpha research"),
    );
    assert.ok(
      result.events.some((event) => event.title === "Subagent completed: Beta research"),
    );
    assert.ok(requests[0].body.includes('"name":"run_subagents"'));
    const subagentRequest = requests[1].body;
    assert.ok(subagentRequest.includes('"name":"web_search"'));
    assert.ok(subagentRequest.includes('"name":"read_web"'));
    assert.ok(subagentRequest.includes('"name":"read_workspace"'));
    assert.ok(!subagentRequest.includes('"name":"prepare_email"'));
    assert.ok(!subagentRequest.includes('"name":"publish_site"'));
    assert.ok(!subagentRequest.includes('"name":"write_computer_file"'));
    assert.ok(subagentRequest.includes("Overall goal:"));
    assert.ok(requests.some((request) => request.body.includes("Research beta.")));
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
