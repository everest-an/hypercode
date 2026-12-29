import { useThreads } from "@copilotkit/react-native/headless";
import Archive from "lucide-react-native/dist/esm/icons/archive.js";
import CalendarDays from "lucide-react-native/dist/esm/icons/calendar-days.js";
import FileText from "lucide-react-native/dist/esm/icons/file-text.js";
import Globe2 from "lucide-react-native/dist/esm/icons/earth.js";
import MessageCircle from "lucide-react-native/dist/esm/icons/message-circle.js";
import Monitor from "lucide-react-native/dist/esm/icons/monitor.js";
import Plus from "lucide-react-native/dist/esm/icons/plus.js";
import RefreshCw from "lucide-react-native/dist/esm/icons/refresh-cw.js";
import Settings2 from "lucide-react-native/dist/esm/icons/settings-2.js";
import Smartphone from "lucide-react-native/dist/esm/icons/smartphone.js";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import { t } from "./i18n";
import { deleteLocalConversation, listLocalConversations } from "./local-cache";
import { PreferencesPanel } from "./preferences-panel";
import { Button, colors, ErrorNotice, Field, LinkRow, Sheet, s } from "./ui";
import { useWorkspace } from "./workspace";

function newThreadId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export type Selection = {
  id: string;
  existing: boolean;
  title?: string;
  archived?: boolean;
};
const ThreadContext = createContext<{
  enabled: boolean;
  selection: Selection;
  visited: Selection[];
  localThreads: Selection[];
  mainId: string;
  loading: boolean;
  error: string;
  retry: () => void;
  select: (selection: Selection) => void;
  start: () => void;
  claimPrompt: (id: number) => boolean;
  refreshLocal: () => Promise<void>;
  renameLocal: (id: string, title: string) => Promise<void>;
  archiveLocal: (id: string, archived: boolean) => Promise<void>;
  deleteLocal: (id: string) => Promise<void>;
} | null>(null);

