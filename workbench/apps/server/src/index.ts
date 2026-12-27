import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { createStore } from "./db.ts";

const config = readConfig();
const db = await createStore({
  dataDir: `${config.dataDir}/postgres`,
  databaseUrl: config.databaseUrl,
});
await db.recoverInterruptedActions();
const { app, agent, computer, mailbox, awareness, mdhub } = await createApp(db, config);
if (config.taskWorkerEnabled) agent.start();
void awareness?.start();
void mdhub?.start();
const stopMailPolling = mailbox.startInboundPolling();
const idleMinutes = Number(process.env.COMPUTER_IDLE_MINUTES ?? 30);
const reaper =
  config.computerEnabled && config.sharedAccounts && idleMinutes > 0
    ? setInterval(
        () => {
          void computer
            .reapIdle(idleMinutes * 60_000)
            .then((stopped) => {
              if (stopped.length) console.log(`[computer] idle stopped: ${stopped.join(", ")}`);
            })
            .catch((error) => console.error("[computer] idle sweep failed", error));
        },
        5 * 60_000,
      )
    : undefined;
reaper?.unref();
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () =>
  console.log(`HyperCode ${config.mode} API ready at ${config.publicUrl}`),
);
const shutdown = () => {
  stopMailPolling();
  if (reaper) clearInterval(reaper);
  server.close(() => {
    void Promise.all([awareness?.stop(), mdhub?.stop()])
      .then(() => agent.stop())
      .then(() => db.close())
      .then(() => process.exit(0));
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
