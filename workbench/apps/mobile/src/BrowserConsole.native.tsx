import { fetch as streamingFetch } from "expo/fetch";
import ChevronDown from "lucide-react-native/dist/esm/icons/chevron-down.js";
import ChevronUp from "lucide-react-native/dist/esm/icons/chevron-up.js";
import CornerDownLeft from "lucide-react-native/dist/esm/icons/corner-down-left.js";
import Delete from "lucide-react-native/dist/esm/icons/delete.js";
import ExternalLink from "lucide-react-native/dist/esm/icons/external-link.js";
import Globe2 from "lucide-react-native/dist/esm/icons/earth.js";
import Hand from "lucide-react-native/dist/esm/icons/hand.js";
import MousePointerClick from "lucide-react-native/dist/esm/icons/mouse-pointer-click.js";
import RefreshCw from "lucide-react-native/dist/esm/icons/refresh-cw.js";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Keyboard,
  Linking,
  PanResponder,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";
import type { BrowserSession } from "../../../packages/domain/src";
import { browserAddress } from "./browser-address";
import { Button, colors, ErrorNotice, s } from "./ui";
import { useWorkspace } from "./workspace";

export interface BrowserConsoleProps {
  browser: BrowserSession;
  onSession?: (session: BrowserSession) => void;
}

const PAGE_WIDTH = 1280;
const PAGE_HEIGHT = 800;

