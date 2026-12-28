import { randomBytes, randomUUID } from "node:crypto";
import { resolveCname, resolveTxt } from "node:dns/promises";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  Site,
  SiteChanges,
  SiteDiff,
  SiteDomain,
  SiteFile,
  SiteGithubLink,
  SiteVersion,
} from "../../../packages/domain/src/index.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { mimeForName } from "./files.ts";
import { diffSiteFiles } from "./site-diff.ts";
import { createZip } from "./zip.ts";

const MAX_FILES = 120;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_VERSIONS = 10;
const MAX_DOMAINS = 10;

export interface SiteDnsResolver {
  resolveTxt(host: string): Promise<string[][]>;
  resolveCname(host: string): Promise<string[]>;
}

function normalizeDomain(value: string) {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .split(":")[0]
    .replace(/\.$/, "");
  if (
    !host ||
    host.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
  )
    throw new AppError("Enter a valid domain name", 422);
  return host;
}

export type PublishFile = { path: string; bytes: Uint8Array };

function safeSitePath(value: string) {
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (
    !parts.length ||
    parts.some((part) => part === ".." || part.startsWith(".git") || part.includes("\0"))
  )
    throw new AppError("Invalid site file path", 422);
  return parts.join("/");
}

export class Sites {
  private readonly dns: SiteDnsResolver;
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
    options: { dns?: SiteDnsResolver } = {},
  ) {
    this.dns = options.dns ?? { resolveTxt, resolveCname };
  }

  private domainTarget() {
    return (
      this.config.siteDomainTarget?.trim().toLowerCase().replace(/\.$/, "") ||
      "sites.awareliquid.ai"
    );
  }

  private assertOwnedDomain(host: string) {
    const platformHost = new URL(this.config.publicUrl).hostname.toLowerCase();
    const blocked = [
      platformHost,
      "awareliquid.ai",
      "cloud.awareliquid.ai",
      "acme.cloud.awareliquid.ai",
    ];
    if (blocked.some((base) => host === base || host.endsWith(`.${base}`)))
      throw new AppError("Choose a domain you own, not a HyperCode platform domain", 422);
    if (host === "localhost" || host.endsWith(".localhost"))
      throw new AppError("Enter a public domain name", 422);
  }

  private baseUrl() {
    return this.config.publicUrl.replace(/\/+$/, "");
  }

  private previewBase(version: SiteVersion) {
    return `${this.baseUrl()}/api/site-preview/${version.previewToken}`;
  }

  private decorate(site: Site): Site {
    const active = site.versions.find((version) => version.id === site.activeVersionId);
    return {
      ...site,
      ...(active ? { entry: active.entry, previewUrl: `${this.previewBase(active)}/${active.entry}` } : {}),
      versions: site.versions.map((version) => ({
        ...version,
        previewUrl: `${this.previewBase(version)}/${version.entry}`,
      })),
    };
  }

  private versionDir(siteId: string, versionId: string) {
    return join(this.config.dataDir, "sites", siteId, versionId);
  }

  private async writeVersionFiles(siteId: string, versionId: string, files: PublishFile[], metadata: SiteFile[]) {
    const root = this.versionDir(siteId, versionId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (let index = 0; index < files.length; index += 1) {
      const target = join(root, ...files[index].path.split("/"));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, files[index].bytes, { mode: 0o600 });
    }
  }

  async list(owner: string) {
    const sites = await this.db.list<Site>(owner, "sites");
    return sites
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map((site) => this.decorate(site));
  }

  async get(owner: string, id: string) {
    const site = await this.db.get<Site>(owner, "sites", id);
    if (!site) throw new AppError("Site not found", 404);
    return this.decorate(site);
  }

  private async resolveSite(owner: string, idOrName: string) {
    const key = idOrName.trim();
    const sites = await this.db.list<Site>(owner, "sites");
    const site =
      sites.find((candidate) => candidate.id === key) ??
      sites.find((candidate) => candidate.name.toLowerCase() === key.toLowerCase());
    if (!site) throw new AppError("Site not found", 404);
    return site;
  }

  private async readVersionFiles(siteId: string, version: SiteVersion) {
    const files: { path: string; bytes: Uint8Array; mimeType: string }[] = [];
    for (const file of version.files) {
      try {
        const bytes = await readFile(
          join(this.versionDir(siteId, version.id), ...file.path.split("/")),
        );
        files.push({ path: file.path, bytes, mimeType: file.mimeType });
      } catch {
        // A missing file on disk is treated as absent from the version.
      }
    }
    return files;
  }

  async source(owner: string, idOrName: string, versionId?: string) {
    const site = await this.resolveSite(owner, idOrName);
    const decorated = this.decorate(site);
    const version = versionId
      ? decorated.versions.find((candidate) => candidate.id === versionId)
      : decorated.versions.find((candidate) => candidate.id === site.activeVersionId);
    if (!version) throw new AppError("Site version not found", 404);
    const rawVersion = site.versions.find((candidate) => candidate.id === version.id);
    if (!rawVersion) throw new AppError("Site version not found", 404);
    return {
      site: decorated,
      version,
      files: await this.readVersionFiles(site.id, rawVersion),
    };
  }

  async diff(
    owner: string,
    idOrName: string,
    input: { from?: string; to?: string } = {},
  ): Promise<SiteDiff> {
    const site = await this.resolveSite(owner, idOrName);
    const to = input.to
      ? site.versions.find((version) => version.id === input.to)
      : site.versions.find((version) => version.id === site.activeVersionId);
    if (!to) throw new AppError("Site version not found", 404);
    let from: SiteVersion | undefined;
    if (input.from !== undefined) {
      if (input.from && input.from !== "empty") {
        from = site.versions.find((version) => version.id === input.from);
        if (!from) throw new AppError("Site version not found", 404);
      }
    } else {
      const index = site.versions.findIndex((version) => version.id === to.id);
      from = index >= 0 ? site.versions[index + 1] : undefined;
    }
    const [oldFiles, newFiles] = await Promise.all([
      from ? this.readVersionFiles(site.id, from) : Promise.resolve([]),
      this.readVersionFiles(site.id, to),
    ]);
    const result = diffSiteFiles(oldFiles, newFiles);
    return {
      ...(from ? { fromVersionId: from.id } : {}),
      toVersionId: to.id,
      changes: result.changes,
      files: result.files,
    };
  }

  async setGithub(
    owner: string,
    idOrName: string,
    versionId: string,
    link: Omit<SiteGithubLink, "linkedAt">,
  ) {
    const site = await this.resolveSite(owner, idOrName);
    const index = site.versions.findIndex((version) => version.id === versionId);
    if (index < 0) throw new AppError("Site version not found", 404);
    const versions = site.versions.map((version, current) =>
      current === index
        ? {
            ...version,
            github: { ...link, linkedAt: new Date(this.now()).toISOString() },
          }
        : version,
    );
    const next: Site = { ...site, versions };
    await this.db.put(owner, "sites", next);
    return this.decorate(next);
  }

  async publish(
    owner: string,
    input: { name: string; note?: string; entry?: string; files: PublishFile[] },
  ) {
    const name = input.name.trim().slice(0, 120) || "site";
    if (!input.files.length) throw new AppError("A site needs at least one file", 422);
    if (input.files.length > MAX_FILES) throw new AppError(`Sites support at most ${MAX_FILES} files`, 413);
    let total = 0;
    const seen = new Set<string>();
    const cleanFiles: PublishFile[] = [];
    const metadata: SiteFile[] = [];
    for (const file of input.files) {
      const path = safeSitePath(file.path);
      if (seen.has(path)) throw new AppError(`Duplicate site file: ${path}`, 422);
      seen.add(path);
      if (file.bytes.length > MAX_FILE_BYTES)
        throw new AppError(`Site file ${path} exceeds the 10 MB limit`, 413);
      total += file.bytes.length;
      if (total > MAX_TOTAL_BYTES) throw new AppError("Site files exceed the 25 MB total limit", 413);
      cleanFiles.push({ path, bytes: file.bytes });
      metadata.push({ path, size: file.bytes.length, mimeType: mimeForName(path) });
    }
    const requestedEntry = input.entry ? safeSitePath(input.entry) : "";
    const htmlEntry =
      metadata.find((file) => file.path === "index.html")?.path ??
      metadata.find((file) => /\.html?$/i.test(file.path))?.path;
    const entry = requestedEntry || htmlEntry || metadata[0].path;
    if (!metadata.some((file) => file.path === entry))
      throw new AppError("The entry file is not part of the site", 422);

    const existing = (await this.db.list<Site>(owner, "sites")).find(
      (site) => site.name.toLowerCase() === name.toLowerCase(),
    );
    const createdAt = new Date(this.now()).toISOString();
    const siteId = existing?.id ?? randomUUID();
    const previousVersion = existing?.versions.find(
      (candidate) => candidate.id === existing.activeVersionId,
    );
    const oldFiles = previousVersion
      ? await this.readVersionFiles(siteId, previousVersion)
      : [];
    const newDiffFiles = cleanFiles.map((file, index) => ({
      path: file.path,
      bytes: file.bytes,
      mimeType: metadata[index].mimeType,
    }));
    const changes: SiteChanges = diffSiteFiles(oldFiles, newDiffFiles).changes;
    const version: SiteVersion = {
      id: randomUUID(),
      createdAt,
      note: (input.note ?? "").trim().slice(0, 500),
      entry,
      files: metadata,
      previewToken: randomBytes(24).toString("hex"),
      changes,
    };
    await this.writeVersionFiles(siteId, version.id, cleanFiles, metadata);
    const versions = [version, ...(existing?.versions ?? [])].slice(0, MAX_VERSIONS);
    const removed = (existing?.versions ?? []).slice(MAX_VERSIONS - 1);
    for (const old of removed) {
      await rm(this.versionDir(siteId, old.id), { recursive: true, force: true }).catch(() => {});
    }
    const site: Site = {
      id: siteId,
      name: existing?.name ?? name,
      activeVersionId: version.id,
      versions,
      createdAt: existing?.createdAt ?? createdAt,
      updatedAt: createdAt,
      ...(existing?.domains?.length ? { domains: existing.domains } : {}),
    };
    await this.db.put(owner, "sites", site);
    return this.decorate(site);
  }

  async archive(owner: string, idOrName: string, versionId?: string) {
    const source = await this.source(owner, idOrName, versionId);
    const safeName =
      source.site.name
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "site";
    const bytes = createZip(source.files.map((file) => ({ path: file.path, bytes: file.bytes })));
    return {
      filename: `${safeName}-${source.version.id.slice(0, 8)}.zip`,
      bytes,
      versionId: source.version.id,
    };
  }

  async bindDomain(owner: string, idOrName: string, rawDomain: string) {
    const site = await this.resolveSite(owner, idOrName);
    const host = normalizeDomain(rawDomain);
    this.assertOwnedDomain(host);
    const existing = site.domains?.find((domain) => domain.host === host);
    if (existing)
      return this.domainResponse(site, existing);
    if ((site.domains?.length ?? 0) >= MAX_DOMAINS)
      throw new AppError(`A site supports at most ${MAX_DOMAINS} custom domains`, 409);
    const allSites = await this.db.scan<Site>("sites");
    if (
      allSites.some((record) =>
        record.value.domains?.some((domain) => domain.host === host),
      )
    )
      throw new AppError("This domain is already connected to another site", 409);
    const domain: SiteDomain = {
      host,
      token: `hypercode-site-${randomBytes(16).toString("hex")}`,
      status: "pending",
      createdAt: new Date(this.now()).toISOString(),
    };
    const next: Site = { ...site, domains: [...(site.domains ?? []), domain] };
    await this.db.put(owner, "sites", next);
    return this.domainResponse(next, domain);
  }

  private domainResponse(site: Site, domain: SiteDomain) {
    const target = this.domainTarget();
    return {
      site: this.decorate(site),
      domain,
      instructions: {
        txt: { name: `_hypercode-site.${domain.host}`, value: domain.token },
        cname: { host: domain.host, target },
        targetUrl: `https://${domain.host}/`,
      },
    };
  }

  async verifyDomain(owner: string, idOrName: string, rawDomain: string) {
    const site = await this.resolveSite(owner, idOrName);
    const host = normalizeDomain(rawDomain);
    const domain = site.domains?.find((candidate) => candidate.host === host);
    if (!domain) throw new AppError("Domain is not connected to this site", 404);
    const target = this.domainTarget();
    const txtRecords = await this.dns.resolveTxt(`_hypercode-site.${host}`).catch(() => []);
    const txtMatched = txtRecords.some((record) =>
      record.join("").split(/\s+/).includes(domain.token),
    );
    const cnames = await this.dns.resolveCname(host).catch(() => []);
    const cnameMatched = cnames.some(
      (record) => record.toLowerCase().replace(/\.$/, "") === target,
    );
    const verified = txtMatched || cnameMatched;
    const updated: SiteDomain = {
      ...domain,
      ...(verified
        ? { status: "verified" as const, verifiedAt: new Date(this.now()).toISOString() }
        : {}),
    };
    const next: Site = {
      ...site,
      domains: (site.domains ?? []).map((candidate) =>
        candidate.host === host ? updated : candidate,
      ),
    };
    await this.db.put(owner, "sites", next);
    return {
      ...this.domainResponse(next, updated),
      verification: {
        verified,
        txtMatched,
        cnameMatched,
        expectedTxt: domain.token,
        target,
      },
    };
  }

  async removeDomain(owner: string, idOrName: string, rawDomain: string) {
    const site = await this.resolveSite(owner, idOrName);
    const host = normalizeDomain(rawDomain);
    if (!site.domains?.some((domain) => domain.host === host))
      throw new AppError("Domain is not connected to this site", 404);
    const next: Site = {
      ...site,
      domains: (site.domains ?? []).filter((domain) => domain.host !== host),
    };
    await this.db.put(owner, "sites", next);
    return { site: this.decorate(next), removed: host };
  }

  async rollback(owner: string, id: string, versionId: string) {
    const site = await this.db.get<Site>(owner, "sites", id);
    if (!site) throw new AppError("Site not found", 404);
    if (!site.versions.some((version) => version.id === versionId))
      throw new AppError("Site version not found", 404);
    const next: Site = {
      ...site,
      activeVersionId: versionId,
      updatedAt: new Date(this.now()).toISOString(),
    };
    await this.db.put(owner, "sites", next);
    return this.decorate(next);
  }

  async remove(owner: string, id: string) {
    const site = await this.db.get<Site>(owner, "sites", id);
    if (!site) throw new AppError("Site not found", 404);
    await this.db.remove(owner, "sites", id);
    await rm(join(this.config.dataDir, "sites", id), { recursive: true, force: true }).catch(
      () => {},
    );
    return { ok: true };
  }

  async removeOwner(owner: string) {
    const sites = await this.db.list<Site>(owner, "sites");
    for (const site of sites) {
      await this.remove(owner, site.id).catch(() => {});
    }
  }

  private async readSiteFilePath(siteId: string, version: SiteVersion, rawPath: string) {
    let requested = rawPath.replace(/^\/+/, "");
    try {
      requested = decodeURIComponent(requested);
    } catch {
      return undefined;
    }
    const relative = requested ? safeSitePath(requested) : version.entry;
    const file =
      version.files.find((candidate) => candidate.path === relative) ??
      (!relative.includes(".") || !/\.[a-z0-9]+$/i.test(relative)
        ? version.files.find((candidate) => candidate.path === `${relative}.html`)
        : undefined);
    if (!file) return undefined;
    try {
      const bytes = await readFile(
        join(this.versionDir(siteId, version.id), ...file.path.split("/")),
      );
      return { file, bytes };
    } catch {
      return undefined;
    }
  }

  async preview(token: string, rawPath: string) {
    if (!/^[a-f0-9]{32,64}$/i.test(token)) return undefined;
    const records = await this.db.scan<Site>("sites");
    for (const record of records) {
      const version = record.value.versions.find((candidate) => candidate.previewToken === token);
      if (!version) continue;
      return await this.readSiteFilePath(record.value.id, version, rawPath);
    }
    return undefined;
  }

  /**
   * Resolve a request Host header to a verified custom domain.
   * Returns undefined when the host is not bound, null when bound but the file
   * is missing, or the file response when found.
   */
  async publicByHost(hostHeader: string, rawPath: string) {
    const host = hostHeader.trim().toLowerCase().replace(/\.$/, "");
    if (!host) return undefined;
    const records = await this.db.scan<Site>("sites");
    for (const record of records) {
      const bound = record.value.domains?.some(
        (domain) => domain.host === host && domain.status === "verified",
      );
      if (!bound) continue;
      const active = record.value.versions.find(
        (version) => version.id === record.value.activeVersionId,
      );
      if (!active) return null;
      return (await this.readSiteFilePath(record.value.id, active, rawPath)) ?? null;
    }
    return undefined;
  }
}
