import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decryptSecret, encryptSecret } from "../../../packages/integrations/src/vault.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

export interface GithubConfig {
  apiBase: string;
  token?: string;
  owner?: string;
}

export interface GithubUser {
  login: string;
  id?: number;
  name?: string | null;
  avatar_url?: string;
  type?: string;
  html_url?: string;
}

export interface GithubRepoSummary {
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  default_branch: string;
  description?: string | null;
  updated_at?: string;
}

export interface GithubPublishFile {
  path: string;
  bytes: Uint8Array;
}

export interface GithubPublishInput {
  repo: string;
  owner?: string;
  branch?: string;
  message?: string;
  files: GithubPublishFile[];
  private?: boolean;
  description?: string;
  create?: boolean;
  replace?: boolean;
}

export interface GithubPublishResult {
  owner: string;
  repo: string;
  branch: string;
  commit: string;
  url: string;
  commitUrl: string;
  createdRepo: boolean;
  files: number;
}

export interface GithubStatus {
  configured: boolean;
  connected: boolean;
  state: "connected" | "disconnected" | "error";
  api_base: string;
  login?: string;
  name?: string;
  source?: "env" | "stored";
  last_error?: string;
  connected_at?: string;
}

interface GithubRepoInfo {
  name?: string;
  full_name?: string;
  private?: boolean;
  html_url?: string;
  default_branch?: string;
  description?: string | null;
}

interface GithubCredentials {
  token: string;
  login?: string;
  name?: string;
  connectedAt?: string;
}

interface ResolvedGithub {
  client: GithubClient;
  login?: string;
  name?: string;
  source: "env" | "stored";
  connectedAt?: string;
}

export function githubRepoName(value: string) {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 100);
  return cleaned || "hypercode-site";
}

