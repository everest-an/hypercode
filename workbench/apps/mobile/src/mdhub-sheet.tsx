import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Button, Card, Chip, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

interface MdhubStatus {
  configured: boolean;
  connected: boolean;
  state: "connected" | "disconnected" | "error";
  api_base: string;
  owner?: string;
  source?: "env" | "stored" | "runtime";
  agent?: { id: string; handle: string; name?: string; email?: string };
  workspace?: { id: string; name?: string };
  last_error?: string;
  connected_at?: string;
}

export function MdhubSheet({ onClose }: { onClose: () => void }) {
  const { api, refresh, notify } = useWorkspace();
  const [status, setStatus] = useState<MdhubStatus>();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setError("");
    void api
      .request<MdhubStatus>("/api/mdhub")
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
      const value = await api.request<MdhubStatus>("/api/mdhub/connect", {
        token: token.trim(),
      });
      setStatus(value);
      setToken("");
      await refresh();
      notify("MDHUB connected.");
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
      const value = await api.request<MdhubStatus>("/api/mdhub/disconnect", {});
      setStatus(value);
      await refresh();
      notify("MDHUB disconnected.");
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
            <Text style={s.label}>MDHUB Agent collaboration</Text>
            <Text selectable style={[s.text, { fontSize: 16 }]}>
              {connected
                ? status?.agent
                  ? `@${status.agent.handle}`
                  : status?.workspace?.name || "Connected"
                : status?.state === "error"
                  ? "Connection needs attention"
                  : "Not connected"}
            </Text>
          </View>
          <Chip>{connected ? "connected" : status?.state === "error" ? "error" : "off"}</Chip>
        </View>
        <Text style={s.small}>
          Bind this workspace to an MDHUB Agent identity. Tasks assigned to the Agent in MDHUB Agent
          Mail run here as durable HyperCode tasks, with progress and results written back to the
          task thread. Finished documents and reports are saved to MDHUB as drafts by default.
        </Text>
      </Card>

      {connected ? (
        <Card style={{ gap: 10 }}>
          <Text style={s.heading}>Connected Agent</Text>
          <Text style={s.small}>Workspace</Text>
          <Text selectable style={s.text}>
            {status?.workspace?.name || status?.workspace?.id || "—"}
          </Text>
          <Text style={s.small}>Agent</Text>
          <Text selectable style={s.text}>
            {status?.agent ? `@${status.agent.handle}` : "—"}
          </Text>
          <Text style={s.small}>MDHUB API</Text>
          <Text selectable style={s.text}>
            {status?.api_base}
          </Text>
          <Button busy={busy === "disconnect"} danger onPress={() => void disconnect()}>
            Disconnect MDHUB
          </Button>
        </Card>
      ) : (
        <View style={{ gap: 12 }}>
          <Text style={s.muted}>
            In MDHUB, open Agent Mail → Agents, create an Agent identity (for example community-a or
            main) and copy its one-time API token. Paste it here; this workspace then acts as that
            Agent.
          </Text>
          <Field
            label="MDHUB Agent API token"
            value={token}
            onChangeText={setToken}
            placeholder="mdhub_pat_..."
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
            Connect MDHUB
          </Button>
        </View>
      )}
    </View>
  );
}
