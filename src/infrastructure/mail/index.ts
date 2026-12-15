import nodemailer, { type Transporter } from "nodemailer";
import type { MailConfig } from "../../config/env.js";

export type MailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

/** Whether a message went out, and why not when it did not. */
export type MailResult = { sent: true } | { sent: false; error: string };

let transport: { transporter: Transporter; from: string } | null = null;
let webAppUrl = "http://localhost:8080";

/** Sets up outgoing email once at startup; null leaves it off. `appUrl` is what emails link back to. */
export function configureMail(config: MailConfig | null, appUrl: string) {
  webAppUrl = appUrl.replace(/\/+$/, "");
  transport = config
    ? {
        from: config.from,
        transporter: nodemailer.createTransport({
          host: config.host,
          port: config.port,
          secure: config.secure,
          ...(config.user ? { auth: { user: config.user, pass: config.password } } : {}),
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 20_000,
        }),
      }
    : null;
}

/** The web app's address, without a trailing slash, for links in emails. */
export function appUrl() {
  return webAppUrl;
}

export function mailEnabled() {
  return transport !== null;
}

/** Sends one message. Never throws: the caller records the outcome. */
export async function sendMail(message: MailMessage): Promise<MailResult> {
  if (!transport) return { sent: false, error: "Email is not set up on the server (SMTP_HOST, MAIL_FROM)." };
  try {
    await transport.transporter.sendMail({ from: transport.from, ...message });
    return { sent: true };
  } catch (error) {
    return { sent: false, error: error instanceof Error ? error.message.slice(0, 300) : "Sending failed." };
  }
}

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text made safe to put inside HTML. */
export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (match) => escapes[match]!);
}