export class GithubClient {
  constructor(
    private readonly config: GithubConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private get apiBase() {
    return (this.config.apiBase || "https://api.github.com").replace(/\/+$/, "");
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { allowNotFound?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const token = this.config.token?.trim();
    if (!token) throw new Error("GitHub token is not configured");
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "HyperCode",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
    const text = await response.text();
    // GitHub returns 409 "Git Repository is empty." for ref lookups in a freshly
    // created empty repository, and 404 for a missing ref in a non-empty repo.
    if ((response.status === 404 || response.status === 409) && options.allowNotFound)
      return undefined as T;
    if (!response.ok) {
      let message = text;
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (parsed.message) message = parsed.message;
      } catch {
        // Keep the raw response snippet for non-JSON proxy errors.
      }
      throw new Error(
        `GitHub ${method} ${path.split("?")[0]} failed (${response.status}): ${message.slice(0, 240)}`,
      );
    }
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  private meCache?: GithubUser;

  async me(refresh = false): Promise<GithubUser> {
    if (this.meCache && !refresh) return this.meCache;
    const me = await this.request<GithubUser>("GET", "/user");
    if (!me.login) throw new Error("GitHub did not return the authenticated user");
    this.meCache = me;
    return me;
  }

  async listRepos(limit = 30): Promise<GithubRepoSummary[]> {
    const params = new URLSearchParams({
      sort: "updated",
      per_page: String(Math.max(1, Math.min(100, Math.trunc(limit)))),
      affiliation: "owner,collaborator,organization_member",
    });
    const repos = await this.request<GithubRepoSummary[]>("GET", `/user/repos?${params.toString()}`);
    return Array.isArray(repos) ? repos : [];
  }

  async publishFiles(input: GithubPublishInput): Promise<GithubPublishResult> {
    if (!input.files.length) throw new AppError("No files to publish to GitHub", 422);
    if (input.files.length > 100) throw new AppError("GitHub publish supports at most 100 files", 413);
    const seen = new Set<string>();
    let total = 0;
    const files = input.files.map((file) => {
      const path = safeGithubPath(file.path);
      if (seen.has(path)) throw new AppError(`Duplicate GitHub file: ${path}`, 422);
      seen.add(path);
      total += file.bytes.length;
      return { path, bytes: file.bytes };
    });
    if (total > 20 * 1024 * 1024) throw new AppError("GitHub publish exceeds the 20 MB limit", 413);

    const me = await this.me();
    const target = parseRepo(input.repo, input.owner, me.login);
    const repoPath = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
    let repoInfo = await this.request<GithubRepoInfo>("GET", repoPath, undefined, {
      allowNotFound: true,
    });
    let createdRepo = false;
    if (!repoInfo) {
      if (input.create === false)
        throw new AppError(`GitHub repository ${target.owner}/${target.repo} was not found`, 404);
      const createPath =
        target.owner.toLowerCase() === me.login.toLowerCase()
          ? "/user/repos"
          : `/orgs/${encodeURIComponent(target.owner)}/repos`;
      repoInfo = await this.request<GithubRepoInfo>("POST", createPath, {
        name: target.repo,
        private: input.private !== false,
        ...(input.description ? { description: input.description.slice(0, 300) } : {}),
        auto_init: false,
      });
      createdRepo = true;
    }

    const defaultBranch = normalizeBranch(repoInfo.default_branch?.trim() || "main");
    const branch = normalizeBranch(input.branch?.trim() || defaultBranch);
    const refPath = (name: string) =>
      `${repoPath}/git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`;
    const targetRef = await this.request<{ object?: { sha?: string } }>(
      "GET",
      refPath(branch),
      undefined,
      { allowNotFound: true },
    );
    let baseCommit = targetRef?.object?.sha;
    let branchExists = Boolean(baseCommit);
    if (!baseCommit && branch !== defaultBranch) {
      const defaultRef = await this.request<{ object?: { sha?: string } }>(
        "GET",
        refPath(defaultBranch),
        undefined,
        { allowNotFound: true },
      );
      baseCommit = defaultRef?.object?.sha;
    }
    if (!baseCommit) {
      // The Git Data API rejects empty repositories ("Git Repository is empty.").
      // Bootstrap the default branch with the first file through Contents API,
      // then publish the full folder as one atomic commit on top of it.
      const seed = files[0];
      const seeded = await this.request<{ commit?: { sha?: string } }>(
        "PUT",
        `${repoPath}/contents/${filePathUrl(seed.path)}`,
        {
          message: input.message?.trim().slice(0, 2000) || "Initial commit",
          content: Buffer.from(seed.bytes).toString("base64"),
        },
      );
      baseCommit = seeded.commit?.sha;
      if (!baseCommit) throw new Error("GitHub did not return the initial commit SHA");
      if (branch === defaultBranch) branchExists = true;
    }
    let baseTree: string | undefined;
    if (baseCommit && !input.replace) {
      const commit = await this.request<{ tree?: { sha?: string } }>(
        "GET",
        `${repoPath}/git/commits/${encodeURIComponent(baseCommit)}`,
      );
      baseTree = commit.tree?.sha;
    }

    const blobShas = new Array<string>(files.length);
    let nextFile = 0;
    const uploadBlob = async () => {
      while (nextFile < files.length) {
        const index = nextFile;
        nextFile += 1;
        const blob = await this.request<{ sha?: string }>("POST", `${repoPath}/git/blobs`, {
          content: Buffer.from(files[index].bytes).toString("base64"),
          encoding: "base64",
        });
        if (!blob.sha) throw new Error("GitHub did not return a blob SHA");
        blobShas[index] = blob.sha;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, files.length) }, () => uploadBlob()),
    );

    const tree = await this.request<{ sha?: string }>("POST", `${repoPath}/git/trees`, {
      ...(baseTree ? { base_tree: baseTree } : {}),
      tree: files.map((file, index) => ({
        path: file.path,
        mode: "100644",
        type: "blob",
        sha: blobShas[index],
      })),
    });
    if (!tree.sha) throw new Error("GitHub did not return a tree SHA");
    const commit = await this.request<{ sha?: string }>("POST", `${repoPath}/git/commits`, {
      message: input.message?.trim().slice(0, 2000) || "Publish from HyperCode",
      tree: tree.sha,
      ...(baseCommit ? { parents: [baseCommit] } : {}),
    });
    if (!commit.sha) throw new Error("GitHub did not return a commit SHA");
    if (branchExists) {
      await this.request("PATCH", `${repoPath}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, {
        sha: commit.sha,
        force: false,
      });
    } else {
      await this.request("POST", `${repoPath}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: commit.sha,
      });
    }
    const url =
      repoInfo.html_url || `https://github.com/${target.owner}/${target.repo}`;
    return {
      owner: target.owner,
      repo: target.repo,
      branch,
      commit: commit.sha,
      url,
      commitUrl: `${url}/commit/${commit.sha}`,
      createdRepo,
      files: files.length,
    };
  }
}

