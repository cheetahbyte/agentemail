CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL
);
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL
);
CREATE INDEX api_keys_agent_idx ON api_keys(agent_id);
CREATE TABLE mailboxes (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE
);
CREATE INDEX mailboxes_agent_idx ON mailboxes(agent_id);
CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  "from" TEXT NOT NULL,
  "to" TEXT NOT NULL,
  cc TEXT NOT NULL,
  subject TEXT NOT NULL,
  message_id TEXT,
  date TEXT,
  text TEXT,
  html TEXT,
  raw_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_mailbox_created_idx ON messages(mailbox_id, created_at);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  key TEXT NOT NULL
);
CREATE INDEX attachments_message_idx ON attachments(message_id);
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  secret TEXT NOT NULL
);
CREATE INDEX webhooks_agent_idx ON webhooks(agent_id);
