import { createWorkerServer } from "./server.ts";

function envInt(name: string, fallback: number, min = 1) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? Math.trunc(value) : fallback;
}

const token = process.env.WORKER_TOKEN ?? "";
const worker = await createWorkerServer({
  token,
  dataDir: process.env.WORKER_DATA_DIR ?? ".hypercode/browser-profiles",
  maxSessions: envInt("WORKER_MAX_SESSIONS", 3),
  maxProfiles: envInt("WORKER_MAX_PROFILES", 100),
  idleTimeoutMs: envInt("WORKER_IDLE_TIMEOUT_MINUTES", 30) * 60_000,
});
worker.server.listen(8790, process.env.WORKER_HOST ?? "127.0.0.1", () => {
  console.log("HyperCode browser worker listening on port 8790");
  if (process.env.WORKER_WARMUP !== "0") void worker.warmup();
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 30_000);
  deadline.unref();
  await worker.close();
  process.exit(0);
}
process.on("SIGTERM", () => {
  void stop();
});
process.on("SIGINT", () => {
  void stop();
});