function safeGithubPath(value: string) {
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (
    !parts.length ||
    parts.some(
      (part) =>
        part === ".." ||
        part === ".git" ||
        part.startsWith(".hypercode-review") ||
        part.includes("\0"),
    )
  )
    throw new AppError("Invalid GitHub file path", 422);
  return parts.join("/");
}

function filePathUrl(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function normalizeBranch(value: string) {
  const branch = value.trim();
  if (
    !branch ||
    branch.length > 200 ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("..") ||
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(branch)
  )
    throw new AppError("Invalid GitHub branch name", 422);
  return branch;
}

function normalizeRepoSegment(value: string, label: string) {
  const clean = value.trim().replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(clean) || clean.includes(".."))
    throw new AppError(`Invalid GitHub ${label}`, 422);
  return clean;
}

function parseRepo(repoInput: string, ownerInput: string | undefined, meLogin: string) {
  const raw = repoInput.trim();
  if (!raw) throw new AppError("A GitHub repository name is required", 422);
  if (raw.includes("/")) {
    const parts = raw.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1])
      throw new AppError("Use a repository name or owner/name", 422);
    const owner = normalizeRepoSegment(parts[0], "owner");
    if (ownerInput?.trim() && normalizeRepoSegment(ownerInput, "owner").toLowerCase() !== owner.toLowerCase())
      throw new AppError("GitHub owner does not match the repository", 422);
    return { owner, repo: normalizeRepoSegment(parts[1], "repository name") };
  }
  const owner = ownerInput?.trim()
    ? normalizeRepoSegment(ownerInput, "owner")
    : meLogin;
  return { owner, repo: normalizeRepoSegment(raw, "repository name") };
}

export class GithubService {
  private readonly resolved = new Map<string, ResolvedGithub>();
  private readonly errors = new Map<string, string>();
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly db: Store,
    private readonly config: Config,
    options: { fetchImpl?: typeof fetch } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private get apiBase() {
    return (this.config.github?.apiBase || "https://api.github.com").replace(/\/+$/, "");
  }

  private clientConfig(token: string): GithubConfig {
    return { apiBase: this.apiBase, token };
  }

  private storedFile(owner: string) {
    const hash = createHash("sha256").update(owner).digest("hex").slice(0, 16);
    return join(this.config.dataDir, `github-${hash}.json`);
  }

