import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Button, Card, Chip, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

interface AwarenessStatus {
  configured: boolean;
  connected: boolean;
  state: "connected" | "disconnected" | "error";
  api_base: string;
  device_id: string;
  device_name: string;
  memory_id?: string;
  owner?: string;
  source?: "env" | "stored" | "runtime";
  last_error?: string;
  connected_at?: string;
}

export function AwarenessSheet({ onClose }: { onClose: () => void }) {
  const { api, refresh, notify } = useWorkspace();
  const [status, setStatus] = useState<AwarenessStatus>();
  const [token, setToken] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [memoryId, setMemoryId] = useState("");
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setError("");
    void api
      .request<AwarenessStatus>("/api/awareness")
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
      const value = await api.request<AwarenessStatus>("/api/awareness/connect", {
        ...(manual
          ? { api_key: apiKey.trim(), memory_id: memoryId.trim() }
          : { connect_token: token.trim() }),
      });
      setStatus(value);
      setToken("");
      setApiKey("");
      setMemoryId("");
      await refresh();
      notify("Awareness connected.");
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
      const value = await api.request<AwarenessStatus>("/api/awareness/disconnect", {});
      setStatus(value);
      await refresh();
      notify("Awareness disconnected.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  const connected = Boolean(status?.connected);
  const canConnect = manual ? Boolean(apiKey.trim() && memoryId.trim()) : Boolean(token.trim());
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.between, { gap: 12 }]}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={s.label}>Awareness cloud memory</Text>
            <Text selectable style={[s.text, { fontSize: 16 }]}>
              {connected
                ? status?.memory_id || "Connected"
                : status?.state === "error"
                  ? "Connection needs attention"
                  : "Not connected"}
            </Text>
          </View>
          <Chip>{connected ? "connected" : status?.state === "error" ? "error" : "off"}</Chip>
        </View>
        <Text style={s.small}>
          Link this cloud workspace to an Awareness AI Database for shared memory and remote
          triggers. The connector runs on this workspace server, so no local daemon is needed.
        </Text>
      </Card>

      {connected ? (
        <Card style={{ gap: 10 }}>
          <Text style={s.heading}>Connected workspace</Text>
          <Text style={s.small}>Memory database</Text>
          <Text selectable style={s.text}>
            {status?.memory_id}
          </Text>
          <Text style={s.small}>Cloud device</Text>
          <Text selectable style={s.text}>
            {status?.device_name} ({status?.device_id})
          </Text>
          <Text style={s.small}>Awareness API</Text>
          <Text selectable style={s.text}>
            {status?.api_base}
          </Text>
          <Button busy={busy === "disconnect"} danger onPress={() => void disconnect()}>
            Disconnect Awareness
          </Button>
        </Card>
      ) : (
        <View style={{ gap: 12 }}>
          <Text style={s.muted}>
            In Awareness, open Cloud setup (/start) and copy the Connect Token for this database.
            Paste it here to create the cloud link. You can also use an API key and memory id.
          </Text>
          {manual ? (
            <>
              <Field
                label="Awareness API key"
                value={apiKey}
                onChangeText={setApiKey}
                placeholder="aw_..."
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
              />
              <Field
                label="Memory id"
                value={memoryId}
                onChangeText={setMemoryId}
                placeholder="mem_..."
                autoCapitalize="none"
                autoCorrect={false}
              />
            </>
          ) : (
            <Field
              label="Awareness Connect Token"
              value={token}
              onChangeText={setToken}
              placeholder="awc...."
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
            />
          )}
          <ErrorNotice error={error || status?.last_error} />
          <Button
            primary
            busy={busy === "connect"}
            disabled={!canConnect}
            onPress={() => void connect()}
          >
            Connect Awareness
          </Button>
          <Button
            small
            onPress={() => {
              setManual(!manual);
              setError("");
            }}
          >
            {manual ? "Use a Connect Token" : "Use an API key instead"}
          </Button>
        </View>
      )}
    </View>
  );
}
