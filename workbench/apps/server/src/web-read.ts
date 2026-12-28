import { lookup as dnsLookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { parse } from "parse5";

export interface ReadablePage {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  mode: "http";
  /** The page is a sign-in/auth wall; the user must take over a real browser session. */
  loginRequired?: boolean;
}

export interface WebReadOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxTextChars?: number;
  minTextChars?: number;
  maxRedirects?: number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

export interface ExtractedPage {
  title: string;
  text: string;
  truncated: boolean;
}

/** Conservative global-unicast allowlist copied from the browser worker's egress guard. */
function isPublicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a = 0, b = 0, c = 0] = address.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (family !== 6 || address.includes(".") || address.includes("%")) return false;
  const halves = address.toLowerCase().split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const words =
    halves.length === 1
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const first = Number.parseInt(words[0] ?? "0", 16);
  const second = Number.parseInt(words[1] ?? "0", 16);
  return (
    first >= 0x2000 &&
    first <= 0x3fff &&
    !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) &&
    first !== 0x2002 &&
    !(first === 0x3fff && second < 0x1000)
  );
}

const keepAliveHttp = new HttpAgent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 32 });
const keepAliveHttps = new HttpsAgent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 32 });
const dnsCache = new Map<string, { expiresAt: number; addresses: { address: string; family: number }[] }>();
const DNS_TTL_MS = 60_000;

async function cachedLookup(hostname: string) {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.addresses;
  const addresses = await dnsLookup(hostname, { all: true, verbatim: true });
  if (dnsCache.size > 200) dnsCache.clear();
  dnsCache.set(hostname, {
    expiresAt: Date.now() + DNS_TTL_MS,
    addresses: addresses.map((entry) => ({ address: entry.address, family: entry.family })),
  });
  return addresses;
}

type HtmlNode = {
  nodeName?: string;
  tagName?: string;
  value?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HtmlNode[];
  content?: HtmlNode;
};

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "head",
  "nav",
  "footer",
]);
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "ul",
]);

function attr(node: HtmlNode, name: string) {
  return node.attrs?.find((entry) => entry.name.toLowerCase() === name)?.value ?? "";
}

function nodeText(node: HtmlNode | undefined): string {
  if (!node) return "";
  if (node.nodeName === "#text") return node.value ?? "";
  return (node.childNodes ?? []).map(nodeText).join("");
}

function findTitle(node: HtmlNode): string {
  if (node.tagName === "title") return nodeText(node).replace(/\s+/g, " ").trim();
  if (node.tagName === "meta") {
    const property = attr(node, "property").toLowerCase();
    if (property === "og:title") return attr(node, "content").replace(/\s+/g, " ").trim();
  }
  for (const child of node.childNodes ?? []) {
    const title = findTitle(child);
    if (title) return title;
  }
  return "";
}

function collectText(node: HtmlNode, out: string[], imageAlts: string[]) {
  const tag = node.tagName?.toLowerCase();
  if (tag && SKIP_TAGS.has(tag)) return;
  if (tag === "br") {
    out.push("\n");
    return;
  }
  if (tag === "img") {
    const alt = attr(node, "alt").replace(/\s+/g, " ").trim();
    if (alt) imageAlts.push(alt);
    return;
  }
  if (node.nodeName === "#text") {
    out.push((node.value ?? "").replace(/\s+/g, " "));
    return;
  }
  if (tag === "li") out.push("\n• ");
  else if (tag === "td" || tag === "th") out.push(" ");
  if (tag && BLOCK_TAGS.has(tag)) out.push("\n");
  for (const child of node.childNodes ?? []) collectText(child, out, imageAlts);
  if (node.content) collectText(node.content, out, imageAlts);
  if (tag && BLOCK_TAGS.has(tag)) out.push("\n");
}

