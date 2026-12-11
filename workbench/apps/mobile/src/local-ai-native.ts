import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

export type LocalAiAvailability = { available: boolean; reason?: string };
export type LocalAiResult = { ok: boolean; text?: string; error?: string };

type LocalAiNative = {
  availability(): Promise<string>;
  generate(prompt: string): Promise<string>;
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
