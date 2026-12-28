import {
  computerIdentity,
  type DockerResult,
  type DockerRunner,
} from "../../apps/server/src/computer.ts";
import type { Config } from "../../apps/server/src/config.ts";
export const config: Config = {
  mode: "sample",
  port: 8787,
  host: "127.0.0.1",
  publicUrl: "http://localhost:8787",
  dataDir: "/unused",
  agentBackend: "sample",
  intelligenceApiKey: "test-project-key-never-sent",
  googleRedirectUri: "http://localhost/callback",
  allowedOrigins: [],
  computerEnabled: true,
};
export const ok = (stdout = ""): DockerResult => ({
  stdout,
  stderr: "",
  exitCode: 0,
  timedOut: false,
  interrupted: false,
  truncated: false,
});
export function sandbox(running = true, owner = "owner") {
  const identity = computerIdentity(config, owner);
  return {
    Id: "container-id",
    Name: `/${identity.container}`,
    Config: {
      Image: "hypercode-computer:local",
      User: "1000:1000",
      Labels: identity.labels,
      Env: ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/workspace", "LANG=C.UTF-8"],
      Entrypoint: ["/usr/bin/sleep"],
      Cmd: ["infinity"],
      WorkingDir: "/workspace",
    },
    HostConfig: {
      ReadonlyRootfs: true,
      Privileged: false,
      CapDrop: ["ALL"],
      CapAdd: null,
      SecurityOpt: ["no-new-privileges"],
      NetworkMode: "none",
      Memory: 536870912,
      MemorySwap: 536870912,
      PidsLimit: 128,
      NanoCpus: 1000000000,
      Binds: null,
      Devices: [],
      DeviceRequests: null,
      PortBindings: {},
      PidMode: "",
      IpcMode: "private",
      Tmpfs: { "/tmp": "rw,nosuid,nodev,noexec,size=67108864,mode=1777" },
      RestartPolicy: { Name: "no" },
    },
    Mounts: [{ Type: "volume", Name: identity.volume, Destination: "/workspace", RW: true }],
    NetworkSettings: { Networks: { none: {} } },
    State: { Running: running },
  };
}
export function fixture(
  options: {
    command?: () => Promise<DockerResult>;
    inspect?: ReturnType<typeof sandbox>;
    missing?: boolean;
    owner?: string;
    files?: Record<string, string>;
  } = {},
) {
  const identity = computerIdentity(config, options.owner ?? "owner");
  const calls: { args: string[]; timeoutMs: number; input?: string }[] = [];
  const runner: DockerRunner = async (args, opts) => {
    calls.push({ args, timeoutMs: opts.timeoutMs, input: opts.input });
    if (args[0] === "container" && args[1] === "ls")
      return ok(options.missing ? "" : "container-id\n");
    if (args[0] === "container" && args[1] === "inspect")
      return ok(JSON.stringify([options.inspect ?? sandbox(true, options.owner)]));
    if (args[0] === "volume" && args[1] === "ls") return ok(identity.volume);
    if (args[0] === "volume" && args[1] === "inspect")
      return ok(
        JSON.stringify([
          {
            Name: identity.volume,
            Labels: identity.labels,
            Driver: "local",
            Options: null,
            Scope: "local",
          },
        ]),
      );
    if (args[0] === "exec") {
      if (args.includes("/opt/hypercode/files.py")) {
        let payload: { operation?: string; path?: string; text?: string; base64?: string } = {};
        try {
          payload = JSON.parse(opts.input ?? "{}") as {
            operation?: string;
            path?: string;
            text?: string;
            base64?: string;
          };
        } catch {
          /* fall through with defaults */
        }
        const path = payload.path ?? "/workspace";
        const files = options.files ?? {};
        const prefix = path === "/workspace" ? "/workspace/" : `${path.replace(/\/+$/, "")}/`;
        if (payload.operation === "list") {
          const entries = Object.entries(files)
            .filter(([filePath]) => filePath.startsWith(prefix))
            .map(([filePath, text]) => {
              const remainder = filePath.slice(prefix.length);
              const slash = remainder.indexOf("/");
              if (slash >= 0) {
                const name = remainder.slice(0, slash);
                return { name, path: `${prefix}${name}`, type: "directory", size: 0 };
              }
              return { name: remainder, path: filePath, type: "file", size: Buffer.byteLength(text) };
            })
            .filter(
              (entry, index, all) =>
                all.findIndex((candidate) => candidate.path === entry.path) === index,
            );
          return ok(JSON.stringify({ path, entries }));
        }
        if (payload.operation === "read")
          return ok(JSON.stringify({ path, text: files[path] ?? "" }));
        if (payload.operation === "read_binary" || payload.operation === "read_pdf")
          return ok(
            JSON.stringify({
              path,
              base64: Buffer.from(files[path] ?? "").toString("base64"),
            }),
          );
        if (payload.operation === "write_binary") {
          files[path] = Buffer.from(payload.base64 ?? "", "base64").toString("utf8");
        }
        if (payload.operation === "write") files[path] = payload.text ?? "";
        return ok(JSON.stringify({ path }));
      }
      return options.command ? options.command() : ok("hello\n");
    }
    return ok();
  };
  return { runner, calls };
}