function normalizeCollected(out: string[]) {
  return out
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Convert an HTML document into a compact, ordered text representation. */
export function extractReadableHtml(html: string, maxChars = 100_000): ExtractedPage {
  const document = parse(html) as unknown as HtmlNode;
  const title = findTitle(document).slice(0, 300);
  const roots: HtmlNode[] = [];
  const findRoots = (node: HtmlNode) => {
    const tag = node.tagName?.toLowerCase();
    if (tag === "main" || tag === "article") roots.push(node);
    for (const child of node.childNodes ?? []) findRoots(child);
  };
  findRoots(document);
  const fullOut: string[] = [];
  collectText(document, fullOut, []);
  const full = normalizeCollected(fullOut);
  let focus = "";
  for (const root of roots) {
    const out: string[] = [];
    collectText(root, out, []);
    const candidate = normalizeCollected(out);
    if (candidate.length > focus.length) focus = candidate;
  }
  // A <main> wrapper sometimes only holds a small hero while real content sits
  // in sibling sections; use the focused root only when it carries a meaningful
  // share of the page text.
  const text =
    focus.length >= Math.max(400, Math.floor(full.length * 0.35)) ? focus : full;
  const clipped = text.slice(0, maxChars);
  return { title, text: clipped, truncated: text.length > maxChars };
}

const LOGIN_PATH =
  /(?:^|\/)(?:login|log-in|signin|sign-in|sign_in|auth|sso|account\/login)(?:\/|$)/i;
const LOGIN_HOST = /^(?:login|signin|sign-in|auth|accounts?)\./i;

function looksLikeLogin(html: string, url: URL) {
  if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html)) return true;
  return LOGIN_PATH.test(url.pathname) || LOGIN_HOST.test(url.hostname);
}

function decodeBody(buffer: Buffer, contentType: string): string {
  const headerCharset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  let charset = headerCharset;
  if (!charset) {
    const head = buffer.subarray(0, 16_384).toString("latin1");
    charset =
      /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ??
      /<meta[^>]+content\s*=\s*["'][^"']*charset=([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

function decompress(body: Buffer, headers: IncomingHttpHeaders, maxOutput: number): Buffer {
  let data = body;
  const encoding = String(headers["content-encoding"] ?? "").toLowerCase();
  try {
    if (encoding.includes("br")) data = brotliDecompressSync(body, { maxOutputLength: maxOutput });
    else if (encoding.includes("gzip")) data = gunzipSync(body, { maxOutputLength: maxOutput });
    else if (encoding.includes("deflate")) data = inflateSync(body, { maxOutputLength: maxOutput });
  } catch {
    throw new Error("Compressed page exceeds the read limit");
  }
  if (data.length > maxOutput) throw new Error("Page exceeds the read limit");
  return data;
}

async function resolvePublicUrl(
  value: string,
  lookupImpl: (hostname: string) => Promise<{ address: string; family: number }[]>,
) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid URL");
  }
  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.port && url.port !== "80" && url.port !== "443") ||
    !hostname ||
    /(^|\.)(localhost|local|internal|home|lan)$/.test(hostname)
  ) {
    throw new Error("Only public HTTP(S) destinations on ports 80 and 443 are allowed");
  }
  let addresses: { address: string; family: number }[];
  if (isIP(hostname)) addresses = [{ address: hostname, family: isIP(hostname) }];
  else {
    addresses = await Promise.race([
      lookupImpl(hostname),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error("DNS timeout")), 5000);
        timer.unref?.();
      }),
    ]);
  }
  if (
    addresses.length === 0 ||
    addresses.some((entry) => !isPublicIp(entry.address))
  ) {
    throw new Error("The destination is not a public address");
  }
  const selected = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  if (!selected) throw new Error("The destination could not be resolved");
  return { url, address: selected.address, family: selected.family };
}

function requestOnce(
  url: URL,
  address: string,
  family: number,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      let settled = false;
      const finish = (error: unknown, value?: { status: number; headers: IncomingHttpHeaders; body: Buffer }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error instanceof Error ? error : new Error(String(error)));
        else if (value) resolve(value);
      };
      const lookup = (_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        if (options?.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      };
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "GET",
          headers,
          agent: url.protocol === "https:" ? keepAliveHttps : keepAliveHttp,
          lookup: lookup as never,
          servername: url.protocol === "https:" && !isIP(url.hostname) ? url.hostname : undefined,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          const responseHeaders = response.headers;
          if (status < 200 || status >= 300) {
            response.resume();
            finish(null, { status, headers: responseHeaders, body: Buffer.alloc(0) });
            return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              request.destroy(new Error("Page exceeds the read limit"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            finish(null, { status, headers: responseHeaders, body: Buffer.concat(chunks) });
          });
          response.on("error", (error) => finish(error));
        },
      );
      const timer = setTimeout(() => request.destroy(new Error("Page read timed out")), timeoutMs);
      timer.unref?.();
      const onAbort = () => request.destroy(new Error("Page read aborted"));
      if (signal?.aborted) {
        request.destroy(new Error("Page read aborted"));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      request.on("error", (error) => finish(error));
      request.end();
    },
  );
}