export default function BrowserConsole({ browser, onSession }: BrowserConsoleProps) {
  const { api, refresh } = useWorkspace();
  const [session, setSession] = useState(browser);
  const [url, setUrl] = useState(browser.url);
  const [text, setText] = useState("");
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [frame, setFrame] = useState<string>();
  const [streamLive, setStreamLive] = useState(false);
  const [mode, setMode] = useState<"watch" | "control">("watch");
  const loadedOnce = useRef(false);
  const gestureStart = useRef({ x: 0, y: 0 });

  useEffect(() => {
    setSession(browser);
    setUrl(browser.url);
  }, [browser.id, browser.updatedAt, browser.url]);

  useEffect(() => {
    // Switching sessions must not show the previous page's frame or controls mode.
    setFrame(undefined);
    setStreamLive(false);
    setMode("watch");
    setLoading(true);
    loadedOnce.current = false;
  }, [browser.id]);

  // Live Chromium screencast. Falls back to the signed screenshot preview below
  // when the worker or a proxy cannot keep the SSE stream open.
  useEffect(() => {
    if (session.status !== "active") return;
    let alive = true;
    const controller = new AbortController();
    const connect = async (attempt: number) => {
      if (!alive) return;
      try {
        const response = await streamingFetch(api.url(`/api/browsers/${session.id}/stream`), {
          headers: {
            Authorization: `Bearer ${api.token}`,
            Accept: "text/event-stream",
          },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`Stream unavailable (${response.status})`);
        setStreamLive(true);
        setError("");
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
            for (const raw of chunk.split("\r\n").join("\n").split("\n")) {
              if (raw.startsWith("event:")) event = raw.slice(6).trim();
              else if (raw.startsWith("data:")) payload += (payload ? "\n" : "") + raw.slice(5).trim();
            }
            if (event === "frame" && payload) {
              setFrame(`data:image/jpeg;base64,${payload}`);
              setLoading(false);
              loadedOnce.current = true;
            } else if (event === "error" && payload) {
              try {
                const parsed = JSON.parse(payload) as { message?: string };
                if (parsed.message) setError(parsed.message);
              } catch {}
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
        throw new Error("Stream ended");
      } catch {
        if (!alive) return;
        setStreamLive(false);
        const delay = Math.min(8000, 1000 * 1.6 ** Math.min(attempt, 5));
        const timer = setTimeout(() => void connect(attempt + 1), delay);
        // Keep the timer reachable for abort cleanup.
        controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      }
    };
    void connect(0);
    return () => {
      alive = false;
      controller.abort();
    };
  }, [api, session.id, session.status]);

  useEffect(() => {
    // Screenshot fallback only matters while the live stream is down.
    if (streamLive) return;
    const timer = setInterval(() => setTick((value) => value + 1), 3000);
    return () => clearInterval(timer);
  }, [streamLive]);

  async function act(body: unknown) {
    if (busy || mode !== "control") return;
    setBusy(true);
    setError("");
    try {
      await api.request(`/api/browsers/${session.id}/console`, body);
      setTick((value) => value + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function go() {
    if (busy) return;
    Keyboard.dismiss();
    let target: string;
    try {
      target = browserAddress(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await api.request<BrowserSession>(
        `/api/browsers/${session.id}/navigate`,
        { url: target },
      );
      setSession(next);
      setUrl(next.url);
      loadedOnce.current = false;
      setLoading(true);
      setTick((value) => value + 1);
      onSession?.(next);
      await refresh().catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function tap(locationX: number, locationY: number) {
    if (!size.width || !size.height) return;
    void act({
      type: "click",
      x: Math.max(0, Math.min(PAGE_WIDTH - 1, Math.round((locationX / size.width) * PAGE_WIDTH))),
      y: Math.max(0, Math.min(PAGE_HEIGHT - 1, Math.round((locationY / size.height) * PAGE_HEIGHT))),
    });
  }

  function sendText() {
    const value = text.trim();
    if (!value) return;
    Keyboard.dismiss();
    void act({ type: "text", text: value }).then(() => setText(""));
  }

  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => mode === "control",
        onMoveShouldSetPanResponder: (_, gesture) =>
          mode === "control" && (Math.abs(gesture.dy) > 8 || Math.abs(gesture.dx) > 8),
        onPanResponderGrant: (event) => {
          gestureStart.current = {
            x: event.nativeEvent.locationX,
            y: event.nativeEvent.locationY,
          };
        },
        onPanResponderRelease: (_, gesture) => {
          if (Math.abs(gesture.dx) < 8 && Math.abs(gesture.dy) < 8) {
            tap(gestureStart.current.x, gestureStart.current.y);
            return;
          }
          if (Math.abs(gesture.dy) > Math.abs(gesture.dx))
            void act({
              type: "scroll",
              deltaY: Math.max(-5000, Math.min(5000, -gesture.dy * 2)),
            });
        },
      }),
    [session.id, size.width, size.height, busy, mode],
  );

  return (
    <View style={{ gap: 12 }}>
      <View style={[s.row, { gap: 8 }]}>
        <View
          style={[
            s.row,
            {
              flex: 1,
              gap: 8,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: colors.line,
              backgroundColor: "#16181C",
              paddingHorizontal: 12,
            },
          ]}
        >
          <Globe2 size={16} color={colors.muted} />
          <TextInput
            accessibilityLabel="Website address"
            value={url}
            onChangeText={setUrl}
            onSubmitEditing={() => void go()}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="https://example.com"
            placeholderTextColor={colors.muted}
            style={{ flex: 1, minHeight: 42, color: colors.text, fontSize: 14 }}
          />
        </View>
        <Button small primary busy={busy} disabled={!url.trim()} onPress={() => void go()}>
          Go
        </Button>
      </View>

      <ErrorNotice error={error} />

      <View style={[s.row, { gap: 8, justifyContent: "space-between", flexWrap: "wrap" }]}>
        <View style={[s.row, { gap: 6 }]}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: streamLive ? "#54D18F" : colors.muted,
            }}
          />
          <Text style={s.small}>
            {mode === "control"
              ? "You're in control · Hand back when finished"
              : streamLive
                ? "Watching live · Take control to interact"
                : "Reconnecting live view…"}
          </Text>
        </View>
        <Button
          small
          primary={mode === "watch"}
          icon={mode === "watch" ? MousePointerClick : Hand}
          onPress={() => setMode((value) => (value === "watch" ? "control" : "watch"))}
        >
          {mode === "watch" ? "Take control" : "Hand back"}
        </Button>
      </View>

      <View
        accessible
        accessibilityRole="imagebutton"
        accessibilityLabel={
          mode === "control"
            ? "Remote browser page. Tap to click, swipe to scroll."
            : "Remote browser live view. Take control to interact."
        }
        onLayout={(event) =>
          setSize({
            width: event.nativeEvent.layout.width,
            height: event.nativeEvent.layout.height,
          })
        }
        {...responder.panHandlers}
        style={{
          width: "100%",
          aspectRatio: PAGE_WIDTH / PAGE_HEIGHT,
          borderRadius: 16,
          overflow: "hidden",
          backgroundColor: "#0B0C0E",
          borderWidth: 1,
          borderColor: colors.line,
        }}
      >
        <Image
          source={
            streamLive && frame
              ? { uri: frame }
              : {
                  uri: `${api.url(`/api/browsers/${session.id}/preview`)}?t=${tick}`,
                  headers: { Authorization: `Bearer ${api.token}` },
                }
          }
          resizeMode="contain"
          onLoadStart={() => {
            if (!loadedOnce.current) setLoading(true);
          }}
          onLoadEnd={() => {
            loadedOnce.current = true;
            setLoading(false);
          }}
          onError={() => {
            setLoading(false);
            setError("Preview unavailable. The browser may be disconnected; tap Refresh.");
          }}
          style={{ width: "100%", height: "100%" }}
        />
        {loading && (
          <View
            pointerEvents="none"
            style={{
              ...StyleSheetAbsolute,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <ActivityIndicator color={colors.blueDark} />
          </View>
        )}
      </View>
      <Text style={[s.small, { textAlign: "center" }]}>
        {mode === "control"
          ? "Tap the page to click. Use the field below to type into the selected field."
          : "Live view only. Tap “Take control” to click, type or scroll."}
      </Text>

      <View style={[s.row, { gap: 7, flexWrap: "wrap", justifyContent: "center" }]}>
        <Control icon={CornerDownLeft} label="Enter" disabled={mode !== "control"} onPress={() => void act({ type: "key", key: "Enter" })} />
        <Control icon={CornerDownLeft} label="Tab" disabled={mode !== "control"} onPress={() => void act({ type: "key", key: "Tab" })} />
        <Control icon={Delete} label="Delete" disabled={mode !== "control"} onPress={() => void act({ type: "key", key: "Backspace" })} />
        <Control icon={ChevronUp} label="Up" disabled={mode !== "control"} onPress={() => void act({ type: "scroll", deltaY: -600 })} />
        <Control icon={ChevronDown} label="Down" disabled={mode !== "control"} onPress={() => void act({ type: "scroll", deltaY: 600 })} />
        <Control
          icon={RefreshCw}
          label="Refresh"
          onPress={() => {
            setError("");
            setTick((value) => value + 1);
          }}
        />
        <Control
          icon={ExternalLink}
          label="Open on phone"
          onPress={() => {
            if (session.url) void Linking.openURL(session.url);
          }}
        />
      </View>

      <View style={[s.row, { gap: 8 }]}>
        <TextInput
          accessibilityLabel="Text to type in the browser"
          value={text}
          onChangeText={setText}
          onSubmitEditing={sendText}
          placeholder="Type into the selected field"
          placeholderTextColor={colors.muted}
          editable={mode === "control"}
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
        <Button small primary disabled={!text.trim() || busy || mode !== "control"} onPress={sendText}>
          Send
        </Button>
      </View>
    </View>
  );
}

function Control({
  icon: Icon,
  label,
  onPress,
  disabled,
}: {
  icon: typeof ChevronUp;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        minHeight: 36,
        paddingHorizontal: 12,
        borderRadius: 18,
        borderWidth: 1,
        borderColor: colors.line,
        backgroundColor: pressed ? colors.line : "#16181C",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Icon size={14} color={colors.muted} />
      <Text style={{ fontSize: 12, color: colors.text }}>{label}</Text>
    </Pressable>
  );
}

const StyleSheetAbsolute = {
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
};
