import {
  ArrowRight,
  Check,
  Clock3,
  ListChecks,
  Pause,
  Pin,
  Play,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react-native";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { AgentTask } from "../../../packages/domain/src/agent";
import { statusLabel } from "./agent-ui";
import { useAgentWorkspace } from "./agent-workspace";
import { Button, Card, colors, Empty, ErrorNotice, SectionHeading, s } from "./ui";
import { useWorkspace } from "./workspace";

type MissionFilter = "All" | "Needs you" | "Running" | "Finished";

const needsStatus = new Set<AgentTask["status"]>(["waiting_approval", "waiting_input"]);
const runningStatus = new Set<AgentTask["status"]>(["queued", "running", "scheduled"]);
const finishedStatus = new Set<AgentTask["status"]>(["succeeded", "failed", "cancelled"]);

function stamp(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function taskError(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function progress(task: AgentTask) {
  const total = task.plan.length;
  const done = task.plan.filter((step) => step.status === "succeeded").length;
  const next = task.plan.find((step) => step.status === "running" || step.status === "waiting");
  return { total, done, next, pct: total ? Math.round((done / total) * 100) : 0 };
}

function TaskMissionCard({
  task,
  pinned,
  onTogglePin,
}: {
  task: AgentTask;
  pinned: boolean;
  onTogglePin: () => void;
}) {
  const { workspace, api, open, refresh: refreshWorkspace, notify } = useWorkspace();
  const { refresh: refreshAgent, mutate } = useAgentWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState("");
  const action = task.actionId
    ? workspace.actions.find((item) => item.id === task.actionId)
    : undefined;
  const p = progress(task);

  async function run(taskAction: () => Promise<unknown>, message?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await taskAction();
      if (message) notify(message);
      await refreshWorkspace().catch(() => {});
      await refreshAgent().catch(() => {});
      setTimeout(() => {
        void refreshAgent().catch(() => {});
      }, 1200);
    } catch (e) {
      setError(taskError(e));
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "approve" | "deny") {
    if (!action) {
      setError("This review is no longer available. Open the task for details.");
      return;
    }
    await run(
      () =>
        api.request(`/api/actions/${action.id}/decide`, {
          decision,
          hash: action.hash,
        }),
      decision === "approve" ? "Approved. The task will continue." : "Declined.",
    );
  }

  async function sendAnswer() {
    const value = answer.trim();
    if (!value) return;
    await run(async () => {
      await mutate(`/tasks/${task.id}/input`, { answer: value });
      setAnswer("");
    }, "Answer sent.");
  }

  const waiting = needsStatus.has(task.status);
  const tint =
    task.status === "waiting_approval"
      ? colors.lavender
      : task.status === "waiting_input"
        ? colors.sky
        : task.status === "failed"
          ? "#3A1F1B"
          : task.status === "succeeded"
            ? colors.green
            : "#16181C";

  return (
    <View>
      <Card style={{ padding: 18, gap: 12, borderRadius: 22, backgroundColor: tint }}>
        <View style={[s.row, { gap: 11, alignItems: "flex-start" }]}>
          <View
            style={[
              s.iconBox,
              {
                width: 36,
                height: 36,
                backgroundColor: waiting ? colors.orange : colors.sky,
              },
            ]}
          >
            <ListChecks size={18} color={colors.blueDark} />
          </View>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={s.heading}>{task.title}</Text>
            <Text style={s.small}>
              {statusLabel(task.status)}
              {p.total ? ` · ${p.done}/${p.total} steps` : ""}
              {task.updatedAt ? ` · ${stamp(task.updatedAt)}` : ""}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pinned ? `Unpin ${task.title}` : `Pin ${task.title}`}
            onPress={() => {
              onTogglePin();
            }}
            hitSlop={10}
            style={{ padding: 4 }}
          >
            <Pin size={17} color={pinned ? colors.blueDark : colors.muted} />
          </Pressable>
        </View>

        {!!p.total && (
          <View style={{ height: 4, backgroundColor: colors.line, borderRadius: 4 }}>
            <View
              style={{
                height: 4,
                width: `${p.pct}%`,
                backgroundColor: "#6AAEE0",
                borderRadius: 4,
              }}
            />
          </View>
        )}

        {(task.question || task.result || task.error || p.next?.title) && (
          <Text numberOfLines={3} style={s.muted}>
            {task.question || task.error || task.result || p.next?.title}
          </Text>
        )}

        {task.status === "waiting_approval" && (
          <View style={{ gap: 10 }}>
            <View style={[s.row, { gap: 6 }]}>
              <Clock3 size={13} color={colors.blueDark} />
              <Text style={[s.small, { color: colors.blueDark, fontWeight: "600" }]}>
                {action ? action.title : "Waiting for your review"}
              </Text>
            </View>
            <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
              <Button
                small
                primary
                icon={Check}
                busy={busy}
                disabled={!action}
                onPress={() => {
              void decide("approve");
                }}
              >
                Approve
              </Button>
              <Button
                small
                icon={X}
                disabled={busy || !action}
                onPress={() => {
              void decide("deny");
                }}
              >
                Decline
              </Button>
              <Button
                small
                icon={ArrowRight}
                disabled={busy}
                onPress={() => {
              if (action) open({ type: "review", action });
                  else open({ type: "task", taskId: task.id });
                }}
              >
                Review
              </Button>
            </View>
          </View>
        )}

        {task.status === "waiting_input" && (
          <View style={{ gap: 9 }}>
            <Text style={[s.small, { color: colors.blueDark, fontWeight: "600" }]}>
              Your input is needed
            </Text>
            <View style={[s.row, { gap: 8 }]}>
              <TextInput
                accessibilityLabel={`Answer for ${task.title}`}
                value={answer}
                onChangeText={setAnswer}
                placeholder={task.question || "Type your answer"}
                placeholderTextColor={colors.muted}
                onSubmitEditing={() => void sendAnswer()}
                style={[
                  s.input,
                  {
                    flex: 1,
                    backgroundColor: "#16181C",
                    borderColor: colors.line,
                    color: colors.text,
                  },
                ]}
              />
              <Button
                small
                primary
                icon={ArrowRight}
                busy={busy}
                disabled={!answer.trim()}
                onPress={() => {
              void sendAnswer();
                }}
              >
                Send
              </Button>
            </View>
            <Button
              small
              disabled={busy}
              onPress={() => {
              open({ type: "task", taskId: task.id });
              }}
            >
              Open task for details
            </Button>
          </View>
        )}

        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          {["queued", "running", "scheduled", "waiting_input", "waiting_approval"].includes(
            task.status,
          ) && (
            <Button
              small
              icon={Pause}
              busy={busy}
              onPress={() => {
              void run(
                  () => mutate(`/tasks/${task.id}/control`, { action: "pause" }),
                  "Task paused.",
                );
              }}
            >
              Pause
            </Button>
          )}
          {task.status === "paused" && (
            <Button
              small
              icon={Play}
              busy={busy}
              onPress={() => {
              void run(
                  () => mutate(`/tasks/${task.id}/control`, { action: "resume" }),
                  "Task resumed.",
                );
              }}
            >
              Resume
            </Button>
          )}
          {task.status === "failed" && (
            <Button
              small
              icon={RefreshCw}
              busy={busy}
              onPress={() => {
              void run(
                  () => mutate(`/tasks/${task.id}/control`, { action: "retry" }),
                  "Task retried.",
                );
              }}
            >
              Retry
            </Button>
          )}
          <Button
            small
            icon={ArrowRight}
            onPress={() => {
              open({ type: "task", taskId: task.id });
            }}
          >
            Open
          </Button>
        </View>
        <ErrorNotice error={error} />
      </Card>
    </View>
  );
}

export function MissionControlScreen() {
  const { data, error, refresh } = useAgentWorkspace();
  const { navigate, notify } = useWorkspace();
  const [filter, setFilter] = useState<MissionFilter>("All");
  const [pinned, setPinned] = useState<string[]>([]);
  const [showAllFinished, setShowAllFinished] = useState(false);

  const tasks = useMemo(
    () => [...(data?.tasks || [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [data?.tasks],
  );
  const needs = tasks.filter((task) => needsStatus.has(task.status));
  const running = tasks.filter((task) => runningStatus.has(task.status));
  const paused = tasks.filter((task) => task.status === "paused");
  const finished = tasks.filter((task) => finishedStatus.has(task.status));
  const pinnedTasks = tasks.filter((task) => pinned.includes(task.id));
  const visibleFinished = showAllFinished ? finished : finished.slice(0, 8);

  function togglePin(taskId: string) {
    setPinned((current) =>
      current.includes(taskId) ? current.filter((id) => id !== taskId) : [...current, taskId],
    );
  }

  const counts = {
    All: tasks.length,
    "Needs you": needs.length,
    Running: running.length + paused.length,
    Finished: finished.length,
  };

  function renderTask(task: AgentTask) {
    return (
      <TaskMissionCard
        key={task.id}
        task={task}
        pinned={pinned.includes(task.id)}
        onTogglePin={() => togglePin(task.id)}
      />
    );
  }

  return (
    <View style={{ gap: 22 }}>
      <View
        style={[
          s.row,
          {
            gap: 12,
            flexWrap: "wrap",
            padding: 18,
            borderRadius: 22,
            backgroundColor: colors.sky,
            borderWidth: 1,
            borderColor: colors.line,
          },
        ]}
      >
        <View style={{ flex: 1, minWidth: 200, gap: 5 }}>
          <View style={[s.row, { gap: 6 }]}>
            <Sparkles size={13} color={colors.blueDark} />
            <Text style={[s.label, { color: colors.blueDark }]}>Cloud mission control</Text>
          </View>
          <Text style={[s.heading, { fontSize: 19 }]}>
            {needs.length
              ? `${needs.length} task${needs.length === 1 ? "" : "s"} waiting for you`
              : running.length + paused.length
                ? `${running.length + paused.length} task${running.length + paused.length === 1 ? "" : "s"} running`
                : "Everything is under control"}
          </Text>
          <Text style={s.small}>
            Your cloud agent keeps working while this app is closed.
          </Text>
        </View>
        <Button primary icon={Sparkles} onPress={() => navigate("chat")}>
          New task
        </Button>
      </View>

      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        {(["All", "Needs you", "Running", "Finished"] as MissionFilter[]).map((item) => (
          <Pressable
            key={item}
            accessibilityRole="button"
            accessibilityState={{ selected: filter === item }}
            onPress={() => setFilter(item)}
            style={{
              paddingHorizontal: 13,
              paddingVertical: 8,
              borderRadius: 20,
              borderWidth: 1,
              borderColor: filter === item ? colors.blueDark : "transparent",
              backgroundColor: filter === item ? colors.blue : "#16181C",
            }}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: "600",
                color: filter === item ? colors.text : colors.muted,
              }}
            >
              {item}
              {counts[item] ? ` · ${counts[item]}` : ""}
            </Text>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          onPress={() => void refresh().catch(() => {})}
          style={[s.row, { gap: 5, paddingHorizontal: 8, paddingVertical: 8 }]}
        >
          <RefreshCw size={14} color={colors.muted} />
          <Text style={s.small}>Refresh</Text>
        </Pressable>
      </View>

      <ErrorNotice error={error} />

      {!data && !error && (
        <Text style={s.muted}>Loading your cloud tasks…</Text>
      )}

      {filter === "All" && !!pinnedTasks.length && (
        <View style={{ gap: 13 }}>
          <SectionHeading title="Pinned" />
          {pinnedTasks.map(renderTask)}
        </View>
      )}

      {(filter === "All" || filter === "Needs you") && (
        <View style={{ gap: 13 }}>
          <SectionHeading title={`Needs you${needs.length ? ` · ${needs.length}` : ""}`} />
          {needs.length ? (
            needs.map(renderTask)
          ) : (
            <Text style={s.muted}>Nothing is waiting for your approval or input.</Text>
          )}
        </View>
      )}

      {(filter === "All" || filter === "Running") && (
        <View style={{ gap: 13 }}>
          <SectionHeading
            title={`Running${running.length + paused.length ? ` · ${running.length + paused.length}` : ""}`}
          />
          {running.length + paused.length ? (
            [...running, ...paused].map(renderTask)
          ) : (
            <Text style={s.muted}>No tasks are running right now.</Text>
          )}
        </View>
      )}

      {(filter === "All" || filter === "Finished") && (
        <View style={{ gap: 13 }}>
          <SectionHeading title={`Finished${finished.length ? ` · ${finished.length}` : ""}`} />
          {visibleFinished.length ? (
            visibleFinished.map(renderTask)
          ) : (
            <Text style={s.muted}>Finished tasks will show up here.</Text>
          )}
          {finished.length > 8 && !showAllFinished && (
            <Button small onPress={() => setShowAllFinished(true)}>
              Show all {finished.length} finished tasks
            </Button>
          )}
        </View>
      )}

      {filter === "All" && !tasks.length && !error && (
        <Empty
          icon={Sparkles}
          title="Start your first cloud task"
          detail="Open Chat and tell HyperCode what you need. Your task will keep running on the server."
        >
          <Button
            primary
            icon={ArrowRight}
            onPress={() => {
              notify("Tell HyperCode what you need.");
              navigate("chat");
            }}
          >
            Go to Chat
          </Button>
        </Empty>
      )}
    </View>
  );
}
