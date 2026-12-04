import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import nodemailer from "nodemailer";
import { type ParsedMail, simpleParser } from "mailparser";
import type { Artifact, EmailDraft, Mail } from "../../../packages/domain/src/index.ts";
import { decryptSecret, encryptSecret } from "../../../packages/integrations/src/vault.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";

type SendMode = "platform" | "smtp" | "google";

interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  /** Encrypted with TOKEN_ENCRYPTION_KEY. */
  secret?: string;
}

export interface MailboxSettings {
  id: "primary";
  address: string;
  displayName: string;
  sendMode: SendMode;
  smtp?: SmtpSettings;
  createdAt: string;
  updatedAt: string;
}

export interface MailboxView {
  address: string;
  displayName: string;
  sendMode: SendMode;
  platformConfigured: boolean;
  platformFrom: string;
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    username: string;
    configured: boolean;
  };
}

export interface MailboxUpdate {
  displayName?: string;
  address?: string;
  sendMode?: SendMode;
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    username: string;
    password?: string;
  } | null;
}

interface InboundAttachment {
  filename?: string;
  contentType?: string;
  content: Buffer;
}

interface InboundMessage {
  to: string[];
  from: string;
  sender: string;
  subject: string;
  text: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  date?: string;
  attachments: InboundAttachment[];
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function extractEmail(value: unknown) {
  const text = String(value ?? "").trim();
  const bracketed = text.match(/<([^>]+)>/);
  return (bracketed?.[1] ?? text).trim().toLowerCase();
}

function plainTextFromHtml(html: string) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseAddressList(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => EMAIL.test(entry.replace(/^.*<([^>]+)>$/, "$1").trim()))
    .map((entry) => entry.replace(/^.*<([^>]+)>$/, "$1").trim().toLowerCase());
}

function parsedAddress(value: ParsedMail["from"]): { address: string; name: string } {
  const first = value?.value?.[0];
  return {
    address: (first?.address || "").toLowerCase(),
    name: first?.name || first?.address || "Unknown sender",
  };
}

