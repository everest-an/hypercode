import { ArrowLeft, ScanLine } from "lucide-react-native";
import { useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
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
type AuthStage = "auth" | "verify" | "reset";

type ProvisionData = {
  slug?: string;
  serverUrl?: string;
  accessKey?: string;
  error?: string;
  code?: string;
  needsVerification?: boolean;
  email?: string;
  emailSent?: boolean;
  retryAfter?: number;
};

const TERMS_URL = "https://awareliquid.ai/hypercode-terms";
const PRIVACY_URL = "https://awareliquid.ai/hypercode-privacy";

/**
 * First screen for a phone. New people sign in (or create an account) with an
 * email and password, verify the email once, and the workspace is provisioned
 * and opened automatically. Pairing is only reached from a QR deep link.
 */
export function ConnectScreen(props: {
  scanned?: PairingTarget;
  initialUrl?: string;
  notice?: string;
  onConnected: (connection: SavedConnection) => void;
  onCancel?: () => void;
}) {
  const [stage, setStage] = useState<AuthStage>("auth");
  const [authMode, setAuthMode] = useState<AuthMode>("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [resetCode, setResetCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetRequested, setResetRequested] = useState(false);
  const [url, setUrl] = useState(props.scanned?.url ?? props.initialUrl ?? suggestedApiUrl);
  const [code, setCode] = useState(props.scanned?.code ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const request = async (path: string, payload: Record<string, unknown>) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    try {
      const response = await fetch(`${suggestedApiUrl}/provision/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = (await response.json().catch(() => ({}))) as ProvisionData;
      return { response, data };
    } finally {
      clearTimeout(timer);
    }
  };

  const open = async (data: ProvisionData) => {
    if (!data.accessKey) throw new Error("The workspace address is invalid.");
    const address = data.serverUrl ?? (data.slug ? `${suggestedApiUrl}/t/${data.slug}` : "");
    const target = normalizeServerUrl(address);
    if (!target) throw new Error("The workspace address is invalid.");
    const session = await createSession(target, data.accessKey);
    props.onConnected({
      url: target,
      token: session.token,
      accessKey: data.accessKey,
      email: email.trim().toLowerCase(),
      provisionUrl: data.serverUrl ? suggestedApiUrl : undefined,
    });
  };

  const handleAuthResult = async (
    response: Response,
    data: ProvisionData,
    address: string,
  ) => {
    if (data.needsVerification) {
      setEmail(address);
      setStage("verify");
      setVerifyCode("");
      setNotice(
        data.emailSent
          ? `We sent a 6-digit code to ${address}.`
          : "We could not send the code yet. Tap Resend to try again.",
      );
      return;
    }
    if (!response.ok) {
      throw new Error(data.error || "Could not sign in. Please try again.");
    }
    await open(data);
  };

  const submitAuth = async () => {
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
    setNotice("");
    try {
      let result = await request(authMode, {
        email: address,
        password,
        verification: true,
      });
      if (
        result.response.status === 409 &&
        result.data.code === "EMAIL_EXISTS" &&
        authMode === "signup"
      ) {
        // Returning users often tap Create account first. Try their password
        // immediately instead of making them switch tabs and submit again.
        setAuthMode("login");
        result = await request("login", {
          email: address,
          password,
          verification: true,
        });
      }
      await handleAuthResult(result.response, result.data, address);
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        setError("This is taking longer than expected. Please try again.");
      } else {
        setError(readableError(e));
      }
    } finally {
      setBusy(false);
    }
  };

  const submitVerify = async () => {
    const address = email.trim().toLowerCase();
    if (!/^\d{6}$/.test(verifyCode.trim())) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { response, data } = await request("verify", {
        email: address,
        code: verifyCode.trim(),
      });
      if (!response.ok) throw new Error(data.error || "That code is incorrect or has expired.");
      await open(data);
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const resendVerify = async () => {
    setBusy(true);
    setError("");
    try {
      await request("resend", { email: email.trim().toLowerCase() });
      setNotice("If this account still needs verification, a new code is on its way.");
      setVerifyCode("");
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const requestReset = async () => {
    const address = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await request("reset/request", { email: address });
      setEmail(address);
      setResetRequested(true);
      setResetCode("");
      setNewPassword("");
      setNotice("If an account exists for this email, we sent a 6-digit reset code.");
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitReset = async () => {
    const address = email.trim().toLowerCase();
    if (!/^\d{6}$/.test(resetCode.trim())) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    if (newPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("The two passwords do not match.");
      return;
    }
    if (!normalizeCode(code)) {
      setError("Enter the code shown under the QR code on your computer.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { response, data } = await request("reset/confirm", {
        email: address,
        code: resetCode.trim(),
        password: newPassword,
      });
      if (!response.ok) {
        throw new Error(data.error || "Could not reset your password. Try again.");
      }
      setResetRequested(false);
      setResetCode("");
      setNewPassword("");
      setConfirmPassword("");
      setPassword("");
      if (data.accessKey) {
        await open(data);
        return;
      }
      setStage("auth");
      setAuthMode("login");
      setNotice("Password updated. Sign in with your new password.");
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

  const title =
    stage === "verify"
      ? "Verify your email"
      : stage === "reset"
        ? "Reset your password"
        : "Your own AI computer";
  const subtitle =
    stage === "verify"
      ? "Enter the 6-digit code we sent to your inbox."
      : stage === "reset"
        ? resetRequested
          ? "Enter the code and choose a new password."
          : "We will email you a 6-digit reset code."
        : authMode === "signup"
          ? "Create an account and start in seconds. No computer, no setup."
          : "Sign in to open your workspace.";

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
          <View style={{ alignItems: "center", gap: 8 }}>
            <Mascot size={72} />
            <Text style={styles.title}>{title}</Text>
            <Text style={[s.muted, { textAlign: "center" }]}>{subtitle}</Text>
          </View>
          <Card style={{ gap: 4 }}>
            {stage === "auth" && (
              <>
                <View style={{ flexDirection: "row", gap: 8, marginBottom: 16 }}>
                  {(["signup", "login"] as const).map((item) => (
                    <Pressable
                      key={item}
                      accessibilityRole="button"
                      accessibilityState={{ selected: authMode === item }}
                      onPress={() => {
                        setAuthMode(item);
                        setError("");
                        setNotice("");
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
                {notice ? <Text style={[s.small, { textAlign: "center", color: colors.blueDark }]}>{notice}</Text> : null}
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
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setStage("reset");
                    setResetRequested(false);
                    setError("");
                    setNotice("");
                  }}
                  style={{ alignSelf: "center", marginTop: 14 }}
                >
                  <Text style={[s.small, { color: colors.blueDark }]}>Forgot password?</Text>
                </Pressable>
                <Text style={[s.small, { textAlign: "center", marginTop: 16, color: colors.muted }]}>
                  By creating an account you agree to our{" "}
                  <Text style={{ color: colors.blueDark }} onPress={() => void Linking.openURL(TERMS_URL)}>
                    Terms
                  </Text>{" "}
                  and{" "}
                  <Text style={{ color: colors.blueDark }} onPress={() => void Linking.openURL(PRIVACY_URL)}>
                    Privacy Policy
                  </Text>
                  .
                </Text>
              </>
            )}

            {stage === "verify" && (
              <>
                <ErrorNotice error={error || props.notice} />
                {notice ? <Text style={[s.small, { textAlign: "center", color: colors.blueDark }]}>{notice}</Text> : null}
                <Field
                  label="Verification code"
                  value={verifyCode}
                  onChangeText={setVerifyCode}
                  keyboardType="number-pad"
                  textContentType="oneTimeCode"
                  maxLength={6}
                  placeholder="123456"
                />
                <Button primary busy={busy} onPress={() => void submitVerify()}>
                  Verify and open workspace
                </Button>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void resendVerify()}
                  style={{ alignSelf: "center", marginTop: 14 }}
                >
                  <Text style={[s.small, { color: colors.blueDark }]}>Resend code</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setStage("auth");
                    setError("");
                    setNotice("");
                    setVerifyCode("");
                  }}
                  style={{ alignSelf: "center", marginTop: 12 }}
                >
                  <Text style={[s.small, { color: colors.muted }]}>Use a different email</Text>
                </Pressable>
              </>
            )}

            {stage === "reset" && (
              <>
                <ErrorNotice error={error || props.notice} />
                {notice ? <Text style={[s.small, { textAlign: "center", color: colors.blueDark }]}>{notice}</Text> : null}
                {!resetRequested ? (
                  <>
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
                    <Button primary busy={busy} onPress={() => void requestReset()}>
                      Send reset code
                    </Button>
                  </>
                ) : (
                  <>
                    <Text style={[s.small, { textAlign: "center" }]}>
                      Code sent to {email.trim().toLowerCase()}
                    </Text>
                    <Field
                      label="Reset code"
                      value={resetCode}
                      onChangeText={setResetCode}
                      keyboardType="number-pad"
                      textContentType="oneTimeCode"
                      maxLength={6}
                      placeholder="123456"
                    />
                    <Field
                      label="New password"
                      value={newPassword}
                      onChangeText={setNewPassword}
                      secureTextEntry
                      autoCapitalize="none"
                      autoCorrect={false}
                      textContentType="newPassword"
                      placeholder="At least 8 characters"
                    />
                    <Field
                      label="Confirm new password"
                      value={confirmPassword}
                      onChangeText={setConfirmPassword}
                      secureTextEntry
                      autoCapitalize="none"
                      autoCorrect={false}
                      textContentType="newPassword"
                      placeholder="Repeat the password"
                    />
                    <Button primary busy={busy} onPress={() => void submitReset()}>
                      Update password
                    </Button>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void requestReset()}
                      style={{ alignSelf: "center", marginTop: 14 }}
                    >
                      <Text style={[s.small, { color: colors.blueDark }]}>Resend code</Text>
                    </Pressable>
                  </>
                )}
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setStage("auth");
                    setResetRequested(false);
                    setError("");
                    setNotice("");
                    setResetCode("");
                    setNewPassword("");
                    setConfirmPassword("");
                  }}
                  style={{ alignSelf: "center", marginTop: 12 }}
                >
                  <Text style={[s.small, { color: colors.muted }]}>Back to sign in</Text>
                </Pressable>
              </>
            )}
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
