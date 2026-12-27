import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";

test("voice usage counts toward the monthly quota and resets with a new period", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hc-voice-quota-"));
  try {
    const db = await createStore({ dataDir: dir });
    const monthStart = new Date("2026-12-01T00:00:00Z");
    await db.recordVoiceCall({ owner: "owner-a", provider: "qwen3-asr", seconds: 120.5 });
    await db.recordVoiceCall({ owner: "owner-a", provider: "qwen3-asr", seconds: 30 });
    await db.recordVoiceCall({ owner: "owner-b", provider: "qwen3-asr", seconds: 900 });

    const status = await db.voiceQuotaStatus("owner-a", monthStart);
    assert.equal(status.plan, "free");
    assert.equal(status.usedRequests, 2);
    assert.equal(status.usedSeconds, 150.5);
    assert.equal(status.limitSeconds, 600);
    assert.equal(status.exceeded, false);

    await db.setQuota("owner-a", "paid", 5000, 20_000_000);
    const paid = await db.voiceQuotaStatus("owner-a", monthStart);
    assert.equal(paid.plan, "paid");
    assert.equal(paid.limitSeconds, 7200);
    assert.equal(paid.exceeded, false);

    await db.recordVoiceCall({ owner: "owner-a", provider: "qwen3-asr", seconds: 7100 });
    const exhausted = await db.voiceQuotaStatus("owner-a", monthStart);
    assert.equal(exhausted.exceeded, true);
    assert.equal(exhausted.usedSeconds, 7250.5);

    const otherOwner = await db.voiceQuotaStatus("owner-b", monthStart);
    assert.equal(otherOwner.usedSeconds, 900);
    assert.equal(otherOwner.exceeded, true);

    const nextMonth = await db.voiceQuotaStatus("owner-a", new Date("2027-01-01T00:00:00Z"));
    assert.equal(nextMonth.usedSeconds, 0);
    assert.equal(nextMonth.exceeded, false);

    await db.deleteOwner("owner-a");
    const deleted = await db.voiceQuotaStatus("owner-a", monthStart);
    assert.equal(deleted.usedSeconds, 0);
    await db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
