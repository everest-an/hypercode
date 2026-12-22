import { fetch as streamingFetch } from "expo/fetch";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { AppState, Platform } from "react-native";
import type {
  AgentTask,
  AgentWorkspace,
  CreateTaskInput,
} from "../../../packages/domain/src/agent";
import { loadLocalAgentWorkspace, saveLocalAgentWorkspace } from "./local-cache";
import { useWorkspace } from "./workspace";

interface AgentContextValue {
  data?: AgentWorkspace;
  error: string;
  refresh: () => Promise<void>;
  mutate: <T>(path: string, body: unknown) => Promise<T>;
  delegate: (input: CreateTaskInput) => Promise<AgentTask>;
}
const AgentContext = createContext<AgentContextValue | null>(null);
export function AgentWorkspaceProvider({ children }: { children: ReactNode }) {
  const { api, serverUrl } = useWorkspace();
  const [data, setData] = useState<AgentWorkspace>();
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  const lastCacheWrite = useRef(0);
  const applySnapshot = useCallback(
    (next: AgentWorkspace) => {
      setData(next);
      setError("");
      if (Date.now() - lastCacheWrite.current > 30_000) {
        lastCacheWrite.current = Date.now();
        void saveLocalAgentWorkspace(serverUrl, next).catch(() => {});
      }
    },
    [serverUrl],
  );
  const refresh = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      const next = await api.request<AgentWorkspace>("/api/agent", undefined, "GET", 75_000);
      if (version === requestVersion.current) applySnapshot(next);
    } catch (e) {
      if (version === requestVersion.current) setError(e instanceof Error ? e.message : String(e));
      throw e;
    }
  }, [api, applySnapshot]);
  useEffect(() => {
    let alive = true;
    void loadLocalAgentWorkspace(serverUrl).then((cached) => {
      if (!alive || !cached) return;
      // Never let a slower cache read replace a fresh server snapshot.
      setData((current) => current ?? cached);
    });
    return () => {
      alive = false;
    };
  }, [serverUrl]);
  // Event stream: one persistent SSE connection delivers task/approval/notification
  // changes as soon as the cloud worker writes them. The interval poll below stays
  // as a slow safety net for networks or proxies that buffer event streams.
  useEffect(() => {
    let alive = true;
    let controller: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = async (attempt: number) => {
      if (!alive) return;
      controller = new AbortController();
      try {
        const response = await streamingFetch(api.url("/api/agent/events"), {
          headers: {
            Authorization: `Bearer ${api.token}`,
            Accept: "text/event-stream",
          },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`Stream unavailable (${response.status})`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (alive) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const chunk = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let event = "message";
            let payload = "";
            for (const raw of chunk.split("\n")) {
              const line = raw.replace(/\r$/, "");
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) payload += (payload ? "\n" : "") + line.slice(5).trim();
            }
            if (event === "snapshot" && payload) {
              try {
                const next = JSON.parse(payload) as AgentWorkspace;
                if (alive) {
                  // A pushed snapshot is newer than any in-flight full refresh.
                  requestVersion.current += 1;
                  applySnapshot(next);
                }
              } catch {
                // A malformed event is ignored; the next snapshot repairs state.
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
        if (alive) throw new Error("Stream ended");
      } catch {
        if (!alive) return;
        const delay = Math.min(15_000, 1200 * 1.6 ** Math.min(attempt, 6));
        retry = setTimeout(() => void connect(attempt + 1), delay);
      }
    };
    void connect(0);
    return () => {
      alive = false;
      controller?.abort();
      if (retry) clearTimeout(retry);
    };
  }, [api, applySnapshot]);
  useEffect(() => {
    const visible = () =>
      AppState.currentState !== "background" &&
      AppState.currentState !== "inactive" &&
      (Platform.OS !== "web" || typeof document === "undefined" || !document.hidden);
    let polling = false;
    const poll = () => {
      if (!visible() || polling) return;
      polling = true;
      void refresh()
        .catch(() => {})
        .finally(() => {
          polling = false;
        });
    };
    poll();
    // SSE handles real-time changes. This slow poll only reconciles after sleep,
    // reconnects or a proxy that buffers the event stream.
    const timer = setInterval(poll, 30000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") poll();
    });
    if (Platform.OS === "web" && typeof document !== "undefined")
      document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(timer);
      subscription.remove();
      requestVersion.current++;
      if (Platform.OS === "web" && typeof document !== "undefined")
        document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh]);
  const mutate = useCallback(
    async <T,>(path: string, body: unknown): Promise<T> => {
      const result = await api.request<T>(`/api/agent${path}`, body);
      // The successful mutation stays successful even if the following read fails.
      await refresh().catch(() => {});
      return result;
    },
    [api, refresh],
  );
  const delegate = useCallback(
    (input: CreateTaskInput) => mutate<AgentTask>("/tasks", input),
    [mutate],
  );
  return (
    <AgentContext.Provider value={{ data, error, refresh, mutate, delegate }}>
      {children}
    </AgentContext.Provider>
  );
}
export function useAgentWorkspace() {
  const context = useContext(AgentContext);
  if (!context) throw new Error("Agent workspace is unavailable");
  return context;
}
