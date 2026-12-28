import type {
  SiteChanges,
  SiteDiffHunk,
  SiteDiffLine,
  SiteFileDiff,
} from "../../../packages/domain/src/index.ts";
import { mimeForName } from "./files.ts";

export interface SiteDiffInputFile {
  path: string;
  bytes: Uint8Array;
  mimeType?: string;
}

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_TEXT_LINES = 3000;
const MAX_LCS_CELLS = 3_000_000;
const MAX_DIFF_LINES = 600;
const DIFF_CONTEXT = 2;

function isTextFile(path: string, mimeType?: string) {
  if (
    mimeType &&
    (mimeType.startsWith("text/") ||
      mimeType === "application/json" ||
      mimeType === "application/javascript" ||
      mimeType === "application/manifest+json" ||
      mimeType === "image/svg+xml")
  )
    return true;
  return /\.(?:html?|css|js|mjs|cjs|jsx|ts|tsx|json|md|txt|csv|svg|xml|webmanifest|map|vue|svelte|yml|yaml|toml|sql|py|sh)$/i.test(
    path,
  );
}

function splitLines(text: string) {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function diffLines(oldText: string, newText: string) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldLines.length > MAX_TEXT_LINES || newLines.length > MAX_TEXT_LINES) {
    return {
      ops: [] as SiteDiffLine[],
      additions: newLines.length,
      deletions: oldLines.length,
      truncated: true,
    };
  }
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  )
    suffix += 1;
  const ops: SiteDiffLine[] = [];
  for (let i = 0; i < prefix; i += 1)
    ops.push({ type: "context", text: oldLines[i], oldLine: i + 1, newLine: i + 1 });
  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  let additions = 0;
  let deletions = 0;
  let truncated = false;
  if (a.length * b.length > MAX_LCS_CELLS) {
    truncated = true;
    additions = b.length;
    deletions = a.length;
    for (let i = 0; i < Math.min(a.length, MAX_DIFF_LINES); i += 1)
      ops.push({ type: "removed", text: a[i], oldLine: prefix + i + 1 });
    for (let j = 0; j < Math.min(b.length, MAX_DIFF_LINES); j += 1)
      ops.push({ type: "added", text: b[j], newLine: prefix + j + 1 });
  } else {
    const n = a.length;
    const m = b.length;
    const width = m + 1;
    const dp = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i * width + j] =
          a[i] === b[j]
            ? dp[(i + 1) * width + j + 1] + 1
            : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({
          type: "context",
          text: a[i],
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ type: "removed", text: a[i], oldLine: prefix + i + 1 });
        deletions += 1;
        i += 1;
      } else {
        ops.push({ type: "added", text: b[j], newLine: prefix + j + 1 });
        additions += 1;
        j += 1;
      }
    }
    while (i < n) {
      ops.push({ type: "removed", text: a[i], oldLine: prefix + i + 1 });
      deletions += 1;
      i += 1;
    }
    while (j < m) {
      ops.push({ type: "added", text: b[j], newLine: prefix + j + 1 });
      additions += 1;
      j += 1;
    }
  }
  for (let s = 0; s < suffix; s += 1) {
    const oldLine = oldLines.length - suffix + s;
    const newLine = newLines.length - suffix + s;
    ops.push({
      type: "context",
      text: oldLines[oldLine],
      oldLine: oldLine + 1,
      newLine: newLine + 1,
    });
  }
  return { ops, additions, deletions, truncated };
}

function buildHunks(ops: SiteDiffLine[]): { hunks: SiteDiffHunk[]; truncated: boolean } {
  const ranges: [number, number][] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].type === "context") continue;
    const start = Math.max(0, index - DIFF_CONTEXT);
    const end = Math.min(ops.length - 1, index + DIFF_CONTEXT);
    const previous = ranges.at(-1);
    if (previous && start <= previous[1] + 1) previous[1] = Math.max(previous[1], end);
    else ranges.push([start, end]);
  }
  const hunks: SiteDiffHunk[] = [];
  let emitted = 0;
  let truncated = false;
  for (const [start, end] of ranges) {
    let lines = ops.slice(start, end + 1);
    if (emitted + lines.length > MAX_DIFF_LINES) {
      const remaining = Math.max(0, MAX_DIFF_LINES - emitted);
      lines = lines.slice(0, remaining);
      truncated = true;
    }
    if (!lines.length) {
      truncated = true;
      break;
    }
    emitted += lines.length;
    const oldLines = lines.filter((line) => line.oldLine !== undefined);
    const newLines = lines.filter((line) => line.newLine !== undefined);
    const previous = ops.slice(0, start);
    const oldStart =
      oldLines[0]?.oldLine ??
      (previous.filter((line) => line.oldLine !== undefined).at(-1)?.oldLine ?? 0) + 1;
    const newStart =
      newLines[0]?.newLine ??
      (previous.filter((line) => line.newLine !== undefined).at(-1)?.newLine ?? 0) + 1;
    hunks.push({
      oldStart,
      oldLines: oldLines.length,
      newStart,
      newLines: newLines.length,
      lines,
    });
    if (truncated) break;
  }
  return { hunks, truncated };
}

export function diffSiteFiles(
  oldFiles: SiteDiffInputFile[],
  newFiles: SiteDiffInputFile[],
): { changes: SiteChanges; files: SiteFileDiff[] } {
  const oldMap = new Map(oldFiles.map((file) => [file.path, file]));
  const newMap = new Map(newFiles.map((file) => [file.path, file]));
  const paths = [...new Set([...oldMap.keys(), ...newMap.keys()])].sort();
  const files: SiteFileDiff[] = [];
  let additions = 0;
  let deletions = 0;
  for (const path of paths) {
    const before = oldMap.get(path);
    const after = newMap.get(path);
    if (
      before &&
      after &&
      Buffer.from(before.bytes).equals(Buffer.from(after.bytes))
    )
      continue;
    const status: SiteFileDiff["status"] = !before
      ? "added"
      : !after
        ? "removed"
        : "modified";
    const mimeType = after?.mimeType ?? before?.mimeType ?? mimeForName(path);
    const textCapable =
      isTextFile(path, mimeType) &&
      (before?.bytes.length ?? 0) <= MAX_TEXT_BYTES &&
      (after?.bytes.length ?? 0) <= MAX_TEXT_BYTES;
    const file: SiteFileDiff = {
      path,
      status,
      binary: !textCapable,
      additions: 0,
      deletions: 0,
      ...(before ? { oldSize: before.bytes.length } : {}),
      ...(after ? { newSize: after.bytes.length } : {}),
      hunks: [],
    };
    if (textCapable) {
      const result = diffLines(
        before ? Buffer.from(before.bytes).toString("utf8") : "",
        after ? Buffer.from(after.bytes).toString("utf8") : "",
      );
      const hunks = buildHunks(result.ops);
      file.additions = result.additions;
      file.deletions = result.deletions;
      file.hunks = hunks.hunks;
      if (result.truncated || hunks.truncated) file.truncated = true;
    }
    additions += file.additions;
    deletions += file.deletions;
    files.push(file);
  }
  return {
    changes: {
      filesChanged: files.length,
      filesAdded: files.filter((file) => file.status === "added").length,
      filesRemoved: files.filter((file) => file.status === "removed").length,
      filesModified: files.filter((file) => file.status === "modified").length,
      additions,
      deletions,
    },
    files,
  };
}
