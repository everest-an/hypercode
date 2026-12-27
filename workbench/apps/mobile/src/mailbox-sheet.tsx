import Copy from "lucide-react-native/dist/esm/icons/copy.js";
import MailCheck from "lucide-react-native/dist/esm/icons/mail-check.js";
import RefreshCw from "lucide-react-native/dist/esm/icons/refresh-cw.js";
import Send from "lucide-react-native/dist/esm/icons/send.js";
import { useEffect, useState } from "react";
import { Share, Text, View } from "react-native";
import { Button, Card, Chip, colors, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

interface MailboxView {
  address: string;
  displayName: string;
  sendMode: "platform" | "smtp" | "google";
  platformConfigured: boolean;
  platformFrom: string;
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    username: string;
    configured: boolean;
  };
}

export function MailboxSheet({ onClose }: { onClose: () => void }) {
  const { workspace, api, refresh, notify } = useWorkspace();
  const [mailbox, setMailbox] = useState<MailboxView>();
  const [displayName, setDisplayName] = useState("HyperCode Mail");
  const [sendMode, setSendMode] = useState<MailboxView["sendMode"]>("platform");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("465");
  const [secure, setSecure] = useState(true);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  function apply(value: MailboxView) {
    setMailbox(value);
    setDisplayName(value.displayName);
    setSendMode(value.sendMode);
    setHost(value.smtp?.host ?? "");
    setPort(String(value.smtp?.port ?? 465));
    setSecure(value.smtp?.secure ?? true);
    setUsername(value.smtp?.username ?? "");
    setPassword("");
  }

  useEffect(() => {
    let active = true;
    setError("");
    void api
      .request<MailboxView>("/api/mailbox")
      .then((value) => {
        if (active) apply(value);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api]);

  async function save() {
    setBusy("save");
    setError("");
    setNotice("");
    try {
      const value = await api.request<MailboxView>("/api/mailbox", {
        displayName,
        sendMode,
        ...(sendMode === "smtp"
          ? {
              smtp: {
                host,
                port: Number(port),
                secure,
                username,
                ...(password ? { password } : {}),
              },
            }
          : {}),
      });
      apply(value);
      await refresh();
      notify("Mailbox settings saved.");
      setNotice("Saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function test() {
    setBusy("test");
    setError("");
    setNotice("");
    try {
      await api.request("/api/mailbox/test", {});
      setNotice("SMTP connection works.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function copy() {
    if (!mailbox) return;
    try {
      await Share.share({ message: mailbox.address });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const google = workspace.connections.find((connection) => connection.id === "google");
  const googleConnected = google?.status === "connected" || google?.status === "sample";
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
          <View style={[s.between, { gap: 12 }]}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={s.label}>Your address</Text>
              <Text selectable style={[s.text, { fontSize: 16 }]}>
                {mailbox?.address ?? "Loading…"}
              </Text>
            </View>
            <Button small icon={Copy} onPress={() => void copy()}>
              Share
            </Button>
          </View>
          <Text style={s.small}>
            Send and receive mail with attachments here. Replies go straight back to this inbox.
            {mailbox?.platformConfigured
              ? " HyperCode Mail is ready on this server."
              : " The operator has not enabled platform SMTP yet."}
          </Text>
        </Card>

        <View style={{ gap: 8 }}>
          <Text style={s.label}>Send mail with</Text>
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            <Button
              small
              primary={sendMode === "platform"}
              disabled={!mailbox?.platformConfigured}
              onPress={() => setSendMode("platform")}
            >
              HyperCode Mail
            </Button>
            <Button
              small
              primary={sendMode === "google"}
              disabled={!googleConnected}
              onPress={() => setSendMode("google")}
            >
              Gmail
            </Button>
            <Button small primary={sendMode === "smtp"} onPress={() => setSendMode("smtp")}>
              My SMTP
            </Button>
          </View>
          {sendMode === "platform" && (
            <Text style={s.small}>
              Sends from HyperCode&apos;s verified address and puts your address in Reply-To, so
              replies still arrive here.
            </Text>
          )}
          {sendMode === "google" && (
            <Text style={s.small}>
              Uses the Gmail account in Connections. Enable sending access there first.
            </Text>
          )}
          {sendMode === "smtp" && (
            <Text style={s.small}>
              Your SMTP server is used for sending. Mail sent to your HyperCode address still
              arrives in this inbox.
            </Text>
          )}
        </View>

        {sendMode === "smtp" && (
          <Card style={{ gap: 12 }}>
            <Text style={s.heading}>SMTP details</Text>
            <Field
              label="SMTP host"
              value={host}
              onChangeText={setHost}
              placeholder="smtp.example.com"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={[s.row, { gap: 12 }]}>
              <View style={{ flex: 1 }}>
                <Field
                  label="Port"
                  value={port}
                  onChangeText={setPort}
                  keyboardType="number-pad"
                  placeholder="465"
                />
              </View>
              <View style={{ flex: 1 }}>
                <Button small onPress={() => setSecure(!secure)}>
                  {secure ? "SSL / TLS" : "STARTTLS"}
                </Button>
              </View>
            </View>
            <Field
              label="Username"
              value={username}
              onChangeText={setUsername}
              placeholder="you@example.com"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Field
              label="Password"
              value={password}
              onChangeText={setPassword}
              placeholder={mailbox?.smtp?.configured ? "Saved — leave blank to keep" : "App password"}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={[s.row, { gap: 10, flexWrap: "wrap" }]}>
              <Button small icon={RefreshCw} busy={busy === "test"} onPress={() => void test()}>
                Test connection
              </Button>
              <Chip tint={mailbox?.smtp?.configured ? "#DCFCE7" : "#F3F4F6"}>
                {mailbox?.smtp?.configured ? "Password saved" : "No password saved"}
              </Chip>
            </View>
          </Card>
        )}

        <ErrorNotice error={error} />
        {!!notice && <Text style={[s.small, { color: colors.blueDark }]}>{notice}</Text>}
        <View style={[s.row, { gap: 10, flexWrap: "wrap" }]}>
          <Button primary icon={MailCheck} busy={busy === "save"} onPress={() => void save()}>
            Save mailbox
          </Button>
          <Button icon={Send} onPress={onClose}>
            Done
          </Button>
        </View>
    </View>
  );
}
