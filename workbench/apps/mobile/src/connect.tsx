import ArrowLeft from "lucide-react-native/dist/esm/icons/arrow-left.js";
import ScanLine from "lucide-react-native/dist/esm/icons/scan-line.js";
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
import { t } from "./i18n";
import type { PairingTarget } from "./pairing";
import { hostOf, normalizeCode, normalizeServerUrl } from "./pairing";
import { PreferencesPanel } from "./preferences-panel";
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
    if (!data.accessKey) throw new Error(t("The workspace address is invalid."));
    const address = data.serverUrl ?? (data.slug ? `${suggestedApiUrl}/t/${data.slug}` : "");
    const target = normalizeServerUrl(address);
    if (!target) throw new Error(t("The workspace address is invalid."));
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
          ? t("We sent a 6-digit code to {email}.", { email: address })
          : t("We could not send the code yet. Tap Resend to try again."),
      );
      return;
    }
    if (!response.ok) {
      throw new Error(data.error || t("Could not sign in. Please try again."));
    }
    await open(data);
  };

  const submitAuth = async () => {
    const address = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError(t("Enter a valid email address."));
      return;
    }
    if (!password) {
      setError(t("Enter your password."));
      return;
    }
    if (authMode === "signup" && password.length < 8) {
      setError(t("Password must be at least 8 characters."));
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
        setError(t("This is taking longer than expected. Please try again."));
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
      setError(t("Enter the 6-digit code from your email."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { response, data } = await request("verify", {
        email: address,
        code: verifyCode.trim(),
        ...(password ? { password } : {}),
      });
      if (!response.ok) throw new Error(data.error || t("That code is incorrect or has expired."));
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
      setNotice(t("If this account still needs verification, a new code is on its way."));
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
      setError(t("Enter a valid email address."));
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
      setNotice(t("If an account exists for this email, we sent a 6-digit reset code."));
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitReset = async () => {
    const address = email.trim().toLowerCase();
    if (!/^\d{6}$/.test(resetCode.trim())) {
      setError(t("Enter the 6-digit code from your email."));
      return;
    }
    if (newPassword.length < 8) {
      setError(t("Password must be at least 8 characters."));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t("The two passwords do not match."));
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
        throw new Error(data.error || t("Could not reset your password. Try again."));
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
      setNotice(t("Password updated. Sign in with your new password."));
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const connectPairing = async () => {
    const server = normalizeServerUrl(url);
    if (!server) {
      setError(t("Enter the computer's address, for example 192.168.1.20:8787."));
      return;
    }
    if (!normalizeCode(code)) {
      setError(t("Enter the code shown under the QR code on your computer."));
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
                {t("Back to workspace")}
              </Button>
            )}
            <View style={{ alignItems: "center", gap: 8 }}>
              <Mascot size={72} />
              <Text style={[s.title, styles.title]}>{t("Connect to your computer")}</Text>
              <Text style={[s.muted, { textAlign: "center" }]}>
                {t("Check the address, then enter the pairing code shown on your computer.")}
              </Text>
            </View>
            <Card style={{ gap: 4 }}>
              <ErrorNotice error={error || props.notice} />
              <View style={[s.row, { gap: 9, marginBottom: 14 }]}>
                <View style={s.iconBox}>
                  <ScanLine size={20} color={colors.blueDark} />
                </View>
                <Text style={[s.muted, { flex: 1 }]}>
                  {t("Code scanned for {host}.", { host: hostOf(props.scanned.url) })}
                </Text>
              </View>
              <Field
                label={t("Workspace address")}
                value={url}
                onChangeText={setUrl}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="192.168.1.20:8787"
              />
              <Field
                label={t("Pairing code")}
                value={code}
                onChangeText={setCode}
                autoCapitalize="characters"
                autoCorrect={false}
                placeholder="K7M2-Q9XP"
              />
              <Button primary busy={busy} onPress={() => void connectPairing()}>
                {t("Connect")}
              </Button>
              <Text style={[s.small, { textAlign: "center", marginTop: 12 }]}>
                {t("The code expires after five minutes and works once.")}
              </Text>
            </Card>
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const title =
    stage === "verify"
      ? t("Verify your email")
      : stage === "reset"
        ? t("Reset your password")
        : t("Your own AI computer");
  const subtitle =
    stage === "verify"
      ? t("Enter the 6-digit code we sent to your inbox.")
      : stage === "reset"
        ? resetRequested
          ? t("Enter the code and choose a new password.")
          : t("We will email you a 6-digit reset code.")
        : authMode === "signup"
          ? t("Create an account and start in seconds. No computer, no setup.")
          : t("Sign in to open your workspace.");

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
            <Text style={[s.title, styles.title]}>{title}</Text>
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
                        backgroundColor: authMode === item ? colors.blue : colors.subtle,
                        borderWidth: 1,
                        borderColor: authMode === item ? colors.blueDark : colors.line,
                      }}
                    >
                      <Text style={{ color: colors.text, fontSize: 14, fontWeight: "600" }}>
                        {item === "signup" ? t("Create account") : t("Sign in")}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <ErrorNotice error={error || props.notice} />
                {notice ? <Text style={[s.small, { textAlign: "center", color: colors.blueDark }]}>{notice}</Text> : null}
                <Field
                  label={t("Email")}
                  value={email}
                  onChangeText={setEmail}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  textContentType="emailAddress"
                  placeholder="you@example.com"
                />
                <Field
                  label={t("Password")}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType={authMode === "signup" ? "newPassword" : "password"}
                  placeholder={authMode === "signup" ? t("At least 8 characters") : t("Your password")}
                />
                <Button primary busy={busy} onPress={() => void submitAuth()}>
                  {authMode === "signup" ? t("Create account") : t("Sign in")}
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
                  <Text style={[s.small, { color: colors.blueDark }]}>{t("Forgot password?")}</Text>
                </Pressable>
                <Text style={[s.small, { textAlign: "center", marginTop: 16, color: colors.muted }]}>
                  {t("By creating an account you agree to our")}{" "}
                  <Text style={{ color: colors.blueDark }} onPress={() => void Linking.openURL(TERMS_URL)}>
                    {t("Terms")}
                  </Text>{" "}
                  {t("and")}{" "}
                  <Text style={{ color: colors.blueDark }} onPress={() => void Linking.openURL(PRIVACY_URL)}>
                    {t("Privacy Policy")}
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
                  label={t("Verification code")}
                  value={verifyCode}
                  onChangeText={setVerifyCode}
                  keyboardType="number-pad"
                  textContentType="oneTimeCode"
                  maxLength={6}
                  placeholder="123456"
                />
                <Button primary busy={busy} onPress={() => void submitVerify()}>
                  {t("Verify and open workspace")}
                </Button>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void resendVerify()}
                  style={{ alignSelf: "center", marginTop: 14 }}
                >
                  <Text style={[s.small, { color: colors.blueDark }]}>{t("Resend code")}</Text>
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
                  <Text style={[s.small, { color: colors.muted }]}>{t("Use a different email")}</Text>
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
                      label={t("Email")}
                      value={email}
                      onChangeText={setEmail}
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="email-address"
                      textContentType="emailAddress"
                      placeholder="you@example.com"
                    />
                    <Button primary busy={busy} onPress={() => void requestReset()}>
                      {t("Send reset code")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Text style={[s.small, { textAlign: "center" }]}>
                      {t("Code sent to {email}", { email: email.trim().toLowerCase() })}
                    </Text>
                    <Field
                      label={t("Reset code")}
                      value={resetCode}
                      onChangeText={setResetCode}
                      keyboardType="number-pad"
                      textContentType="oneTimeCode"
                      maxLength={6}
                      placeholder="123456"
                    />
                    <Field
                      label={t("New password")}
                      value={newPassword}
                      onChangeText={setNewPassword}
                      secureTextEntry
                      autoCapitalize="none"
                      autoCorrect={false}
                      textContentType="newPassword"
                      placeholder={t("At least 8 characters")}
                    />
                    <Field
                      label={t("Confirm new password")}
                      value={confirmPassword}
                      onChangeText={setConfirmPassword}
                      secureTextEntry
                      autoCapitalize="none"
                      autoCorrect={false}
                      textContentType="newPassword"
                      placeholder={t("Repeat the password")}
                    />
                    <Button primary busy={busy} onPress={() => void submitReset()}>
                      {t("Update password")}
                    </Button>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void requestReset()}
                      style={{ alignSelf: "center", marginTop: 14 }}
                    >
                      <Text style={[s.small, { color: colors.blueDark }]}>{t("Resend code")}</Text>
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
                  <Text style={[s.small, { color: colors.muted }]}>{t("Back to sign in")}</Text>
                </Pressable>
              </>
            )}
          </Card>
          <Text style={[s.small, { textAlign: "center" }]}>
            {t("Your workspace runs in the cloud and keeps working when your phone is locked.")}
          </Text>
          <PreferencesPanel />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = {
  title: {
    fontSize: 30,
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
