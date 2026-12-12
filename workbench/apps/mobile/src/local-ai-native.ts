import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

export type LocalAiAvailability = { available: boolean; reason?: string };
export type LocalAiResult = { ok: boolean; text?: string; error?: string; cancelled?: boolean };

type LocalAiEvent = { streamId?: string; text?: string; error?: string };
type LocalAiSubscription = { remove(): void };

type LocalAiNative = {
  availability(): Promise<string>;
  generate(prompt: string): Promise<string>;
  startGeneration(prompt: string, streamId: string): Promise<boolean>;
  cancelGeneration(streamId: string): Promise<void>;
  addListener(event: string, listener: (payload: LocalAiEvent) => void): LocalAiSubscription;
};

const native =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<LocalAiNative>("HypercodeLocalAi")
    : null;

export function hasLocalAiRuntime() {
  return !!native;
}

export async function localAiAvailability(): Promise<LocalAiAvailability> {
  if (!native) {
    return {
      available: false,
      reason:
        Platform.OS === "ios"
          ? "This build does not include the on-device model."
          : "The on-device model is available in the iOS app.",
    };
  }
  try {
    return JSON.parse(await native.availability()) as LocalAiAvailability;
  } catch (e) {
    return { available: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export async function generateLocal(prompt: string): Promise<LocalAiResult> {
  if (!native) {
    return {
      ok: false,
      error:
        Platform.OS === "ios"
          ? "This build does not include the on-device model."
          : "The on-device model is only available in the iOS app.",
    };
  }
  try {
    return JSON.parse(await native.generate(prompt)) as LocalAiResult;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export type LocalAiStream = {
  result: Promise<LocalAiResult>;
  cancel(): void;
};

// The native module runs one generation at a time. If two screens both start
// one (chat and the Apps card), the native side cancels the older task without
// resolving its JS promise. Keep the streams serialized here so the previous
// caller settles before the next generation starts.
let activeStream: LocalAiStream | undefined;

/**
 * Streams an Apple Intelligence answer. Each token callback receives the full
 * answer so far, because the native stream emits growing snapshots. Call
 * `cancel` to stop; the promise resolves with `cancelled: true` and the text
 * that was already shown.
 */
export function streamLocal(prompt: string, onToken: (text: string) => void): LocalAiStream {
  activeStream?.cancel();
  if (!native) {
    return {
      result: Promise.resolve({
        ok: false,
        error:
          Platform.OS === "ios"
            ? "This build does not include the on-device model."
            : "The on-device model is only available in the iOS app.",
      }),
      cancel() {},
    };
  }

  const streamId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let text = "";
  let settled = false;
  let tokenSubscription: LocalAiSubscription | undefined;
  let doneSubscription: LocalAiSubscription | undefined;
  let errorSubscription: LocalAiSubscription | undefined;
  let resolveResult: (result: LocalAiResult) => void = () => {};
  const result = new Promise<LocalAiResult>((resolve) => {
    resolveResult = resolve;
  });

  const cleanup = () => {
    tokenSubscription?.remove();
    doneSubscription?.remove();
    errorSubscription?.remove();
    tokenSubscription = undefined;
    doneSubscription = undefined;
    errorSubscription = undefined;
  };

  const finish = (next: LocalAiResult) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (activeStream === stream) activeStream = undefined;
    resolveResult(next);
  };

  const matches = (payload: LocalAiEvent) => payload.streamId === streamId;

  tokenSubscription = native.addListener("onLocalAiToken", (payload) => {
    if (settled || !matches(payload) || typeof payload.text !== "string") return;
    text = payload.text;
    onToken(text);
  });
  doneSubscription = native.addListener("onLocalAiDone", (payload) => {
    if (!matches(payload)) return;
    finish({ ok: true, text });
  });
  errorSubscription = native.addListener("onLocalAiError", (payload) => {
    if (!matches(payload)) return;
    finish({ ok: false, text, error: payload.error || "The on-device model stopped unexpectedly." });
  });

  const stream: LocalAiStream = {
    result,
    cancel() {
      if (settled) return;
      finish({ ok: true, text, cancelled: true });
      void native.cancelGeneration(streamId).catch(() => {});
    },
  };
  activeStream = stream;

  void (async () => {
    try {
      await native.startGeneration(prompt, streamId);
    } catch (e) {
      finish({ ok: false, text, error: e instanceof Error ? e.message : String(e) });
    }
  })();

  return stream;
}