const pageCache = new Map<string, { at: number; page: ReadablePage }>();

function cachedPage(key: string, ttlMs: number, maxEntries: number): ReadablePage | undefined {
  const entry = pageCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > ttlMs) {
    pageCache.delete(key);
    return undefined;
  }
  pageCache.delete(key);
  pageCache.set(key, entry);
  if (pageCache.size > maxEntries) {
    const oldest = pageCache.keys().next().value;
    if (oldest !== undefined) pageCache.delete(oldest);
  }
  return entry.page;
}

function rememberPage(key: string, page: ReadablePage, maxEntries: number) {
  pageCache.delete(key);
  pageCache.set(key, { at: Date.now(), page });
  while (pageCache.size > maxEntries) {
    const oldest = pageCache.keys().next().value;
    if (oldest === undefined) break;
    pageCache.delete(oldest);
  }
}

export function clearWebReadCache() {
  pageCache.clear();
}

/**
 * Read a public webpage over plain HTTP without launching Chromium. Returns an
 * HTTP-mode observation; callers should fall back to the browser worker on any
 * error (SPA shells, bot checks, non-text responses, timeouts, blocked URLs).
 */
export async function readPublicPage(
  value: string,
  signal?: AbortSignal,
  options: WebReadOptions = {},
): Promise<ReadablePage> {
  const timeoutMs = Math.max(1000, options.timeoutMs ?? Number(process.env.WEB_READ_TIMEOUT_MS ?? 8000));
  const maxBytes = Math.max(10_000, options.maxBytes ?? Number(process.env.WEB_READ_MAX_BYTES ?? 2_000_000));
  const maxTextChars = Math.max(1000, options.maxTextChars ?? 100_000);
  const minTextChars = Math.max(0, options.minTextChars ?? 80);
  const maxRedirects = Math.max(0, options.maxRedirects ?? 4);
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 10 * 60_000);
  const cacheMaxEntries = Math.max(1, options.cacheMaxEntries ?? 120);
  const lookupImpl = options.lookup ?? cachedLookup;
  const cacheKey = new URL(value).toString();
  if (cacheTtlMs > 0) {
    const hit = cachedPage(cacheKey, cacheTtlMs, cacheMaxEntries);
    if (hit) return hit;
  }
  let current = cacheKey;
  let response:
    | { status: number; headers: IncomingHttpHeaders; body: Buffer; finalUrl: URL }
    | undefined;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resolved = await resolvePublicUrl(current, lookupImpl);
    const result = await requestOnce(
      resolved.url,
      resolved.address,
      resolved.family,
      {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
      },
      timeoutMs,
      maxBytes,
      signal,
    );
    if (result.status >= 300 && result.status < 400 && result.headers.location) {
      if (hop === maxRedirects) throw new Error("Too many redirects");
      current = new URL(String(result.headers.location), resolved.url).toString();
      continue;
    }
    if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`);
    response = { ...result, finalUrl: resolved.url };
    break;
  }
  if (!response) throw new Error("Too many redirects");
  const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
  const isHtml =
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml") ||
    (!contentType && /^\s*<(!doctype|html)/i.test(decodeBody(response.body, contentType).slice(0, 200)));
  const isText =
    contentType.startsWith("text/") ||
    contentType.includes("application/json") ||
    contentType.includes("application/xml");
  if (!isHtml && !isText) throw new Error(`Unsupported content type: ${contentType || "unknown"}`);
  const body = decompress(response.body, response.headers, maxBytes * 2);
  const decoded = decodeBody(body, contentType);
  let page: ReadablePage;
  if (isHtml) {
    const extracted = extractReadableHtml(decoded, maxTextChars);
    const title = extracted.title || response.finalUrl.hostname;
    if (extracted.text.trim().length < minTextChars) {
      throw new Error("Page has too little server-rendered text");
    }
    page = {
      url: response.finalUrl.toString(),
      title,
      text: extracted.text,
      truncated: extracted.truncated,
      mode: "http",
      ...(looksLikeLogin(decoded, response.finalUrl) ? { loginRequired: true } : {}),
    };
  } else {
    const text = decoded.trim().slice(0, maxTextChars);
    page = {
      url: response.finalUrl.toString(),
      title: response.finalUrl.hostname,
      text,
      truncated: decoded.length > maxTextChars,
      mode: "http",
    };
  }
  if (cacheTtlMs > 0) rememberPage(cacheKey, page, cacheMaxEntries);
  return page;
}
