import "dotenv/config";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createDatabase, createPool, migrate, warmPool } from "./infrastructure/database/index.js";
import { configureMail } from "./infrastructure/mail/index.js";
import { RealtimeHub, listenForEvents } from "./infrastructure/realtime/index.js";
import { Authentication, PostgresAuthStore } from "./modules/auth/index.js";
import { DEFAULT_EXCHANGE_RATE_URL, startExchangeRateSync } from "./modules/catalog/exchange-rate-sync.js";
import { startLegacySync } from "./modules/legacy/sync.js";
import { createChainRuntime, startChainWorker } from "./modules/chain/index.js";
import { inquiryNotificationHandler } from "./modules/marketplace/index.js";
import { notificationEventHandler } from "./modules/notifications/index.js";
import { errorMessage, logger } from "./shared/logger.js";

const config = loadConfig();
configureMail(config.mail, config.publicAppUrl);
if (!config.mail) logger.warn("Email is off: approved resources are not emailed (set SMTP_HOST and MAIL_FROM)");
const pool = createPool(config.databaseUrl, config.databasePoolSize, {
  connectTimeoutMs: config.databaseConnectTimeoutMs,
  statementTimeoutMs: config.databaseStatementTimeoutMs,
});
const database = createDatabase(pool);

// A stray rejection or error is logged; it must not take the API down silently.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { error: errorMessage(reason) });
});

const applied = await migrate(pool);
if (applied.length) logger.info("Applied migrations", { migrations: applied });
// Open connections now so the first requests do not wait for the handshake.
const warmed = await warmPool(pool, Math.min(3, config.databasePoolSize));
logger.info("Database ready", { warmConnections: warmed });

const store = new PostgresAuthStore(pool);
const cleanup = setInterval(
  () => {
    void store.cleanup().catch(() => logger.error("Account session cleanup failed"));
  },
  60 * 60 * 1000,
).unref();

const backgroundJobs = config.environment !== "test";

// Pull news, tenders, events, bank forex rates and listings once a day (LEGACY_SYNC_TIME, Ethiopian time).
const legacySyncAt = backgroundJobs ? config.legacySyncTime : null;
const stopLegacySync = legacySyncAt ? startLegacySync(pool, database, legacySyncAt) : () => {};
if (legacySyncAt) {
  const time = `${String(legacySyncAt.hour).padStart(2, "0")}:${String(legacySyncAt.minute).padStart(2, "0")}`;
  logger.info("Legacy sync scheduled daily", { at: time, zone: "Ethiopian time" });
}

// Publish the National Bank of Ethiopia's daily USD → ETB rate (EXCHANGE_RATE_SYNC=off turns it off).
const rateSync = backgroundJobs ? config.exchangeRateSync : null;
const stopRateSync = rateSync
  ? startExchangeRateSync(database, rateSync.url ?? DEFAULT_EXCHANGE_RATE_URL, rateSync.side)
  : () => {};
if (rateSync) logger.info("Daily NBE USD/ETB rate sync on", { side: rateSync.side });

// Anchor lot events on-chain (CHAIN_*). Without a signer the API only verifies.
const chain = config.chain ? createChainRuntime(config.chain) : null;
const stopChainWorker = backgroundJobs && chain?.wallet
  ? startChainWorker(pool, database, chain)
  : () => {};
if (chain) {
  const signer = chain.wallet ? `signer ${chain.wallet.account.address}` : "verify-only, no signer";
  logger.info("Blockchain on", { chainId: chain.config.chainId, signer });
}

const realtime = new RealtimeHub();
const stopListening = listenForEvents(
  { connectionString: config.databaseUrl },
  (() => {
    const handlers = [
      inquiryNotificationHandler(database, realtime),
      notificationEventHandler(database, realtime),
    ];
    // Each handler ignores event types it does not own.
    return async (payload: string) => {
      await Promise.all(handlers.map((handle) => handle(payload)));
    };
  })(),
);

const app = createApp({
  database: pool,
  publicAppUrl: config.publicAppUrl,
  chain,
  auth: new Authentication(store, config.sessionTtlSeconds, {
    environment: config.environment,
    ...(config.phoneOtpSecret ? { secret: config.phoneOtpSecret } : {}),
    ...(config.smsDeliveryUrl ? { smsUrl: config.smsDeliveryUrl } : {}),
    ...(config.smsDeliveryToken ? { smsToken: config.smsDeliveryToken } : {}),
    ...(config.smsSenderId ? { senderId: config.smsSenderId } : {}),
    ...(config.geezToken ? { geezToken: config.geezToken } : {}),
    ...(config.geezShortcodeId ? { geezShortcodeId: config.geezShortcodeId } : {}),
  }, config.telegramBotToken && config.telegramBotUsername
    // Telegram sign-in turns on once both the bot's token and username are set.
    ? { botToken: config.telegramBotToken, botUsername: config.telegramBotUsername }
    : null, config.traderSessionTtlSeconds),
  environment: config.environment,
  allowDemoAuth: config.allowDemoAuth,
  realtime,
  slowRequestMs: config.slowRequestMs,
  trustProxy: config.trustProxy,
  corsOrigins: config.corsOrigins,
  spaces: config.spaces,
  localUploadsDir: config.localUploadsDir,
});
if (config.localUploadsDir) logger.info("Photo uploads are saved on this machine", { dir: config.localUploadsDir });
if (!config.corsOrigins && config.environment === "production") {
  logger.warn("CORS_ORIGINS is not set: the API accepts browser requests from any website. Set it to the web app's origins.");
}
const server = app.listen(config.port, config.host, () => {
  logger.info("ANKUARU API listening", { url: `http://${config.host}:${config.port}` });
});
// Close idle keep-alive sockets after a proxy would (most use 60 s), and drop
// requests that never finish sending; event streams set their own lifetimes.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(cleanup);
    stopLegacySync();
    stopRateSync();
    stopChainWorker();
    server.close(() => {
      void Promise.all([stopListening(), pool.end()]).then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
    // Event streams never finish on their own; end them so close() can complete.
    realtime.close();
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
