import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import {
  COMPUTER_COMMAND_TIMEOUT_MS,
  COMPUTER_COMMAND_TIMEOUT_SECONDS,
  ComputerService,
  type DockerResult,
} from "../apps/server/src/computer.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { config, fixture, ok, sandbox } from "./helpers/computer.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});

test("disabled computer reports setup without invoking Docker", async () => {
  const f = fixture();
  const service = new ComputerService(db, { ...config, computerEnabled: false }, f.runner);
  assert.equal((await service.snapshot("owner")).status, "unconfigured");
  await assert.rejects(service.execute("owner", { command: "pwd" }), /not configured/);
  assert.equal(f.calls.length, 0);
});

test("account removal force-removes the owner's computer container and workspace volume", async () => {
  const f = fixture();
  const service = new ComputerService(db, { ...config, computerEnabled: true }, f.runner);
  await service.removeOwner("owner");
  const commands = f.calls.map((call) => call.args);
  assert.ok(
    commands.some(
      (args) => args[0] === "container" && args[1] === "rm" && args.includes("-f"),
    ),
  );
  assert.ok(
    commands.some((args) => args[0] === "volume" && args[1] === "rm" && args.includes("-f")),
  );
});

test("Trust3-key-backed free accounts can use the computer and are reaped", async () => {
  const owner = "u-trust3-computer";
  const email = "trust3-computer@example.test";
  await db.upsertAccount({
    email,
    owner,
    accessKeyHash: "9".repeat(64),
    plan: "free",
  });
  const service = new ComputerService(db, config, fixture().runner);
  assert.equal(await service.canUse(owner), false);
  await db.setAccountTrust3(email, owner, {
    keyCipher: null,
    keysCipher: "encrypted-keys",
    groupId: 15,
    expiresAt: null,
  });
  assert.equal(await service.canUse(owner), true);
  assert.ok((await db.listComputerAccountOwners()).includes(owner));
  await db.setAccountTrust3(email, owner, {
    keyCipher: null,
    keysCipher: null,
    groupId: null,
    expiresAt: null,
  });
  assert.equal(await service.canUse(owner), false);
  assert.ok(!(await db.listComputerAccountOwners()).includes(owner));
});

test("commands execute solely as Docker argv and persist failed exit/output receipts", async () => {
  const f = fixture({
    command: async () => ({ ...ok("partial output"), stderr: "bad input", exitCode: 7 }),
  });
  const service = new ComputerService(db, config, f.runner);
  const command = "printf '$HOME'; exit 7; $(touch /host-must-not-run)";
  const result = await service.execute("owner", { command });
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout, "partial output");
  assert.equal(result.stderr, "bad input");
  assert.deepEqual(await db.get("owner", "computer-commands", result.id), result);
  const call = f.calls.find((c) => c.args[0] === "exec");
  assert.ok(call);
  assert.equal(call.args.at(-1), command);
  assert.ok(call.args.includes("/usr/bin/timeout"));
  assert.ok(call.args.includes(`${COMPUTER_COMMAND_TIMEOUT_SECONDS}s`));
  assert.ok(call.args.includes("/bin/bash"));
  assert.ok(
    f.calls.every((c) => c.timeoutMs > 0 && c.timeoutMs <= COMPUTER_COMMAND_TIMEOUT_MS + 5000),
  );
  assert.equal((await service.snapshot("other-owner")).commands.length, 0);
});

test("a running command holds an atomic lease across service instances", async () => {
  let finish: ((result: DockerResult) => void) | undefined;
  let signalStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const f = fixture({
    command: () =>
      new Promise((resolve) => {
        finish = resolve;
        signalStarted?.();
      }),
  });
  const first = new ComputerService(db, config, f.runner);
  const second = new ComputerService(db, config, f.runner);
  const run = first.execute("owner", { command: "sleep 1" });
  await started;
  await assert.rejects(second.execute("owner", { command: "pwd" }), /busy/);
  finish?.(ok());
  await run;
});

test("timeouts and interruptions remain durable and idempotent commands never replay", async () => {
  const f = fixture({
    command: async () => ({ ...ok("partial"), timedOut: true, exitCode: null }),
  });
  const service = new ComputerService(db, config, f.runner);
  const first = await service.execute(
    "owner",
    { command: "sleep 999" },
    { idempotencyKey: "timeout-case" },
  );
  assert.equal(first.status, "timed_out");
  const count = f.calls.length;
  assert.deepEqual(
    await service.execute("owner", { command: "sleep 999" }, { idempotencyKey: "timeout-case" }),
    first,
  );
  assert.equal(f.calls.length, count);
  const stopped = fixture({
    command: async () => ({ ...ok(), interrupted: true, exitCode: null }),
  });
  assert.equal(
    (await new ComputerService(db, config, stopped.runner).execute("owner", { command: "sleep 2" }))
      .status,
    "interrupted",
  );
});

