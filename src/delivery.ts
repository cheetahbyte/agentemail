import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import PostalMime, { type Address } from "postal-mime";
import { attachments, mailboxes, messages, webhooks } from "./schema";
import type { Env } from "./types";

/** References only: MIME, attachment bytes, URLs, and secrets never enter the queue. */
export type Delivery = {
  eventId: string;
  agentId: string;
  webhookId: string;
  messageId: string;
};

const MAX_RAW_BYTES = 25 * 1024 * 1024;

function addresses(values: Address[] = []): string[] {
  return values.flatMap((value) =>
    "group" in value ? addresses(value.group) : value.address ? [value.address] : [],
  );
}

export async function email(
  incoming: ForwardableEmailMessage,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<void> {
  const recipient = incoming.to.trim().toLowerCase();
  if (recipient.split("@")[1] !== env.EMAIL_DOMAIN.toLowerCase()) {
    incoming.setReject("Unknown recipient");
    return;
  }
  const db = drizzle(env.DB);
  // Route only by the SMTP envelope, never the untrusted MIME To/Cc headers.
  const mailbox = await db.select().from(mailboxes).where(eq(mailboxes.address, recipient)).get();
  if (!mailbox) {
    incoming.setReject("Unknown recipient");
    return;
  }
  if (incoming.rawSize > MAX_RAW_BYTES) {
    incoming.setReject("Message too large");
    return;
  }
  const raw = await new Response(incoming.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);
  const id = crypto.randomUUID();
  const rawKey = `${mailbox.agentId}/${id}/raw.eml`;
  const row: typeof messages.$inferInsert = {
    id,
    mailboxId: mailbox.id,
    direction: "inbound",
    from: parsed.from?.address ?? incoming.from,
    to: addresses(parsed.to),
    cc: addresses(parsed.cc),
    subject: parsed.subject ?? "",
    headers: parsed.headers.map(({ key, value }) => ({ key, value })),
    messageId: parsed.messageId ?? null,
    date: parsed.date ?? null,
    text: parsed.text ?? null,
    html: parsed.html ?? null,
    rawKey,
    createdAt: Date.now(),
  };
  // D1 limits each row to 2 MB. Reject before writing blobs rather than truncate mail.
  const encoder = new TextEncoder();
  const rowBytes = Object.values(row).reduce<number>(
    (sum, value) =>
      sum + encoder.encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength,
    0,
  );
  if (rowBytes > 1_900_000) {
    incoming.setReject("Parsed message exceeds storage limit");
    return;
  }
  await env.BLOBS.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });
  const attachmentRows: (typeof attachments.$inferInsert)[] = [];
  for (const attachment of parsed.attachments) {
    const attachmentId = crypto.randomUUID();
    const key = `${mailbox.agentId}/${id}/${attachmentId}`;
    // PostalMime defaults to ArrayBuffer attachment content; filenames never form keys.
    const content = attachment.content;
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    await env.BLOBS.put(key, bytes, {
      httpMetadata: { contentType: attachment.mimeType },
    });
    attachmentRows.push({
      id: attachmentId,
      messageId: id,
      filename: attachment.filename ?? "attachment",
      mimeType: attachment.mimeType,
      size: bytes.byteLength,
      key,
    });
  }
  // D1 batch is transactional: attachments cannot become detached database rows.
  await db.batch([
    db.insert(messages).values(row),
    ...attachmentRows.map((attachment) => db.insert(attachments).values(attachment)),
  ]);
  const subscriptions = await db
    .select({ id: webhooks.id })
    .from(webhooks)
    .where(eq(webhooks.agentId, mailbox.agentId));
  for (const webhook of subscriptions) {
    await env.EVENTS.send({
      eventId: crypto.randomUUID(),
      agentId: mailbox.agentId,
      webhookId: webhook.id,
      messageId: id,
    });
  }
}

async function signature(secret: string, timestamp: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  return `v1=${Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function queue(
  batch: MessageBatch<Delivery>,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<void> {
  const db = drizzle(env.DB);
  for (const item of batch.messages) {
    try {
      const delivery = item.body;
      // Resolve subscriptions at delivery time so revocation applies to pending jobs.
      const webhook = await db
        .select()
        .from(webhooks)
        .where(and(eq(webhooks.id, delivery.webhookId), eq(webhooks.agentId, delivery.agentId)))
        .get();
      const message = await db
        .select({
          id: messages.id,
          mailboxId: messages.mailboxId,
          from: messages.from,
          to: messages.to,
          cc: messages.cc,
          subject: messages.subject,
        })
        .from(messages)
        .innerJoin(mailboxes, eq(messages.mailboxId, mailboxes.id))
        .where(
          and(
            eq(messages.id, delivery.messageId),
            eq(mailboxes.agentId, delivery.agentId),
            eq(messages.direction, "inbound"),
          ),
        )
        .get();
      if (!webhook || !message) {
        item.ack();
        continue;
      }
      const url = new URL(webhook.url);
      if (url.protocol !== "https:" || url.username || url.password) {
        item.ack();
        continue;
      }
      // Intentionally bounded notification; retrieve bodies and attachments via the API.
      const body = JSON.stringify({
        id: delivery.eventId,
        type: "message.received",
        data: {
          id: message.id,
          mailboxId: message.mailboxId,
          from: message.from,
          to: message.to.slice(0, 50),
          cc: message.cc.slice(0, 50),
          subject: message.subject.slice(0, 256),
        },
      });
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const response = await fetch(url.toString(), {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json",
          "x-agentemail-id": delivery.eventId,
          "x-agentemail-timestamp": timestamp,
          "x-agentemail-signature": await signature(webhook.secret, timestamp, body),
        },
        body,
      });
      await response.body?.cancel();
      if (response.ok) item.ack();
      else item.retry();
    } catch {
      // Retry only this subscription, not webhooks already delivered in the batch.
      item.retry();
    }
  }
}
