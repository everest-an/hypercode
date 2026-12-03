import { ArrowLeft, ScanLine } from "lucide-react-native";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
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

type AuthMode = "signup" | "login";

/**
 * First screen for a phone. New people sign in (or create an account) with an
 * email and password; the workspace is provisioned and opened automatically.
 * Pairing is only reached from a QR deep link, never from this screen.
 */
export function ConnectScreen(props: {
  scanned?: PairingTarget;
  initialUrl?: string;
  notice?: string;
  onConnected: (connection: SavedConnection) => void;
  onCancel?: () => void;
}) {
  const [authMode, setAuthMode] = useState<AuthMode>("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [url, setUrl] = useState(props.scanned?.url ?? props.initialUrl ?? suggestedApiUrl);
  const [code, setCode] = useState(props.scanned?.code ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submitAuth = async () => {
    const base = suggestedApiUrl;
    if (!base) {
      setError("The workspace service is not configured. Please try again later.");
      return;
    }
    const address = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError("Enter a valid email address.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }
    if (authMode === "signup" && password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    setBusy(true);
    setError("");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    const post = (path: string) =>
      fetch(`${base}/provision/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: address, password }),
        signal: controller.signal,
      });
    const open = async (data: { slug?: string; accessKey?: string; serverUrl?: string }) => {
      if (!data.accessKey) throw new Error("The workspace address is invalid.");
      const address = data.serverUrl ?? (data.slug ? `${base}/t/${data.slug}` : "");
      const target = normalizeServerUrl(address);
      if (!target) throw new Error("The workspace address is invalid.");
      const session = await createSession(target, data.accessKey);
      props.onConnected({ url: target, token: session.token, accessKey: data.accessKey });
    };
    try {
      const response = await post(authMode);
      const data = (await response.json().catch(() => ({}))) as {
        slug?: string;
        serverUrl?: string;
        accessKey?: string;
        error?: string;
        code?: string;
      };
      if (response.status === 409 && data.code === "EMAIL_EXISTS" && authMode === "signup") {
        // Returning users often tap Create account first. Try their password
        // immediately instead of making them switch tabs and submit again.
        setAuthMode("login");
        const retry = await post("login");
        const retryData = (await retry.json().catch(() => ({}))) as {
          slug?: string;
          serverUrl?: string;
          accessKey?: string;
          error?: string;
        };
        if (!retry.ok) {
          setError("This email already has an account. Sign in with your password.");
          return;
        }
        await open(retryData);
        return;
      }
      if (!response.ok) {
        throw new Error(data.error || "Could not sign in. Please try again.");
      }
      await open(data);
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

  if (props.scanned) {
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
          keyboardDismissMode="on-drag"
        >
          <View style={{ width: "100%", maxWidth: 430, gap: 20 }}>
            {props.onCancel && (
              <Button small icon={ArrowLeft} onPress={props.onCancel} style={{ alignSelf: "flex-start" }}>
                Back to workspace
              </Button>
            )}
            <View style={{ alignItems: "center", gap: 8 }}>
              <Mascot size={72} />
              <Text style={styles.title}>Connect to your computer</Text>
              <Text style={[s.muted, { textAlign: "center" }]}>
                Check the address, then enter the pairing code shown on your computer.
              </Text>
            </View>
            <Card style={{ gap: 4 }}>
              <ErrorNotice error={error || props.notice} />
              <View style={[s.row, { gap: 9, marginBottom: 14 }]}>
                <View style={s.iconBox}>
                  <ScanLine size={20} color={colors.blueDark} />
                </View>
                <Text style={[s.muted, { flex: 1 }]}>
                  Code scanned for {hostOf(props.scanned.url)}.
                </Text>
              </View>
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
              <Text style={[s.small, { textAlign: "center", marginTop: 12 }]}>
                The code expires after five minutes and works once.
              </Text>
            </Card>
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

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
          <View style={{ alignItems: "center", gap: 8 }}>
            <Mascot size={72} />
            <Text style={styles.title}>Your own AI computer</Text>
            <Text style={[s.muted, { textAlign: "center" }]}>
              {authMode === "signup"
                ? "Create an account and start in seconds. No computer, no setup."
                : "Sign in to open your workspace."}
            </Text>
          </View>
          <Card style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", gap: 8, marginBottom: 16 }}>
              {(["signup", "login"] as const).map((item) => (
                <Pressable
                  key={item}
                  accessibilityRole="button"
                  accessibilityState={{ selected: authMode === item }}
                  onPress={() => {
                    setAuthMode(item);
                    setError("");
                  }}
                  style={{
                    flex: 1,
                    minHeight: 38,
                    borderRadius: 14,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: authMode === item ? colors.blue : "#16181C",
                    borderWidth: 1,
                    borderColor: authMode === item ? colors.blueDark : colors.line,
                  }}
                >
                  <Text style={{ color: colors.text, fontSize: 14, fontWeight: "600" }}>
                    {item === "signup" ? "Create account" : "Sign in"}
                  </Text>
                </Pressable>
              ))}
            </View>
            <ErrorNotice error={error || props.notice} />
            <Field
              label="Email"
              value={email}
              onChangeText={setEmail}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="emailAddress"
              placeholder="you@example.com"
            />
            <Field
              label="Password"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              textContentType={authMode === "signup" ? "newPassword" : "password"}
              placeholder={authMode === "signup" ? "At least 8 characters" : "Your password"}
            />
            <Button primary busy={busy} onPress={() => void submitAuth()}>
              {authMode === "signup" ? "Create account" : "Sign in"}
            </Button>
            {busy && authMode === "signup" && (
              <Text style={[s.small, { textAlign: "center", marginTop: 10 }]}>
                Creating your workspace… this can take up to a minute.
              </Text>
            )}
            <Text style={[s.small, { textAlign: "center", marginTop: 12 }]}>
              Forgot your password? Email support@awareliquid.ai
            </Text>
          </Card>
          <Text style={[s.small, { textAlign: "center" }]}>
            Your workspace runs in the cloud and keeps working when your phone is locked.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = {
  title: {
    fontSize: 30,
    color: colors.text,
    letterSpacing: -1,
    fontWeight: "500" as const,
    textAlign: "center" as const,
  },
};

function readableError(error: unknown) {
  if (error instanceof SessionStatusError) return error.message;
  if (error instanceof ServerUnreachableError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
