import { ArrowLeft, ScanLine } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  claimPairing,
  createSession,
  ServerUnreachableError,
  SessionStatusError,
  suggestedApiUrl,
} from "./api";
import type { SavedConnection } from "./connection";
import type { PairingTarget } from "./pairing";
import { hostOf, normalizeCode, normalizeServerUrl } from "./pairing";
import { Button, Card, colors, ErrorNotice, Field, Mascot, s } from "./ui";

type Mode = "start" | "existing" | "pair";

/**
 * First screen for a phone. A new person should be able to create a workspace and
 * start without ever seeing an access key; opening an existing workspace or pairing
 * with a computer are secondary paths.
 */
export function ConnectScreen(props: {
  scanned?: PairingTarget;
  initialUrl?: string;
  notice?: string;
  onConnected: (connection: SavedConnection) => void;
  onCancel?: () => void;
}) {
  const [mode, setMode] = useState<Mode>(props.scanned ? "pair" : "start");
  const [url, setUrl] = useState(props.scanned?.url ?? props.initialUrl ?? suggestedApiUrl);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState(props.scanned?.code ?? "");
  const [accessKey, setAccessKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const switchMode = (next: Mode) => {
    setMode(next);
    setError("");
  };

  const openWorkspace = async () => {
    const server = normalizeServerUrl(url);
    if (!server) {
      setError("Enter your workspace address, for example acme.cloud.awareliquid.ai.");
      return;
    }
    if (!accessKey.trim()) {
      setError("Enter the access key from your welcome email, or create a new workspace.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const session = await createSession(server, accessKey.trim());
      props.onConnected({ url: server, token: session.token, accessKey: accessKey.trim() });
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const connectPairing = async () => {
    const server = normalizeServerUrl(url);
    if (!server) {
      setError("Enter the computer's address, for example 192.168.1.20:8787.");
      return;
    }
    if (!normalizeCode(code)) {
      setError("Enter the code shown under the QR code on your computer.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const candidates = [server, ...(props.scanned?.alternates ?? [])];
      let lastError: unknown;
      for (const candidate of candidates) {
        try {
          const session = await claimPairing(candidate, code);
          props.onConnected({ url: candidate, token: session.token });
          return;
        } catch (e) {
          lastError = e;
          if (!(e instanceof ServerUnreachableError)) throw e;
        }
      }
      throw lastError;
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  /** Sign up: provision a workspace, then sign in with the key the server just issued. */
  const createWorkspace = async () => {
    const base = normalizeServerUrl(url) ?? suggestedApiUrl;
    if (!base) {
      setError("The workspace service is not configured. Please try again later.");
      return;
    }
    const address = email.trim();
    if (address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError("Enter a valid email address, or leave it blank.");
      return;
    }
    setBusy(true);
    setError("");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    try {
      const response = await fetch(`${base}/provision/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: address }),
        signal: controller.signal,
      });
      const data = (await response.json().catch(() => ({}))) as {
        slug?: string;
        accessKey?: string;
        error?: string;
      };
      if (!response.ok || !data.slug || !data.accessKey) {
        throw new Error(data.error || "Could not create a workspace. Try again in a moment.");
      }
      const target = normalizeServerUrl(`${base}/t/${data.slug}`);
      if (!target) throw new Error("Provisioning returned an invalid address.");
      const session = await createSession(target, data.accessKey);
      props.onConnected({ url: target, token: session.token, accessKey: data.accessKey });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        setError("This is taking longer than expected. Please try again.");
      } else {
        setError(readableError(e));
      }
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  };

  const title =
    mode === "start"
      ? "Your own AI computer"
      : mode === "existing"
        ? "Open your workspace"
        : "Connect to your computer";
  const subtitle =
    mode === "start"
      ? "Create a workspace and start in seconds. No access key, no setup."
      : mode === "existing"
        ? "Use the address and access key from your welcome email."
        : "Open HyperCode on your computer, then Apps → Connect your phone. Scan the code with your Camera app, or type it below.";

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }}>
      <ScrollView
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
        }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ width: "100%", maxWidth: 430, gap: 20 }}>
          {props.onCancel && (
            <Button small icon={ArrowLeft} onPress={props.onCancel} style={{ alignSelf: "flex-start" }}>
              Back to workspace
            </Button>
          )}
          <View style={{ alignItems: "center", gap: 8 }}>
            <Mascot size={72} />
            <Text
              style={{
                fontSize: 30,
                color: colors.text,
                letterSpacing: -1,
                fontWeight: "500",
                textAlign: "center",
              }}
            >
              {title}
            </Text>
            <Text style={[s.muted, { textAlign: "center" }]}>{subtitle}</Text>
          </View>

          <Card style={{ gap: 4 }}>
            <ErrorNotice error={error || props.notice} />

            {mode === "start" ? (
              <>
                <Field
                  label="Email (optional)"
                  value={email}
                  onChangeText={setEmail}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  textContentType="emailAddress"
                  placeholder="you@example.com"
                />
                <Text style={[s.small, { marginBottom: 16 }]}>
                  We'll create your workspace and sign you in automatically. Add an email so we
                  can help you recover it later.
                </Text>
                <Button primary busy={busy} onPress={() => void createWorkspace()}>
                  Create my workspace
                </Button>
                <Button
                  small
                  onPress={() => switchMode("existing")}
                  style={{ alignSelf: "center", marginTop: 4 }}
                >
                  I already have a workspace
                </Button>
                <Button small onPress={() => switchMode("pair")} style={{ alignSelf: "center" }}>
                  Connect to my computer
                </Button>
              </>
            ) : mode === "existing" ? (
              <>
                <Field
                  label="Workspace address"
                  value={url}
                  onChangeText={setUrl}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="acme.cloud.awareliquid.ai"
                />
                <Field
                  label="Workspace access key"
                  value={accessKey}
                  onChangeText={setAccessKey}
                  secureTextEntry
                  autoCapitalize="none"
                  placeholder="Paste the access key from your welcome email"
                />
                <Button primary busy={busy} onPress={() => void openWorkspace()}>
                  Open workspace
                </Button>
                <Button
                  small
                  onPress={() => switchMode("start")}
                  style={{ alignSelf: "center", marginTop: 4 }}
                >
                  Create a new workspace instead
                </Button>
                <Button small onPress={() => switchMode("pair")} style={{ alignSelf: "center" }}>
                  Use a pairing code instead
                </Button>
              </>
            ) : (
              <>
                {props.scanned && (
                  <View style={[s.row, { gap: 9, marginBottom: 14 }]}>
                    <View style={s.iconBox}>
                      <ScanLine size={20} color={colors.blueDark} />
                    </View>
                    <Text style={[s.muted, { flex: 1 }]}>
                      Code scanned for {hostOf(props.scanned.url)}. Check the address, then connect.
                    </Text>
                  </View>
                )}
                <Field
                  label="Workspace address"
                  value={url}
                  onChangeText={setUrl}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="192.168.1.20:8787"
                />
                <Field
                  label="Pairing code"
                  value={code}
                  onChangeText={setCode}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  placeholder="K7M2-Q9XP"
                />
                <Button primary busy={busy} onPress={() => void connectPairing()}>
                  Connect
                </Button>
                <Button
                  small
                  onPress={() => switchMode("start")}
                  style={{ alignSelf: "center", marginTop: 4 }}
                >
                  Create a new workspace instead
                </Button>
                <Button small onPress={() => switchMode("existing")} style={{ alignSelf: "center" }}>
                  Use an access key instead
                </Button>
                <Text style={[s.small, { textAlign: "center", marginTop: 12 }]}>
                  The code expires after five minutes and works once. Pairing opens the same
                  workspace on both devices, so chats, tasks and approvals stay together.
                </Text>
              </>
            )}
          </Card>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function readableError(error: unknown) {
  if (error instanceof SessionStatusError) return error.message;
  if (error instanceof ServerUnreachableError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
