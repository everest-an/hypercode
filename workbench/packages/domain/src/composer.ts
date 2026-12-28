export type ThinkingLevel = "auto" | "fast" | "balanced" | "deep";
export type PermissionPreset = "read_only" | "standard" | "autonomous";

export interface ComposerSettings {
  model: string;
  thinking: ThinkingLevel;
  permission: PermissionPreset;
}

export interface ComposerModelOption {
  id: string;
  label: string;
}

export interface ComposerChoice<T extends string> {
  id: T;
  label: string;
  description: string;
}

export interface ComposerSkill {
  id: string;
  label: string;
  description: string;
  template: string;
}

export interface ComposerOptions {
  defaultModel: string;
  models: ComposerModelOption[];
  thinking: ComposerChoice<ThinkingLevel>[];
  permissions: ComposerChoice<PermissionPreset>[];
  skills: ComposerSkill[];
}

/** AG-UI context description used to send the composer prefs to the runtime. */
export const COMPOSER_CONTEXT_DESCRIPTION = "hypercode.composer";

export const THINKING_OPTIONS: ComposerChoice<ThinkingLevel>[] = [
  {
    id: "auto",
    label: "Auto",
    description: "Fast for everyday tasks, Deep for complex work.",
  },
  {
    id: "fast",
    label: "Fast",
    description: "Quick, direct answers with the fewest tool steps.",
  },
  {
    id: "balanced",
    label: "Balanced",
    description: "Normal depth for everyday work.",
  },
  {
    id: "deep",
    label: "Deep",
    description: "More steps, verification and careful reasoning.",
  },
];

export const PERMISSION_OPTIONS: ComposerChoice<PermissionPreset>[] = [
  {
    id: "read_only",
    label: "Read only",
    description: "Search, read and browse only. Cannot edit files or create tasks.",
  },
  {
    id: "standard",
    label: "Standard",
    description: "Use tools as needed. External sends and bookings still need approval.",
  },
  {
    id: "autonomous",
    label: "Autonomous",
    description: "Carry routine multi-step work through; external actions still need approval.",
  },
];

export const SKILL_COMMANDS: ComposerSkill[] = [
  {
    id: "summarize",
    label: "Summarize",
    description: "Key points and next steps",
    template: "Summarize this concisely with key points and next steps:\n\n",
  },
  {
    id: "review",
    label: "Review changes",
    description: "Check workspace changes for bugs and risks",
    template:
      "Review the current workspace changes. List issues by severity with file and line references, then suggest concrete fixes:\n\n",
  },
  {
    id: "plan",
    label: "Plan",
    description: "Step-by-step plan with risks",
    template: "Make a concise step-by-step plan with risks and the first action:\n\n",
  },
  {
    id: "research",
    label: "Research",
    description: "Research a topic with sources",
    template: "Research this and cite reliable sources with links:\n\n",
  },
  {
    id: "email",
    label: "Draft email",
    description: "Clear, concise email draft",
    template: "Draft a concise, friendly email:\n\n",
  },
  {
    id: "translate",
    label: "Translate",
    description: "Translate while keeping names and formatting",
    template: "Translate the following, keeping names, numbers and formatting intact:\n\n",
  },
];

export function modelLabel(spec: string) {
  const name = spec.trim().split(/[/:]/).at(-1) || spec.trim();
  return (
    name
      .replace(/[-_]+/g, " ")
      .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
      .trim() || "Default model"
  );
}

export function composerOptions(
  defaultModel: string | undefined,
  choices: readonly string[] = [],
): ComposerOptions {
  const ids = [
    ...new Set(
      [defaultModel ?? "", ...choices]
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  return {
    defaultModel: defaultModel?.trim() || ids[0] || "",
    models: ids.map((id) => ({ id, label: modelLabel(id) })),
    thinking: THINKING_OPTIONS,
    permissions: PERMISSION_OPTIONS,
    skills: SKILL_COMMANDS,
  };
}
