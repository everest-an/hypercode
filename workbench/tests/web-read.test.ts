import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth } from "../apps/server/src/auth.ts";
import { BrowserService } from "../apps/server/src/browser.ts";
import { Files } from "../apps/server/src/files.ts";
import { extractReadableHtml, readPublicPage } from "../apps/server/src/web-read.ts";
import { browserFixture } from "./helpers/browser.ts";

const articleHtml = `<!doctype html>
<html>
  <head>
    <title>  A &amp; B   Example  </title>
    <style>.hidden { color: red }</style>
    <script>window.secret = "not readable text";</script>
  </head>
  <body>
    <nav>Skip navigation chrome</nav>
    <main>
      <h1>Main heading</h1>
      <p>Hello <strong>world</strong> from the readable page.</p>
      <ul><li>First item</li><li>Second item</li></ul>
      <img alt="Diagram" src="/diagram.png" />
    </main>
    <footer>Footer chrome</footer>
  </body>
</html>`;

test("extractReadableHtml keeps title and readable body text without scripts or chrome", () => {
  const page = extractReadableHtml(articleHtml);
  assert.equal(page.title, "A & B Example");
  assert.match(page.text, /Main heading/);
  assert.match(page.text, /Hello world from the readable page\./);
  assert.match(page.text, /• First item/);
  assert.doesNotMatch(page.text, /window\.secret|Skip navigation chrome|Footer chrome/);
  assert.equal(page.truncated, false);
  assert.equal(extractReadableHtml("<p>abcdefghij</p>", 5).truncated, true);
});

test("readPublicPage rejects localhost and private destinations", async () => {
  await assert.rejects(readPublicPage("http://127.0.0.1/", undefined, { cacheTtlMs: 0 }), /public/);
  await assert.rejects(readPublicPage("http://localhost/", undefined, { cacheTtlMs: 0 }), /public/);
  await assert.rejects(
    readPublicPage("https://internal.example/", undefined, {
      cacheTtlMs: 0,
      lookup: async () => [{ address: "10.0.0.4", family: 4 }],
    }),
    /public/,
  );
  await assert.rejects(readPublicPage("file:///etc/passwd", undefined, { cacheTtlMs: 0 }), /public/);
});

test("chat browser tries HTTP-first reads and falls back to the worker on failure", async (t) => {
  const calls: string[] = [];
  const { db, config } = await browserFixture(t, (path, body) => {
    calls.push(path);
    return {
      data: path.endsWith("/read")
        ? { url: "https://example.org/final", title: "Browser page", text: "from worker", truncated: false }
        : { id: body.id, title: "Opened", url: body.url, status: "active", updatedAt: new Date().toISOString() },
    };
  });
  const auth = new Auth(db, config, "test-signing-key");
  const files = new Files(db, config, auth);
  let fail = false;
  const fastConfig = { ...config, browseHttpFirst: true };
  const service = new BrowserService(db, fastConfig, auth, files, Date.now, {
    webReader: async (url) => {
      if (fail) throw new Error("thin page");
      return {
        url: `${url}?http=1`,
        title: "HTTP page",
        text: "fast page text",
        truncated: false,
        mode: "http",
      };
    },
  });
  const fast = await service.observeForThread("owner", "thread", "https://example.org/page");
  assert.deepEqual(fast, {
    url: "https://example.org/page?http=1",
    title: "HTTP page",
    text: "fast page text",
    truncated: false,
    mode: "http",
  });
  assert.deepEqual(calls, []);
  assert.equal((await db.list("owner", "browsers")).length, 0);

  fail = true;
  const fallback = await service.observeForThread("owner", "thread", "https://example.org/page");
  assert.match(String(fallback.sessionId), /^[a-f0-9-]{36}$/);
  assert.equal(fallback.mode, undefined);
  assert.equal(fallback.text, "from worker");
  assert.deepEqual(calls, ["/sessions", `/sessions/${fallback.sessionId}/read`]);
});
