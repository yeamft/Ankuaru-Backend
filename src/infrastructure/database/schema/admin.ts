import { sql } from "drizzle-orm";
import { bigserial, boolean, check, date, index, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { catalogProducts } from "./catalog.js";
import { accounts, traders } from "./identity.js";
import { createdAt, updatedAt } from "./columns.js";

export const verificationRequests = pgTable("verification_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  traderId: text("trader_id").notNull().references(() => traders.id),
  verificationType: text("verification_type").notNull().default("individual"),
  details: jsonb("details").notNull().default({}),
  documentSummary: text("document_summary").notNull(),
  status: text("status").notNull().default("Pending"),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (table) => [
  check("verification_requests_status_check", sql`${table.status} in ('Pending', 'Approved', 'Declined')`),
  check("verification_requests_type_check", sql`${table.verificationType} in ('individual', 'business')`),
  index("verification_requests_queue_idx").on(table.status, table.createdAt),
]);

export const platformSettings = pgTable("platform_settings", {
  settingKey: text("setting_key").primaryKey(),
  settingValue: jsonb("setting_value").notNull(),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  metadata: jsonb("metadata").notNull().default({}),
  createdAt: createdAt(),
}, (table) => [index("audit_events_target_idx").on(table.targetType, table.targetId, table.createdAt)]);

export const newsPosts = pgTable("news_posts", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  titleAm: text("title_am"),
  summary: text("summary").notNull(),
  body: text("body").notNull(),
  category: text("category").notNull(),
  kind: text("kind").notNull().default("News"),
  source: text("source").notNull().default("ANKUARU"),
  imageUrl: text("image_url"),
  /** Tender region / delivery location, or event venue. */
  location: text("location"),
  /** Tender volume, e.g. "500 MT". */
  quantity: text("quantity"),
  deadlineAt: timestamp("deadline_at", { withTimezone: true }),
  startsAt: timestamp("starts_at", { withTimezone: true }),
  endsAt: timestamp("ends_at", { withTimezone: true }),
  /** How to apply or register. */
  contact: text("contact"),
  linkUrl: text("link_url"),
  featured: boolean("featured").notNull().default(false),
  status: text("status").notNull().default("Draft"),
  createdBy: text("created_by").notNull().references(() => traders.id),
  submittedBy: text("submitted_by").references(() => traders.id),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("news_posts_category_check", sql`${table.category} in ('Market', 'Origins', 'Platform', 'Export', 'Policy')`),
  check("news_posts_kind_check", sql`${table.kind} in ('News', 'Tender', 'Event')`),
  check("news_posts_status_check", sql`${table.status} in ('Draft', 'Pending Review', 'Published', 'Rejected')`),
  check("news_posts_submission_kind_check", sql`${table.submittedBy} is null or ${table.kind} in ('Tender', 'Event')`),
  check("news_posts_event_dates_check", sql`${table.endsAt} is null or ${table.startsAt} is null or ${table.endsAt} >= ${table.startsAt}`),
  check("news_posts_published_at_check", sql`${table.status} <> 'Published' or ${table.publishedAt} is not null`),
  index("news_posts_public_idx").on(table.status, table.publishedAt),
  index("news_posts_submitter_idx").on(table.submittedBy, table.createdAt, table.id),
]);

export const exchangeRates = pgTable("exchange_rates", {
  id: uuid("id").primaryKey().defaultRandom(),
  baseCurrency: text("base_currency").notNull(),
  quoteCurrency: text("quote_currency").notNull(),
  rate: numeric("rate", { precision: 20, scale: 8 }).notNull(),
  effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
  createdBy: text("created_by").notNull().references(() => traders.id),
  createdAt: createdAt(),
}, (table) => [
  check("exchange_rates_currency_check", sql`${table.baseCurrency} ~ '^[A-Z]{3}$' and ${table.quoteCurrency} ~ '^[A-Z]{3}$' and ${table.baseCurrency} <> ${table.quoteCurrency}`),
  check("exchange_rates_positive_check", sql`${table.rate} > 0`),
  index("exchange_rates_pair_effective_idx").on(table.baseCurrency, table.quoteCurrency, table.effectiveAt),
]);

/** One view or share of a news post; `visitor` is an anonymous browser id. */
export const newsPostEvents = pgTable("news_post_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  postId: uuid("post_id").notNull().references(() => newsPosts.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  visitor: text("visitor").notNull(),
  readSeconds: integer("read_seconds"),
  createdAt: createdAt(),
}, (table) => [
  check("news_post_events_kind_check", sql`${table.kind} in ('view', 'share')`),
  index("news_post_events_post_idx").on(table.postId, table.kind, table.createdAt),
]);

