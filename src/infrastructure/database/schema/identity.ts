import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns.js";

export const traders = pgTable("traders", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  businessName: text("business_name"),
  phone: text("phone").unique(),
  city: text("city"),
  /** Where approved resources are emailed when the account has no email (migration 045). */
  contactEmail: text("contact_email"),
  phoneVerified: boolean("phone_verified").notNull().default(false),
  verificationTier: text("verification_tier").notNull().default("registered"),
  role: text("role").notNull().default("both"),
  verified: boolean("verified").notNull().default(false),
  status: text("status").notNull().default("Pending"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("traders_role_check", sql`${table.role} in ('buyer', 'seller', 'both')`),
  check("traders_status_check", sql`${table.status} in ('Active', 'Pending', 'Suspended')`),
  check("traders_contact_email_check", sql`${table.contactEmail} = lower(btrim(${table.contactEmail}))`),
  check("traders_verification_tier_check", sql`${table.verificationTier} in ('registered', 'individual', 'business')`),
]);

export const accounts = pgTable("accounts", {
  id: text("id").primaryKey().references(() => traders.id, { onDelete: "cascade" }),
  /** Null, with the password, for accounts that sign in with Telegram only. */
  email: text("email").unique(),
  passwordHash: text("password_hash"),
  accountRole: text("account_role").notNull().default("user"),
  /** A trader's sign-in PIN (scrypt), set after their first SMS-code sign-in. */
  pinHash: text("pin_hash"),
  /** Wrong PINs in a row; at the limit only an SMS-code sign-in works (and resets it). */
  pinFailedAttempts: integer("pin_failed_attempts").notNull().default(0),
  /** A self-custody wallet, linked after the account signed a nonce with it (migration 033). */
  walletAddress: text("wallet_address").unique(),
  walletLinkedAt: timestamp("wallet_linked_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("accounts_email_check", sql`${table.email} = lower(btrim(${table.email}))`),
  check("accounts_email_password_check", sql`(${table.email} is null) = (${table.passwordHash} is null)`),
  check("accounts_account_role_check", sql`${table.accountRole} in ('user', 'moderator', 'content_manager', 'platform_admin', 'super_admin')`),
]);

/** A Telegram user who signs in to an account (one each way). */
export const telegramIdentities = pgTable("telegram_identities", {
  telegramId: text("telegram_id").primaryKey(),
  accountId: text("account_id").notNull().unique().references(() => accounts.id, { onDelete: "cascade" }),
  username: text("username"),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
});

export const accountSessions = pgTable("account_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
}, (table) => [
  index("account_sessions_account_idx").on(table.accountId),
  index("account_sessions_expiry_idx").on(table.expiresAt),
]);

export const authRateLimits = pgTable("auth_rate_limits", {
  key: text("key").primaryKey(),
  attempts: integer("attempts").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("auth_rate_limits_expiry_idx").on(table.expiresAt)]);

export const phoneOtpCodes = pgTable("phone_otp_codes", {
  phone: text("phone").primaryKey(),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("phone_otp_attempts_check", sql`${table.attempts} between 0 and 5`),
  index("phone_otp_expiry_idx").on(table.expiresAt),
]);

/** Permissions held by each configurable staff role; super admins hold all of them. */
export const rolePermissions = pgTable("role_permissions", {
  role: text("role").notNull(),
  permission: text("permission").notNull(),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.role, table.permission] }),
  check("role_permissions_role_check", sql`${table.role} in ('moderator', 'content_manager', 'platform_admin')`),
]);

/** Per-account settings; a missing row means every default. */
export const userPreferences = pgTable("user_preferences", {
  accountId: text("account_id").primaryKey().references(() => accounts.id, { onDelete: "cascade" }),
  language: text("language").notNull().default("en"),
  currency: text("currency").notNull().default("USD"),
  notifyInquiries: boolean("notify_inquiries").notNull().default(true),
  notifyListingUpdates: boolean("notify_listing_updates").notNull().default(true),
  notifyMarketNews: boolean("notify_market_news").notNull().default(false),
  updatedAt: updatedAt(),
}, (table) => [
  check("user_preferences_language_check", sql`${table.language} in ('en', 'am', 'om', 'ti')`),
  check("user_preferences_currency_check", sql`${table.currency} in ('USD', 'ETB')`),
]);

/** One-time messages a wallet signs to link to an account or to sign in. */
export const walletNonces = pgTable("wallet_nonces", {
  nonce: text("nonce").primaryKey(),
  purpose: text("purpose").notNull(),
  address: text("address").notNull(),
  accountId: text("account_id").references(() => accounts.id, { onDelete: "cascade" }),
  message: text("message").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [
  check("wallet_nonces_purpose_check", sql`${table.purpose} in ('link', 'sign_in')`),
  index("wallet_nonces_expiry_idx").on(table.expiresAt),
]);
