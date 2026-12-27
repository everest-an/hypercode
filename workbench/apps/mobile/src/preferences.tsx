import * as FileSystem from "expo-file-system/legacy";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { Platform, useColorScheme } from "react-native";
import {
  detectSystemLanguage,
  resolveLanguage,
  setActiveLanguage,
  type Language,
  type LanguagePreference,
} from "./i18n";
import { applyTheme, type Accent, type ThemeMode } from "./ui";

export type ColorModePreference = "system" | ThemeMode;

export interface Preferences {
  language: LanguagePreference;
  colorMode: ColorModePreference;
  accent: Accent;
}

export interface ResolvedPreferences {
  preferences: Preferences;
  setPreferences: (next: Partial<Preferences>) => void;
  setLanguage: (language: LanguagePreference) => void;
  setColorMode: (mode: ColorModePreference) => void;
  setAccent: (accent: Accent) => void;
  resolvedLanguage: Language;
  resolvedMode: ThemeMode;
}

const STORAGE_KEY = "hypercode.preferences.v1";
const FILE_NAME = "hypercode-preferences.json";

const DEFAULTS: Preferences = {
  language: "system",
  colorMode: "system",
  accent: "sky",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePreferences(value: unknown): Preferences | undefined {
  if (!isRecord(value)) return undefined;
  const language =
    value.language === "system" || value.language === "zh" || value.language === "en"
      ? value.language
      : DEFAULTS.language;
  const colorMode =
    value.colorMode === "system" || value.colorMode === "dark" || value.colorMode === "light"
      ? value.colorMode
      : DEFAULTS.colorMode;
  const accent =
    value.accent === "sky" ||
    value.accent === "mint" ||
    value.accent === "violet" ||
    value.accent === "amber"
      ? value.accent
      : DEFAULTS.accent;
  return { language, colorMode, accent };
}

function readStored(): Preferences | undefined {
  if (Platform.OS !== "web") return undefined;
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? parsePreferences(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

function writeStored(next: Preferences) {
  if (Platform.OS !== "web") return;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private mode or a blocked storage API: preferences still live for this session.
  }
}

async function readNative(): Promise<Preferences | undefined> {
  if (Platform.OS === "web" || !FileSystem.documentDirectory) return undefined;
  try {
    const raw = await FileSystem.readAsStringAsync(`${FileSystem.documentDirectory}${FILE_NAME}`);
    return parsePreferences(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function writeNative(next: Preferences) {
  if (Platform.OS === "web" || !FileSystem.documentDirectory) return;
  try {
    await FileSystem.writeAsStringAsync(
      `${FileSystem.documentDirectory}${FILE_NAME}`,
      JSON.stringify(next),
    );
  } catch {
    // Best-effort preference persistence.
  }
}

const PreferencesContext = createContext<ResolvedPreferences | null>(null);

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [preferences, setPreferencesState] = useState<Preferences>(() => readStored() ?? DEFAULTS);
  const [hydrated, setHydrated] = useState(Platform.OS === "web");

  useEffect(() => {
    if (Platform.OS === "web") return;
    let alive = true;
    void readNative()
      .then((saved) => {
        if (!alive || !saved) return;
        setPreferencesState((current) => ({ ...current, ...saved }));
      })
      .finally(() => {
        if (alive) setHydrated(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    writeStored(preferences);
    void writeNative(preferences);
  }, [hydrated, preferences]);

  const resolvedLanguage = resolveLanguage(preferences.language);
  const resolvedMode: ThemeMode =
    preferences.colorMode === "system"
      ? systemScheme === "light"
        ? "light"
        : "dark"
      : preferences.colorMode;

  setActiveLanguage(resolvedLanguage);
  applyTheme(resolvedMode, preferences.accent);

  const value = useMemo<ResolvedPreferences>(() => {
    const setPreferences = (next: Partial<Preferences>) =>
      setPreferencesState((current) => ({ ...current, ...next }));
    return {
      preferences,
      setPreferences,
      setLanguage: (language) => setPreferences({ language }),
      setColorMode: (colorMode) => setPreferences({ colorMode }),
      setAccent: (accent) => setPreferences({ accent }),
      resolvedLanguage,
      resolvedMode,
    };
  }, [preferences, resolvedLanguage, resolvedMode]);

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences() {
  const context = useContext(PreferencesContext);
  if (!context) throw new Error("Preferences provider is unavailable");
  return context;
}

export { detectSystemLanguage };
