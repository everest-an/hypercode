import { randomUUID } from "node:crypto";
import type {
  ActionProposal,
  ActivityEntry,
  Artifact,
  BrowserSession,
  CalendarEvent,
  Mail,
  ProposalInput,
  Workspace,
} from "../../../packages/domain/src/index.ts";
import { composerOptions } from "../../../packages/domain/src/composer.ts";
import { GoogleApiError, GoogleClient } from "../../../packages/integrations/src/google.ts";
import { createSamplePdf } from "../../../packages/integrations/src/pdf.ts";
import type { ActionService } from "./actions.ts";
import { agentConfigured } from "./agent.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { type Files, mimeForName } from "./files.ts";
import type { GoogleAuth } from "./google-auth.ts";
import type { MailboxService } from "./mailbox.ts";
import { trust3ModelChoices } from "./trust3-catalog.ts";

/** Google's own message is the useful one; anything else still has to say which leg failed. */
type StoredMail = Mail & {
  connectionId?: string;
  messageId?: string;
  references?: string[];
};

function isPlatformMail(mail: StoredMail) {
  return mail.connectionId === "platform" || mail.connectionId === "smtp";
}

function googleFailure(reason: unknown) {
  return reason instanceof Error ? reason.message.slice(0, 200) : "Google read failed";
}

/** Only a quota refusal means "stop asking for a while"; other failures surface immediately. */
function rateLimited(result: PromiseSettledResult<unknown>) {
  return (
    result.status === "rejected" &&
    result.reason instanceof GoogleApiError &&
    (result.reason.status === 403 || result.reason.status === 429)
  );
}

