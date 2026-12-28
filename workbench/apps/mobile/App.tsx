import { CopilotKitProvider } from "@copilotkit/react-native/headless";
import { StatusBar } from "expo-status-bar";
import type { LucideIcon } from "lucide-react-native";
import Bell from "lucide-react-native/dist/esm/icons/bell.js";
import Check from "lucide-react-native/dist/esm/icons/check.js";
import Lightbulb from "lucide-react-native/dist/esm/icons/lightbulb.js";
import Menu from "lucide-react-native/dist/esm/icons/menu.js";
import MessageCircle from "lucide-react-native/dist/esm/icons/message-circle.js";
import Network from "lucide-react-native/dist/esm/icons/network.js";
import PanelsTopLeft from "lucide-react-native/dist/esm/icons/panels-top-left.js";
import Shapes from "lucide-react-native/dist/esm/icons/shapes.js";
import SquareCheck from "lucide-react-native/dist/esm/icons/square-check.js";
import SquarePen from "lucide-react-native/dist/esm/icons/square-pen.js";
import X from "lucide-react-native/dist/esm/icons/x.js";
import {
  Component,
  type ErrorInfo,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  ActivityIndicator,
  AppState,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import type { Section, Workspace } from "../../packages/domain/src";
import {
  AgentStatus,
  AppsScreen,
  GoalsScreen,
  IdeasScreen,
} from "./src/agent-ui";
import { AgentWorkspaceProvider, useAgentWorkspace } from "./src/agent-workspace";
import {
  createSession,
  defaultApiUrl,
  MuseApi,
  revokeSession,
  ServerUnreachableError,
  SessionExpiredError,
} from "./src/api";
import { WorkspaceTools } from "./src/workspace-tools";
import { ComposerSettingsProvider } from "./src/composer-context";
import { ComputerEntry } from "./src/computer";
import { ComputerDraftProvider } from "./src/computer-drafts";
import { ConnectScreen } from "./src/connect";
import { registerPush } from "./src/push";
import {
  clearConnection,
  loadConnection,
  type SavedConnection,
  saveConnection,
} from "./src/connection";
import { t } from "./src/i18n";
import { PreferencesProvider, usePreferences } from "./src/preferences";
import { loadLocalWorkspace, saveLocalWorkspace } from "./src/local-cache";
import { type PairingTarget, parsePairingLink } from "./src/pairing";
import { nowMs, reportRum } from "./src/rum";
import { ThreadsProvider, ThreadsSheet, useMuseThread } from "./src/threads";

const BrowserScreen = lazy(() =>
  import("./src/screens").then((module) => ({ default: module.BrowserScreen })),
);
const CalendarScreen = lazy(() =>
  import("./src/screens").then((module) => ({ default: module.CalendarScreen })),
);
const FilesScreen = lazy(() =>
  import("./src/screens").then((module) => ({ default: module.FilesScreen })),
);
const MailScreen = lazy(() =>
  import("./src/screens").then((module) => ({ default: module.MailScreen })),
);
const KnowledgeScreen = lazy(() =>
  import("./src/knowledge").then((module) => ({ default: module.KnowledgeScreen })),
);
const MissionControlScreen = lazy(() =>
  import("./src/mission-control").then((module) => ({ default: module.MissionControlScreen })),
);
const Details = lazy(() => import("./src/details").then((module) => ({ default: module.Details })));
const ChatScreen = lazy(() =>
  import("./src/chat").then((module) => ({ default: module.ChatScreen })),
);
import { Button, colors, ErrorNotice, IconButton, InlineSheetContext, Mascot, s } from "./src/ui";
import { TabletSidebar } from "./src/tablet-sidebar";
import { type Detail, useWorkspace, WorkspaceContext } from "./src/workspace";

const nav: { id: Section; label: string; icon: LucideIcon }[] = [
  { id: "chat", label: "Chat", icon: MessageCircle },
  { id: "activity", label: "Home", icon: PanelsTopLeft },
  { id: "ideas", label: "Ideas", icon: Lightbulb },
  { id: "knowledge", label: "Knowledge", icon: Network },
  { id: "goals", label: "Goals", icon: SquareCheck },
  { id: "apps", label: "Apps", icon: Shapes },
];
const titles: Partial<Record<Section, { title: string; subtitle: string }>> = {
  activity: { title: "Home", subtitle: "Your cloud agents, at a glance." },
  chat: { title: "Chat", subtitle: "Talk to your cloud agent." },
  ideas: { title: "Ideas", subtitle: "Useful next steps, grounded in your world." },
  goals: {
    title: "Goals",
    subtitle: "Longer-term goals and things to keep an eye on.",
  },
  apps: {
    title: "Apps",
    subtitle: "Connections, capabilities and what your agent remembers.",
  },
  connections: { title: "Apps", subtitle: "Connections and capabilities." },
  mail: { title: "Mail", subtitle: "The conversations behind your work." },
  calendar: { title: "Calendar", subtitle: "Time for what matters." },
  browser: { title: "Browser", subtitle: "Your connected browsing sessions." },
  files: { title: "Files", subtitle: "Documents, forms and filled copies." },
  knowledge: {
    title: "Knowledge",
    subtitle: "Your projects, notes, tasks and memories linked automatically.",
  },
};
class AppErrorBoundary extends Component<
  { children: ReactNode; onReset: () => void },
  { error?: Error }
> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep the screen recoverable instead of letting an upgrade-time render
    // error turn into a blank launch or an app exit.
    console.error("[HyperCode] render error", error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <SafeAreaView
        style={{
          flex: 1,
          backgroundColor: colors.canvas,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 18,
        }}
      >
        <Mascot size={56} />
        <ErrorNotice
          error={t("HyperCode hit a startup error after the upgrade: {message}", { message: this.state.error.message })}
        />
        <Button
          primary
          onPress={() => {
            this.setState({ error: undefined });
            this.props.onReset();
          }}
        >
          {t("Reset connection and reopen")}
        </Button>
        <Text style={[s.small, { textAlign: "center" }]}>
          {t(
            "Your files and workspace stay on the server. This only clears the saved session on this phone.",
          )}
        </Text>
      </SafeAreaView>
    );
  }
}

