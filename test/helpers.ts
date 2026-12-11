import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { expect } from "vitest";
import worker from "../src/index";
import type { Delivery } from "../src/delivery";
import type { Env } from "../src/types";

export const admin = "test-admin-secret-not-for-production";
export interface Mailbox {
  id: string;
  agentId: string;
  address: string;
}
export interface StoredMessage {
  id: string;
  mailboxId: string;
  direction: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  headers: { key: string; value: string }[];
  messageId: string;
  date: string;
  text: string;
  html: string;
  rawKey: string | null;
  attachments: {
    id: string;
    messageId: string;
    filename: string;
    mimeType: string;
    size: number;
  }[];
}
export function request(token: string, path: string, method = "GET", body?: unknown) {
  return SELF.fetch(`https://api.example.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
export async function json<T>(
  token: string,
  path: string,
  method = "GET",
  body?: unknown,
  status = 200,
): Promise<T> {
  const response = await request(token, path, method, body);
  expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(status);
  return response.json<T>();
}
export async function provision(name = "Agent") {
  const agent = await json<{ id: string; name: string }>(
    admin,
    "/admin/agents",
    "POST",
    { name },
    201,
  );
  const key = await json<{ id: string; key: string }>(
    admin,
    `/admin/agents/${agent.id}/keys`,
    "POST",
    {},
    201,
  );
  const mailbox = await json<Mailbox>(
    key.key,
    "/mailboxes",
    "POST",
    { localPart: crypto.randomUUID() },
    201,
  );
  return { agent, key, mailbox, token: key.key };
}
export const mime = [
  "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
  "Authentication-Results: forged.example; dmarc=fail",
  "From: Alice <alice@example.org>",
  "To: Header Recipient <header@example.org>",
  "Cc: Copy <copy@example.org>",
  "Subject: =?UTF-8?B?SGVsbG8g4pyT?=",
  "Message-ID: <inbound-123@example.org>",
  "Date: Tue, 10 Mar 2026 12:34:56 +0000",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="mixed"',
  "",
  "--mixed",
  'Content-Type: multipart/alternative; boundary="alt"',
  "",
  "--alt",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Plain body.",
  "--alt",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>HTML body.</p>",
  "--alt--",
  "--mixed",
  'Content-Type: application/octet-stream; name="bytes.bin"',
  'Content-Disposition: attachment; filename="bytes.bin"',
  "Content-Transfer-Encoding: base64",
  "",
  "AAEC/w0K",
  "--mixed--",
  "",
].join("\r\n");

// Only the SMTP event transport is synthesized; MIME parsing, D1, R2 and queue sends are real.
export async function receive(to: string, raw = mime) {
  const rejections: string[] = [];
  const incoming: ForwardableEmailMessage = {
    from: "envelope@example.org",
    to,
    canBeForwarded: true,
    headers: new Headers(),
    rawSize: new TextEncoder().encode(raw).byteLength,
    raw: new Blob([raw]).stream(),
    setReject: (reason) => {
      rejections.push(reason);
    },
    forward: async () => {
      throw new Error("Unexpected forward");
    },
    reply: async () => {
      throw new Error("Unexpected reply");
    },
  };
  const ctx = createExecutionContext();
  await worker.email(incoming, env, ctx);
  await waitOnExecutionContext(ctx);
  return rejections;
}
export async function inbox(token: string, mailboxId: string) {
  return (await json<{ messages: StoredMessage[] }>(token, `/mailboxes/${mailboxId}/messages`))
    .messages;
}
export async function capturedJobs(count = 1): Promise<Delivery[]> {
  let jobs: Delivery[] = [];
  await expect
    .poll(
      async () => {
        const listed = await env.QUEUE_CAPTURE.list();
        jobs = await Promise.all(
          listed.objects.map(async (object) => {
            const value = await env.QUEUE_CAPTURE.get(object.key);
            if (!value) throw new Error("Captured job disappeared");
            return value.json<Delivery>();
          }),
        );
        return jobs.length;
      },
      { timeout: 5000, interval: 20 },
    )
    .toBe(count);
  return jobs;
}
export async function consume(jobs: Delivery[], attempts = 1, bindings: Env = env) {
  const batch = createMessageBatch<Delivery>(
    "email-events",
    jobs.map((body, index) => ({
      id: `job-${index}`,
      timestamp: new Date(),
      body,
      attempts,
    })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, bindings, ctx);
  return getQueueResult(batch, ctx);
}
