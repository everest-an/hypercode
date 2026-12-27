import CheckCheck from "lucide-react-native/dist/esm/icons/check-check.js";
import ChevronDown from "lucide-react-native/dist/esm/icons/chevron-down.js";
import ChevronRight from "lucide-react-native/dist/esm/icons/chevron-right.js";
import FileDiff from "lucide-react-native/dist/esm/icons/file-diff.js";
import RefreshCw from "lucide-react-native/dist/esm/icons/refresh-cw.js";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import type {
  ComputerChangeFile,
  ComputerChanges,
} from "../../../packages/domain/src/computer";
import { Button, Card, colors, Empty, ErrorNotice, s, timeLabel } from "./ui";
import { useWorkspace } from "./workspace";

const mono = Platform.OS === "ios" ? "Menlo" : "monospace";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type DiffLine = {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  text: string;
  oldLine?: number;
  newLine?: number;
};
type DiffSection = { path: string; lines: DiffLine[] };

/** Minimal unified-diff parser for the git output returned by /api/computer/changes. */
export function parseUnifiedDiff(diff: string): DiffSection[] {
  const sections: DiffSection[] = [];
  const chunks = diff.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const raw = chunk.split("\n");
    let path = "";
    for (const line of raw) {
      if (line.startsWith("+++ b/")) {
        path = line.slice(6);
        break;
      }
      if (line.startsWith("--- a/")) path = line.slice(6);
    }
    const lines: DiffLine[] = [];
    let oldNo = 0;
    let newNo = 0;
    let inHunk = false;
    for (const line of raw) {
      if (line.startsWith("@@")) {
        const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
        if (!match) continue;
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
        inHunk = true;
        lines.push({ kind: "hunk", text: line });
        continue;
      }
      if (!inHunk) {
        if (line.startsWith("Binary files ") && !lines.length)
          lines.push({ kind: "meta", text: "Binary file changed." });
        continue;
      }
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        lines.push({ kind: "add", text: line.slice(1), newLine: newNo++ });
      } else if (line.startsWith("-")) {
        lines.push({ kind: "del", text: line.slice(1), oldLine: oldNo++ });
      } else if (line.startsWith(" ")) {
        lines.push({ kind: "ctx", text: line.slice(1), oldLine: oldNo++, newLine: newNo++ });
      } else if (line.startsWith("diff --git ")) {
        break;
      }
    }
    if (path) sections.push({ path, lines });
  }
  return sections;
}

const statusLabel: Record<ComputerChangeFile["status"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  changed: "C",
};
const statusColor: Record<ComputerChangeFile["status"], string> = {
  added: "#7AD9A6",
  modified: colors.blueDark,
  deleted: colors.danger,
  changed: colors.muted,
};

function quoteLine(file: string, line: DiffLine) {
  const location =
    line.kind === "add"
      ? `new line ${line.newLine}`
      : line.kind === "del"
        ? `old line ${line.oldLine}`
        : `line ${line.newLine}`;
  const content = line.text.replace(/\s+$/, "").slice(0, 400);
  return `About ${file} (${location}):\n> ${content || " "}\n\n`;
}