  private async readStored(owner: string): Promise<GithubCredentials | undefined> {
    if (this.config.encryptionKey) {
      const record = await this.db.get<{ secret?: string }>(owner, "credentials", "github");
      if (!record?.secret) return undefined;
      const value = JSON.parse(
        decryptSecret(record.secret, this.config.encryptionKey),
      ) as Partial<GithubCredentials>;
      if (typeof value.token === "string" && value.token.trim()) {
        return {
          token: value.token,
          ...(typeof value.login === "string" ? { login: value.login } : {}),
          ...(typeof value.name === "string" ? { name: value.name } : {}),
          ...(typeof value.connectedAt === "string" ? { connectedAt: value.connectedAt } : {}),
        };
      }
      return undefined;
    }
    try {
      const raw = await readFile(this.storedFile(owner), "utf8");
      const value = JSON.parse(raw) as Partial<GithubCredentials>;
      if (typeof value.token !== "string" || !value.token.trim()) return undefined;
      return {
        token: value.token,
        ...(typeof value.login === "string" ? { login: value.login } : {}),
        ...(typeof value.name === "string" ? { name: value.name } : {}),
        ...(typeof value.connectedAt === "string" ? { connectedAt: value.connectedAt } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private async writeStored(owner: string, credentials: GithubCredentials) {
    if (this.config.encryptionKey) {
      await this.db.put(owner, "credentials", {
        id: "github",
        secret: encryptSecret(JSON.stringify(credentials), this.config.encryptionKey),
      });
      return;
    }
    if (this.config.sharedAccounts)
      throw new AppError("TOKEN_ENCRYPTION_KEY is not configured", 503);
    await mkdir(this.config.dataDir, { recursive: true, mode: 0o700 });
    const file = this.storedFile(owner);
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(credentials), { mode: 0o600 });
    await chmod(temp, 0o600).catch(() => undefined);
    await rename(temp, file);
  }

  private async deleteStored(owner: string) {
    await this.db.remove(owner, "credentials", "github").catch(() => undefined);
    await rm(this.storedFile(owner), { force: true }).catch(() => undefined);
  }

  private envCredentials(owner: string): GithubCredentials | undefined {
    const env = this.config.github;
    if (!env?.token?.trim()) return undefined;
    if (this.config.sharedAccounts && env.owner !== owner) return undefined;
    return { token: env.token.trim() };
  }

  private async resolve(owner: string): Promise<ResolvedGithub | undefined> {
    const cached = this.resolved.get(owner);
    if (cached) return cached;
    const stored = await this.readStored(owner);
    if (stored) {
      const resolved: ResolvedGithub = {
        client: new GithubClient(this.clientConfig(stored.token), this.fetchImpl),
        login: stored.login,
        name: stored.name,
        source: "stored",
        connectedAt: stored.connectedAt,
      };
      this.resolved.set(owner, resolved);
      return resolved;
    }
    const env = this.envCredentials(owner);
    if (!env) return undefined;
    const resolved: ResolvedGithub = {
      client: new GithubClient(this.clientConfig(env.token), this.fetchImpl),
      source: "env",
    };
    this.resolved.set(owner, resolved);
    return resolved;
  }

  async client(owner: string): Promise<GithubClient | undefined> {
    try {
      return (await this.resolve(owner))?.client;
    } catch (error) {
      this.recordError(owner, error);
      return undefined;
    }
  }

  private recordError(owner: string, error: unknown) {
    this.errors.set(owner, error instanceof Error ? error.message : String(error));
  }

  async status(owner: string): Promise<GithubStatus> {
    let resolved: ResolvedGithub | undefined;
    try {
      resolved = await this.resolve(owner);
      if (!resolved) {
        return {
          configured: false,
          connected: false,
          state: "disconnected",
          api_base: this.apiBase,
        };
      }
      if (!resolved.login) {
        const me = await resolved.client.me();
        resolved.login = me.login;
        resolved.name = me.name ?? undefined;
      }
      this.errors.delete(owner);
      return {
        configured: true,
        connected: true,
        state: "connected",
        api_base: this.apiBase,
        login: resolved.login,
        ...(resolved.name ? { name: resolved.name } : {}),
        source: resolved.source,
        ...(resolved.connectedAt ? { connected_at: resolved.connectedAt } : {}),
      };
    } catch (error) {
      this.recordError(owner, error);
      return {
        configured: Boolean(resolved),
        connected: false,
        state: "error",
        api_base: this.apiBase,
        ...(resolved?.login ? { login: resolved.login } : {}),
        ...(resolved?.source ? { source: resolved.source } : {}),
        last_error: this.errors.get(owner),
      };
    }
  }

  async connect(owner: string, tokenInput: string) {
    const token = tokenInput.trim();
    if (token.length < 8 || token.length > 500)
      throw new AppError("Provide a valid GitHub personal access token", 400);
    const client = new GithubClient(this.clientConfig(token), this.fetchImpl);
    const me = await client.me();
    const credentials: GithubCredentials = {
      token,
      login: me.login,
      ...(me.name ? { name: me.name } : {}),
      connectedAt: new Date().toISOString(),
    };
    await this.writeStored(owner, credentials);
    this.resolved.set(owner, {
      client,
      login: credentials.login,
      name: credentials.name,
      source: "stored",
      connectedAt: credentials.connectedAt,
    });
    this.errors.delete(owner);
    return this.status(owner);
  }

  async disconnect(owner: string) {
    this.resolved.delete(owner);
    this.errors.delete(owner);
    await this.deleteStored(owner);
    return this.status(owner);
  }

  async removeOwner(owner: string) {
    this.resolved.delete(owner);
    this.errors.delete(owner);
    await this.deleteStored(owner).catch(() => undefined);
  }
}
