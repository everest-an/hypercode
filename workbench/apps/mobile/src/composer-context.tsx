import { useAgentContext } from "@copilotkit/react-native/headless";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  COMPOSER_CONTEXT_DESCRIPTION,
  type ComposerOptions,
  type ComposerSettings,
  composerOptions,
} from "../../../packages/domain/src/composer";
import { loadComposerSettings, saveComposerSettings } from "./local-cache";
import { useWorkspace } from "./workspace";

interface ComposerContextValue {
  options: ComposerOptions;
  settings: ComposerSettings;
  update: (next: Partial<ComposerSettings>) => void;
}

const fallbackOptions = composerOptions(undefined, []);
const ComposerContext = createContext<ComposerContextValue | null>(null);

function ComposerAgentContext({ settings }: { settings: ComposerSettings }) {
  // Registered once per active workspace instead of once per mounted thread.
  useAgentContext({
    description: COMPOSER_CONTEXT_DESCRIPTION,
    value: {
      model: settings.model,
      thinking: settings.thinking,
      permission: settings.permission,
    },
  });
  return null;
}

export function ComposerSettingsProvider({ children }: { children: ReactNode }) {
  const { serverUrl, workspace } = useWorkspace();
  const options = workspace.composer ?? fallbackOptions;
  const [settings, setSettings] = useState<ComposerSettings>(() => ({
    model: options.defaultModel,
    thinking: "auto",
    permission: "standard",
  }));
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    let alive = true;
    setHydrated(false);
    void loadComposerSettings(serverUrl)
      .then((saved) => {
        if (!alive) return;
        if (!saved) {
          setSettings({
            model: options.defaultModel,
            thinking: "auto",
            permission: "standard",
          });
          return;
        }
        const allowed = new Set(options.models.map((model) => model.id));
        setSettings({
          model: saved.model && allowed.has(saved.model) ? saved.model : options.defaultModel,
          thinking:
            saved.thinking === "auto" ||
            saved.thinking === "fast" ||
            saved.thinking === "deep" ||
            saved.thinking === "balanced"
              ? saved.thinking
              : "auto",
          permission:
            saved.permission === "read_only" ||
            saved.permission === "autonomous" ||
            saved.permission === "standard"
              ? saved.permission
              : "standard",
        });
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setHydrated(true);
      });
    return () => {
      alive = false;
    };
    // Only reload when moving to another workspace or when the server default changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverUrl, options.defaultModel]);
  useEffect(() => {
    if (!hydrated) return;
    void saveComposerSettings(serverUrl, settings).catch(() => {});
  }, [hydrated, serverUrl, settings]);
  const update = useCallback((next: Partial<ComposerSettings>) => {
    setSettings((current) => ({ ...current, ...next }));
  }, []);
  const value = useMemo(() => ({ options, settings, update }), [options, settings, update]);
  return (
    <ComposerContext.Provider value={value}>
      <ComposerAgentContext settings={settings} />
      {children}
    </ComposerContext.Provider>
  );
}

export function useComposerSettings() {
  const context = useContext(ComposerContext);
  if (!context) throw new Error("Composer settings are unavailable");
  return context;
}
