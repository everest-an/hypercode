/**
 * Seed accounts into the shared Postgres used by deploy/shared/docker-compose.yml.
 *
 * Usage:
 *   node scripts/shared-pilot-seed-pg.cjs "postgresql://hypercode:...@127.0.0.1:5432/hypercode"
 */
const { createHash, randomBytes } = require("node:crypto");
const pg = require("pg");

const url = process.argv[2];
if (!url) {
  console.error("usage: shared-pilot-seed-pg.cjs <postgres-url>");
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
(async () => {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS accounts(email text PRIMARY KEY, owner text NOT NULL UNIQUE, access_key_hash text NOT NULL UNIQUE, plan text NOT NULL DEFAULT 'free', created_at timestamptz NOT NULL DEFAULT now(), disabled_at timestamptz)",
  );
  for (const email of ["alpha@pilot.local", "beta@pilot.local"]) {
    const key = randomBytes(24).toString("hex");
    const hash = createHash("sha256").update(key).digest("hex");
    const owner = `u-${hash.slice(0, 12)}`;
    await pool.query(
      "INSERT INTO accounts(email,owner,access_key_hash) VALUES($1,$2,$3) ON CONFLICT(email) DO UPDATE SET owner=excluded.owner, access_key_hash=excluded.access_key_hash, disabled_at=NULL",
      [email, owner, hash],
    );
    console.log(`${email}\t${owner}\t${key}`);
  }
  await pool.end();
})().catch(async (error) => {
  console.error(error.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
