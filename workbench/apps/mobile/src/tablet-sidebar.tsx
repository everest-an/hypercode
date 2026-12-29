import { useThreads } from "@copilotkit/react-native/headless";
import type { LucideIcon } from "lucide-react-native";
import CalendarDays from "lucide-react-native/dist/esm/icons/calendar-days.js";
import FileText from "lucide-react-native/dist/esm/icons/file-text.js";
import Globe2 from "lucide-react-native/dist/esm/icons/earth.js";
import Lightbulb from "lucide-react-native/dist/esm/icons/lightbulb.js";
import MailIcon from "lucide-react-native/dist/esm/icons/mail.js";
import Menu from "lucide-react-native/dist/esm/icons/menu.js";
import MessageCircle from "lucide-react-native/dist/esm/icons/message-circle.js";
import Network from "lucide-react-native/dist/esm/icons/network.js";
import PanelsTopLeft from "lucide-react-native/dist/esm/icons/panels-top-left.js";
import Plus from "lucide-react-native/dist/esm/icons/plus.js";
import Shapes from "lucide-react-native/dist/esm/icons/shapes.js";
import SquareCheck from "lucide-react-native/dist/esm/icons/square-check.js";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import type { AgentTask } from "../../../packages/domain/src/agent";
import { useAgentWorkspace } from "./agent-workspace";
import { t } from "./i18n";
import { useMuseThread } from "./threads";
import { colors, ErrorNotice, IconButton, Mascot, s } from "./ui";
import { useWorkspace } from "./workspace";

type NavItem = { id: "activity" | "chat" | "ideas" | "goals" | "apps"; label: string; icon: LucideIcon };
const primaryNav: NavItem[] = [
  { id: "activity", label: "Home", icon: PanelsTopLeft },
  { id: "chat", label: "Chat", icon: MessageCircle },
  { id: "ideas", label: "Ideas", icon: Lightbulb },
  { id: "goals", label: "Goals", icon: SquareCheck },
  { id: "apps", label: "Apps", icon: Shapes },
];
const utilityNav: {
  id: "mail" | "calendar" | "browser" | "files" | "knowledge";
  label: string;
  icon: LucideIcon;
}[] = [
  { id: "mail", label: "Mail", icon: MailIcon },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "browser", label: "Browser", icon: Globe2 },
  { id: "files", label: "Files", icon: FileText },
  { id: "knowledge", label: "Knowledge", icon: Network },
];
const activeTaskStatus = new Set<AgentTask["status"]>([
  "queued",
  "running",
  "waiting_approval",
  "waiting_input",
  "paused",
]);

function taskLabel(status: AgentTask["status"]) {
  if (status === "waiting_approval") return t("Needs approval");
  if (status === "waiting_input") return t("Needs input");
  if (status === "paused") return t("Paused");
  if (status === "queued") return t("Queued");
  return t("Running");
}
function taskColor(status: AgentTask["status"]) {
  if (status === "waiting_approval" || status === "waiting_input") return colors.blueDark;
  if (status === "running") return colors.success;
  return colors.muted;
}

function SectionLabel({ children }: { children: string }) {
  return <Text style={[s.label, { paddingHorizontal: 10, marginTop: 16, marginBottom: 4 }]}>{children}</Text>;
}

function SidebarRow({
  active,
  icon: Icon,
  label,
  detail,
  badge,
  onPress,
}: {
  active?: boolean;
  icon: LucideIcon;
  label: string;
  detail?: string;
  badge?: number;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: !!active }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 12,
        backgroundColor: active ? colors.selected : pressed ? colors.line : "transparent",
      })}
    >
      <Icon size={17} strokeWidth={1.8} color={active ? colors.text : colors.muted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text
          numberOfLines={1}
          style={{ color: active ? colors.text : colors.textSecondary, fontSize: 13, fontWeight: active ? "600" : "400" }}
        >
          {label}
        </Text>
        {!!detail && (
          <Text numberOfLines={1} style={s.small}>
            {detail}
          </Text>
        )}
      </View>
      {!!badge && badge > 0 && (
        <View
          style={{
            minWidth: 18,
            height: 18,
            borderRadius: 9,
            paddingHorizontal: 5,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.blue,
          }}
        >
          <Text style={{ color: colors.blueDark, fontSize: 10, fontWeight: "700" }}>{badge}</Text>
        </View>
      )}
    </Pressable>
  );
}

