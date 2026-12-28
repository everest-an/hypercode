import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = resolve(
  root,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "expo.cmd" : "expo",
);
const result = spawnSync(
  bin,
  ["export", "--platform", "web", "--output-dir", "dist/web", "--clear"],
  {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      // Cloud web must not bake localhost; override for a local static build.
      EXPO_PUBLIC_API_URL:
        process.env.EXPO_PUBLIC_API_URL?.trim() || "https://acme.cloud.awareliquid.ai",
    },
  },
);
process.exit(result.status ?? 1);
