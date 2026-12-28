import { z } from "zod";
import type { ComposerOptions } from "./composer.ts";

export type WorkspaceMode = "sample" | "live";
export type Section =
  | "today"
  | "chat"
  | "mail"
  | "calendar"
  | "browser"
  | "files"
  | "knowledge"
  | "activity"
  | "connections"
  | "ideas"
  | "goals"
  | "apps";
export interface Mail {
  id: string;
  threadId: string;
  from: string;
  sender: string;
  to: string[];
  subject: string;
  body: string;
  date: string;
  unread: boolean;
  label: string;
  attachments: string[];
}
export interface CalendarEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  timeZone: string;
  location: string;
  description: string;
  attendees: string[];
}
export interface Artifact {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  pageCount: number;
  kind?: "pdf" | "image" | "file";
  url: string;
  /** Signed sandboxed preview URL for HTML artifacts. */
  previewUrl?: string;
  createdAt: string;
  source: string;
  parentId?: string;
  fields?: { name: string; value: string; type: "text" | "checkbox" | "unsupported" }[];
}
export interface BrowserSession {
  id: string;
  title: string;
  url: string;
  status: "idle" | "active" | "closed" | "error";
  updatedAt: string;
  previewUrl?: string;
  consoleUrl?: string;
}
export const emailDraftSchema = z.object({
  to: z.array(z.email()).min(1).max(50),
  cc: z.array(z.email()).max(50).default([]),
  bcc: z.array(z.email()).max(50).default([]),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(998)
    .refine((s) => !/[\r\n]/.test(s), "Subject must be a single line"),
  body: z.string().min(1).max(100000),
  attachmentIds: z.array(z.string()).max(10).default([]),
  threadId: z.string().optional(),
  replyToMessageId: z.string().optional(),
});
export const eventDraftSchema = z
  .object({
    calendarId: z.string().default("primary"),
    title: z.string().trim().min(1).max(500),
    start: z.string().min(1),
    end: z.string().min(1),
    allDay: z.boolean().default(false),
    timeZone: z.string().default("America/Los_Angeles"),
    location: z.string().max(2000).default(""),
    description: z.string().max(10000).default(""),
    attendees: z.array(z.email()).max(50).default([]),
  })
  .superRefine((value, ctx) => {
    if (
      !Number.isFinite(Date.parse(value.start)) ||
      !Number.isFinite(Date.parse(value.end)) ||
      Date.parse(value.end) <= Date.parse(value.start)
    ) {
      ctx.addIssue({ code: "custom", message: "End must be after a valid start", path: ["end"] });
    }
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    const timed = /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/;
    if (
      !(value.allDay ? dateOnly : timed).test(value.start) ||
      !(value.allDay ? dateOnly : timed).test(value.end)
    ) {
      ctx.addIssue({
        code: "custom",
        message: value.allDay
          ? "All-day events need date-only values"
          : "Timed events need an explicit offset",
        path: ["start"],
      });
    }
    try {
      new Intl.DateTimeFormat("en", { timeZone: value.timeZone });
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid time zone", path: ["timeZone"] });
    }
  });