function isLocalWebOrigin(url: string) {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url);
}

export default function App() {
  return (
    <PreferencesProvider>
      <AppRoot />
    </PreferencesProvider>
  );
}

function AppRoot() {
  const { resolvedMode } = usePreferences();
  const [connection, setConnection] = useState<SavedConnection>();
  const [lastUrl, setLastUrl] = useState<string>();
  const [scanned, setScanned] = useState<PairingTarget>();
  const [notice, setNotice] = useState("");
  const [ready, setReady] = useState(false);

  // A QR code opened with the Camera app arrives as a deep link, including on a cold start.
  useEffect(() => {
    const receive = (value: string | null) => {
      const target = value ? parsePairingLink(value) : undefined;
      if (target) setScanned(target);
    };
    const subscription = Linking.addEventListener("url", (event) => receive(event.url));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const initial = await Linking.getInitialURL().catch(() => null);
        const paired = initial ? parsePairingLink(initial) : undefined;
        if (paired) setScanned(paired);
        const saved = await loadConnection();
        if (saved) {
          setConnection(saved);
          setLastUrl(saved.url);
        } else if (Platform.OS === "web" && !paired && isLocalWebOrigin(defaultApiUrl)) {
          // The local browser is already trusted. A cloud web entry or a phone does not
          // get a workspace for free: it starts on the create/sign-in screen instead.
          try {
            const session = await createSession(defaultApiUrl);
            const next = { url: defaultApiUrl, token: session.token };
            setConnection(next);
            setLastUrl(next.url);
            void saveConnection(next).catch(() => {});
          } catch (e) {
            if (e instanceof ServerUnreachableError) setNotice(e.message);
          }
        }
      } catch (e) {
        // A corrupt upgrade-time save must not leave the app on the splash
        // screen forever. Clear it and let the person reconnect.
        await clearConnection().catch(() => {});
        setNotice(
          e instanceof Error
            ? `The saved workspace could not be read: ${e.message}`
            : t("The saved workspace could not be read. Connect again."),
        );
      } finally {
        setReady(true);
      }
    })();
  }, []);

  const connected = useCallback(
    (next: SavedConnection) => {
      if (connection && connection.token !== next.token)
        void revokeSession(connection.url, connection.token).catch(() => {});
      setConnection(next);
      setLastUrl(next.url);
      setScanned(undefined);
      setNotice("");
      void saveConnection(next).catch(() => {});
    },
    [connection],
  );

  const disconnect = useCallback(
    (message = "") => {
      if (connection) void revokeSession(connection.url, connection.token).catch(() => {});
      setConnection(undefined);
      setScanned(undefined);
      setNotice(message);
      void clearConnection().catch(() => {});
    },
    [connection],
  );

  const expire = useCallback(async () => {
    // A workspace key can mint a fresh session without asking the person to find
    // their key again. Only fall back to the connect screen when that fails.
    if (connection?.accessKey) {
      try {
        const session = await createSession(connection.url, connection.accessKey);
        const next = { ...connection, token: session.token };
        setConnection(next);
        void saveConnection(next).catch(() => {});
        return;
      } catch {
        // fall through to disconnect
      }
    }
    disconnect(t("Your session expired. Create a workspace or connect again."));
  }, [connection, disconnect]);

  return (
    <SafeAreaProvider>
      <StatusBar style={resolvedMode === "dark" ? "light" : "dark"} />
      <AppErrorBoundary
        onReset={() => disconnect(t("The previous session was reset after a startup error."))}
      >
        {!ready ? (
        <SafeAreaView
          style={{
            flex: 1,
            backgroundColor: colors.canvas,
            alignItems: "center",
            justifyContent: "center",
            gap: 18,
          }}
        >
          <Mascot size={56} />
          <ActivityIndicator color={colors.blueDark} />
        </SafeAreaView>
      ) : scanned ? (
        <ConnectScreen
          key={`${scanned.url} ${scanned.code}`}
          scanned={scanned}
          notice={notice}
          onConnected={connected}
          onCancel={connection ? () => setScanned(undefined) : undefined}
        />
      ) : connection ? (
        <CopilotKitProvider
          runtimeUrl={`${connection.url}/api/copilotkit`}
          headers={{ Authorization: `Bearer ${connection.token}` }}
        >
          <WorkspaceApp
            connection={connection}
            onExpired={expire}
            onDisconnect={() => disconnect()}
          />
        </CopilotKitProvider>
      ) : (
        <ConnectScreen initialUrl={lastUrl} notice={notice} onConnected={connected} />
      )}
      </AppErrorBoundary>
    </SafeAreaProvider>
  );
}
const bootReported = new Set<string>();
function WorkspaceApp({
  connection,
  onExpired,
  onDisconnect,
}: {
  connection: SavedConnection;
  onExpired: () => void;
  onDisconnect: () => void;
}) {
  const api = useMemo(
    () => new MuseApi(connection.token, connection.url, onExpired),
    [connection, onExpired],
  );
  useEffect(() => {
    void registerPush(api);
  }, [api]);
  const [workspace, setWorkspace] = useState<Workspace>();
  useEffect(() => {
    if (bootReported.has(connection.url)) return;
    bootReported.add(connection.url);
    reportRum(connection.url, "app_boot", nowMs(), { meta: { platform: Platform.OS } });
    if (Platform.OS === "web" && typeof performance !== "undefined") {
      const entries = (
        performance as unknown as {
          getEntriesByType?: (type: string) => Array<Record<string, number>>;
        }
      ).getEntriesByType?.("navigation");
      const nav = entries?.[0];
      if (nav) {
        const load = Math.round(nav.loadEventEnd || nav.domContentLoadedEventEnd || nav.responseEnd || 0);
        reportRum(connection.url, "page_load", load, {
          meta: {
            ttfb: Math.round(Math.max(0, (nav.responseStart || 0) - (nav.requestStart || 0))),
            dcl: Math.round(nav.domContentLoadedEventEnd || 0),
            load,
          },
        });
      }
    }
  }, [connection.url]);
  useEffect(() => {
    // Warm the lazy screens after the first screen is interactive so switching
    // tabs and opening details does not wait for a chunk download.
    const nav = (globalThis as { navigator?: { connection?: { saveData?: boolean } } })
      .navigator;
    if (nav?.connection?.saveData) return;
    let cancelled = false;
    const warm = () => {
      if (cancelled) return;
      void Promise.allSettled([
        import("./src/screens"),
        import("./src/details"),
        import("./src/knowledge"),
        import("./src/mission-control"),
        import("./src/chat"),
      ]);
    };
    const scope = globalThis as typeof globalThis & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    const handle =
      typeof scope.requestIdleCallback === "function"
        ? scope.requestIdleCallback(warm, { timeout: 2500 })
        : undefined;
    const timer = handle === undefined ? setTimeout(warm, 1500) : undefined;
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (handle !== undefined && typeof scope.cancelIdleCallback === "function") {
        scope.cancelIdleCallback(handle);
      }
    };
  }, []);
  const [section, setSection] = useState<Section>("activity");
  const [detail, setDetail] = useState<Detail>();
  const [toast, setToast] = useState("");
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState<{ id: number; text: string }>();
  const [draftQuote, setDraftQuote] = useState<{ id: number; text: string }>();
  const refresh = useCallback(async () => {
    const snapshot = await api.request<Workspace>("/api/workspace");
    setWorkspace(snapshot);
    setError("");
    void saveLocalWorkspace(connection.url, snapshot).catch(() => {});
  }, [api, connection.url]);
  useEffect(() => {
    let active = true;
    void loadLocalWorkspace(connection.url).then((cached) => {
      // Show the last known workspace immediately; the live refresh below
      // replaces it as soon as the server answers.
      if (active && cached) setWorkspace((current) => current ?? cached);
    });
    return () => {
      active = false;
    };
  }, [connection.url]);
  // 401 由 MuseApi 的 onUnauthorized 退回登录屏；这里还要清掉上一次快照，
  // 否则过期后界面继续显示"已连接"的样子，点哪都失败却没有解释
  const fail = useCallback((e: unknown) => {
    if (e instanceof SessionExpiredError) setWorkspace(undefined);
    setError(e instanceof Error ? e.message : String(e));
  }, []);
  useEffect(() => {
    void refresh().catch(fail);
  }, [refresh, fail]);
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh().catch(fail);
    });
    return () => listener.remove();
  }, [refresh, fail]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5500);
    return () => clearTimeout(timer);
  }, [toast]);
  const navigate = useCallback(
    (next: Section) =>
      setSection(next === "today" ? "chat" : next === "connections" ? "apps" : next),
    [],
  );
  const open = useCallback((next: Detail) => setDetail(next), []);
  const close = useCallback(() => setDetail(undefined), []);
  const ask = useCallback((text: string) => {
    setPrompt({ id: Date.now(), text });
    setSection("chat");
  }, []);
  const quote = useCallback((text: string) => {
    setDraftQuote({ id: Date.now(), text });
    setDetail(undefined);
    setSection("chat");
  }, []);
  if (!workspace)
    return (
      <SafeAreaView
        style={{
          flex: 1,
          backgroundColor: colors.canvas,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 18,
        }}
      >
        <Mascot size={56} />
        {error ? (
          <>
            <ErrorNotice error={error} />
            <Button onPress={() => void refresh().catch((e) => setError(String(e)))}>
              {t("Try again")}
            </Button>
            <Button small onPress={onDisconnect}>
              {t("Connect another computer")}
            </Button>
          </>
        ) : (
          <>
            <ActivityIndicator color={colors.blueDark} />
            <Text style={s.muted}>{t("Opening your workspace…")}</Text>
          </>
        )}
      </SafeAreaView>
    );
  return (
    <WorkspaceContext.Provider
      value={{
        workspace,
        api,
        section,
        navigate,
        refresh,
        open,
        close,
        notify: setToast,
        ask,
        quote,
        serverUrl: connection.url,
        email: connection.email,
        provisionUrl: connection.provisionUrl,
        disconnect: onDisconnect,
      }}
    >
      <ComposerSettingsProvider>
      <AgentWorkspaceProvider>
        <ComputerDraftProvider key={connection.token}>
          <ThreadsProvider>
            <WorkspaceShell
              detail={detail}
              toast={toast}
              clearToast={() => setToast("")}
              error={error}
              prompt={prompt}
              quote={draftQuote}
            />
          </ThreadsProvider>
        </ComputerDraftProvider>
      </AgentWorkspaceProvider>
      </ComposerSettingsProvider>
    </WorkspaceContext.Provider>
  );
}
function WorkspaceShell({
  detail,
  toast,
  clearToast,
  error,
  prompt,
  quote,
}: {
  detail?: Detail;
  toast: string;
  clearToast: () => void;
  error: string;
  prompt?: { id: number; text: string };
  quote?: { id: number; text: string };
}) {
  const { workspace, section, navigate, open, close } = useWorkspace();
  const [chatVisited, setChatVisited] = useState(false);
  useEffect(() => {
    if (section === "chat") setChatVisited(true);
  }, [section]);
  const { data } = useAgentWorkspace();
  const {
    selection,
    visited,
    mainId,
    loading: threadsLoading,
    error: threadsError,
    retry: retryThreads,
    start: startThread,
    enabled: richThreads,
  } = useMuseThread();
  const [threadsOpen, setThreadsOpen] = useState(false);
  const { width } = useWindowDimensions();
  const desktop = width >= 900;
  // iPad landscape (and desktop windows) get a persistent sidebar plus a
  // detail pane, like a native split-view app; compact phones keep the tabs.
  const isWide = width >= 1024;
  const pending =
    (data?.notifications.filter((n) => !n.read).length || 0) +
    workspace.actions.filter((a) => a.status === "awaiting_review").length;
  const activeTask =
    data?.tasks.find(
      (task) => task.status === "waiting_approval" || task.status === "waiting_input",
    ) || data?.tasks.find((task) => task.status === "running");
  const agentName = data?.identity.name || "HyperCode";
  const status = activeTask
    ? activeTask.status === "waiting_approval"
      ? t("Ready to review · {title}", { title: activeTask.title })
      : activeTask.status === "waiting_input"
        ? t("Needs your input · {title}", { title: activeTask.title })
        : activeTask.plan.find((step) => step.status === "running")?.title || activeTask.title
    : data?.tasks.some((task) => task.status === "queued")
      ? t("Picking up your next task…")
      : t("Here when you need me");
  const rawTitle = titles[section] || titles.apps;
  const title = rawTitle ? { title: t(rawTitle.title), subtitle: t(rawTitle.subtitle) } : undefined;
  const detailKey = detail
    ? detail.type === "task"
      ? detail.taskId
      : detail.type === "file"
        ? detail.file.id
        : detail.type === "browser"
          ? detail.browser.id
          : detail.type === "review"
            ? detail.action.id
            : detail.type === "mail"
              ? detail.mail.id
              : detail.type === "email"
                ? JSON.stringify(detail.draft)
                : detail.type === "event"
                  ? detail.event?.id || "event-new"
                  : detail.type
    : undefined;
  const inlineOverlay = isWide && (detail || threadsOpen);
  const Screen =
    section === "mail"
      ? MailScreen
      : section === "calendar"
        ? CalendarScreen
        : section === "browser"
          ? BrowserScreen
          : section === "files"
            ? FilesScreen
          : section === "knowledge"
            ? KnowledgeScreen
            : section === "activity"
              ? MissionControlScreen
              : section === "ideas"
                ? IdeasScreen
                : section === "goals"
                  ? GoalsScreen
                  : AppsScreen;
  const utility = ["mail", "calendar", "browser", "files"].includes(section);
  const toastNotice = !!toast && (
    <View
      style={[
        s.row,
        {
          gap: 10,
          padding: 14,
          backgroundColor: colors.primary,
          borderRadius: 20,
          maxWidth: 560,
        },
      ]}
    >
      <Check size={16} color={colors.onPrimary} />
      <Text style={{ color: colors.onPrimary, fontSize: 13, flexShrink: 1 }}>{toast}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Dismiss notification")}
        onPress={clearToast}
      >
        <X size={16} color={colors.onPrimary} />
      </Pressable>
    </View>
  );
  return (
    <>
      <WorkspaceTools />
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }} edges={["top", "bottom"]}>
        <View
          style={{
            flex: 1,
            width: "100%",
            maxWidth: isWide ? undefined : 760,
            alignSelf: "center",
            flexDirection: isWide ? "row" : "column",
          }}
        >
          {isWide && (
            <TabletSidebar
              pending={pending}
              onOpenMenu={() => {
                close();
                setThreadsOpen(true);
              }}
              onCloseMenu={() => setThreadsOpen(false)}
            />
          )}
          <View style={{ flex: 1, minWidth: 0, position: "relative" }}>
          {isWide && (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                paddingHorizontal: 28,
                paddingTop: 20,
                paddingBottom: 14,
                borderBottomWidth: 1,
                borderBottomColor: colors.line,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[s.title, { fontSize: 24 }]}>{title?.title}</Text>
                {!!title?.subtitle && <Text style={s.muted}>{title.subtitle}</Text>}
              </View>
              <View style={[s.row, { gap: 8 }]}>
                {section === "chat" && richThreads && (
                  <IconButton
                    icon={SquarePen}
                    label={t("Start a new side chat")}
                    onPress={startThread}
                  />
                )}
                <IconButton
                  icon={Bell}
                  label={t("Notifications, {count} unread or pending", { count: pending })}
                  onPress={() => open({ type: "notifications" })}
                />
                {pending > 0 && (
                  <View
                    pointerEvents="none"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 4,
                      position: "absolute",
                      top: 7,
                      right: 9,
                      backgroundColor: colors.blueDark,
                    }}
                  />
                )}
              </View>
            </View>
          )}
          {!isWide && (
          <View
            style={{
              height: desktop ? 132 : 108,
              paddingTop: desktop ? 14 : 2,
              marginHorizontal: 18,
            }}
          >
            <View style={{ position: "absolute", left: 0, top: 16 }}>
              <IconButton
                icon={Menu}
                label={t("Open conversations and menu")}
                onPress={() => setThreadsOpen(true)}
              />
            </View>
            <View style={{ alignItems: "center", gap: 1 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Open {name} activity and approvals", { name: agentName })}
                onPress={() => navigate("activity")}
                style={({ pressed }) => ({
                  alignItems: "center",
                  maxWidth: "70%",
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <Mascot size={desktop ? 50 : 42} variant={data?.identity.avatar} />
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: "600",
                    color: colors.text,
                    letterSpacing: -0.35,
                  }}
                >
                  {agentName}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 10, color: colors.muted, marginBottom: 5 }}
                >
                  {status}
                </Text>
              </Pressable>
              {section === "chat" && <ComputerEntry />}
            </View>
            <View style={{ position: "absolute", right: 0, top: 16 }}>
              {section === "chat" && richThreads && (
                <View style={{ position: "absolute", right: 44, top: 0 }}>
                  <IconButton
                    icon={SquarePen}
                    label={t("Start a new side chat")}
                    onPress={startThread}
                  />
                </View>
              )}
              <IconButton
                icon={Bell}
                label={t("Notifications, {count} unread or pending", { count: pending })}
                onPress={() => open({ type: "notifications" })}
              />
              {pending > 0 && (
                <View
                  pointerEvents="none"
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 4,
                    position: "absolute",
                    top: 7,
                    right: 9,
                    backgroundColor: colors.blueDark,
                  }}
                />
              )}
            </View>
          </View>
          )}
          <View style={{ flex: 1, minHeight: 0 }}>
            {section !== "chat" && (
              <ScrollView
                key={section}
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ paddingHorizontal: desktop ? 42 : 22, paddingBottom: 28 }}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
              >
                {(utility || section === "knowledge") && (
                  <Button
                    small
                    style={{ alignSelf: "flex-start", marginBottom: 18 }}
                    onPress={() => navigate("apps")}
                  >
                    {t("Back to Apps")}
                  </Button>
                )}
                {!isWide && (
                  <Text style={[s.title, { fontSize: 25, marginBottom: 22 }]}>{title?.title}</Text>
                )}
                <ErrorNotice error={error} />
                <Suspense
                  fallback={
                    <View style={{ paddingVertical: 36, alignItems: "center" }}>
                      <ActivityIndicator color={colors.blueDark} />
                    </View>
                  }
                >
                  <Screen />
                </Suspense>
              </ScrollView>
            )}
            <View
              style={{
                display: section === "chat" ? "flex" : "none",
                flex: 1,
                paddingHorizontal: desktop ? 42 : 17,
              }}
            >
              <AgentStatus />
              {richThreads ? (
                <>
                  <ErrorNotice error={threadsError} />
                  {threadsError ? (
                    <Button onPress={retryThreads}>{t("Retry main chat")}</Button>
                  ) : threadsLoading ? (
                    <ActivityIndicator color={colors.blueDark} />
                  ) : null}
                  {!threadsLoading && selection.id !== mainId && (
                    <Text style={[s.small, { textAlign: "center", marginBottom: 8 }]}>
                      {t("Side chat")}
                    </Text>
                  )}
                  <Suspense
                    fallback={
                      <View style={{ paddingVertical: 36, alignItems: "center" }}>
                        <ActivityIndicator color={colors.blueDark} />
                      </View>
                    }
                  >
                    {(chatVisited || section === "chat") &&
                      visited.map((thread) => (
                        <View
                          key={thread.id}
                          style={{ display: selection.id === thread.id ? "flex" : "none", flex: 1 }}
                        >
                          <ChatScreen
                            thread={thread}
                            active={section === "chat" && selection.id === thread.id}
                            prompt={selection.id === thread.id ? prompt : undefined}
                            quote={selection.id === thread.id ? quote : undefined}
                          />
                        </View>
                      ))}
                  </Suspense>
                </>
              ) : (
                <Suspense
                  fallback={
                    <View style={{ paddingVertical: 36, alignItems: "center" }}>
                      <ActivityIndicator color={colors.blueDark} />
                    </View>
                  }
                >
                  {(chatVisited || section === "chat") && (
                    <ChatScreen prompt={prompt} quote={quote} active={section === "chat"} />
                  )}
                </Suspense>
              )}
            </View>
          </View>
          {!isWide && (
          <View
            style={{
              paddingHorizontal: 22,
              paddingTop: 10,
              paddingBottom: desktop ? 22 : 7,
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                width: "100%",
                maxWidth: 370,
                padding: 5,
                backgroundColor: colors.subtle,
                borderRadius: 40,
                shadowColor: "#000000",
                shadowOffset: { width: 0, height: 2 },
                shadowOpacity: 0.07,
                shadowRadius: 18,
                elevation: 3,
                borderWidth: 1,
                borderColor: colors.line,
              }}
            >
              {nav.map((item) => {
                const active = section === item.id || (item.id === "apps" && utility);
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityLabel={t(item.label)}
                    accessibilityState={{ selected: active }}
                    onPress={() => navigate(item.id)}
                    style={{
                      flex: 1,
                      height: 47,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active ? colors.selected : "transparent",
                      borderRadius: 28,
                    }}
                  >
                    <item.icon size={23} strokeWidth={1.8} color={colors.text} />
                  </Pressable>
                );
              })}
            </View>
          </View>
          )}
          {inlineOverlay && (
            <View
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: colors.canvas,
              }}
            >
              <InlineSheetContext.Provider value={true}>
                {threadsOpen ? (
                  <ThreadsSheet onClose={() => setThreadsOpen(false)} />
                ) : detail ? (
                  <Suspense fallback={null}>
                    <Details key={detailKey} detail={detail} />
                  </Suspense>
                ) : null}
              </InlineSheetContext.Provider>
            </View>
          )}
          </View>
        </View>
        {/* 详情弹层是 Modal（web 上是 portal），普通绝对定位再高的 zIndex 也在它下面；
            所以提示也走 Modal——条件挂载让它的 portal 后建，才压得住先开的弹层 */}
        {!!toast &&
          (Platform.OS === "web" ? (
            <Modal transparent animationType="none" visible onRequestClose={clearToast}>
              <View
                pointerEvents="box-none"
                style={{
                  position: "absolute",
                  bottom: 94,
                  left: 20,
                  right: 20,
                  alignItems: "center",
                }}
              >
                {toastNotice}
              </View>
            </Modal>
          ) : (
            <View
              pointerEvents="box-none"
              style={{
                position: "absolute",
                bottom: 94,
                left: 20,
                right: 20,
                alignItems: "center",
                zIndex: 50,
              }}
            >
              {toastNotice}
            </View>
          ))}
        {!isWide && threadsOpen && <ThreadsSheet onClose={() => setThreadsOpen(false)} />}
        {!isWide && detail && (
          <Suspense fallback={null}>
            <Details key={detailKey} detail={detail} />
          </Suspense>
        )}
      </SafeAreaView>
    </>
  );
}
