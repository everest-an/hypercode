import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";

test("account export includes user content but never live secrets or sessions", async () => {
  const db = await createStore();
  try {
    await db.put("owner", "tasks", { id: "t1", title: "Visible task" });
    await db.put("owner", "mail", { id: "m1", subject: "Hello" });
    await db.put("owner", "credentials", { id: "google", secret: "must-not-leak" });
    await db.put("owner", "oauth", { id: "state", verifier: "must-not-leak" });
    await db.put("owner", "sessions", { id: "session-hash", owner: "owner" });
    await db.put("owner", "push_tokens", { id: "device", token: "ExponentPushToken[secret]" });

    const exported = await db.exportOwner("owner");
    assert.equal(exported.owner, "owner");
    assert.equal(exported.records.tasks?.[0]?.title, "Visible task");
    assert.equal(exported.records.mail?.[0]?.subject, "Hello");
    assert.equal(exported.records.credentials, undefined);
    assert.equal(exported.records.oauth, undefined);
    assert.equal(exported.records.sessions, undefined);
    assert.equal(exported.records.push_tokens, undefined);
    assert.ok(exported.exportedAt);
  } finally {
    await db.close();
  }
});
