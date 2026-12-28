import Check from "lucide-react-native/dist/esm/icons/check.js";
import Globe2 from "lucide-react-native/dist/esm/icons/earth.js";
import Hand from "lucide-react-native/dist/esm/icons/hand.js";
import RotateCw from "lucide-react-native/dist/esm/icons/rotate-cw.js";
import { createContext, useContext, useEffect, useState } from "react";
import { ActivityIndicator, AppState, Image, Text, View } from "react-native";
import { z } from "zod";
import type { BrowserSession } from "../../../packages/domain/src";
import { Button, Card, colors, ErrorNotice, s } from "./ui";
import { useWorkspace } from "./workspace";

export const BrowserRunContext = createContext({ running: false, active: false });

const observationSchema = z.object({
  sessionId: z.string().optional(),
  title: z.string(),
  url: z.url(),
  mode: z.enum(["http"]).optional(),
  loginRequired: z.boolean().optional(),
});

function resultValue(result: unknown) {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return undefined;
  }
}

function siteLabel(url: unknown) {
  if (typeof url !== "string") return "Opening a page";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Opening a page";
  }
}

/** A server tool result stays with the request that produced it, including on replay. */
export function BrowserToolCard({
  url,
  result,
  loading,
}: {
  url: unknown;
  result: unknown;
  loading: boolean;
}) {
  const { api, workspace, open } = useWorkspace();
  const { running, active } = useContext(BrowserRunContext);
  const working = loading && active;
  const value = resultValue(result);
  const observation = observationSchema.safeParse(value);
  const toolError = z.object({ error: z.string() }).safeParse(value);
  const sessionId = observation.success ? observation.data.sessionId : undefined;
  const current = workspace.browsers.find((browser) => browser.id === sessionId);
  const [browser, setBrowser] = useState<BrowserSession>();
  const [error, setError] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    async function connect() {
      setError("");
      setPreviewFailed(false);
      try {
        const session = await api.request<BrowserSession>(
          `/api/browsers/${encodeURIComponent(sessionId || "")}`,
        );
        if (active) setBrowser(session);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
    }
    void connect();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void connect();
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [api, sessionId, current?.updatedAt, retry]);

  const visited = observation.success ? observation.data : undefined;
  // A later turn can reuse the same browser. Never label that new page as an old source.
  const preview =
    browser?.status === "active" && browser.url === visited?.url && !previewFailed
      ? browser.previewUrl
      : undefined;
  const failure = toolError.success
    ? toolError.data.error
    : !loading && !visited
      ? "The browser did not return a page. Try your request again."
      : "";
  const needsSignIn = visited?.loginRequired === true;
  return (
    <Card
      style={{ padding: 13, backgroundColor: "#16181C", gap: 12, width: "100%", maxWidth: 440 }}
    >
      <View style={[s.row, { gap: 10 }]}>
        <View style={[s.iconBox, { width: 36, height: 36, borderRadius: 10 }]}>
          <Globe2 size={21} color={colors.blueDark} />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <Text style={[s.text, { fontWeight: "600" }]}>Browser</Text>
          <Text numberOfLines={1} style={[s.small, { fontSize: 12 }]}>
            {working
              ? "Reading the page…"
              : loading
                ? "Browsing paused"
                : failure
                  ? "Couldn’t read the page"
                  : needsSignIn
                    ? "Sign-in needed"
                    : siteLabel(visited?.url)}
          </Text>
        </View>
        {working ? (
          <ActivityIndicator size="small" color={colors.blueDark} />
        ) : visited ? (
          <Check size={17} color="#47896C" accessibilityLabel="Page read" />
        ) : null}
      </View>
      {preview ? (
        <Image
          accessibilityLabel={`Browser preview: ${visited?.title}`}
          source={{ uri: api.url(preview) }}
          style={{ width: "100%", aspectRatio: 1.7, borderRadius: 12, backgroundColor: "#0E0F11" }}
          resizeMode="contain"
          onError={() => setPreviewFailed(true)}
        />
      ) : (
        <View style={{ backgroundColor: "#15171A", borderRadius: 12, padding: 21, gap: 12 }}>
          <Text numberOfLines={2} style={[s.text, { fontSize: 14 }]}>
            {visited?.title || siteLabel(url)}
          </Text>
          {working ? (
            <View style={{ gap: 8 }}>
              {(["90%", "74%", "84%"] as const).map((width) => (
                <View
                  key={width}
                  style={{ height: 7, width, borderRadius: 4, backgroundColor: "#E3E9ED" }}
                />
              ))}
            </View>
          ) : visited ? (
            <Text style={s.small}>
              {needsSignIn
                ? "This page needs you to sign in. Take control, finish signing in, then tell HyperCode to continue."
                : !sessionId
                  ? "Read directly from the page."
                  : browser && browser.url !== visited.url
                    ? "Page visited. The browser has moved on."
                    : browser?.status === "closed"
                      ? "Session saved. Take control to reopen it."
                      : browser?.status === "error"
                        ? "Session needs attention. Take control to reconnect."
                        : previewFailed
                          ? "Preview unavailable. You can still take control."
                          : "Connecting to the saved session…"}
            </Text>
          ) : null}
        </View>
      )}
      <ErrorNotice error={failure || error} />
      {!loading && visited && sessionId && (
        <Button
          icon={Hand}
          disabled={!browser || running}
          onPress={() => browser && open({ type: "browser", browser })}
          style={{ backgroundColor: "#16181C", minHeight: 38, paddingVertical: 8 }}
        >
          {needsSignIn ? "Sign in & take control" : "Take control"}
        </Button>
      )}
      {!loading && visited && !sessionId && (
        <Button
          icon={Globe2}
          disabled={opening || running}
          onPress={() => {
            if (!visited || opening) return;
            setOpening(true);
            setError("");
            void api
              .request<BrowserSession>("/api/browsers", { url: visited.url })
              .then((session) => open({ type: "browser", browser: session }))
              .catch((e) => setError(e instanceof Error ? e.message : String(e)))
              .finally(() => setOpening(false));
          }}
          style={{ backgroundColor: "#16181C", minHeight: 38, paddingVertical: 8 }}
        >
          {opening ? "Opening browser…" : "Open browser"}
        </Button>
      )}
      {!!error && (
        <Button small icon={RotateCw} onPress={() => setRetry((attempt) => attempt + 1)}>
          Reconnect preview
        </Button>
      )}
    </Card>
  );
}
