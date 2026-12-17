import path from "node:path";
import { z } from "zod";
import { loadChainConfig, type ChainConfig } from "../modules/chain/config.js";

export type AppConfig = {
  port: number;
  host: string;
  environment: string;
  databaseUrl: string;
  databasePoolSize: number;
  /** How long to wait for a new database connection, in ms. */
  databaseConnectTimeoutMs: number;
  /** Postgres cancels a statement running longer than this, in ms. */
  databaseStatementTimeoutMs: number;
  /** Requests slower than this are logged, in ms. */
  slowRequestMs: number;
  sessionTtlSeconds: number;
  /** How long a trader stays signed in without using the app; renewed while they do. */
  traderSessionTtlSeconds: number;
  allowDemoAuth: boolean;
  phoneOtpSecret?: string;
  smsDeliveryUrl?: string;
  smsDeliveryToken?: string;
  smsSenderId?: string;
  geezToken?: string;
  geezShortcodeId?: string;
  telegramBotToken?: string;
  telegramBotUsername?: string;
  /** The web app's public address; batch QR codes link to <publicAppUrl>/trace/<code>. */
  publicAppUrl: string;
  /** Blockchain settings (CHAIN_*); null turns on-chain anchoring and verification off. */
  chain: ChainConfig | null;
  /** Trust X-Forwarded-For from this many proxies; 0 trusts none. */
  trustProxy: number;
  /**
   * Websites allowed to call the API from a browser (CORS_ORIGINS), e.g.
   * https://ankuaru.com. A `*` stands for one part of a host name. Null when
   * unset: any website is accepted, as before.
   */
  corsOrigins: string[] | null;
  /** DigitalOcean Spaces for uploaded photos; null turns uploads off. */
  spaces: SpacesConfig | null;
  /**
   * LOCAL_UPLOADS_DIR: a folder for uploaded photos when Spaces is not set, for
   * local development only. Null when unset, or when Spaces is configured.
   */
  localUploadsDir: string | null;
  /** SMTP for outgoing email (SMTP_*); null leaves email off. */
  mail: MailConfig | null;
  /** Minutes between legacy-site syncs; 0 turns the sync off. */
  /** When the daily legacy sync runs (Ethiopian time); null turns it off. */
  legacySyncTime: { hour: number; minute: number } | null;
  /** The daily NBE USD → ETB rate sync; null when EXCHANGE_RATE_SYNC=off. */
  exchangeRateSync: { url?: string; side: ExchangeRateSide } | null;
};

