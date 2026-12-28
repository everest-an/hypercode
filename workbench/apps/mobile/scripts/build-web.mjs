import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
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
if (result.status === 0) {
  // Metro can keep a main bundle filename stable across rebuilds even when its
  // dynamic-import map changes. Add a content hash query so CDN/browser caches
  // fetch the new entry files whenever index.html (which is no-cache) reloads.
  const htmlPath = resolve(root, "dist", "web", "index.html");
  const iconSource = resolve(root, "assets", "icon.png");
  copyFileSync(iconSource, resolve(root, "dist", "web", "assets", "favicon.png"));
  const html = readFileSync(htmlPath, "utf8")
    .replace(
      /src="(\/_expo\/static\/js\/web\/[^"?]+\.js)"/g,
      (match, src) => {
        const file = resolve(root, "dist", "web", src.replace(/^\//, ""));
        const hash = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
        return `src="${src}?v=${hash}"`;
      },
    )
    .replace(
      "</head>",
      '    <link rel="icon" type="image/png" href="/assets/favicon.png" />\n  </head>',
    );
  writeFileSync(htmlPath, html);
}
process.exit(result.status ?? 1);
