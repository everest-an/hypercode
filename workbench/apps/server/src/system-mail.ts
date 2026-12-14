import nodemailer from "nodemailer";
import type { Config } from "./config.ts";

/**
 * Transactional mail for account lifecycle messages (email verification and
 * password reset). It deliberately uses the platform SMTP identity instead of a
 * user's mailbox settings, because the recipient has no workspace yet.
 */
export async function sendPlatformMail(
  config: Config,
  input: { to: string; subject: string; text: string; html?: string },
): Promise<string> {
  const smtp = config.platformSmtp;
  const from = config.platformMailFrom;
  if (!smtp || !from) throw new Error("Platform SMTP is not configured");

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.username, pass: smtp.password },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 20_000,
  });
  const info = await transporter.sendMail({
    from: {
      name: config.platformMailFromName || "HyperCode",
      address: from,
    },
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
    replyTo: "support@awareliquid.ai",
  });
  return info.messageId;
}
