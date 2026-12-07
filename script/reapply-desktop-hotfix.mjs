#!/usr/bin/env node
/**
 * Re-apply the HyperCode desktop sidecar hotfix after an app update.
 *
 * Usage:
 *   node reapply-desktop-hotfix.mjs [--dry-run] [--app=<path-to-app.asar>]
 *
 * Defaults:
 *   Windows: %LOCALAPPDATA%\Programs\hypercode-desktop\resources\app.asar
 *   macOS:   /Applications/HyperCode.app/Contents/Resources/app.asar
 *
 * The script backs up the current app.asar, extracts it, patches
 * out/main/index.js with:
 *   - execArgv: ["--max-old-space-size=8192"] on the sidecar utilityProcess
 *   - a single app.relaunch() after any unexpected sidecar exit
 * then repacks the archive. It refuses to run while HyperCode is running.
 *
 * The exit code is deliberately not checked. Electron reports a V8 OOM as
 * exit code 0 on Windows, so checking `code !== 0` misses the crash users
 * actually see: the sidecar disappears and the window stays on a dead socket.
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const appArg = args.find((arg) => arg.startsWith("--app="))?.slice("--app=".length);

function defaultAsar() {
  if (process.platform === "win32") {
    return join(
      process.env.LOCALAPPDATA ?? "",
      "Programs",
      "hypercode-desktop",
      "resources",
      "app.asar",
    );
  }
  if (process.platform === "darwin") {
    return "/Applications/HyperCode.app/Contents/Resources/app.asar";
  }
  return "/opt/HyperCode/resources/app.asar";
}

function run(command, argv) {
  return execFileSync(command, argv, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32",
  });
}

function npx(args) {
  return run("npx", ["--yes", "@electron/asar", ...args]);
}

const asar = appArg ?? defaultAsar();
if (!existsSync(asar)) {
  console.error(`app.asar not found: ${asar}`);
  process.exit(1);
}

if (process.platform === "win32" && !dryRun) {
  try {
    run("powershell", [
      "-NoProfile",
      "-Command",
      "if (Get-Process -Name HyperCode -ErrorAction SilentlyContinue) { exit 1 }",
    ]);
  } catch {
    console.error("HyperCode is running. Quit it completely, then run this script again.");
    process.exit(1);
  }
}

const temp = mkdtempSync(join(tmpdir(), "hypercode-hotfix-"));
try {
  console.log(`extracting ${asar}`);
  npx(["extract", asar, temp]);

  const indexPath = join(temp, "out", "main", "index.js");
  if (!existsSync(indexPath)) {
    throw new Error(`out/main/index.js not found in ${asar}`);
  }
  let code = readFileSync(indexPath, "utf8");
  const original = code;

  if (!code.includes("max-old-space-size=8192")) {
    const needle =
      "utilityProcess.fork(sidecar, [], {\n    cwd: process.cwd(),\n    env: createSidecarEnv(),\n";
    if (!code.includes(needle)) {
      throw new Error("sidecar fork options changed; update the hotfix patterns");
    }
    code = code.replace(
      needle,
      `${needle}    execArgv: ["--max-old-space-size=8192"],\n`,
    );
  }

  // Older runs of this script installed the code !== 0 variant. Upgrade it in
  // place too, so re-running the hotfix repairs an already-patched install.
  if (code.includes("if (!expectedExit && code !== 0) {")) {
    code = code.replace("if (!expectedExit && code !== 0) {", "if (!expectedExit) {")
  }

  if (!code.includes("expectedExit")) {
    const exited = "  let exited = false;\n  const exit = defer();";
    if (code.includes(exited)) {
      code = code.replace(
        exited,
        "  let exited = false;\n  let expectedExit = false;\n  const exit = defer();",
      );
    }
    const exitNeedle = "    options.onExit?.(code);\n    exit.resolve(code);\n  });";
    if (code.includes(exitNeedle)) {
      code = code.replace(
        exitNeedle,
        "    options.onExit?.(code);\n" +
          "    exit.resolve(code);\n" +
          "    if (!expectedExit) {\n" +
          "      options.onStderr?.(`sidecar crashed with code ${code}; relaunching HyperCode`);\n" +
          "      setTimeout(() => {\n" +
          "        app.relaunch();\n" +
          "        app.quit();\n" +
          "      }, 1500);\n" +
          "    }\n" +
          "  });",
      );
    }
    const stopNeedle =
      '        if (exited) return Promise.resolve();\n        child.postMessage({ type: "stop" });';
    if (code.includes(stopNeedle)) {
      code = code.replace(
        stopNeedle,
        '        if (exited) return Promise.resolve();\n        expectedExit = true;\n        child.postMessage({ type: "stop" });',
      );
    }
  }

  if (code === original) {
    console.log("already patched; nothing to do");
    process.exit(0);
  }

  writeFileSync(indexPath, code);
  const check = join(temp, "hotfix-syntax-check.mjs");
  writeFileSync(check, code);
  run(process.execPath, ["--check", check]);

  if (dryRun) {
    console.log("dry run: patch is valid; app.asar was not modified");
    process.exit(0);
  }

  const backup = `${asar}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(asar, backup);
  const packed = join(dirname(asar), "app.asar.hotfix.tmp");
  npx(["pack", temp, packed]);
  copyFileSync(packed, asar);
  rmSync(packed, { force: true });
  console.log(`patched: ${asar}`);
  console.log(`backup:  ${backup}`);
  console.log("Start HyperCode. The sidecar should now run with --max-old-space-size=8192.");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