export class WorkspaceService {
  private seeding = new Map<string, Promise<void>>();
  /**
   * A Google rate limit is a stop sign, not a retry signal: the client polls every 3s, and each
   * poll costs ~155 quota units. Inside the window the snapshot serves the last cache instead.
   */
  readonly googlePausedUntil = new Map<string, number>();
  private static readonly googlePauseMs = 30_000;
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly files: Files,
    private readonly googleAuth: GoogleAuth,
    private readonly mailbox: MailboxService,
  ) {}
  google(owner: string, connectionId?: string) {
    return new GoogleClient({
      getAccessToken: () => this.googleAuth.accessToken(owner, connectionId),
    });
  }
  async connection(owner: string) {
    if (this.config.mode === "sample") {
      const value = await this.db.get<{ enabled: boolean; connectionId?: string }>(
        owner,
        "settings",
        "google",
      );
      return value?.enabled === false
        ? null
        : { id: value?.connectionId ?? "sample-google", account: "alex@example.com" };
    }
    const tokens = await this.googleAuth.tokens(owner);
    return tokens ? { id: tokens.connectionId, account: tokens.account } : null;
  }
  async connected(owner: string) {
    return this.config.mode === "sample"
      ? (await this.db.get<{ enabled: boolean }>(owner, "settings", "google"))?.enabled !== false
      : Boolean(await this.googleAuth.tokens(owner));
  }
  /** Local mail is owned by HyperCode, so it is readable without a Google grant. */
  private async localMail(owner: string) {
    return (await this.db.list<StoredMail>(owner, "mail")).filter(isPlatformMail);
  }
  async emailReady(owner: string) {
    if (this.config.mode === "sample") return true;
    const mailbox = await this.mailbox.ensure(owner);
    if (mailbox.sendMode === "google") return Boolean(await this.googleAuth.tokens(owner));
    return true;
  }
  async emailAccount(owner: string) {
    const mailbox = await this.mailbox.ensure(owner);
    return mailbox.sendMode === "google"
      ? ((await this.googleAuth.tokens(owner))?.account ?? mailbox.address)
      : mailbox.address;
  }
  async emailMode(owner: string) {
    return (await this.mailbox.ensure(owner)).sendMode;
  }
  async calendars(owner: string) {
    const connection = await this.connection(owner);
    if (!connection) return [];
    if (this.config.mode === "sample")
      return [
        {
          id: "primary",
          name: "Personal",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          accessRole: "owner",
        },
      ];
    return this.google(owner, connection.id).listCalendars();
  }
  async events(
    owner: string,
    options: { calendarId?: string; timeMin?: string; timeMax?: string } = {},
  ) {
    const connection = await this.connection(owner);
    if (!connection) return [];
    if (this.config.mode === "live") return this.google(owner, connection.id).listEvents(options);
    return (await this.db.list<CalendarEvent>(owner, "events"))
      .filter(
        (event) =>
          event.calendarId === (options.calendarId ?? "primary") &&
          (!options.timeMax || Date.parse(event.start) < Date.parse(options.timeMax)) &&
          (!options.timeMin || Date.parse(event.end) > Date.parse(options.timeMin)),
      )
      .sort((a, b) => a.start.localeCompare(b.start));
  }
  private async cacheMail(owner: string, mail: Mail[], connectionId: string) {
    const imports = await this.db.list<{ id: string; artifactId: string; connectionId?: string }>(
      owner,
      "imports",
    );
    const result = mail.map((message) => ({
      ...message,
      attachments: message.attachments.map(
        (ref) =>
          imports.find((i) => i.id === ref && i.connectionId === connectionId)?.artifactId ?? ref,
      ),
    }));
    for (const message of result) await this.db.put(owner, "mail", { ...message, connectionId });
    return result;
  }
  async thread(owner: string, id: string) {
    const local = (await this.db.list<StoredMail>(owner, "mail")).filter(
      (mail) => mail.threadId === id,
    );
    if (this.config.mode === "sample") {
      if (!local.length) throw new AppError("Mail thread not found", 404);
      return local.sort((a, b) => a.date.localeCompare(b.date));
    }
    const connection = await this.connection(owner);
    if (!connection) {
      if (!local.length) throw new AppError("Mail thread not found", 404);
      return local.sort((a, b) => a.date.localeCompare(b.date));
    }
    try {
      const googleMail = await this.cacheMail(
        owner,
        await this.google(owner, connection.id).getThread(id),
        connection.id,
      );
      const merged = new Map<string, Mail>();
      for (const mail of [...local, ...googleMail]) merged.set(mail.id, mail);
      return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date));
    } catch (error) {
      if (local.length) return local.sort((a, b) => a.date.localeCompare(b.date));
      throw error;
    }
  }
  async searchMail(owner: string, query: string) {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matches = (message: Mail) =>
      !/^Sent\b/i.test(message.label) &&
      words.every((word) =>
        `${message.sender} ${message.from} ${message.subject} ${message.body}`
          .toLowerCase()
          .includes(word),
      );
    const local = (await this.localMail(owner)).filter((message) =>
      query
        ? matches(message)
        : !/^Sent\b/i.test(message.label),
    );
    const connection = await this.connection(owner);
    if (this.config.mode === "live" && connection) {
      try {
        const googleMail = await this.cacheMail(
          owner,
          await this.google(owner, connection.id).listMail(query || "in:inbox"),
          connection.id,
        );
        const merged = new Map<string, Mail>();
        for (const mail of [...local, ...googleMail]) merged.set(mail.id, mail);
        return [...merged.values()].sort((a, b) => b.date.localeCompare(a.date));
      } catch {
        // A Google outage must not hide mail HyperCode already owns.
      }
    }
    if (this.config.mode === "sample") {
      return (await this.db.list<Mail>(owner, "mail"))
        .filter((message) => !query || matches(message))
        .sort((a, b) => b.date.localeCompare(a.date));
    }
    return local.sort((a, b) => b.date.localeCompare(a.date));
  }
  async ensureSample(owner: string, actions: ActionService) {
    if (this.config.mode !== "sample") return;
    const active = this.seeding.get(owner);
    if (active) return active;
    const task = this.seed(owner, actions).finally(() => this.seeding.delete(owner));
    this.seeding.set(owner, task);
    await task;
  }
  private async seed(owner: string, actions: ActionService) {
    if (await this.db.get(owner, "settings", "seeded")) return;
    const file = await this.files.import(
      owner,
      "Field trip permission slip.pdf",
      await createSamplePdf(),
      "Gmail · Lincoln Middle School",
    );
    const now = new Date();
    const at = (h: number, m = 0) => {
      const d = new Date(now);
      d.setHours(h, m, 0, 0);
      return d.toISOString();
    };
    const mails: Mail[] = [
      {
        id: "mail-fieldtrip",
        threadId: "trip-thread",
        sender: "Lincoln Middle School",
        from: "office@lincoln.example",
        to: ["alex@example.com"],
        subject: "A little reminder: permission slips are due Friday",
        body: "Hi Alex,\n\nOur class is heading to the aquarium this Friday. Please complete the attached permission slip and send it back when you have a moment.\n\nWe’ll leave school at 8:15 AM and return by 4:30 PM. Please pack lunch and a water bottle.\n\nThank you!\nMs. Rivera\n\nThis message is included with your local workspace.",
        date: at(8, 42),
        unread: true,
        label: "School",
        attachments: [file.id],
      },
      {
        id: "mail-design",
        threadId: "design-thread",
        sender: "Jamie Chen",
        from: "jamie@example.com",
        to: ["alex@example.com"],
        subject: "Coffee and a catch-up?",
        body: "Hey Alex,\n\nWould love to catch up this week. I’m free Thursday afternoon. How does 3 PM at Bluebird Coffee sound?\n\nJamie\n\nThis invitation is part of your local workspace.",
        date: at(8, 15),
        unread: true,
        label: "Personal",
        attachments: [],
      },
      {
        id: "mail-stay",
        threadId: "stay-thread",
        sender: "The Seabird",
        from: "stay@seabird.example",
        to: ["alex@example.com"],
        subject: "Your weekend, all sorted",
        body: "Your reservation is confirmed.\n\nCheck-in: Friday, 3 PM\nCheck-out: Sunday, 11 AM\n\nThis fictional reservation demonstrates how HyperCode can organize travel details.",
        date: at(7, 30),
        unread: false,
        label: "Travel",
        attachments: [],
      },
      {
        id: "mail-studio",
        threadId: "studio-thread",
        sender: "Studio North",
        from: "hello@studionorth.example",
        to: ["alex@example.com"],
        subject: "Notes from our last conversation",
        body: "Thanks for a thoughtful conversation yesterday. Let’s use our next session to review the prototype and pick the three flows for testing.\n\nThis project is part of your local workspace.",
        date: new Date(now.getTime() - 86400000).toISOString(),
        unread: false,
        label: "Work",
        attachments: [],
      },
    ];
    for (const mail of mails) await this.db.put(owner, "mail", mail);
    const base = {
      calendarId: "primary",
      allDay: false,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      description: "A little time to catch up",
      attendees: [],
    };
    for (const event of [
      {
        ...base,
        id: "event-standup",
        title: "A slow start · morning walk",
        start: at(9),
        end: at(9, 30),
        location: "Neighborhood",
      },
      {
        ...base,
        id: "event-review",
        title: "Design catch-up",
        start: at(11),
        end: at(11, 45),
        location: "Studio North",
      },
      {
        ...base,
        id: "event-lunch",
        title: "Lunch with Maya",
        start: at(13),
        end: at(14),
        location: "Little Saint",
      },
    ])
      await this.db.put(owner, "events", event);
    await actions.propose(owner, {
      kind: "calendar.create",
      data: {
        ...base,
        title: "Coffee with Jamie",
        start: at(15),
        end: at(16),
        location: "Bluebird Coffee",
        description: "Catch up over coffee",
        attendees: ["jamie@example.com"],
      },
    });
    await this.db.put(owner, "settings", { id: "google", enabled: true });
    await this.db.put(owner, "settings", { id: "seeded", value: true });
  }
  async snapshot(owner: string, query?: string): Promise<Workspace> {
    let mail: Mail[] = [],
      events: CalendarEvent[] = [];
    const degraded: { source: "mail" | "events"; message: string }[] = [];
    const connected = await this.connected(owner);
    const local = (await this.localMail(owner)).filter((message) =>
      query
        ? `${message.sender} ${message.from} ${message.subject} ${message.body}`
            .toLowerCase()
            .includes(query.toLowerCase())
        : true,
    );
    const mergeMail = (googleMail: Mail[]) => {
      const merged = new Map<string, Mail>();
      for (const message of [...local, ...googleMail]) merged.set(message.id, message);
      return [...merged.values()];
    };
    if (this.config.mode === "live" && connected) {
      const connection = await this.connection(owner);
      if (!connection) throw new AppError("Google is disconnected", 409);
      if (Date.now() < (this.googlePausedUntil.get(owner) ?? 0)) {
        // 退避窗口内不打 Google：读上次缓存，并把"这是缓存"如实告诉调用方
        mail = mergeMail(await this.db.list<Mail>(owner, "mail"));
        events = await this.db.list<CalendarEvent>(owner, "events");
        degraded.push(
          { source: "mail", message: "Google reads paused after a rate limit" },
          { source: "events", message: "Google reads paused after a rate limit" },
        );
      } else {
        const google = this.google(owner, connection.id);
        const [mailResult, eventsResult] = await Promise.allSettled([
          google.listMail(query),
          google.listEvents(),
        ]);
        if (mailResult.status === "fulfilled")
          mail = mergeMail(await this.cacheMail(owner, mailResult.value, connection.id));
        else {
          mail = mergeMail(await this.db.list<Mail>(owner, "mail"));
          degraded.push({ source: "mail", message: googleFailure(mailResult.reason) });
        }
        if (eventsResult.status === "fulfilled") {
          events = eventsResult.value;
          for (const event of events) await this.db.put(owner, "events", event);
        } else {
          events = await this.db.list<CalendarEvent>(owner, "events");
          degraded.push({ source: "events", message: googleFailure(eventsResult.reason) });
        }
        if (rateLimited(mailResult) || rateLimited(eventsResult))
          this.googlePausedUntil.set(owner, Date.now() + WorkspaceService.googlePauseMs);
      }
    } else if (this.config.mode === "sample" && connected) {
      mail = await this.db.list<Mail>(owner, "mail");
      events = await this.db.list<CalendarEvent>(owner, "events");
      if (query)
        mail = mail.filter((m) =>
          `${m.sender} ${m.subject} ${m.body}`.toLowerCase().includes(query.toLowerCase()),
        );
    } else if (this.config.mode === "live") {
      mail = local;
      events = [];
    } else {
      mail = [];
      events = [];
    }
    const tokens = this.config.mode === "live" ? await this.googleAuth.tokens(owner) : null;
    const mailbox = this.config.mode === "live" ? await this.mailbox.ensure(owner) : null;
    const liveTrust3Choices =
      this.config.mode === "live" ? await trust3ModelChoices() : [];
    return {
      mode: this.config.mode,
      profile: {
        name: this.config.mode === "sample" ? "Alex" : "You",
        email:
          tokens?.account ??
          mailbox?.address ??
          (this.config.mode === "sample" ? "alex@example.com" : ""),
      },
      mail: mail.sort((a, b) => b.date.localeCompare(a.date)),
      events: events.sort((a, b) => a.start.localeCompare(b.start)),
      files: await this.files.list(owner),
      browsers: await this.db.list<BrowserSession>(owner, "browsers"),
      actions: await this.db.list<ActionProposal>(owner, "actions"),
      activity: await this.db.list<ActivityEntry>(owner, "activity"),
      ...(degraded.length ? { degraded } : {}),
      connections: [
        {
          id: "google",
          name: "Google",
          status: connected
            ? this.config.mode === "sample"
              ? "sample"
              : "connected"
            : "disconnected",
          account:
            tokens?.account ?? (this.config.mode === "sample" ? "alex@example.com" : undefined),
          capabilities:
            this.config.mode === "sample" ? ["Gmail", "Calendar"] : (tokens?.scopes ?? []),
        },
        {
          id: "mail",
          name: "HyperCode Mail",
          status: mailbox ? "connected" : "unconfigured",
          account: mailbox?.address,
          capabilities: ["Send", "Receive", "Attachments"],
        },
        {
          id: "browser",
          name: "Browser",
          status: this.config.workerUrl && this.config.workerToken ? "connected" : "unconfigured",
          capabilities: ["Persistent sessions", "PDF downloads"],
        },
        {
          id: "openbot",
          name: "OpenBot",
          status: "unconfigured",
          capabilities: ["Integration adapter available"],
        },
      ],
      runtime: {
        // 原来 agui 也被折成 "model" ⇒ Apps 屏对着一台外部 agent 说"Model connected"。
        provider: this.config.agentBackend,
        configured: agentConfigured(this.config),
        openbotConfigured: false,
        // 本地线程模式下会话活在 InMemoryAgentRunner 里，不是 Intelligence 持久线程；
        // 写死 true 会让 Apps 屏对着你说"HyperCode Intelligence"，那是状态造假
        richThreads: this.config.threadsMode !== "local",
      },
      composer: composerOptions(this.config.model, [
        ...(this.config.modelChoices ?? []),
        ...liveTrust3Choices,
      ]),
    };
  }
  async prepare(owner: string, input: ProposalInput, connectionId?: string) {
    if (input.kind === "email.send") {
      for (const id of input.data.attachmentIds) await this.files.get(owner, id);
      return { input };
    }
    if (input.kind === "calendar.create" || this.config.mode === "sample") return { input };
    const reviewed = await this.google(owner, connectionId).reviewEvent(
      input.data.calendarId,
      input.data.eventId,
    );
    return {
      input:
        input.kind === "calendar.delete"
          ? { ...input, data: { ...input.data, title: reviewed.event.title } }
          : input,
      target: reviewed.event,
      targetVersion: reviewed.version,
    };
  }
  async execute(
    owner: string,
    input: ProposalInput,
    connectionId?: string,
    targetVersion?: string,
  ): Promise<string> {
    if (this.config.mode === "sample") {
      if (input.kind === "email.send") {
        const id = randomUUID();
        await this.db.put(owner, "mail", {
          id,
          threadId: input.data.threadId ?? id,
          sender: "You",
          from: "alex@example.com",
          to: input.data.to,
          subject: input.data.subject,
          body: input.data.body,
          date: new Date().toISOString(),
          unread: false,
          label: "Sent · local",
          attachments: input.data.attachmentIds,
        });
        return `Saved to local sent mail · ${id}`;
      }
      if (input.kind === "calendar.delete") {
        await this.db.remove(owner, "events", input.data.eventId);
        return "Removed from local calendar";
      }
      const id = input.kind === "calendar.update" ? input.data.eventId : randomUUID();
      await this.db.put(owner, "events", { ...input.data, id });
      return `Saved to local calendar · ${id}`;
    }
    if (input.kind === "email.send") {
      const attachments = await Promise.all(
        input.data.attachmentIds.map(async (id) => {
          const file = await this.files.get(owner, id);
          return {
            name: file.name,
            mimeType: file.mimeType,
            bytes: await this.files.bytes(owner, id),
          };
        }),
      );
      const mailbox = await this.mailbox.ensure(owner);
      if (mailbox.sendMode === "google") {
        const tokens = await this.googleAuth.tokens(owner);
        if (!tokens) throw new AppError("Connect Google or switch this mailbox to HyperCode Mail", 409);
        if (!tokens.scopes.includes("https://www.googleapis.com/auth/gmail.send"))
          throw new AppError("Enable Google write access in Connections before approving", 403);
        if (tokens.connectionId !== connectionId)
          throw new AppError("Google account or connection changed. Prepare a new action.", 409);
        const receipt = await this.google(owner, connectionId).sendEmail(input.data, attachments);
        return `Gmail sent message · ${receipt.id}`;
      }
      const receipt = await this.mailbox.send(owner, input.data, attachments);
      return `HyperCode Mail sent message · ${receipt.id}`;
    }
    const tokens = await this.googleAuth.tokens(owner);
    if (!tokens) throw new AppError("Google is disconnected", 409);
    if (!tokens.scopes.includes("https://www.googleapis.com/auth/calendar.events"))
      throw new AppError("Enable Google write access in Connections before approving", 403);
    if (tokens.connectionId !== connectionId)
      throw new AppError("Google account or connection changed. Prepare a new action.", 409);
    const google = this.google(owner, connectionId);
    if ((input.kind === "calendar.update" || input.kind === "calendar.delete") && !targetVersion)
      throw new AppError(
        "This calendar review predates target-version checks. Prepare a new review.",
        409,
      );
    if (input.kind === "calendar.delete") {
      await google.deleteEvent(input.data.calendarId, input.data.eventId, targetVersion);
      await this.db.remove(owner, "events", input.data.eventId);
      return `Deleted Google Calendar event · ${input.data.eventId}`;
    }
    const event =
      input.kind === "calendar.create"
        ? await google.createEvent(input.data)
        : await google.updateEvent(input.data.eventId, input.data, targetVersion);
    await this.db.put(owner, "events", event);
    return `Google Calendar event · ${event.id}`;
  }
  async importAttachment(owner: string, reference: string): Promise<Artifact> {
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    const cached = await this.db.get<{ artifactId: string; connectionId?: string }>(
      owner,
      "imports",
      reference,
    );
    if (cached && cached.connectionId === connection.id)
      return this.files.signed(owner, await this.files.get(owner, cached.artifactId));
    const [messageId, attachmentId, filename] = reference.split(":");
    if (!messageId || !attachmentId || !filename)
      throw new AppError("Attachment reference is invalid");
    const message = await this.db.get<Mail & { connectionId?: string }>(owner, "mail", messageId);
    if (!message?.attachments.includes(reference) || message.connectionId !== connection.id)
      throw new AppError("Attachment not found. Refresh the current account's inbox.", 404);
    const name = decodeURIComponent(filename);
    const file = await this.files.importUpload(
      owner,
      name,
      mimeForName(name),
      await this.google(owner, connection.id).getAttachment(messageId, attachmentId),
      `Gmail · ${message.subject}`,
    );
    await this.db.put(owner, "imports", {
      id: reference,
      artifactId: file.id,
      connectionId: connection.id,
    });
    return file;
  }
}
