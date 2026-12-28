import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Site, SiteDiff } from "../packages/domain/src/index.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { Sites } from "../apps/server/src/sites.ts";

test("sites publish multi-file versions, serve sandboxed previews and roll back", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-sites-"));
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
  const sites = new Sites(db, config);
  try {
    const first = await sites.publish("owner", {
      name: "demo",
      note: "first version",
      files: [
        { path: "index.html", bytes: Buffer.from("<!doctype html><h1>Version 1</h1><link rel=\"stylesheet\" href=\"./assets/app.css\">") },
        { path: "assets/app.css", bytes: Buffer.from("body { color: teal; }") },
      ],
    });
    assert.equal(first.name, "demo");
    assert.ok(first.previewUrl?.endsWith("/index.html"));
    assert.equal(first.versions[0].changes?.filesAdded, 2);
    assert.equal(first.versions[0].changes?.filesChanged, 2);
    const firstToken = first.versions[0].previewToken;

    const html = await sites.preview(firstToken, "index.html");
    assert.equal(html?.file.mimeType, "text/html");
    assert.match(Buffer.from(html?.bytes ?? []).toString(), /Version 1/);
    const css = await sites.preview(firstToken, "assets/app.css");
    assert.equal(css?.file.mimeType, "text/css");
    assert.match(Buffer.from(css?.bytes ?? []).toString(), /teal/);

    const second = await sites.publish("owner", {
      name: "demo",
      note: "second version",
      files: [
        { path: "index.html", bytes: Buffer.from("<!doctype html><h1>Version 2</h1><script src=\"./app.js\"></script>") },
        { path: "app.js", bytes: Buffer.from("console.log('v2')") },
      ],
    });
    assert.equal(second.id, first.id);
    assert.equal(second.versions.length, 2);
    assert.equal(second.versions[0].note, "second version");
    assert.notEqual(second.activeVersionId, first.activeVersionId);
    assert.match(second.previewUrl ?? "", /\/index\.html$/);
    assert.equal(second.versions[0].changes?.filesChanged, 3);
    assert.equal(second.versions[0].changes?.filesAdded, 1);
    assert.equal(second.versions[0].changes?.filesRemoved, 1);
    assert.equal(second.versions[0].changes?.filesModified, 1);
    assert.equal(second.versions[0].changes?.additions, 2);
    assert.equal(second.versions[0].changes?.deletions, 2);
    assert.match(Buffer.from((await sites.preview(second.versions[0].previewToken, "index.html"))?.bytes ?? []).toString(), /Version 2/);
    assert.match(Buffer.from((await sites.preview(firstToken, "index.html"))?.bytes ?? []).toString(), /Version 1/);

    const diff = await sites.diff("owner", first.id);
    assert.equal(diff.fromVersionId, first.activeVersionId);
    assert.equal(diff.toVersionId, second.activeVersionId);
    assert.equal(diff.changes.filesChanged, 3);
    const htmlDiff = diff.files.find((file) => file.path === "index.html");
    assert.equal(htmlDiff?.status, "modified");
    assert.ok(htmlDiff?.hunks.some((hunk) => hunk.lines.some((line) => line.type === "removed" && /Version 1/.test(line.text))));
    assert.ok(htmlDiff?.hunks.some((hunk) => hunk.lines.some((line) => line.type === "added" && /Version 2/.test(line.text))));
    assert.equal(diff.files.find((file) => file.path === "assets/app.css")?.status, "removed");
    assert.equal(diff.files.find((file) => file.path === "app.js")?.status, "added");
    const explicitDiff = await sites.diff("owner", first.id, {
      from: first.activeVersionId,
      to: second.activeVersionId,
    });
    assert.deepEqual(explicitDiff.changes, diff.changes);
    const firstChangeDiff = await sites.diff("owner", first.id, {
      from: "empty",
      to: first.activeVersionId,
    });
    assert.equal(firstChangeDiff.fromVersionId, undefined);
    assert.equal(firstChangeDiff.changes.filesAdded, 2);

    const source = await sites.source("owner", "demo");
    assert.equal(source.version.id, second.activeVersionId);
    assert.deepEqual(source.files.map((file) => file.path).sort(), ["app.js", "index.html"]);
    const oldSource = await sites.source("owner", first.id, first.activeVersionId);
    assert.deepEqual(oldSource.files.map((file) => file.path).sort(), ["assets/app.css", "index.html"]);

    const linked = await sites.setGithub("owner", first.id, second.activeVersionId, {
      repo: "octo/demo",
      url: "https://github.com/octo/demo",
      branch: "main",
      commit: "abc1234",
      commitUrl: "https://github.com/octo/demo/commit/abc1234",
    });
    assert.equal(linked.versions[0].github?.repo, "octo/demo");
    assert.ok(linked.versions[0].github?.linkedAt);

    const rolledBack = await sites.rollback("owner", first.id, first.activeVersionId);
    assert.equal(rolledBack.activeVersionId, first.activeVersionId);
    assert.match(rolledBack.previewUrl ?? "", new RegExp(firstToken));
    assert.equal((await sites.preview(firstToken, ""))?.file.path, "index.html");

    const app = await createApp(db, { ...config, dataDir: join(directory, "app") });
    t.after(() => app.agent.stop());
    const published = await app.agent.sites?.publish("owner", {
      name: "route-demo",
      files: [{ path: "index.html", bytes: Buffer.from("<h1>Route preview</h1>") }],
    });
    if (!published?.previewUrl) throw new Error("Expected a published site preview URL");
    const preview = new URL(published.previewUrl);
    const response = await app.app.request(preview.pathname + preview.search);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(response.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
    assert.match(response.headers.get("content-security-policy") ?? "", /connect-src 'none'/);
    assert.equal(await response.text(), "<h1>Route preview</h1>");

    const routeV2 = await app.agent.sites?.publish("owner", {
      name: "route-demo",
      note: "route v2",
      files: [
        { path: "index.html", bytes: Buffer.from("<h1>Route v2</h1>\n<p>Updated</p>") },
        { path: "app.js", bytes: Buffer.from("console.log('v2')") },
      ],
    });
    if (!routeV2) throw new Error("Expected second route site version");
    const session = await app.auth.issue("owner");
    const diffResponse = await app.app.request(
      `/api/sites/${routeV2.id}/diff?to=${encodeURIComponent(routeV2.activeVersionId)}`,
      { headers: { Authorization: `Bearer ${session.token}` } },
    );
    assert.equal(diffResponse.status, 200);
    const routeDiff = (await diffResponse.json()) as SiteDiff;
    assert.equal(routeDiff.fromVersionId, published.activeVersionId);
    assert.equal(routeDiff.toVersionId, routeV2.activeVersionId);
    assert.equal(routeDiff.files.find((file) => file.path === "app.js")?.status, "added");
    assert.equal(routeDiff.files.find((file) => file.path === "index.html")?.status, "modified");

    await sites.removeOwner("owner");
    assert.deepEqual(await sites.list("owner"), []);
    assert.equal(await sites.preview(firstToken, "index.html"), undefined);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("sites export ZIPs, bind and verify custom domains and serve verified hosts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-sites-domain-"));
  const db = await createStore();
  let txtRecords: string[][] = [];
  let cnameRecords: string[] = [];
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
    siteDomainTarget: "sites.example.test",
  };
  const server = await createApp(db, config, {
    siteDns: {
      resolveTxt: async () => txtRecords,
      resolveCname: async () => cnameRecords,
    },
  });
  try {
    const site = await server.sites.publish("owner", {
      name: "Domain Demo",
      files: [
        { path: "index.html", bytes: Buffer.from("<h1>Domain demo</h1>") },
        { path: "app.js", bytes: Buffer.from("console.log('domain')") },
      ],
    });
    const archive = await server.sites.archive("owner", site.id);
    assert.match(archive.filename, /^Domain-Demo-[a-f0-9]{8}\.zip$/);
    assert.equal(archive.bytes.readUInt32LE(0), 0x04034b50);
    const downloadUrl = server.auth.sign("owner", `/api/sites/${site.id}/download`, 600_000);
    const parsedDownload = new URL(downloadUrl);
    const downloadResponse = await server.app.request(
      parsedDownload.pathname + parsedDownload.search,
    );
    assert.equal(downloadResponse.status, 200);
    assert.match(downloadResponse.headers.get("content-type") ?? "", /application\/zip/);

    const session = await server.auth.issue("owner");
    const headers = {
      Authorization: `Bearer ${session.token}`,
      "Content-Type": "application/json",
    };
    const bindResponse = await server.app.request(`/api/sites/${site.id}/domains`, {
      method: "POST",
      headers,
      body: JSON.stringify({ domain: "www.Example.com" }),
    });
    assert.equal(bindResponse.status, 201);
    const bound = (await bindResponse.json()) as {
      site: Site;
      domain: { host: string; token: string; status: string };
      instructions: {
        txt: { name: string; value: string };
        cname: { host: string; target: string };
      };
    };
    assert.equal(bound.domain.host, "www.example.com");
    assert.equal(bound.domain.status, "pending");
    assert.equal(bound.instructions.txt.name, "_hypercode-site.www.example.com");
    assert.equal(bound.instructions.txt.value, bound.domain.token);
    assert.equal(bound.instructions.cname.target, "sites.example.test");

    const unverifiedResponse = await server.app.request(
      `/api/sites/${site.id}/domains/www.example.com/verify`,
      { method: "POST", headers, body: "{}" },
    );
    assert.equal(unverifiedResponse.status, 200);
    const unverified = (await unverifiedResponse.json()) as {
      domain: { status: string };
      verification: { verified: boolean };
    };
    assert.equal(unverified.verification.verified, false);
    assert.equal(unverified.domain.status, "pending");

    txtRecords = [[bound.domain.token]];
    const verifiedResponse = await server.app.request(
      `/api/sites/${site.id}/domains/www.example.com/verify`,
      { method: "POST", headers, body: "{}" },
    );
    assert.equal(verifiedResponse.status, 200);
    const verified = (await verifiedResponse.json()) as {
      site: Site;
      domain: { status: string };
      verification: { verified: boolean; txtMatched: boolean; cnameMatched: boolean };
    };
    assert.equal(verified.verification.verified, true);
    assert.equal(verified.verification.txtMatched, true);
    assert.equal(verified.verification.cnameMatched, false);
    assert.equal(verified.domain.status, "verified");
    assert.equal(verified.site.domains?.[0]?.status, "verified");

    const hostResponse = await server.app.request("http://www.example.com/");
    assert.equal(hostResponse.status, 200);
    assert.match(hostResponse.headers.get("content-type") ?? "", /text\/html/);
    assert.match(hostResponse.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
    assert.equal(await hostResponse.text(), "<h1>Domain demo</h1>");
    const missingHost = await server.app.request("http://www.example.com/missing.txt");
    assert.equal(missingHost.status, 404);
    assert.equal(await server.sites.publicByHost("unknown.example.com", "/"), undefined);

    const secondSite = await server.sites.publish("owner", {
      name: "Other site",
      files: [{ path: "index.html", bytes: Buffer.from("<h1>Other</h1>") }],
    });
    const conflictResponse = await server.app.request(`/api/sites/${secondSite.id}/domains`, {
      method: "POST",
      headers,
      body: JSON.stringify({ domain: "www.example.com" }),
    });
    assert.equal(conflictResponse.status, 409);
    const platformResponse = await server.app.request(`/api/sites/${site.id}/domains`, {
      method: "POST",
      headers,
      body: JSON.stringify({ domain: "cloud.awareliquid.ai" }),
    });
    assert.equal(platformResponse.status, 422);

    const republished = await server.sites.publish("owner", {
      name: "Domain Demo",
      files: [{ path: "index.html", bytes: Buffer.from("<h1>Domain demo v2</h1>") }],
    });
    assert.equal(republished.domains?.[0]?.status, "verified");

    cnameRecords = ["sites.example.test."];
    txtRecords = [];
    const cnameVerifyResponse = await server.app.request(
      `/api/sites/${site.id}/domains/www.example.com/verify`,
      { method: "POST", headers, body: "{}" },
    );
    const cnameVerified = (await cnameVerifyResponse.json()) as {
      verification: { verified: boolean; cnameMatched: boolean };
    };
    assert.equal(cnameVerified.verification.verified, true);
    assert.equal(cnameVerified.verification.cnameMatched, true);

    const removeResponse = await server.app.request(
      `/api/sites/${site.id}/domains/www.example.com`,
      { method: "DELETE", headers },
    );
    assert.equal(removeResponse.status, 200);
    const removed = (await removeResponse.json()) as { site: Site };
    assert.deepEqual(removed.site.domains ?? [], []);
    assert.equal(await server.sites.publicByHost("www.example.com", "/"), undefined);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
