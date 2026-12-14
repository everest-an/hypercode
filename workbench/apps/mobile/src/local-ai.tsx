import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import { AssistantResponse } from "./assistant-response";
import {
  hasLocalAiRuntime,
  localAiAvailability,
  streamLocal,
  type LocalAiAvailability,
  type LocalAiStream,
} from "./local-ai-native";
import { Button, Card, colors, ErrorNotice, Field, s } from "./ui";

type Availability = LocalAiAvailability;

export function LocalAiCard() {
  const [availability, setAvailability] = useState<Availability | undefined>();
  const [prompt, setPrompt] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stream = useRef<LocalAiStream | null>(null);

  useEffect(
    () => () => {
      stream.current?.cancel();
    },
    [],
  );

  useEffect(() => {
    let alive = true;
    if (!hasLocalAiRuntime()) {
      setAvailability({
        available: false,
        reason:
          Platform.OS === "ios"
            ? "This build does not include the on-device model."
            : "The on-device model is available in the iOS app.",
      });
      return () => {
        alive = false;
      };
    }
    void localAiAvailability()
      .then((next) => {
        if (alive) setAvailability(next);
      })
      .catch((e) => {
        if (alive) {
          setAvailability({
            available: false,
            reason: e instanceof Error ? e.message : String(e),
          });
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  const generate = () => {
    if (!hasLocalAiRuntime() || !prompt.trim() || busy) return;
    setBusy(true);
    setError("");
    setAnswer("");
    const current = streamLocal(prompt.trim(), setAnswer);
    stream.current = current;
    void current.result
      .then((result) => {
        if (!result.ok) {
          setError(result.error || "The on-device model did not return an answer.");
          return;
        }
        if (result.text) setAnswer(result.text);
        else if (!result.cancelled)
          setError("The on-device model did not return an answer.");
      })
      .finally(() => {
        if (stream.current === current) stream.current = null;
        setBusy(false);
      });
  };

  return (
    <View style={{ gap: 8 }}>
      <Text style={[s.small, { marginLeft: 12 }]}>This iPhone</Text>
      <Card style={{ gap: 10 }}>
        <View style={s.between}>
          <Text style={s.heading}>On-device model</Text>
          <Text style={[s.small, { color: availability?.available ? colors.blueDark : colors.muted }]}>
            {availability?.available ? "Ready" : "Unavailable"}
          </Text>
        </View>
        <Text style={s.muted}>
          Apple Intelligence answers simple questions locally. Text stays on this iPhone and does
          not need the cloud workspace.
        </Text>
        {availability && !availability.available ? (
          <Text style={s.small}>{availability.reason}</Text>
        ) : null}
        {!availability ? <ActivityIndicator color={colors.muted} /> : null}
        {availability?.available && hasLocalAiRuntime() ? (
          <>
            <Field
              label="Ask on this iPhone"
              value={prompt}
              onChangeText={setPrompt}
              editable={!busy}
              multiline
              placeholder="Summarize a note, rewrite a paragraph, or ask a quick question…"
            />
            <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
              <Button primary busy={busy} disabled={!prompt.trim()} onPress={generate}>
                Generate locally
              </Button>
              {busy ? (
                <Button small onPress={() => stream.current?.cancel()}>
                  Stop
                </Button>
              ) : (answer || error) ? (
                <Button
                  small
                  onPress={() => {
                    setPrompt("");
                    setAnswer("");
                    setError("");
                  }}
                >
                  Clear
                </Button>
              ) : null}
            </View>
            {busy ? (
              <View style={[s.row, { gap: 8 }]}>
                <ActivityIndicator size="small" color={colors.muted} />
                <Text style={s.small}>Answering on this iPhone…</Text>
              </View>
            ) : null}
            <ErrorNotice error={error} />
            {answer ? (
              <View style={{ paddingTop: 4 }}>
                <AssistantResponse content={answer} />
              </View>
            ) : null}
          </>
        ) : null}
      </Card>
    </View>
  );
}
