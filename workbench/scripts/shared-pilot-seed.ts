/**
 * Pilot seed for the shared-account runtime.
 *
 * Usage:
 *   pnpm exec tsx scripts/shared-pilot-seed.ts <dataDir>
 *
 * It creates the same `accounts` rows the control plane will create in
 * production: one owner per account, keyed by the SHA-256 of the access key.
 * The server then resolves `/api/session` against this table when
 * SHARED_ACCOUNTS=1.
 */
import { createHash, randomBytes } from "node:crypto";
import { createStore } from "../apps/server/src/db.ts";

const dataDir = process.argv[2];
if (!dataDir) {
  console.error("usage: shared-pilot-seed.ts <dataDir>");
  process.exit(2);
}
const store = await createStore({ dataDir: `${dataDir}/postgres` });
for (const email of ["alpha@pilot.local", "beta@pilot.local"]) {
  const key = randomBytes(24).toString("hex");
  const accessKeyHash = createHash("sha256").update(key).digest("hex");
  const owner = `u-${accessKeyHash.slice(0, 12)}`;
  await store.upsertAccount({ email, owner, accessKeyHash });
  console.log(`${email}\t${owner}\t${key}`);
}
await store.close();