test("attaching an existing container fails closed on unsafe isolation or owner labels", async () => {
  for (const modify of [
    (value: ReturnType<typeof sandbox>) => {
      value.HostConfig.Privileged = true;
    },
    (value: ReturnType<typeof sandbox>) => {
      value.HostConfig.NetworkMode = "bridge";
    },
    (value: ReturnType<typeof sandbox>) => {
      value.HostConfig.SecurityOpt.push("seccomp=unconfined");
    },
    (value: ReturnType<typeof sandbox>) => {
      value.Config.Labels = {};
    },
    (value: ReturnType<typeof sandbox>) => {
      value.Mounts[0].Type = "bind";
    },
    (value: ReturnType<typeof sandbox>) => {
      value.Config.Env.push("OPENAI_API_KEY=must-not-enter");
    },
  ]) {
    const inspect = sandbox();
    modify(inspect);
    const f = fixture({ inspect });
    const service = new ComputerService(db, config, f.runner);
    await assert.rejects(service.execute("owner", { command: "pwd" }), /isolation|ownership/);
    assert.ok(!f.calls.some((c) => c.args[0] === "exec"));
  }
});

test("paths cannot escape the workspace and file contents travel on stdin", async () => {
  const f = fixture({ command: async () => ok(JSON.stringify({ path: "/workspace/note.txt" })) });
  const service = new ComputerService(db, config, f.runner);
  for (const path of ["/etc/passwd", "/workspace/../secret", "relative", "/workspace\0/file"])
    await assert.rejects(service.read("owner", path), /workspace|path/i);
  const text = "$(touch /host-must-not-run)\nquoted ' content";
  assert.deepEqual(await service.write("owner", "/workspace/note.txt", text), {
    path: "/workspace/note.txt",
  });
  const call = f.calls.find((c) => c.args[0] === "exec");
  assert.ok(call);
  assert.equal(JSON.parse(call.input ?? "{}").text, text);
  assert.ok(!call.args.some((arg) => arg.includes(text)));
});

test("Stop interrupts an active command and its final output cannot overwrite the interrupted receipt", async () => {
  let finish: ((result: DockerResult) => void) | undefined;
  let signalStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const f = fixture({
    command: () =>
      new Promise((resolve) => {
        finish = resolve;
        signalStarted?.();
      }),
  });
  const service = new ComputerService(db, config, f.runner);
  const command = service.execute("owner", { command: "sleep 30" });
  await started;
  await service.stop("owner");
  finish?.({ ...ok("partial before stop"), exitCode: 137 });
  const receipt = await command;
  assert.equal(receipt.status, "interrupted");
  assert.equal(receipt.stdout, "partial before stop");
});

test("exit 137 without a recorded stop remains a failed command", async () => {
  const f = fixture({ command: async () => ({ ...ok(), exitCode: 137 }) });
  assert.equal(
    (await new ComputerService(db, config, f.runner).execute("owner", { command: "exit 137" }))
      .status,
    "failed",
  );
});

test("restart waits until a delayed pre-stop Docker execution acknowledges completion", async () => {
  const inspection = sandbox(true);
  let release: (() => void) | undefined;
  let signalReady: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    signalReady = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let executions = 0;
  const f = fixture({ inspect: inspection });
  const service = new ComputerService(db, config, async (args, options) => {
    if (args[0] === "container" && args[1] === "stop") inspection.State.Running = false;
    if (args[0] === "container" && args[1] === "start") inspection.State.Running = true;
    if (args[0] === "exec") {
      signalReady?.();
      await gate;
      if (!inspection.State.Running) return { ...ok(), exitCode: 125 };
      executions += 1;
      return ok("executed");
    }
    return f.runner(args, options);
  });
  const command = service.execute("owner", { command: "echo delayed" });
  try {
    await ready;
    await service.stop("owner");
    await assert.rejects(service.start("owner"), /busy/);
  } finally {
    release?.();
    await command;
  }
  assert.equal((await command).status, "interrupted");
  assert.equal(executions, 0);
  assert.equal((await service.start("owner")).status, "running");
});