export function ReviewChanges({ running, active }: { running: boolean; active: boolean }) {
  const { api, quote, notify } = useWorkspace();
  const [data, setData] = useState<ComputerChanges>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!active || !running) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError("");
    void api
      .request<ComputerChanges>("/api/computer/changes")
      .then((next) => {
        if (!alive) return;
        setData(next);
        const sections = parseUnifiedDiff(next.diff);
        const total = sections.reduce((sum, section) => sum + section.lines.length, 0);
        const open: Record<string, boolean> = {};
        if (next.files.length <= 1 || total <= 300)
          for (const file of next.files) open[file.path] = true;
        else if (next.files[0]) open[next.files[0].path] = true;
        setExpanded(open);
        setShowAll({});
      })
      .catch((e) => {
        if (alive) setError(message(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [api, active, running, retry]);

  const sections = useMemo(() => {
    const map = new Map<string, DiffLine[]>();
    for (const section of parseUnifiedDiff(data?.diff ?? "")) map.set(section.path, section.lines);
    return map;
  }, [data?.diff]);

  async function accept() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.request<ComputerChanges>("/api/computer/changes/accept", {});
      setData(next);
      setExpanded({});
      setShowAll({});
      notify("Marked reviewed. New workspace edits will show here next.");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  if (!running)
    return (
      <Text style={s.muted}>
        Start the computer to review changes made inside /workspace.
      </Text>
    );

  return (
    <View style={{ gap: 12 }}>
      <View style={s.between}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={s.heading}>Review changes</Text>
          <Text style={s.small}>
            {data?.baselineAt
              ? `Compared with baseline from ${timeLabel(data.baselineAt)}`
              : "Unified diff of edits inside /workspace"}
          </Text>
        </View>
        {(busy || loading) && <ActivityIndicator color={colors.blueDark} />}
      </View>
      <ErrorNotice error={error} />
      <View style={[s.row, { flexWrap: "wrap", gap: 8 }]}>
        <Button small icon={RefreshCw} disabled={busy} onPress={() => setRetry((value) => value + 1)}>
          Refresh
        </Button>
        <Button
          small
          primary
          icon={CheckCheck}
          busy={busy}
          disabled={!data?.files.length}
          onPress={() => void accept()}
        >
          Mark reviewed
        </Button>
      </View>
      {!data && loading && <ActivityIndicator color={colors.blueDark} />}
      {data && !data.files.length && (
        <Empty
          icon={FileDiff}
          title="No changes to review"
          detail="When HyperCode or a command edits files in /workspace, the unified diff will appear here."
        />
      )}
      {data?.files.map((file) => {
        const open = !!expanded[file.path];
        const lines = sections.get(file.path) ?? [];
        const all = !!showAll[file.path];
        const visible = all ? lines : lines.slice(0, 200);
        return (
          <Card key={file.path} style={{ gap: 0, padding: 0, overflow: "hidden" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${open ? "Collapse" : "Expand"} diff for ${file.path}`}
              accessibilityState={{ expanded: open }}
              onPress={() => setExpanded((current) => ({ ...current, [file.path]: !open }))}
              style={[s.row, { gap: 10, padding: 14, alignItems: "center" }]}
            >
              {open ? (
                <ChevronDown size={16} color={colors.muted} />
              ) : (
                <ChevronRight size={16} color={colors.muted} />
              )}
              <Text
                style={{
                  color: statusColor[file.status],
                  fontFamily: mono,
                  fontSize: 12,
                  fontWeight: "700",
                  width: 16,
                }}
              >
                {statusLabel[file.status]}
              </Text>
              <Text
                numberOfLines={2}
                style={[s.text, { flex: 1, fontFamily: mono, fontSize: 12 }]}
              >
                {file.path}
              </Text>
              {file.binary ? (
                <Text style={s.small}>binary</Text>
              ) : (
                <Text style={[s.small, { fontFamily: mono }]}>
                  <Text style={{ color: "#7AD9A6" }}>+{file.additions}</Text>{" "}
                  <Text style={{ color: colors.danger }}>-{file.deletions}</Text>
                </Text>
              )}
            </Pressable>
            {open && (
              <View style={{ borderTopWidth: 1, borderTopColor: colors.line }}>
                {visible.length === 0 && (
                  <Text style={[s.small, { padding: 14 }]}>
                    {file.binary ? "Binary file changed." : "No textual diff available."}
                  </Text>
                )}
                {visible.map((line, index) => {
                  if (line.kind === "hunk" || line.kind === "meta")
                    return (
                      <Text
                        key={index}
                        style={{
                          paddingHorizontal: 12,
                          paddingVertical: 5,
                          backgroundColor: colors.sky,
                          color: colors.blueDark,
                          fontFamily: mono,
                          fontSize: 11,
                          lineHeight: 16,
                        }}
                      >
                        {line.text}
                      </Text>
                    );
                  const background =
                    line.kind === "add"
                      ? colors.green
                      : line.kind === "del"
                        ? "#2A1512"
                        : "transparent";
                  const color =
                    line.kind === "add"
                      ? "#A4E8C0"
                      : line.kind === "del"
                        ? "#F3B0AA"
                        : colors.text;
                  const number = line.kind === "del" ? line.oldLine : line.newLine;
                  const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
                  return (
                    <Pressable
                      key={index}
                      accessibilityRole="button"
                      accessibilityLabel={`Quote ${file.path} line ${number}`}
                      onPress={() => quote(quoteLine(file.path, line))}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 3,
                        backgroundColor: pressed ? "#1D2A33" : background,
                      })}
                    >
                      <Text
                        style={{
                          width: 34,
                          textAlign: "right",
                          color: colors.muted,
                          fontFamily: mono,
                          fontSize: 11,
                          lineHeight: 18,
                        }}
                      >
                        {number ?? ""}
                      </Text>
                      <Text
                        style={{
                          width: 10,
                          color,
                          fontFamily: mono,
                          fontSize: 12,
                          lineHeight: 18,
                        }}
                      >
                        {prefix}
                      </Text>
                      <Text
                        selectable
                        style={{
                          flex: 1,
                          color,
                          fontFamily: mono,
                          fontSize: 12,
                          lineHeight: 18,
                        }}
                      >
                        {line.text || " "}
                      </Text>
                    </Pressable>
                  );
                })}
                {lines.length > visible.length && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Show all lines for ${file.path}`}
                    onPress={() => setShowAll((current) => ({ ...current, [file.path]: true }))}
                    style={{ padding: 12, backgroundColor: "#16181C" }}
                  >
                    <Text style={[s.small, { color: colors.blueDark, textAlign: "center" }]}>
                      Show all {lines.length} lines
                    </Text>
                  </Pressable>
                )}
                <Text style={[s.small, { padding: 10, textAlign: "center" }]}>
                  Tap a line to quote it in Chat, then add your comment or instruction.
                </Text>
              </View>
            )}
          </Card>
        );
      })}
      {data?.truncated && (
        <Text style={s.small}>
          This diff is large and was shortened for the phone. Open the file in Files to inspect the
          rest.
        </Text>
      )}
    </View>
  );
}