export class MailboxService {
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly files: Files,
  ) {}

  private get domain() {
    return (this.config.platformMailDomain || "agent.awareliquid.ai").toLowerCase();
  }

  platformConfigured() {
    return Boolean(this.config.platformSmtp && this.config.platformMailFrom);
  }

  private localPart(owner: string) {
    if (/^u-[a-z0-9]{6,32}$/.test(owner)) return owner;
    return `u-${createHash("sha256").update(owner).digest("hex").slice(0, 12)}`;
  }

  addressFor(owner: string) {
    return `${this.localPart(owner)}@${this.domain}`;
  }

  private async aliasOwner(local: string) {
    const record = await this.db.get<{ owner: string }>("system", "mail-aliases", local.toLowerCase());
    return record?.owner ?? null;
  }

  private async saveAlias(owner: string, address: string) {
    const local = address.split("@")[0]?.toLowerCase() ?? "";
    if (!local) throw new AppError("Mailbox address is invalid", 422);
    const existing = await this.aliasOwner(local);
    if (existing && existing !== owner) throw new AppError("Mailbox address is already in use", 409);
    await this.db.put("system", "mail-aliases", { id: local, owner, address });
    return local;
  }

  async ensure(owner: string): Promise<MailboxSettings> {
    const existing = await this.db.get<MailboxSettings>(owner, "mailboxes", "primary");
    if (existing) {
      // Older records may predate the alias index. Keep inbound routing healable.
      if (!(await this.aliasOwner(existing.address.split("@")[0] ?? "")))
        await this.saveAlias(owner, existing.address);
      return existing;
    }
    const address = this.addressFor(owner);
    await this.saveAlias(owner, address);
    const now = new Date().toISOString();
    const created: MailboxSettings = {
      id: "primary",
      address,
      displayName: "HyperCode Mail",
      sendMode: this.platformConfigured() ? "platform" : "google",
      createdAt: now,
      updatedAt: now,
    };
    const inserted = await this.db.insertIfAbsent(owner, "mailboxes", created);
    if (inserted) return inserted;
    const raced = await this.db.get<MailboxSettings>(owner, "mailboxes", "primary");
    if (!raced) throw new AppError("Mailbox could not be created", 500);
    return raced;
  }

  async view(owner: string): Promise<MailboxView> {
    const settings = await this.ensure(owner);
    return {
      address: settings.address,
      displayName: settings.displayName,
      sendMode: settings.sendMode,
      platformConfigured: this.platformConfigured(),
      platformFrom: this.config.platformMailFrom ?? "",
      ...(settings.smtp
        ? {
            smtp: {
              host: settings.smtp.host,
              port: settings.smtp.port,
              secure: settings.smtp.secure,
              username: settings.smtp.username,
              configured: Boolean(settings.smtp.secret),
            },
          }
        : {}),
    };
  }

  async update(owner: string, update: MailboxUpdate): Promise<MailboxView> {
    const current = await this.ensure(owner);
    if (update.sendMode === "platform" && !this.platformConfigured())
      throw new AppError("HyperCode Mail is not configured on this server", 503);
    if (update.sendMode === "smtp" && !update.smtp && !current.smtp)
      throw new AppError("Add SMTP details before choosing your own mail server", 422);
    if (update.address && !EMAIL.test(update.address))
      throw new AppError("Enter a valid mailbox address", 422);
    if (update.smtp) {
      if (!update.smtp.host.trim() || !update.smtp.username.trim())
        throw new AppError("SMTP host and username are required", 422);
      if (!Number.isInteger(update.smtp.port) || update.smtp.port < 1 || update.smtp.port > 65535)
        throw new AppError("SMTP port must be between 1 and 65535", 422);
      if (!update.smtp.password && !current.smtp?.secret)
        throw new AppError("SMTP password is required", 422);
      if (!this.config.encryptionKey)
        throw new AppError("TOKEN_ENCRYPTION_KEY is not configured", 503);
    }
    const smtp =
      update.smtp === null
        ? undefined
        : update.smtp
          ? {
              host: update.smtp.host.trim(),
              port: update.smtp.port,
              secure: update.smtp.secure,
              username: update.smtp.username.trim(),
              secret: update.smtp.password
                ? encryptSecret(update.smtp.password, this.config.encryptionKey ?? "")
                : current.smtp?.secret,
            }
          : current.smtp;
    const address =
      update.sendMode === "platform"
        ? this.addressFor(owner)
        : update.sendMode === "smtp" && update.address
          ? update.address.trim().toLowerCase()
          : update.address?.trim().toLowerCase() || current.address;
    if (address !== current.address) await this.saveAlias(owner, address);
    const next: MailboxSettings = {
      ...current,
      address,
      displayName: update.displayName?.trim() || current.displayName,
      sendMode: update.sendMode ?? current.sendMode,
      ...(smtp ? { smtp } : { smtp: undefined }),
      updatedAt: new Date().toISOString(),
    };
    await this.db.put(owner, "mailboxes", next);
    return this.view(owner);
  }

  private transport(settings: MailboxSettings) {
    if (settings.sendMode === "smtp" && settings.smtp) {
      if (!this.config.encryptionKey)
        throw new AppError("TOKEN_ENCRYPTION_KEY is not configured", 503);
      if (!settings.smtp.secret) throw new AppError("SMTP password is missing", 409);
      return {
        transporter: nodemailer.createTransport({
          host: settings.smtp.host,
          port: settings.smtp.port,
          secure: settings.smtp.secure,
          auth: {
            user: settings.smtp.username,
            pass: decryptSecret(settings.smtp.secret, this.config.encryptionKey),
          },
          connectionTimeout: 15_000,
          greetingTimeout: 15_000,
          socketTimeout: 30_000,
        }),
        from: settings.address,
        transport: "smtp" as const,
      };
    }
    if (!this.platformConfigured() || !this.config.platformSmtp)
      throw new AppError(
        "HyperCode Mail is not configured. Add SMTP details in Connections or ask the operator to enable it.",
        503,
      );
    const platform = this.config.platformSmtp;
    return {
      transporter: nodemailer.createTransport({
        host: platform.host,
        port: platform.port,
        secure: platform.secure,
        auth: { user: platform.username, pass: platform.password },
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
      }),
      from:
        this.config.platformMailAllowAliasFrom === true
          ? settings.address
          : (this.config.platformMailFrom ?? platform.username),
      replyTo: settings.address,
      transport: "platform" as const,
    };
  }

  async test(owner: string) {
    const settings = await this.ensure(owner);
    if (settings.sendMode === "google")
      throw new AppError("Google mail is tested from the Google connection", 409);
    const { transporter } = this.transport(settings);
    await transporter.verify();
    return { ok: true, mode: settings.sendMode };
  }

  async send(
    owner: string,
    draft: EmailDraft,
    attachments: { name: string; mimeType: string; bytes: Uint8Array }[],
  ) {
    const settings = await this.ensure(owner);
    if (settings.sendMode === "google")
      throw new AppError("This mailbox is set to send through Google", 409);
    const { transporter, from, replyTo, transport } = this.transport(settings);
    const messageId = `<${randomUUID()}@${this.domain}>`;
    const sentAt = new Date().toISOString();
    const info = await transporter.sendMail({
      from: {
        name: this.config.platformMailFromName || settings.displayName,
        address: from,
      },
      ...(replyTo && replyTo.toLowerCase() !== from.toLowerCase() ? { replyTo } : {}),
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      text: draft.body,
      messageId,
      attachments: attachments.map((attachment) => ({
        filename: attachment.name,
        contentType: attachment.mimeType,
        content: Buffer.from(attachment.bytes),
      })),
      headers: {
        "X-HyperCode-Transport": transport,
        ...(draft.replyToMessageId ? { "In-Reply-To": draft.replyToMessageId } : {}),
      },
    });
    const id = randomUUID();
    const mail: Mail & {
      connectionId: string;
      messageId: string;
      references?: string[];
    } = {
      id,
      threadId: draft.threadId || id,
      from,
      sender: settings.displayName,
      to: [...draft.to, ...draft.cc, ...draft.bcc],
      subject: draft.subject,
      body: draft.body,
      date: sentAt,
      unread: false,
      label: "Sent",
      attachments: draft.attachmentIds,
      connectionId: transport,
      messageId: info.messageId || messageId,
      ...(draft.replyToMessageId ? { references: [draft.replyToMessageId] } : {}),
    };
    await this.db.put(owner, "mail", mail);
    return {
      id: info.messageId || messageId,
      transport,
      from,
      messageId: mail.messageId,
    };
  }

  private inboundFromRaw(raw: string): Promise<InboundMessage> {
    return simpleParser(Buffer.from(raw, "utf8")).then((parsed) => {
      const sender = parsedAddress(parsed.from);
      const references = Array.isArray(parsed.references)
        ? parsed.references
        : parsed.references
          ? [parsed.references]
          : [];
      return {
        to: parseAddressList(
          Array.isArray(parsed.to)
            ? parsed.to.flatMap((address) => address.value.map((entry) => entry.address ?? ""))
            : parsed.to?.value.map((entry) => entry.address ?? ""),
        ),
        from: sender.address,
        sender: sender.name,
        subject: parsed.subject || "(no subject)",
        text: parsed.text || (parsed.html ? plainTextFromHtml(String(parsed.html)) : ""),
        ...(parsed.html ? { html: String(parsed.html) } : {}),
        ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
        ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
        references,
        ...(parsed.date ? { date: parsed.date.toISOString() } : {}),
        attachments: (parsed.attachments ?? []).map((attachment) => ({
          filename: attachment.filename,
          contentType: attachment.contentType,
          content: attachment.content,
        })),
      };
    });
  }

  private inboundFromJson(body: unknown): InboundMessage {
    const envelope = body as Record<string, unknown>;
    // Emailit and similar relays wrap the message in a `data` object. Accept
    // both the flat shape used by simple relays and the wrapped shape.
    const value =
      envelope.data && typeof envelope.data === "object"
        ? (envelope.data as Record<string, unknown>)
        : envelope;
    const text =
      typeof value.text === "string"
        ? value.text
        : typeof value.text_body === "string"
          ? value.text_body
          : "";
    const html =
      typeof value.html === "string"
        ? value.html
        : typeof value.html_body === "string"
          ? value.html_body
          : undefined;
    const rawAttachments = Array.isArray(value.attachments) ? value.attachments : [];
    const toValue = value.to;
    const to = Array.isArray(toValue)
      ? toValue
          .map((entry) =>
            typeof entry === "string"
              ? entry
              : entry && typeof entry === "object"
                ? String(
                    (entry as Record<string, unknown>).address ??
                      (entry as Record<string, unknown>).email ??
                      "",
                  )
                : "",
          )
          .filter(Boolean)
      : String(toValue ?? "");
    const fromValue = value.from;
    const from =
      fromValue && typeof fromValue === "object"
        ? extractEmail(
            (fromValue as Record<string, unknown>).address ??
              (fromValue as Record<string, unknown>).email,
          )
        : extractEmail(value.fromEmail ?? fromValue);
    const sender =
      fromValue && typeof fromValue === "object"
        ? String(
            (fromValue as Record<string, unknown>).name ??
              (fromValue as Record<string, unknown>).address ??
              "Unknown sender",
          )
        : String(value.sender ?? value.fromName ?? fromValue ?? "Unknown sender");
    return {
      to: parseAddressList(to),
      from,
      sender,
      subject: String(value.subject ?? "(no subject)"),
      text: text || (html ? plainTextFromHtml(html) : ""),
      ...(html ? { html } : {}),
      ...(typeof value.messageId === "string"
        ? { messageId: value.messageId }
        : typeof value.message_id === "string"
          ? { messageId: value.message_id }
          : {}),
      ...(typeof value.inReplyTo === "string"
        ? { inReplyTo: value.inReplyTo }
        : typeof value.in_reply_to === "string"
          ? { inReplyTo: value.in_reply_to }
          : {}),
      references: Array.isArray(value.references) ? value.references.map(String) : [],
      ...(typeof value.date === "string"
        ? { date: value.date }
        : typeof value.created_at === "string"
          ? { date: value.created_at }
          : {}),
      attachments: rawAttachments.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const attachment = entry as Record<string, unknown>;
        const content =
          typeof attachment.content === "string"
            ? attachment.content
            : typeof attachment.data === "string"
              ? attachment.data
              : "";
        if (!content) return [];
        return [
          {
            filename:
              typeof attachment.filename === "string"
                ? attachment.filename
                : typeof attachment.name === "string"
                  ? attachment.name
                  : "attachment",
            contentType:
              typeof attachment.contentType === "string"
                ? attachment.contentType
                : typeof attachment.content_type === "string"
                  ? attachment.content_type
                  : "application/octet-stream",
            content: Buffer.from(content, "base64"),
          },
        ];
      }),
    };
  }

  verifyInboundSecret(secret: string | undefined) {
    const expected = this.config.mailInboundSecret;
    if (!expected || !secret) return false;
    const left = Buffer.from(expected);
    const right = Buffer.from(secret);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  /** Emailit signs `{timestamp}.{raw body}` with HMAC-SHA256 and the full whsec secret. */
  verifyEmailitSignature(raw: string, signature?: string, timestamp?: string) {
    const secret = this.config.emailitWebhookSecret;
    if (!secret || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${raw}`)
      .digest("hex");
    const left = Buffer.from(expected);
    const right = Buffer.from(signature);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  /**
   * The signed webhook and the polling fallback can deliver the same message
   * at the same moment. Serializing inbound writes keeps the messageId
   * duplicate check authoritative without a database constraint.
   */
  receive(raw: string, contentType: string) {
    const next = this.inboundQueue.then(
      () => this.receiveOne(raw, contentType),
      () => this.receiveOne(raw, contentType),
    );
    this.inboundQueue = next.catch(() => {});
    return next;
  }

  private inboundQueue: Promise<unknown> = Promise.resolve();

  private async receiveOne(raw: string, contentType: string) {
    const parsed =
      contentType.includes("application/json") || raw.trimStart().startsWith("{")
        ? this.inboundFromJson(JSON.parse(raw))
        : await this.inboundFromRaw(raw);
    if (!parsed.to.length) throw new AppError("Inbound message has no recipient", 422);
    let owner: string | null = null;
    let recipient = "";
    for (const address of parsed.to) {
      const local = address.split("@")[0] ?? "";
      const found = await this.aliasOwner(local);
      if (found) {
        owner = found;
        recipient = address;
        break;
      }
    }
    if (!owner) throw new AppError("No HyperCode mailbox matches this recipient", 404);
    const existing = await this.db.list<Mail & { messageId?: string }>(owner, "mail");
    const candidates = [parsed.inReplyTo, ...parsed.references, parsed.messageId].filter(
      (value): value is string => Boolean(value),
    );
    const parent = existing.find((mail) => mail.messageId && candidates.includes(mail.messageId));
    if (parsed.messageId) {
      const duplicate = existing.find((mail) => mail.messageId === parsed.messageId);
      if (duplicate)
        return {
          ok: true,
          id: duplicate.id,
          owner,
          address: recipient,
          attachments: duplicate.attachments.length,
          duplicate: true,
        };
    }
    const id = randomUUID();
    const attachmentIds: string[] = [];
    const failures: string[] = [];
    for (const attachment of parsed.attachments.slice(0, 20)) {
      if (!attachment.content.length) continue;
      try {
        const file: Artifact = await this.files.importUpload(
          owner,
          attachment.filename || "attachment",
          attachment.contentType || "application/octet-stream",
          new Uint8Array(attachment.content),
          "Email attachment",
        );
        attachmentIds.push(file.id);
      } catch (error) {
        failures.push(
          `${attachment.filename || "attachment"}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const mail = {
      id,
      threadId: parent?.threadId ?? id,
      from: parsed.from,
      sender: parsed.sender,
      to: [recipient, ...parsed.to.filter((address) => address !== recipient)],
      subject: parsed.subject,
      body: parsed.text || "(no text body)",
      date: parsed.date || new Date().toISOString(),
      unread: true,
      label: "Inbox",
      attachments: attachmentIds,
      connectionId: "platform",
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      references: parsed.references,
    };
    await this.db.put(owner, "mail", mail);
    return {
      ok: true,
      id,
      owner,
      address: recipient,
      attachments: attachmentIds.length,
      ...(failures.length ? { attachmentErrors: failures } : {}),
    };
  }

  /**
   * Emailit's webhook can lag or miss events. Polling the same inbox is a
   * belt-and-braces path: duplicate messages are ignored by messageId.
   */
  async pollInbound() {
    const apiKey = this.config.emailitApiKey;
    if (!apiKey || this.config.emailitPollEnabled === false) return { processed: 0 };
    if (this.polling) return { processed: 0 };
    this.polling = true;
    try {
      const state =
        (await this.db.get<{ id: string; processed: string[] }>(
          "system",
          "emailit-state",
          "inbound",
        )) ?? { id: "inbound", processed: [] };
      const processed = new Set(state.processed);
      const response = await fetch("https://api.emailit.com/v2/emails?type=inbound&limit=50", {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`Emailit inbox returned ${response.status}`);
      const list = (await response.json()) as { data?: { id: string }[] };
      let count = 0;
      for (const item of list.data ?? []) {
        if (processed.has(item.id)) continue;
        const detailResponse = await fetch(
          `https://api.emailit.com/v2/emails/${encodeURIComponent(item.id)}`,
          {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(20_000),
          },
        );
        if (!detailResponse.ok) continue;
        const email = (await detailResponse.json()) as {
          type?: string;
          to?: string;
          from?: string;
          subject?: string;
          message_id?: string;
          created_at?: string;
          body?: { text?: string; html?: string };
          attachments?: {
            filename?: string;
            content_type?: string;
            content?: string;
          }[];
        };
        if (email.type !== "inbound") {
          processed.add(item.id);
          continue;
        }
        try {
          await this.receive(
            JSON.stringify({
              to: email.to,
              from: email.from,
              subject: email.subject,
              text: email.body?.text,
              html: email.body?.html,
              messageId: email.message_id,
              date: email.created_at,
              attachments: email.attachments,
            }),
            "application/json",
          );
          count += 1;
        } catch (error) {
          // Unknown recipients are permanent failures; do not retry forever.
          if (!(error instanceof AppError && error.status === 404)) throw error;
        }
        processed.add(item.id);
      }
      await this.db.put("system", "emailit-state", {
        id: "inbound",
        processed: [...processed].slice(-500),
      });
      return { processed: count };
    } finally {
      this.polling = false;
    }
  }

  startInboundPolling() {
    if (!this.config.emailitApiKey || this.config.emailitPollEnabled === false)
      return () => {};
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      void this.pollInbound().catch((error) =>
        console.error("[mail] Emailit inbound poll failed", error),
      );
    };
    const interval = setInterval(tick, 60_000);
    interval.unref?.();
    const initial = setTimeout(tick, 3_000);
    initial.unref?.();
    return () => {
      stopped = true;
      clearInterval(interval);
      clearTimeout(initial);
    };
  }

  private polling = false;
}