/** A reader's comment on a published story; `anonymous` hides the author's name. */
export const newsPostComments = pgTable("news_post_comments", {
  id: uuid("id").primaryKey().defaultRandom(),
  postId: uuid("post_id").notNull().references(() => newsPosts.id, { onDelete: "cascade" }),
  /** Null for a guest comment. */
  traderId: text("trader_id").references(() => traders.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  anonymous: boolean("anonymous").notNull().default(false),
  /** The name a guest gave; null for members and anonymous guests. */
  guestName: text("guest_name"),
  /** SHA-256 of the guest browser's comment key, so the guest can delete it. */
  guestKeyHash: text("guest_key_hash"),
  /** SHA-256 of the guest's IP address, for rate limiting. */
  ipHash: text("ip_hash"),
  createdAt: createdAt(),
}, (table) => [
  check("news_post_comments_body_check", sql`char_length(${table.body}) between 2 and 2000`),
  check("news_post_comments_guest_name_check", sql`char_length(${table.guestName}) between 2 and 60`),
  check("news_post_comments_author_check", sql`${table.traderId} is not null or ${table.guestKeyHash} is not null`),
  index("news_post_comments_post_idx").on(table.postId, table.createdAt),
  index("news_post_comments_trader_idx").on(table.traderId, table.createdAt),
  index("news_post_comments_ip_idx").on(table.ipHash, table.createdAt).where(sql`${table.ipHash} is not null`),
]);

/** A reference market price for one product, on one market and day. */
export const marketPrices = pgTable("market_prices", {
  id: uuid("id").primaryKey().defaultRandom(),
  productId: text("product_id").notNull().references(() => catalogProducts.id),
  price: numeric("price").notNull(),
  currency: text("currency").notNull().default("ETB"),
  market: text("market").notNull(),
  priceDate: date("price_date").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
}, (table) => [
  check("market_prices_currency_check", sql`${table.currency} in ('ETB', 'USD')`),
  index("market_prices_product_idx").on(table.productId, table.priceDate),
]);

/** A guide, report, regulation or video for traders. */
export const resources = pgTable("resources", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  type: text("type").notNull(),
  categoryId: text("category_id").notNull().default("all"),
  summary: text("summary").notNull(),
  body: text("body").notNull().default(""),
  link: text("link").notNull().default(""),
  status: text("status").notNull().default("Draft"),
  /** Who supplied the document, e.g. a regulator or cooperative. */
  provider: text("provider"),
  /** "restricted": body and link only for traders whose access request was approved. */
  access: text("access").notNull().default("open"),
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("resources_type_check", sql`${table.type} in ('Guide', 'Report', 'Regulation', 'Video')`),
  check("resources_status_check", sql`${table.status} in ('Draft', 'Published')`),
  index("resources_status_idx").on(table.status, table.createdAt),
  check("resources_access_check", sql`${table.access} in ('open', 'restricted')`),
]);

/** A trader asking an admin for access to a restricted resource. */
export const resourceAccessRequests = pgTable("resource_access_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  resourceId: uuid("resource_id").notNull().references(() => resources.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("Pending"),
  decisionNote: text("decision_note"),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  /** Where the resource is emailed once approved (migration 045). */
  deliveryEmail: text("delivery_email"),
  /** When the approval email last went out; null while unsent. */
  emailedAt: timestamp("emailed_at", { withTimezone: true }),
  /** Why the last attempt to email it failed. */
  emailError: text("email_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("resource_access_requests_status_check", sql`${table.status} in ('Pending', 'Approved', 'Rejected', 'Revoked')`),
  index("resource_access_requests_status_idx").on(table.status, table.createdAt),
]);

/** Messages from the public Contact us page. */
export const contactMessages = pgTable("contact_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  topic: text("topic").notNull(),
  name: text("name").notNull(),
  email: text("email"),
  phone: text("phone"),
  organisation: text("organisation"),
  message: text("message").notNull(),
  accountId: text("account_id").references(() => accounts.id, { onDelete: "set null" }),
  status: text("status").notNull().default("New"),
  handledBy: text("handled_by"),
  handledAt: timestamp("handled_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("contact_messages_status_check", sql`${table.status} in ('New', 'Handled')`),
  index("contact_messages_status_idx").on(table.status, table.createdAt),
]);

/** Announcements staff post to traders; each is copied into its recipients' notifications. */
export const announcements = pgTable("announcements", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  audience: text("audience").notNull().default("all"),
  link: text("link"),
  createdBy: text("created_by"),
  recipients: integer("recipients").notNull().default(0),
  createdAt: createdAt(),
}, (table) => [
  check("announcements_audience_check", sql`${table.audience} in ('all', 'buyers', 'sellers', 'verified')`),
  index("announcements_created_idx").on(table.createdAt.desc()),
]);
