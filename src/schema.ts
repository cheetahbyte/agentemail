import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

export const agents = sqliteTable("agents", {
  id: id(),
  name: text("name").notNull(),
});

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    hash: text("hash").notNull().unique(),
    prefix: text("prefix").notNull(),
  },
  (table) => [index("api_keys_agent_idx").on(table.agentId)],
);

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    address: text("address").notNull().unique(),
  },
  (table) => [index("mailboxes_agent_idx").on(table.agentId)],
);

export const messages = sqliteTable(
  "messages",
  {
    id: id(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(),
    from: text("from").notNull(),
    to: text("to", { mode: "json" }).$type<string[]>().notNull(),
    cc: text("cc", { mode: "json" }).$type<string[]>().notNull(),
    subject: text("subject").notNull(),
    // In wire order, so the first Authentication-Results field is the one Cloudflare added.
    headers: text("headers", { mode: "json" })
      .$type<{ key: string; value: string }[]>()
      .notNull()
      .default([]),
    messageId: text("message_id"),
    date: text("date"),
    text: text("text"),
    html: text("html"),
    rawKey: text("raw_key"),
    createdAt: integer("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [index("messages_mailbox_created_idx").on(table.mailboxId, table.createdAt)],
);

export const attachments = sqliteTable(
  "attachments",
  {
    id: id(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    key: text("key").notNull(),
  },
  (table) => [index("attachments_message_idx").on(table.messageId)],
);

export const webhooks = sqliteTable(
  "webhooks",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    secret: text("secret").notNull(),
  },
  (table) => [index("webhooks_agent_idx").on(table.agentId)],
);