test("failed Stop keeps commands quarantined and can be retried before the lease expires", async () => {
  const inspection = sandbox(true);
  let release: (() => void) | undefined;
  let signalReady: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    signalReady = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  const f = fixture({ inspect: inspection });
  const service = new ComputerService(db, config, async (args, options) => {
    if (args[0] === "exec") {
      signalReady?.();
      await gate;
      return { ...ok(), exitCode: 137 };
    }
    if (args[0] === "container" && args[1] === "stop") {
      if (++attempts === 1) return { ...ok(), exitCode: 1 };
      inspection.State.Running = false;
    }
    if (args[0] === "container" && args[1] === "start") inspection.State.Running = true;
    return f.runner(args, options);
  });
  const command = service.execute("owner", { command: "sleep 30" });
  try {
    await ready;
    await assert.rejects(service.stop("owner"), /Docker/);
    await assert.rejects(service.start("owner"), /busy/);
    assert.equal((await service.stop("owner")).status, "stopped");
  } finally {
    release?.();
    await command;
  }
  assert.equal((await command).status, "interrupted");
  assert.equal(attempts, 2);
  assert.equal((await service.start("owner")).status, "running");
});

test("a timeout with unconfirmed Docker cleanup stays quarantined until Stop succeeds", async () => {
  let failStop = true;
  const inspection = sandbox(true);
  const f = fixture({ inspect: inspection });
  const service = new ComputerService(db, config, async (args, options) => {
    if (args[0] === "exec") return { ...ok("partial"), timedOut: true, exitCode: null };
    if (args[0] === "container" && args[1] === "stop") {
      if (failStop) return { ...ok(), timedOut: true, exitCode: null };
      inspection.State.Running = false;
    }
    if (args[0] === "container" && args[1] === "start") inspection.State.Running = true;
    return f.runner(args, options);
  });
  assert.equal((await service.execute("owner", { command: "sleep 99" })).status, "timed_out");
  await assert.rejects(service.start("owner"), /busy/);
  failStop = false;
  assert.equal((await service.stop("owner")).status, "stopped");
  assert.equal((await service.start("owner")).status, "running");
});

test("review changes returns a unified diff of staged workspace edits", async () => {
  const f = fixture({ owner: "review-owner" });
  const diff = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,2 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
    "diff --git a/new.txt b/new.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.txt",
    "@@ -0,0 +1,1 @@",
    "+hello",
    "",
  ].join("\n");
  let sawGITDir = false;
  const service = new ComputerService(db, config, async (args, options) => {
    if (args[0] === "exec" && args.includes("git")) {
      if (args.includes("GIT_DIR=/workspace/.hypercode-review.git")) sawGITDir = true;
      const gitArgs = args.slice(args.indexOf("core.quotepath=false") + 1);
      if (gitArgs[0] === "rev-parse") return ok(".hypercode-review.git\n");
      if (gitArgs[0] === "add") return ok();
      if (gitArgs[0] === "diff" && gitArgs.includes("--numstat"))
        return ok("2\t1\tsrc/app.ts\n1\t0\tnew.txt\n");
      if (gitArgs[0] === "diff" && gitArgs.includes("--name-status"))
        return ok("M\tsrc/app.ts\nA\tnew.txt\n");
      if (gitArgs[0] === "diff") return ok(diff);
      if (gitArgs[0] === "log") return ok("2026-12-22T00:00:00Z\n");
    }
    return f.runner(args, options);
  });
  const changes = await service.changes("review-owner");
  assert.ok(sawGITDir);
  assert.equal(changes.baselineAt, "2026-12-22T00:00:00Z");
  assert.deepEqual(changes.files, [
    { path: "new.txt", status: "added", additions: 1, deletions: 0, binary: false },
    { path: "src/app.ts", status: "modified", additions: 2, deletions: 1, binary: false },
  ]);
  assert.match(changes.diff, /\+const c = 4;/);
  assert.equal(changes.truncated, false);
});

test("an expired lease from a dead executor recovers as interrupted without replay", async () => {
  const id = createHash("sha256").update("computer-command:dead-executor").digest("hex");
  await db.put("owner", "computer-commands", {
    id,
    command: "echo unknown",
    cwd: "/workspace",
    status: "running",
    stdout: "",
    stderr: "",
    truncated: false,
    startedAt: new Date(Date.now() - 200000).toISOString(),
  });
  await db.put("owner", "computer-state", {
    id: "lease",
    token: "dead-process",
    expiresAt: Date.now() - 1,
    stopping: true,
    stopInFlight: true,
    stopAttempt: "dead-attempt",
    stopConfirmed: false,
    executorDone: false,
    operation: "command",
  });
  const f = fixture();
  const service = new ComputerService(db, config, f.runner);
  const snapshot = await service.snapshot("owner");
  assert.equal(snapshot.commands.find((command) => command.id === id)?.status, "interrupted");
  const replay = await service.execute(
    "owner",
    { command: "echo unknown" },
    { idempotencyKey: "dead-executor" },
  );
  assert.equal(replay.status, "interrupted");
  assert.ok(!f.calls.some((call) => call.args[0] === "exec"));
  assert.equal((await service.start("owner")).status, "running");
});
