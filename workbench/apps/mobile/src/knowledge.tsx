import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import Svg, { Circle, G, Line, Rect, Text as SvgText } from "react-native-svg";
import Network from "lucide-react-native/dist/esm/icons/network.js";
import RefreshCw from "lucide-react-native/dist/esm/icons/refresh-cw.js";
import Search from "lucide-react-native/dist/esm/icons/search.js";
import { Button, Card, Chip, colors, s } from "./ui";
import { useWorkspace } from "./workspace";

type NodeType =
  | "project"
  | "file"
  | "note"
  | "code"
  | "symbol"
  | "tag"
  | "concept"
  | "task"
  | "goal"
  | "idea"
  | "memory"
  | "chat"
  | "mail"
  | "event"
  | "browser"
  | "artifact";

type GraphNode = {
  id: string;
  type: NodeType;
  label: string;
  project?: string;
  path?: string;
  detail?: string;
  ghost?: boolean;
  degree?: number;
  meta?: Record<string, string | number | boolean | undefined>;
};

type GraphLink = { source: string; target: string; kind: string };

type GraphProject = {
  id: string;
  name: string;
  kind: "local" | "workspace";
  path?: string;
  updatedAt?: string;
};

type KnowledgeGraph = {
  generatedAt: string;
  projects: GraphProject[];
  nodes: GraphNode[];
  links: GraphLink[];
  stats: {
    projects: number;
    files: number;
    notes: number;
    symbols: number;
    topics: number;
    entities: number;
    links: number;
  };
  sources: string[];
  truncated?: boolean;
};

type Preview = { name: string; content: string; truncated?: boolean };

const WIDTH = 900;
const HEIGHT = 600;
const MAX_GRAPH_NODES = 260;

const TYPE_GROUPS: { id: string; label: string; types?: NodeType[] }[] = [
  { id: "all", label: "Everything" },
  { id: "docs", label: "Notes & code", types: ["note", "code", "file"] },
  { id: "work", label: "Tasks & goals", types: ["task", "goal", "idea", "artifact"] },
  { id: "memory", label: "Memory & chat", types: ["memory", "chat"] },
  { id: "topics", label: "Topics & symbols", types: ["tag", "concept", "symbol"] },
  { id: "more", label: "Mail, events & web", types: ["mail", "event", "browser"] },
];

const TYPE_COLOR: Record<NodeType, string> = {
  project: "#7C9CFF",
  note: "#F4C95D",
  code: "#54D18F",
  file: "#9AA0A6",
  symbol: "#C792EA",
  tag: "#FF8A65",
  concept: "#FFB74D",
  task: "#4FC3F7",
  goal: "#64B5F6",
  idea: "#AED581",
  artifact: "#A1887F",
  memory: "#F06292",
  chat: "#BA68C8",
  mail: "#4DB6AC",
  event: "#FFB74D",
  browser: "#90A4AE",
};

const TYPE_LABEL: Record<NodeType, string> = {
  project: "Project",
  file: "File",
  note: "Note",
  code: "Code",
  symbol: "Symbol",
  tag: "Tag",
  concept: "Topic",
  task: "Task",
  goal: "Goal",
  idea: "Idea",
  artifact: "Artifact",
  memory: "Memory",
  chat: "Chat",
  mail: "Mail",
  event: "Event",
  browser: "Browser",
};