const serverThreadId = (id: string) => (id === "local" ? "local-main" : id);
export function ThreadsProvider({ children }: { children: ReactNode }) {
  const { workspace, navigate, api, serverUrl } = useWorkspace();
  const handledPrompt = useRef(0);
  const enabled = workspace.runtime.richThreads === true;
  const [selection, setSelection] = useState<Selection>({ id: "local", existing: false });
  const [visited, setVisited] = useState<Selection[]>(() =>
    enabled ? [] : [{ id: "local", existing: false }],
  );
  const [localThreads, setLocalThreads] = useState<Selection[]>([]);
  const [mainId, setMainId] = useState("local");
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const refreshLocal = useCallback(async () => {
    try {
      const result = await api.request<{
        conversations: { id: string; title?: string; archived?: boolean }[];
      }>("/api/conversations", undefined, "GET", 30_000);
      setLocalThreads(
        result.conversations.map((item) => ({
          id: item.id === "local-main" ? "local" : item.id,
          existing: false,
          ...(item.title ? { title: item.title } : {}),
          ...(item.archived ? { archived: true } : {}),
        })),
      );
    } catch {
      const items = await listLocalConversations(serverUrl).catch(() => []);
      setLocalThreads(
        items.map((item) => ({
          id: item.id,
          existing: false,
          ...(item.title ? { title: item.title } : {}),
        })),
      );
    }
  }, [api, serverUrl]);
  const renameLocal = useCallback(
    async (id: string, title: string) => {
      const updated = await api.request<{ title?: string; archived?: boolean }>(
        `/api/conversations/${encodeURIComponent(serverThreadId(id))}`,
        { title },
        "PATCH",
      );
      const patch = (item: Selection) =>
        item.id === id
          ? {
              ...item,
              ...(updated.title ? { title: updated.title } : { title: undefined }),
              ...(updated.archived ? { archived: true } : {}),
            }
          : item;
      setLocalThreads((items) => items.map(patch));
      setVisited((items) => items.map(patch));
      setSelection((current) => (current.id === id ? patch(current) : current));
    },
    [api],
  );
  const archiveLocal = useCallback(
    async (id: string, archived: boolean) => {
      const updated = await api.request<{ title?: string; archived?: boolean }>(
        `/api/conversations/${encodeURIComponent(serverThreadId(id))}`,
        { archived },
        "PATCH",
      );
      const patch = (item: Selection) =>
        item.id === id
          ? { ...item, ...(updated.archived ? { archived: true } : { archived: undefined }) }
          : item;
      setLocalThreads((items) => items.map(patch));
      setVisited((items) => items.map(patch));
      setSelection((current) => (current.id === id ? patch(current) : current));
    },
    [api],
  );
  const deleteLocal = useCallback(
    async (id: string) => {
      await api.request(
        `/api/conversations/${encodeURIComponent(serverThreadId(id))}`,
        undefined,
        "DELETE",
        30_000,
      );
      await deleteLocalConversation(serverUrl, serverThreadId(id)).catch(() => {});
      setLocalThreads((items) => items.filter((item) => item.id !== id));
      setVisited((items) => items.filter((item) => item.id !== id));
      setSelection((current) => (current.id === id ? { id: "local", existing: false } : current));
    },
    [api, serverUrl],
  );
  useEffect(() => {
    if (enabled) return;
    void refreshLocal();
  }, [enabled, refreshLocal]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setLoading(true);
    setError("");
    void api
      .request<{ threadId: string; existing: boolean }>("/api/main-thread")
      .then((main) => {
        if (!active) return;
        const next = { id: main.threadId, existing: main.existing };
        setMainId(next.id);
        setSelection(next);
        setVisited([next]);
        setLoading(false);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api, enabled, attempt]);
  function select(next: Selection) {
    setSelection(next);
    setVisited((items) => (items.some((item) => item.id === next.id) ? items : [...items, next]));
    navigate("chat");
  }
  return (
    <ThreadContext.Provider
      value={{
        claimPrompt: (id) => {
          if (handledPrompt.current === id) return false;
          handledPrompt.current = id;
          return true;
        },
        enabled,
        mainId,
        visited,
        localThreads,
        loading,
        error,
        retry: () => setAttempt((n) => n + 1),
        selection,
        select,
        start: () => select({ id: newThreadId(), existing: false }),
        refreshLocal,
        renameLocal,
        archiveLocal,
        deleteLocal,
      }}
    >
      {children}
    </ThreadContext.Provider>
  );
}
export function useMuseThread() {
  const context = useContext(ThreadContext);
  if (!context) throw new Error("Threads provider is unavailable");
  return context;
}
export function ThreadsSheet({ onClose }: { onClose: () => void }) {
  const {
    enabled,
    selection,
    visited,
    localThreads,
    mainId,
    loading,
    error: mainError,
    retry,
    select,
    start,
    refreshLocal,
    renameLocal,
    archiveLocal,
    deleteLocal,
  } = useMuseThread();
  useEffect(() => {
    if (!enabled) void refreshLocal();
  }, [enabled, refreshLocal]);
  const { workspace, open, navigate, refresh } = useWorkspace();
  const threads = useThreads({ agentId: "default", enabled, includeArchived: true, limit: 20 });
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [archived, setArchived] = useState(false);
  async function mutate(action: () => Promise<void>) {
    setError("");
    try {
      await action();
      setEditing(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  function go(section: "browser" | "calendar" | "files" | "apps") {
    onClose();
    navigate(section);
  }
  return (
    <Sheet
      title="HyperCode"
      subtitle={workspace.mode === "sample" ? t("Your workspace") : workspace.profile.name}
      onClose={onClose}
    >
      <View style={{ gap: 14 }}>
        {enabled && loading ? (
          <>
            <ErrorNotice error={mainError} />
            {mainError ? (
              <Button onPress={retry}>{t("Retry main chat")}</Button>
            ) : (
              <ActivityIndicator color={colors.blueDark} />
            )}
          </>
        ) : enabled ? (
          <>
            <LinkRow
              icon={MessageCircle}
              title={t("Main chat")}
              detail={t("Your ongoing conversation")}
              onPress={() => {
                select({ id: mainId, existing: true });
                onClose();
              }}
            />
            <Button
              primary
              icon={Plus}
              onPress={() => {
                start();
                onClose();
              }}
            >
              {t("New side chat")}
            </Button>
            <View style={[s.between, { marginTop: 12 }]}>
              <Text style={s.heading}>{t("Side chats")}</Text>
              <Button small onPress={() => setArchived(!archived)}>
                {archived ? t("Show active") : t("Archived")}
              </Button>
            </View>
            {threads.isLoading && <ActivityIndicator color={colors.blueDark} />}
            <ErrorNotice error={error || threads.error?.message} />
            {threads.error && (
              <Button small onPress={threads.refetchThreads}>
                {t("Retry conversations")}
              </Button>
            )}
            {!archived &&
              visited
                .filter(
                  (item) =>
                    item.id !== mainId && !threads.threads.some((saved) => saved.id === item.id),
                )
                .map((item, index) => (
                  <LinkRow
                    key={item.id}
                    icon={MessageCircle}
                    title={t("Side chat {count}", { count: index + 1 })}
                    detail={t("Open in this app")}
                    onPress={() => {
                      select(item);
                      onClose();
                    }}
                  />
                ))}
            {threads.threads
              .filter((thread) => thread.id !== mainId && thread.archived === archived)
              .map((thread) => (
                <View
                  key={thread.id}
                  style={{
                    paddingVertical: 12,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.line,
                    gap: 10,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("Open conversation: {name}", { name: thread.name || t("Untitled conversation") })}
                    accessibilityState={{ selected: selection.id === thread.id }}
                    onPress={() => {
                      select({ id: thread.id, existing: true });
                      onClose();
                    }}
                    style={[s.row, { gap: 10 }]}
                  >
                    <MessageCircle size={19} color={colors.text} />
                    <Text style={[s.text, { flex: 1 }]}>
                      {thread.name || t("Untitled conversation")}
                    </Text>
                  </Pressable>
                  {editing === thread.id && (
                    <Field label={t("Conversation name")} value={name} onChangeText={setName} />
                  )}
                  <View style={[s.row, { gap: 8 }]}>
                    <Button
                      small
                      disabled={threads.isMutating || (editing === thread.id && !name.trim())}
                      onPress={() => {
                        if (editing === thread.id)
                          void mutate(() => threads.renameThread(thread.id, name.trim()));
                        else {
                          setEditing(thread.id);
                          setName(thread.name || "");
                        }
                      }}
                    >
                      {editing === thread.id ? t("Save name") : t("Rename")}
                    </Button>
                    <Button
                      small
                      icon={Archive}
                      disabled={threads.isMutating}
                      onPress={() =>
                        void mutate(() =>
                          thread.archived
                            ? threads.unarchiveThread(thread.id)
                            : threads.archiveThread(thread.id),
                        )
                      }
                    >
                      {thread.archived ? t("Restore") : t("Archive")}
                    </Button>
                  </View>
                </View>
              ))}
            {!threads.isLoading &&
              !threads.error &&
              !threads.threads.some(
                (thread) => thread.id !== mainId && thread.archived === archived,
              ) && (
                <Text style={s.muted}>
                  {archived
                    ? t("No archived conversations.")
                    : t("Keep a separate topic here. Your main chat is always available.")}
                </Text>
              )}
            <ErrorNotice error={threads.fetchMoreError?.message} />
            {threads.hasMoreThreads && (
              <Button small busy={threads.isFetchingMoreThreads} onPress={threads.fetchMoreThreads}>
                {t("Load more conversations")}
              </Button>
            )}
            <Text style={s.small}>
              {t("Side chats keep their own conversation context. Your agent’s saved memory is shared.")}
            </Text>
          </>
        ) : (
          <>
            <LinkRow
              icon={MessageCircle}
              title={t("Main chat")}
              detail={
                selection.id === mainId ? t("Current conversation") : t("Your conversation")
              }
              onPress={() => {
                select({ id: mainId, existing: false });
                onClose();
              }}
            />
            <Button
              primary
              icon={Plus}
              onPress={() => {
                start();
                onClose();
              }}
            >
              {t("New side chat")}
            </Button>
            <View style={[s.between, { marginTop: 12 }]}>
              <Text style={s.heading}>{t("Side chats")}</Text>
              <Button small onPress={() => setArchived(!archived)}>
                {archived ? t("Show active") : t("Archived")}
              </Button>
            </View>
            {(() => {
              const rows = [
                ...localThreads,
                ...visited.filter(
                  (item) =>
                    item.id !== mainId &&
                    !localThreads.some((thread) => thread.id === item.id),
                ),
              ].filter(
                (item) => item.id !== mainId && Boolean(item.archived) === archived,
              );
              if (!rows.length)
                return (
                  <Text style={s.muted}>
                    {archived
                      ? t("No archived conversations.")
                      : t("Keep a separate topic here. Your main chat is always available.")}
                  </Text>
                );
              return rows.map((item, index) => (
                <View
                  key={item.id}
                  style={{
                    paddingVertical: 12,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.line,
                    gap: 10,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("Open conversation: {name}", {
                      name: item.title || t("Untitled conversation"),
                    })}
                    accessibilityState={{ selected: selection.id === item.id }}
                    onPress={() => {
                      select(item);
                      onClose();
                    }}
                    style={[s.row, { gap: 10 }]}
                  >
                    <MessageCircle size={19} color={colors.text} />
                    <Text style={[s.text, { flex: 1 }]}>
                      {item.title || t("Side chat {count}", { count: index + 1 })}
                    </Text>
                  </Pressable>
                  {editing === item.id && (
                    <Field label={t("Conversation name")} value={name} onChangeText={setName} />
                  )}
                  <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                    <Button
                      small
                      disabled={editing === item.id && !name.trim()}
                      onPress={() => {
                        if (editing === item.id) {
                          void mutate(() => renameLocal(item.id, name.trim()));
                        } else {
                          setEditing(item.id);
                          setName(item.title || "");
                        }
                      }}
                    >
                      {editing === item.id ? t("Save name") : t("Rename")}
                    </Button>
                    <Button
                      small
                      icon={Archive}
                      onPress={() => void mutate(() => archiveLocal(item.id, !item.archived))}
                    >
                      {item.archived ? t("Restore") : t("Archive")}
                    </Button>
                    <Button
                      small
                      danger
                      onPress={() => void mutate(() => deleteLocal(item.id))}
                    >
                      {t("Delete")}
                    </Button>
                  </View>
                </View>
              ));
            })()}
            <Text style={s.small}>
              {t("Side chats keep their own conversation context. Your agent’s saved memory is shared.")}
            </Text>
          </>
        )}
        <View style={s.divider} />
        <LinkRow
          icon={Plus}
          title={t("Delegate task")}
          detail={t("A plan, document, or spending summary")}
          onPress={() => {
            onClose();
            open({ type: "delegate" });
          }}
        />
        <LinkRow
          icon={Globe2}
          title={t("Browser")}
          detail={t("Persistent browsing sessions")}
          onPress={() => go("browser")}
        />
        {workspace.computerEnabled !== false && (
          <LinkRow
            icon={Monitor}
            title={t("Agent computer")}
            detail={t("Terminal and workspace files")}
            onPress={() => {
              onClose();
              open({ type: "computer" });
            }}
          />
        )}
        <LinkRow icon={CalendarDays} title={t("Calendar")} onPress={() => go("calendar")} />
        <LinkRow icon={FileText} title={t("Files")} onPress={() => go("files")} />
        {Platform.OS === "web" && (
          <LinkRow
            icon={Smartphone}
            title={t("Connect your phone")}
            detail={t("Scan once to use this workspace on your phone")}
            onPress={() => {
              onClose();
              open({ type: "pair-phone" });
            }}
          />
        )}
        <LinkRow icon={Settings2} title={t("Apps & settings")} onPress={() => go("apps")} />
        <Button small icon={RefreshCw} onPress={() => void mutate(refresh)}>
          {t("Refresh workspace")}
        </Button>
        <View style={s.divider} />
        <Text style={s.heading}>{t("Language & color")}</Text>
        <PreferencesPanel />
      </View>
    </Sheet>
  );
}