export const proposalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email.send"), data: emailDraftSchema }),
  z.object({ kind: z.literal("calendar.create"), data: eventDraftSchema }),
  z.object({
    kind: z.literal("calendar.update"),
    data: eventDraftSchema.and(z.object({ eventId: z.string().min(1) })),
  }),
  z.object({
    kind: z.literal("calendar.delete"),
    data: z.object({ calendarId: z.string(), eventId: z.string().min(1), title: z.string() }),
  }),
]);
export type EmailDraft = z.infer<typeof emailDraftSchema>;
export type EventDraft = z.infer<typeof eventDraftSchema>;
export type ProposalInput = z.infer<typeof proposalSchema>;
export interface ActionProposal {
  target?: CalendarEvent;
  targetVersion?: string;
  taskId?: string;
  account?: string;
  connectionId?: string;
  id: string;
  title: string;
  kind: ProposalInput["kind"];
  data: Record<string, unknown>;
  status:
    | "awaiting_review"
    | "executing"
    | "succeeded"
    | "failed"
    | "outcome_unknown"
    | "denied"
    | "cancelled"
    | "expired";
  hash: string;
  createdAt: string;
  expiresAt: string;
  result?: string;
  error?: string;
}
export interface ActivityEntry {
  id: string;
  title: string;
  detail: string;
  date: string;
  status: string;
  actionId?: string;
}
export interface Connection {
  id: string;
  name: string;
  status: "connected" | "disconnected" | "sample" | "unconfigured" | "unavailable";
  account?: string;
  capabilities: string[];
}
export interface SiteFile {
  path: string;
  size: number;
  mimeType: string;
}
export interface SiteChanges {
  filesChanged: number;
  filesAdded: number;
  filesRemoved: number;
  filesModified: number;
  additions: number;
  deletions: number;
}
export interface SiteGithubLink {
  repo: string;
  url: string;
  branch: string;
  commit: string;
  commitUrl: string;
  linkedAt?: string;
}
export interface SiteDomain {
  host: string;
  token: string;
  status: "pending" | "verified";
  createdAt: string;
  verifiedAt?: string;
}
export interface SiteVersion {
  id: string;
  createdAt: string;
  note: string;
  entry: string;
  files: SiteFile[];
  previewToken: string;
  previewUrl?: string;
  downloadUrl?: string;
  changes?: SiteChanges;
  github?: SiteGithubLink;
}
export interface SiteDiffLine {
  type: "added" | "removed" | "context";
  text: string;
  oldLine?: number;
  newLine?: number;
}
export interface SiteDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: SiteDiffLine[];
}
export interface SiteFileDiff {
  path: string;
  status: "added" | "removed" | "modified";
  binary: boolean;
  additions: number;
  deletions: number;
  oldSize?: number;
  newSize?: number;
  hunks: SiteDiffHunk[];
  truncated?: boolean;
}
export interface SiteDiff {
  fromVersionId?: string;
  toVersionId: string;
  changes: SiteChanges;
  files: SiteFileDiff[];
}
export interface Site {
  id: string;
  name: string;
  activeVersionId: string;
  versions: SiteVersion[];
  createdAt: string;
  updatedAt: string;
  previewUrl?: string;
  downloadUrl?: string;
  entry?: string;
  domains?: SiteDomain[];
}

export interface Workspace {
  mode: WorkspaceMode;
  profile: { name: string; email: string };
  mail: Mail[];
  events: CalendarEvent[];
  files: Artifact[];
  sites?: Site[];
  browsers: BrowserSession[];
  actions: ActionProposal[];
  activity: ActivityEntry[];
  connections: Connection[];
  runtime: {
    /** Mirrors AGENT_BACKEND so the UI can never claim "model connected" for an external agent. */
    provider: "sample" | "model" | "agui" | "openbot";
    configured: boolean;
    openbotConfigured: boolean;
    richThreads?: boolean;
  };
  /** Composer choices and defaults offered by this workspace. */
  composer?: ComposerOptions;
  /** False when this plan has no dedicated computer (free/shared sandbox). */
  computerEnabled?: boolean;
  /**
   * Sources whose last live read failed. Their lists above then hold the last cached copy, so the
   * rest of the workspace (browsers, files, activity) still renders instead of the whole page dying.
   */
  degraded?: { source: "mail" | "events"; message: string }[];
}

/** Provider-independent boundary: OpenBot/AG-UI runs never dictate presentation. */
export interface ExecutionBackend {
  readonly kind: "standalone" | "openbot";
  readonly capabilities: readonly string[];
  health(): Promise<{ available: boolean; detail: string }>;
}

export type { ComputerCommand, ComputerDirectory, ComputerSnapshot } from "./computer.ts";
