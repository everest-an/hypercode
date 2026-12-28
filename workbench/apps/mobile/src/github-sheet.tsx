import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Button, Card, Chip, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

interface GithubStatus {
  configured: boolean;
  connected: boolean;
  state: "connected" | "disconnected" | "error";
  api_base: string;
  login?: string;
  name?: string;
  source?: "env" | "stored";
  last_error?: string;
  connected_at?: string;
}

export function GithubSheet({ onClose }: { onClose: () => void }) {
  const { api, refresh, notify } = useWorkspace();
  const [status, setStatus] = useState<GithubStatus>();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setError("");
    void api
      .request<GithubStatus>("/api/github")
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api]);

  async function connect() {
    setBusy("connect");
    setError("");
    try {
      const value = await api.request<GithubStatus>("/api/github/connect", {
        token: token.trim(),
      });
      setStatus(value);
      setToken("");
      await refresh();
      notify("GitHub connected.");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    setError("");
    try {
      const value = await api.request<GithubStatus>("/api/github/disconnect", {});
      setStatus(value);
      await refresh();
      notify("GitHub disconnected.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  const connected = Boolean(status?.connected);
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.between, { gap: 12 }]}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={s.label}>GitHub code publishing</Text>
            <Text selectable style={[s.text, { fontSize: 16 }]}>
              {connected
                ? status?.name
                  ? `${status.name} (@${status.login})`
                  : status?.login
                    ? `@${status.login}`
                    : "Connected"
                : status?.state === "error"
                  ? "Connection needs attention"
                  : "Not connected"}
            </Text>
          </View>
          <Chip>{connected ? "connected" : status?.state === "error" ? "error" : "off"}</Chip>
        </View>
        <Text style={s.small}>
          Connect a GitHub personal access token to make GitHub the default home for code.
          HyperCode publishes generated apps and website source as repositories (private by
          default) and returns the repository and commit links. Tokens are encrypted at rest and
          never shown again.
        </Text>
      </Card>

      {connected ? (
        <Card style={{ gap: 10 }}>
          <Text style={s.heading}>Connected account</Text>
          <Text style={s.small}>Account</Text>
          <Text selectable style={s.text}>
            @{status?.login}
          </Text>
          <Text style={s.small}>GitHub API</Text>
          <Text selectable style={s.text}>
            {status?.api_base}
          </Text>
          {status?.connected_at && (
            <>
              <Text style={s.small}>Connected at</Text>
              <Text selectable style={s.text}>
                {status.connected_at}
              </Text>
            </>
          )}
          <Button busy={busy === "disconnect"} danger onPress={() => void disconnect()}>
            Disconnect GitHub
          </Button>
        </Card>
      ) : (
        <View style={{ gap: 12 }}>
          <Text style={s.muted}>
            Create a classic personal access token with the repo scope, or a fine-grained token
            with repository Contents, Administration and Metadata read/write access. Paste it
            here; the token is validated with GitHub before it is saved.
          </Text>
          <Field
            label="GitHub personal access token"
            value={token}
            onChangeText={setToken}
            placeholder="github_pat_... or ghp_..."
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
          />
          <ErrorNotice error={error || status?.last_error} />
          <Button
            primary
            busy={busy === "connect"}
            disabled={!token.trim()}
            onPress={() => void connect()}
          >
            Connect GitHub
          </Button>
        </View>
      )}
    </View>
  );
}