/** Persistent left column for iPad / landscape split view: navigation, tasks and conversations. */
export function TabletSidebar({
  pending,
  onOpenMenu,
  onCloseMenu,
}: {
  pending: number;
  onOpenMenu: () => void;
  onCloseMenu: () => void;
}) {
  const { workspace: w, section, navigate, open, close } = useWorkspace();
  const { data } = useAgentWorkspace();
  const {
    selection,
    visited,
    localThreads,
    mainId,
    loading: threadsLoading,
    error: threadsError,
    retry: retryThreads,
    select,
    start,
    enabled: richThreads,
  } = useMuseThread();
  const threads = useThreads({
    agentId: "default",
    enabled: richThreads,
    includeArchived: false,
    limit: 20,
  });
  const agentName = data?.identity.name || "HyperCode";
  const activeTasks = (data?.tasks ?? []).filter((task) => activeTaskStatus.has(task.status)).slice(0, 5);
  const utility = ["mail", "calendar", "browser", "files"].includes(section);
  const waiting = (data?.tasks ?? []).filter(
    (task) => task.status === "waiting_approval" || task.status === "waiting_input",
  ).length;
  const status = waiting
    ? t(waiting === 1 ? "{count} task waiting for you" : "{count} tasks waiting for you", { count: waiting })
    : activeTasks.some((task) => task.status === "running")
      ? t("Working on a cloud task")
      : t("Here when you need me");
  function dismiss() {
    onCloseMenu();
    close();
  }
  function go(next: "activity" | "chat" | "ideas" | "goals" | "apps" | "mail" | "calendar" | "browser" | "files" | "knowledge") {
    dismiss();
    navigate(next);
  }
  return (
    <View
      style={{
        width: 292,
        backgroundColor: colors.card,
        borderRightWidth: 1,
        borderRightColor: colors.line,
      }}
    >
      <View style={[s.between, { paddingHorizontal: 14, paddingTop: 16, paddingBottom: 8, gap: 8 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${agentName} activity`}
          onPress={() => go("activity")}
          style={({ pressed }) => [s.row, { flex: 1, gap: 10, opacity: pressed ? 0.7 : 1 }]}
         >
          <Mascot size={36} variant={data?.identity.avatar} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={s.heading}>{agentName}</Text>
            <Text numberOfLines={1} style={s.small}>
              {status}
            </Text>
          </View>
        </Pressable>
        <IconButton icon={Menu} label={t("More workspace options")} onPress={onOpenMenu} />
      </View>
      <ScrollView
        style={{ flex: 1 }}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 24 }}
      >
        <View style={{ gap: 2 }}>
          {primaryNav.map((item) => (
            <SidebarRow
              key={item.id}
              active={section === item.id || (item.id === "apps" && utility)}
              icon={item.icon}
              label={t(item.label)}
              badge={item.id === "activity" ? pending : undefined}
              onPress={() => go(item.id)}
            />
          ))}
        </View>
        <SectionLabel>{t("Workspace")}</SectionLabel>
        <View style={{ gap: 2 }}>
          {utilityNav.map((item) => (
            <SidebarRow
              key={item.id}
              active={section === item.id}
              icon={item.icon}
              label={t(item.label)}
              onPress={() => go(item.id)}
            />
          ))}
        </View>

        <SectionLabel>{t("Cloud tasks")}</SectionLabel>
        {activeTasks.length ? (
          <View style={{ gap: 2 }}>
            {activeTasks.map((task) => (
              <Pressable
                key={task.id}
                accessibilityRole="button"
                accessibilityLabel={`Open task: ${task.title}`}
                onPress={() => {
                  dismiss();
                  open({ type: "task", taskId: task.id });
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 9,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 12,
                  backgroundColor: pressed ? colors.line : "transparent",
                })}
              >
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 4,
                    backgroundColor: taskColor(task.status),
                  }}
                />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 13 }}>
                    {task.title}
                  </Text>
                  <Text numberOfLines={1} style={s.small}>
                    {taskLabel(task.status)}
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>
        ) : (
          <Text style={[s.small, { paddingHorizontal: 10, paddingVertical: 6 }]}>
            {t("No active cloud tasks.")}
          </Text>
        )}

        <View style={[s.between, { paddingHorizontal: 10, marginTop: 16, marginBottom: 4 }]}>
          <Text style={s.label}>{t("Chats")}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Start a new side chat")}
            onPress={() => {
              dismiss();
              start();
            }}
            style={({ pressed }) => [s.row, { gap: 4, opacity: pressed ? 0.6 : 1 }]}
          >
            <Plus size={13} color={colors.blueDark} />
            <Text style={{ color: colors.blueDark, fontSize: 11, fontWeight: "600" }}>{t("New")}</Text>
          </Pressable>
        </View>
        {richThreads ? (
          threadsLoading ? (
            <ActivityIndicator color={colors.blueDark} style={{ marginVertical: 12 }} />
          ) : threadsError ? (
            <View style={{ gap: 8, paddingHorizontal: 10 }}>
              <ErrorNotice error={threadsError} />
              <Pressable accessibilityRole="button" accessibilityLabel={t("Retry chats")} onPress={retryThreads}>
                <Text style={{ color: colors.blueDark, fontSize: 12 }}>{t("Retry chats")}</Text>
              </Pressable>
            </View>
          ) : (
            <View style={{ gap: 2 }}>
              <SidebarRow
                active={section === "chat" && selection.id === mainId}
                icon={MessageCircle}
                label={t("Main chat")}
                detail={t("Ongoing conversation")}
                onPress={() => {
                  dismiss();
                  select({ id: mainId, existing: true });
                }}
              />
              {visited
                .filter(
                  (item) =>
                    item.id !== mainId &&
                    !threads.threads.some((saved) => saved.id === item.id),
                )
                .map((item, index) => (
                  <SidebarRow
                    key={item.id}
                    active={section === "chat" && selection.id === item.id}
                    icon={MessageCircle}
                    label={t("Side chat {count}", { count: index + 1 })}
                    detail={t("Open in this app")}
                    onPress={() => {
                      dismiss();
                      select(item);
                    }}
                  />
                ))}
              {threads.threads
                .filter(
                  (thread) =>
                    thread.id !== mainId &&
                    !thread.archived &&
                    !visited.some((item) => item.id === thread.id),
                )
                .map((thread) => (
                  <SidebarRow
                    key={thread.id}
                    active={section === "chat" && selection.id === thread.id}
                    icon={MessageCircle}
                    label={thread.name || t("Untitled conversation")}
                    onPress={() => {
                      dismiss();
                      select({ id: thread.id, existing: true });
                    }}
                  />
                ))}
              {!!threads.error?.message && <ErrorNotice error={threads.error.message} />}
            </View>
          )
        ) : (
          <View style={{ gap: 2 }}>
            <SidebarRow
              active={section === "chat" && selection.id === mainId}
              icon={MessageCircle}
              label={t("Main chat")}
              detail={w.mode === "sample" ? t("Saved in this workspace") : t("Your conversation")}
              onPress={() => {
                dismiss();
                select({ id: mainId, existing: false });
              }}
            />
            {[
              ...localThreads,
              ...visited.filter(
                (item) =>
                  item.id !== mainId &&
                  !localThreads.some((thread) => thread.id === item.id),
              ),
            ]
              .filter((item) => item.id !== mainId && !item.archived)
              .map((item, index) => (
                <SidebarRow
                  key={item.id}
                  active={section === "chat" && selection.id === item.id}
                  icon={MessageCircle}
                  label={item.title || t("Side chat {count}", { count: index + 1 })}
                  detail={t("Open in this app")}
                  onPress={() => {
                    dismiss();
                    select(item);
                  }}
                />
              ))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