export function KnowledgeScreen() {
  const { api } = useWorkspace();
  const { width: windowWidth } = useWindowDimensions();
  const [graph, setGraph] = useState<KnowledgeGraph>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [selectedId, setSelectedId] = useState<string>();
  const [preview, setPreview] = useState<Preview>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(true);

  const load = useCallback(
    async (refresh = false) => {
      if (inFlight.current) return;
      inFlight.current = true;
      if (refresh) setRefreshing(true);
      try {
        const next = await api.request<KnowledgeGraph>(
          `/api/knowledge/graph${refresh ? "?refresh=1" : ""}`,
          undefined,
          "GET",
          60_000,
        );
        if (!mounted.current) return;
        setGraph(next);
        setError("");
      } catch (e) {
        if (!mounted.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight.current = false;
        if (mounted.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [api],
  );

  useEffect(() => {
    mounted.current = true;
    void load(false);
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") void load(false);
    }, 30_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
    // Only reload when the API handle changes; polling handles freshness.
  }, [api, load]);

  const projects = graph?.projects ?? [];
  const projectNames = useMemo(() => new Map(projects.map((item) => [item.id, item.name])), [projects]);

  useEffect(() => {
    if (projectFilter !== "all" && projects.length && !projects.some((item) => item.id === projectFilter)) {
      setProjectFilter("all");
    }
  }, [projectFilter, projects]);

  const visible = useMemo(() => {
    if (!graph) return { nodes: [] as GraphNode[], links: [] as GraphLink[], total: 0, capped: false };
    const group = TYPE_GROUPS.find((item) => item.id === typeFilter);
    const wanted = new Set(group?.types ?? []);
    const needle = query.trim().toLowerCase();
    const matches = (node: GraphNode) => {
      if (typeFilter !== "all" && node.type !== "project" && !wanted.has(node.type)) return false;
      if (projectFilter !== "all" && node.project && node.project !== projectFilter) return false;
      if (!needle) return true;
      return `${node.label} ${node.detail ?? ""} ${node.path ?? ""} ${node.type}`
        .toLowerCase()
        .includes(needle);
    };
    let filtered = graph.nodes.filter(matches);
    if (needle) {
      const matchedIds = new Set(filtered.map((node) => node.id));
      const neighborIds = new Set<string>();
      for (const link of graph.links) {
        if (matchedIds.has(link.source) && !matchedIds.has(link.target)) neighborIds.add(link.target);
        if (matchedIds.has(link.target) && !matchedIds.has(link.source)) neighborIds.add(link.source);
      }
      filtered = graph.nodes.filter(
        (node) =>
          matchedIds.has(node.id) ||
          neighborIds.has(node.id) ||
          node.type === "project" ||
          (!node.project && (node.type === "tag" || node.type === "concept")),
      );
    }
    const total = filtered.length;
    let capped = false;
    if (!needle) {
      const groups = new Map<string, GraphNode[]>();
      for (const node of filtered) {
        const key = node.project ?? "__global";
        const list = groups.get(key) ?? [];
        list.push(node);
        groups.set(key, list);
      }
      const keep = new Set<string>();
      for (const [key, list] of groups) {
        const projectNodes = list.filter((node) => node.type === "project");
        for (const node of projectNodes) keep.add(node.id);
        const limit =
          projectFilter === "all" ? (key === "__global" ? 14 : 24) : key === "__global" ? 20 : 120;
        const others = list
          .filter((node) => node.type !== "project")
          .sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.label.localeCompare(b.label));
        for (const node of others.slice(0, limit)) keep.add(node.id);
      }
      if (keep.size < filtered.length) {
        capped = true;
        filtered = filtered.filter((node) => keep.has(node.id));
      }
    }
    if (filtered.length > MAX_GRAPH_NODES) {
      capped = true;
      const projectsNodes = filtered.filter((node) => node.type === "project");
      const others = filtered
        .filter((node) => node.type !== "project")
        .sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.label.localeCompare(b.label));
      const keep = new Set(projectsNodes.map((node) => node.id));
      for (const node of others) {
        if (keep.size >= MAX_GRAPH_NODES) break;
        keep.add(node.id);
      }
      filtered = filtered.filter((node) => keep.has(node.id));
    }
    const keep = new Set(filtered.map((node) => node.id));
    const links = graph.links.filter((link) => keep.has(link.source) && keep.has(link.target));
    return { nodes: filtered, links, total, capped };
  }, [graph, projectFilter, query, typeFilter]);

  const layout = useMemo(() => {
    const positions = new Map<string, { x: number; y: number }>();
    const clusters: {
      key: string;
      label: string;
      x: number;
      y: number;
      width: number;
      height: number;
      projectNodeId?: string;
    }[] = [];
    const groups = new Map<string, GraphNode[]>();
    for (const node of visible.nodes) {
      const key = node.project ?? "__global";
      const list = groups.get(key) ?? [];
      list.push(node);
      groups.set(key, list);
    }
    const keys = [...groups.keys()].sort((a, b) => {
      if (a === "__global") return 1;
      if (b === "__global") return -1;
      return a.localeCompare(b);
    });
    const cols = Math.max(1, Math.ceil(Math.sqrt(keys.length)));
    const rows = Math.max(1, Math.ceil(keys.length / cols));
    const cellW = WIDTH / cols;
    const cellH = HEIGHT / rows;
    keys.forEach((key, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const cellX = cellW * col;
      const cellY = cellH * row;
      const cx = cellX + cellW / 2;
      const contentTop = cellY + 26;
      const contentHeight = Math.max(40, cellH - 34);
      const cy = contentTop + contentHeight / 2;
      const list = groups.get(key) ?? [];
      const projectNode = list.find((node) => node.type === "project");
      const others = list
        .filter((node) => node.type !== "project")
        .sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.label.localeCompare(b.label));
      clusters.push({
        key,
        label: projectNode?.label ?? "Topics & symbols",
        x: cellX + 5,
        y: cellY + 5,
        width: cellW - 10,
        height: cellH - 10,
        projectNodeId: projectNode?.id,
      });
      if (projectNode) positions.set(projectNode.id, { x: cx, y: cy });
      const maxRadius = Math.max(8, Math.min(cellW / 2 - 22, contentHeight / 2 - 10));
      const count = others.length;
      const minRadius = projectNode ? 26 : 8;
      others.forEach((node, nodeIndex) => {
        if (!projectNode && count === 1) {
          positions.set(node.id, { x: cx, y: cy });
          return;
        }
        const fraction = count > 1 ? Math.sqrt((nodeIndex + 0.4) / count) : 0;
        const radius = minRadius + fraction * Math.max(0, maxRadius - minRadius);
        const angle = nodeIndex * 2.399963229728653 + index * 0.7;
        const x = cx + Math.cos(angle) * radius;
        const y = cy + Math.sin(angle) * radius * 0.92;
        positions.set(node.id, {
          x: Math.max(cellX + 16, Math.min(cellX + cellW - 16, x)),
          y: Math.max(contentTop + 9, Math.min(cellY + cellH - 12, y)),
        });
      });
    });
    return { positions, clusters };
  }, [visible]);

  const labelIds = useMemo(() => {
    const ids = new Set<string>();
    if (selectedId) ids.add(selectedId);
    const byProject = new Map<string, GraphNode[]>();
    for (const node of visible.nodes) {
      if (node.type === "project") continue;
      const key = node.project ?? "__global";
      const list = byProject.get(key) ?? [];
      list.push(node);
      byProject.set(key, list);
    }
    for (const list of byProject.values()) {
      list
        .sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.label.localeCompare(b.label))
        .slice(0, visible.nodes.length <= 90 ? 4 : 2)
        .forEach((node) => ids.add(node.id));
    }
    return ids;
  }, [selectedId, visible.nodes]);

  const selected = useMemo(
    () => graph?.nodes.find((node) => node.id === selectedId),
    [graph, selectedId],
  );

  useEffect(() => {
    setPreview(undefined);
    setPreviewError("");
    if (!selected) return;
    const localPath = selected.path && selected.project?.startsWith("local:");
    const fileId = typeof selected.meta?.fileId === "string" ? selected.meta.fileId : undefined;
    if (!localPath && !fileId) return;
    let active = true;
    setPreviewLoading(true);
    const params = new URLSearchParams();
    if (fileId) params.set("fileId", fileId);
    else {
      params.set("project", selected.project ?? "");
      params.set("path", selected.path ?? "");
    }
    api
      .request<Preview>(`/api/knowledge/file?${params.toString()}`, undefined, "GET", 30_000)
      .then((result) => {
        if (active) setPreview(result);
      })
      .catch((e) => {
        if (active) setPreviewError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (active) setPreviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, selected]);

  const nodeRadius = (node: GraphNode) => {
    if (node.type === "project") return 13;
    const base = 3.8 + Math.min(node.degree ?? 0, 8) * 0.72;
    return selectedId === node.id ? base + 2.5 : base;
  };

  const showLabel = (node: GraphNode) =>
    node.type !== "project" && (labelIds.has(node.id) || node.id === selectedId);

  const generatedLabel = graph ? new Date(graph.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  const selectedProjectName = selected?.project ? projectNames.get(selected.project) : undefined;
  const liveLocal = graph?.sources.includes("local-projects");

  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.row, { gap: 10, alignItems: "flex-start" }]}>
          <View
            style={{
              width: 38,
              height: 38,
              borderRadius: 19,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "#1B2233",
            }}
          >
            <Network size={19} color="#8FB3FF" />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={s.heading}>Automatic knowledge graph</Text>
            <Text style={s.muted}>
              {liveLocal
                ? "Auto-loaded from your open local projects, docs, tasks, memories and chats."
                : "Auto-linked from your files, tasks, goals, memories, mail and conversations."}
              {graph ? ` Updated ${generatedLabel}${graph.truncated ? " · trimmed for size" : ""}.` : ""}
            </Text>
          </View>
          <Button small busy={refreshing} icon={RefreshCw} onPress={() => void load(true)}>
            Refresh
          </Button>
        </View>
        <View style={[s.row, { flexWrap: "wrap", gap: 7 }]}>
          <Chip>{graph?.stats.projects ?? 0} projects</Chip>
          <Chip>{graph?.stats.files ?? 0} files</Chip>
          <Chip>{graph?.stats.symbols ?? 0} symbols</Chip>
          <Chip>{graph?.stats.topics ?? 0} topics</Chip>
          <Chip>{graph?.stats.entities ?? 0} memories & tasks</Chip>
          <Chip>{graph?.stats.links ?? 0} links</Chip>
          {liveLocal ? <Chip tint="#16281F">Local projects</Chip> : null}
        </View>
        {error ? (
          <Text style={[s.small, { color: "#F28B82" }]}>Knowledge graph unavailable: {error}</Text>
        ) : null}
        {graph && !graph.nodes.length && !loading ? (
          <Text style={s.muted}>
            Nothing to link yet. Upload notes or files, finish a task, save a memory, or open a local project — the graph builds itself.
          </Text>
        ) : null}
      </Card>

      <View style={{ gap: 10 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            borderWidth: 1,
            borderColor: colors.line,
            borderRadius: 14,
            backgroundColor: colors.card,
            paddingHorizontal: 12,
          }}
        >
          <Search size={16} color={colors.muted} />
          <TextInput
            accessibilityLabel="Search knowledge graph"
            value={query}
            onChangeText={setQuery}
            placeholder="Search files, symbols, memories, projects…"
            placeholderTextColor={colors.muted}
            style={[
              s.input,
              {
                flex: 1,
                borderWidth: 0,
                backgroundColor: "transparent",
                paddingHorizontal: 0,
              },
            ]}
          />
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingRight: 12 }}>
          <FilterChip label="All projects" active={projectFilter === "all"} onPress={() => setProjectFilter("all")} />
          {projects.map((project) => (
            <FilterChip
              key={project.id}
              label={project.kind === "local" ? `◈ ${project.name}` : project.name}
              active={projectFilter === project.id}
              onPress={() => setProjectFilter(project.id)}
            />
          ))}
        </ScrollView>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingRight: 12 }}>
          {TYPE_GROUPS.map((group) => (
            <FilterChip
              key={group.id}
              label={group.label}
              active={typeFilter === group.id}
              onPress={() => setTypeFilter(group.id)}
            />
          ))}
        </ScrollView>
      </View>

      <Card style={{ padding: 0, overflow: "hidden" }}>
        {loading && !graph ? (
          <View style={{ height: 320, alignItems: "center", justifyContent: "center", gap: 10 }}>
            <ActivityIndicator color={colors.blueDark} />
            <Text style={s.muted}>Building your knowledge graph…</Text>
          </View>
        ) : (
          <View style={{ width: "100%", height: windowWidth >= 900 ? 520 : 360 }}>
            <Svg width="100%" height="100%" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="xMidYMid meet">
              {layout.clusters.map((cluster) => (
                <G
                  key={cluster.key}
                  onPress={() => cluster.projectNodeId && setSelectedId(cluster.projectNodeId)}
                >
                  <Rect
                    x={cluster.x}
                    y={cluster.y}
                    width={cluster.width}
                    height={cluster.height}
                    rx={14}
                    fill="#0B0D10"
                    fillOpacity={0.55}
                    stroke="#1E2024"
                    strokeWidth={1}
                  />
                  <SvgText
                    x={cluster.x + 12}
                    y={cluster.y + 19}
                    fontSize={11}
                    fontWeight="700"
                    fill="#8FB3FF"
                  >
                    {cluster.label.length > 28 ? `${cluster.label.slice(0, 27)}…` : cluster.label}
                  </SvgText>
                </G>
              ))}
              {visible.links.map((link, index) => {
                const from = layout.positions.get(link.source);
                const to = layout.positions.get(link.target);
                if (!from || !to) return null;
                const highlight =
                  selectedId && (link.source === selectedId || link.target === selectedId);
                const strong = link.kind === "import" || link.kind === "wiki";
                return (
                  <Line
                    key={`${link.source}-${link.target}-${link.kind}-${index}`}
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    stroke={highlight ? "#8FB3FF" : "#6E7A8A"}
                    strokeOpacity={highlight ? 0.85 : strong ? 0.38 : 0.16}
                    strokeWidth={highlight ? 1.8 : 0.8}
                  />
                );
              })}
              {visible.nodes.map((node) => {
                const pos = layout.positions.get(node.id);
                if (!pos) return null;
                const r = nodeRadius(node);
                const isSelected = selectedId === node.id;
                const faint =
                  selectedId &&
                  !isSelected &&
                  !visible.links.some(
                    (link) =>
                      (link.source === selectedId && link.target === node.id) ||
                      (link.target === selectedId && link.source === node.id),
                  );
                return (
                  <G
                    key={node.id}
                    onPress={() => setSelectedId(node.id === selectedId ? undefined : node.id)}
                    opacity={faint ? 0.36 : node.ghost ? 0.55 : 1}
                  >
                    <Circle
                      cx={pos.x}
                      cy={pos.y}
                      r={r}
                      fill={TYPE_COLOR[node.type] ?? "#9AA0A6"}
                      stroke={isSelected ? "#FFFFFF" : "#0B0D10"}
                      strokeWidth={isSelected ? 2.2 : 1}
                    />
                    {showLabel(node) ? (
                      <SvgText
                        x={pos.x}
                        y={pos.y + r + 11}
                        fontSize={9}
                        fontWeight={isSelected ? "700" : "400"}
                        fill={isSelected ? "#FFFFFF" : "#AAB4C0"}
                        textAnchor="middle"
                      >
                        {node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label}
                      </SvgText>
                    ) : null}
                  </G>
                );
              })}
            </Svg>
          </View>
        )}
        {graph ? (
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderTopWidth: 1,
              borderTopColor: colors.line,
              gap: 8,
            }}
          >
            <Text style={s.small}>
              Showing {visible.nodes.length}
              {visible.capped ? ` of ${visible.total}` : ""} nodes · tap a node to inspect
            </Text>
            <View style={[s.row, { gap: 10 }]}>
              {[
                ["Project", TYPE_COLOR.project],
                ["Note / code", TYPE_COLOR.note],
                ["Topic", TYPE_COLOR.tag],
                ["Memory", TYPE_COLOR.memory],
              ].map(([label, color]) => (
                <View key={label} style={[s.row, { gap: 4 }]}>
                  <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
                  <Text style={s.small}>{label}</Text>
                </View>
              ))}
            </View>
          </View>
        ) : null}
      </Card>

      {selected ? (
        <Card style={{ gap: 10 }}>
          <View style={[s.between, { gap: 10 }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={[s.row, { gap: 7 }]}>
                <Chip tint={`${TYPE_COLOR[selected.type]}22`}>{TYPE_LABEL[selected.type]}</Chip>
                {selectedProjectName ? <Chip>{selectedProjectName}</Chip> : null}
                {selected.degree ? <Chip>{selected.degree} links</Chip> : null}
              </View>
              <Text style={[s.heading, { marginTop: 8 }]}>{selected.label}</Text>
              {selected.path ? (
                <Text style={[s.small, { color: colors.muted }]} numberOfLines={2}>
                  {selected.path}
                </Text>
              ) : null}
            </View>
            <Button small onPress={() => setSelectedId(undefined)}>
              Close
            </Button>
          </View>
          {selected.detail ? <Text style={s.text}>{selected.detail}</Text> : null}
          {selected.meta && Object.keys(selected.meta).length ? (
            <View style={[s.row, { flexWrap: "wrap", gap: 6 }]}>
              {Object.entries(selected.meta)
                .filter(([, value]) => value !== undefined && value !== "")
                .slice(0, 8)
                .map(([key, value]) => (
                  <Chip key={key}>
                    {key}: {String(value).slice(0, 60)}
                  </Chip>
                ))}
            </View>
          ) : null}
          {previewLoading ? (
            <View style={[s.row, { gap: 8 }]}>
              <ActivityIndicator size="small" color={colors.blueDark} />
              <Text style={s.small}>Loading file preview…</Text>
            </View>
          ) : null}
          {previewError ? (
            <Text style={[s.small, { color: colors.muted }]}>{previewError}</Text>
          ) : null}
          {preview ? (
            <View
              style={{
                backgroundColor: "#0B0D10",
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.line,
                padding: 12,
                maxHeight: 280,
              }}
            >
              <ScrollView nestedScrollEnabled showsVerticalScrollIndicator>
                <Text
                  selectable
                  style={{
                    color: "#D5DDE8",
                    fontSize: 11.5,
                    lineHeight: 17,
                    fontFamily: "monospace",
                  }}
                >
                  {preview.content}
                </Text>
              </ScrollView>
            </View>
          ) : null}
          {visible.links.some((link) => link.source === selected.id || link.target === selected.id) ? (
            <View style={{ gap: 6 }}>
              <Text style={s.small}>Connected to</Text>
              <View style={[s.row, { flexWrap: "wrap", gap: 6 }]}>
                {visible.links
                  .filter((link) => link.source === selected.id || link.target === selected.id)
                  .slice(0, 14)
                  .map((link, index) => {
                    const otherId = link.source === selected.id ? link.target : link.source;
                    const other = graph?.nodes.find((node) => node.id === otherId);
                    if (!other) return null;
                    return (
                      <Pressable
                        key={`${otherId}-${index}`}
                        accessibilityRole="button"
                        onPress={() => setSelectedId(otherId)}
                      >
                        <Chip tint={`${TYPE_COLOR[other.type]}22`}>{other.label}</Chip>
                      </Pressable>
                    );
                  })}
              </View>
            </View>
          ) : null}
        </Card>
      ) : null}
    </View>
  );
}

function FilterChip(props: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      style={{
        paddingHorizontal: 13,
        paddingVertical: 7,
        borderRadius: 18,
        borderWidth: 1,
        borderColor: props.active ? "#8FB3FF" : colors.line,
        backgroundColor: props.active ? "#1B2233" : colors.card,
      }}
    >
      <Text style={{ color: props.active ? "#DCE8FF" : colors.text, fontSize: 12, fontWeight: props.active ? "600" : "400" }}>
        {props.label}
      </Text>
    </Pressable>
  );
}