export type SpacesConfig = {
  /** e.g. https://fra1.digitaloceanspaces.com */
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** Public address files are served from (the Space's CDN or origin URL). */
  publicUrl: string;
};

export type MailConfig = {
  host: string;
  port: number;
  /** TLS from the start (port 465); otherwise STARTTLS when the server offers it. */
  secure: boolean;
  user?: string;
  password?: string;
  /** The sender, e.g. "Ankuaru <no-reply@ankuaru.com>". */
  from: string;
};

/** SMTP_HOST and MAIL_FROM turn email on; SMTP_PORT, SMTP_USER and SMTP_PASSWORD are optional. */
function mailConfig(environment: NodeJS.ProcessEnv): MailConfig | null {
  const host = environment.SMTP_HOST?.trim();
  const from = environment.MAIL_FROM?.trim();
  if (!host && !from) return null;
  if (!host || !from) throw new Error("Set both SMTP_HOST and MAIL_FROM, or neither");
  const port = Number(environment.SMTP_PORT?.trim() || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be a port number like 587");
  const user = environment.SMTP_USER?.trim();
  const password = environment.SMTP_PASSWORD;
  if (Boolean(user) !== Boolean(password)) throw new Error("Set both SMTP_USER and SMTP_PASSWORD, or neither");
  const secure = environment.SMTP_SECURE ? environment.SMTP_SECURE === "true" : port === 465;
  return { host, port, secure, from, ...(user && password ? { user, password } : {}) };
}

/** LOCAL_UPLOADS_DIR, as an absolute path; refused in production, ignored when Spaces is set. */
function localUploadsDir(environment: NodeJS.ProcessEnv, spaces: SpacesConfig | null): string | null {
  const dir = environment.LOCAL_UPLOADS_DIR?.trim();
  if (!dir || spaces) return null;
  if (environment.NODE_ENV === "production") {
    throw new Error("LOCAL_UPLOADS_DIR is for local development only; set SPACES_* in production");
  }
  return path.resolve(dir);
}

/** SPACES_*: all of endpoint, bucket, key and secret, or none (uploads off). */
function spacesConfig(environment: NodeJS.ProcessEnv): SpacesConfig | null {
  const endpoint = environment.SPACES_ENDPOINT?.trim().replace(/\/+$/, "");
  const bucket = environment.SPACES_BUCKET?.trim();
  const accessKey = environment.SPACES_KEY?.trim();
  const secretKey = environment.SPACES_SECRET?.trim();
  if (!endpoint && !bucket && !accessKey && !secretKey) return null;
  if (!endpoint || !bucket || !accessKey || !secretKey) {
    throw new Error("Set all of SPACES_ENDPOINT, SPACES_BUCKET, SPACES_KEY and SPACES_SECRET, or none of them");
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("SPACES_ENDPOINT must be a URL like https://fra1.digitaloceanspaces.com");
  }
  const region = environment.SPACES_REGION?.trim() || url.hostname.split(".")[0] || "us-east-1";
  const publicUrl = (environment.SPACES_PUBLIC_URL?.trim() || `${url.protocol}//${bucket}.${url.host}`).replace(/\/+$/, "");
  return { endpoint, region, bucket, accessKey, secretKey, publicUrl };
}

export const EXCHANGE_RATE_SIDES = ["weighted_average", "buying", "selling"] as const;
export type ExchangeRateSide = (typeof EXCHANGE_RATE_SIDES)[number];

/** A non-negative number from the environment; missing or unreadable values fall back. */
/** LEGACY_SYNC_TIME: "HH:MM" in Ethiopian time (default midnight), or "off". */
function legacySyncTime(value: string | undefined) {
  if (value?.trim().toLowerCase() === "off") return null;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec((value ?? "00:00").trim());
  if (!match) throw new Error('LEGACY_SYNC_TIME must be a 24-hour time like "00:00", or "off"');
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** CORS_ORIGINS: comma-separated origins like https://ankuaru.com; unset or empty = null. */
function corsOrigins(value: string | undefined): string[] | null {
  const entries = (value ?? "").split(",").map((entry) => entry.trim().replace(/\/+$/, "")).filter(Boolean);
  if (entries.length === 0) return null;
  for (const entry of entries) {
    if (!/^https?:\/\/[a-z0-9*.-]+(:\d+)?$/i.test(entry)) {
      throw new Error(`CORS_ORIGINS entries must be origins like https://ankuaru.com (got "${entry}")`);
    }
  }
  return entries;
}

const lenientNumber = (value: string | undefined, fallback: number) => {
  const number = Number(value ?? fallback);
  return Number.isFinite(number) && number > 0 ? number : 0;
};

const integerSetting = (name: string, fallback: number) => z.preprocess(
  (value) => value === undefined ? fallback : Number(value),
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER, `${name} must be a positive integer`),
);

const configSchema = z.object({
  port: integerSetting("PORT", 4000),
  host: z.string().default("127.0.0.1"),
  environment: z.string().default("development"),
  databaseUrl: z.string().min(1, "DATABASE_URL is required"),
  databasePoolSize: integerSetting("DATABASE_POOL_SIZE", 10),
  databaseConnectTimeoutMs: integerSetting("DATABASE_CONNECT_TIMEOUT_MS", 10_000),
  databaseStatementTimeoutMs: integerSetting("DATABASE_STATEMENT_TIMEOUT_MS", 10_000),
  slowRequestMs: integerSetting("SLOW_REQUEST_MS", 1_000),
  sessionTtlSeconds: integerSetting("SESSION_TTL_SECONDS", 86400),
  traderSessionTtlSeconds: integerSetting("TRADER_SESSION_TTL_SECONDS", 2592000),
  allowDemoAuth: z.boolean().default(false),
  phoneOtpSecret: z.string().min(32).optional(),
  smsDeliveryUrl: z.string().url().optional(),
  smsDeliveryToken: z.string().min(1).optional(),
  smsSenderId: z.string().min(1).optional(),
  geezToken: z.string().min(1).optional(),
  geezShortcodeId: z.string().min(1).optional(),
  telegramBotToken: z.string().regex(/^\d+:[\w-]+$/).optional(),
  telegramBotUsername: z.string().regex(/^\w{5,32}$/).optional(),
  publicAppUrl: z.string().url("PUBLIC_APP_URL must be a URL like https://ankuaru.com").default("http://localhost:8080"),
});

export function loadConfig(environment = process.env): AppConfig {
  const parsed = configSchema.safeParse({
    port: environment.PORT,
    host: environment.HOST,
    environment: environment.NODE_ENV,
    databaseUrl: environment.DATABASE_URL,
    databasePoolSize: environment.DATABASE_POOL_SIZE,
    databaseConnectTimeoutMs: environment.DATABASE_CONNECT_TIMEOUT_MS,
    databaseStatementTimeoutMs: environment.DATABASE_STATEMENT_TIMEOUT_MS,
    slowRequestMs: environment.SLOW_REQUEST_MS,
    sessionTtlSeconds: environment.SESSION_TTL_SECONDS,
    traderSessionTtlSeconds: environment.TRADER_SESSION_TTL_SECONDS,
    allowDemoAuth: environment.ENABLE_DEMO_AUTH === "true",
    phoneOtpSecret: environment.PHONE_OTP_SECRET,
    smsDeliveryUrl: environment.SMS_DELIVERY_URL,
    smsDeliveryToken: environment.SMS_DELIVERY_TOKEN,
    smsSenderId: environment.SMS_SENDER_ID,
    geezToken: environment.GEEZ_TOKEN,
    geezShortcodeId: environment.GEEZ_SHORTCODE_ID,
    telegramBotToken: environment.TELEGRAM_BOT_TOKEN,
    telegramBotUsername: environment.TELEGRAM_BOT_USERNAME?.replace(/^@/, ""),
    publicAppUrl: environment.PUBLIC_APP_URL || undefined,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const key = String(issue?.path[0] ?? "DATABASE_URL");
    const ENV_KEYS: Record<string, string> = {
      port: "PORT",
      databasePoolSize: "DATABASE_POOL_SIZE",
      databaseConnectTimeoutMs: "DATABASE_CONNECT_TIMEOUT_MS",
      databaseStatementTimeoutMs: "DATABASE_STATEMENT_TIMEOUT_MS",
      slowRequestMs: "SLOW_REQUEST_MS",
      sessionTtlSeconds: "SESSION_TTL_SECONDS",
      traderSessionTtlSeconds: "TRADER_SESSION_TTL_SECONDS",
    };
    const environmentKey = ENV_KEYS[key] ?? key;
    if (key === "publicAppUrl") throw new Error(issue?.message ?? "PUBLIC_APP_URL must be a URL");
    if (key === "telegramBotToken") throw new Error("TELEGRAM_BOT_TOKEN must be the token @BotFather gave, like 123456:ABC-…");
    if (key === "telegramBotUsername") throw new Error("TELEGRAM_BOT_USERNAME must be the bot's username, like ankuaru_bot");
    throw new Error(issue?.message.includes("required") ? issue.message : `${environmentKey} must be a positive integer`);
  }
  const side = EXCHANGE_RATE_SIDES.find((choice) => choice === environment.EXCHANGE_RATE_SIDE);
  const spaces = spacesConfig(environment);
  return {
    ...parsed.data,
    trustProxy: lenientNumber(environment.TRUST_PROXY, 0),
    corsOrigins: corsOrigins(environment.CORS_ORIGINS),
    spaces,
    localUploadsDir: localUploadsDir(environment, spaces),
    mail: mailConfig(environment),
    chain: loadChainConfig(environment),
    legacySyncTime: legacySyncTime(environment.LEGACY_SYNC_TIME),
    exchangeRateSync: environment.EXCHANGE_RATE_SYNC === "off"
      ? null
      : {
          ...(environment.EXCHANGE_RATE_URL ? { url: environment.EXCHANGE_RATE_URL } : {}),
          side: side ?? "weighted_average",
        },
  };
}
