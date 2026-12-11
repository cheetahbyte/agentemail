import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { drizzle } from "drizzle-orm/d1";
import { agents, apiKeys, attachments, mailboxes, messages, webhooks } from "./schema";
import type { Env } from "./types";

type AppEnv = { Bindings: Env; Variables: { agentId: string } };
type C = Context<AppEnv>;
const app = new Hono<AppEnv>();
const db = (c: C) => drizzle(c.env.DB);
const missing = () => new HTTPException(404, { message: "Not found" });
const invalid = (message: string) => new HTTPException(400, { message });

async function body<T extends z.ZodType>(c: C, schema: T): Promise<z.output<T>> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    throw invalid("Invalid JSON");
  }
  const result = schema.safeParse(value);
  if (!result.success) throw invalid(result.error.message);
  return result.data;
}
const headerText = z
  .string()
  .min(1)
  .max(2048)
  // oxlint-disable-next-line no-control-regex -- prevent header injection
  .regex(/^[^\r\n\x00]+$/)
  .refine((value) => !!value.trim());
const mailboxInput = z
  .object({
    localPart: z
      .string()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9._+-]{0,63}$/)
      .refine((value) => !value.endsWith(".") && !value.includes(".."))
      .optional(),
  })
  .strict();
const sendInput = z
  .object({
    to: z.email().max(254),
    subject: headerText.max(998),
    text: z.string().optional(),
    html: z.string().optional(),
  })
  .strict()
  .refine((value) => !!(value.text || value.html), { message: "text or html is required" });
const webhookInput = z
  .object({
    url: z
      .url()
      .max(2048)
      .refine(
        (value) => {
          if (!URL.canParse(value)) return false;
          const url = new URL(value);
          return url.protocol === "https:" && !url.username && !url.password && !url.hash;
        },
        { message: "Webhook URL must use HTTPS without credentials or a fragment" },
      ),
  })
  .strict();
const cursorSchema = z
  .object({ createdAt: z.number().int().nonnegative(), id: z.string().min(1) })
  .strict();
const paginationSchema = z
  .object({
    limit: z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(100))
      .default(50),
    cursor: z.string().max(1024).optional(),
  })
  .strict();
async function hash(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function agent(c: C, id = c.req.param("agentId")!) {
  const row = await db(c).select().from(agents).where(eq(agents.id, id)).get();
  if (!row) throw missing();
  return row;
}
async function mailbox(c: C, id = c.req.param("mailboxId")!) {
  const row = await db(c)
    .select()
    .from(mailboxes)
    .where(and(eq(mailboxes.id, id), eq(mailboxes.agentId, c.get("agentId"))))
    .get();
  if (!row) throw missing();
  return row;
}
async function message(c: C) {
  const row = await db(c)
    .select({ message: messages })
    .from(messages)
    .innerJoin(mailboxes, eq(messages.mailboxId, mailboxes.id))
    .where(and(eq(messages.id, c.req.param("id")!), eq(mailboxes.agentId, c.get("agentId"))))
    .get();
  if (!row) throw missing();
  return row.message;
}

app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  console.error("API request failed", error);
  return c.json({ error: "Internal server error" }, 500);
});
app.notFound((c) => c.json({ error: "Not found" }, 404));
app.use("*", async (c, next) => {
  const token = c.req.header("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) throw new HTTPException(401, { message: "Unauthorized" });
  if (c.req.path === "/admin" || c.req.path.startsWith("/admin/")) {
    if (!c.env.ADMIN_API_KEY || (await hash(token)) !== (await hash(c.env.ADMIN_API_KEY))) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }
  } else {
    const key = await db(c)
      .select({ agentId: apiKeys.agentId })
      .from(apiKeys)
      .innerJoin(agents, eq(apiKeys.agentId, agents.id))
      .where(eq(apiKeys.hash, await hash(token)))
      .get();
    if (!key) throw new HTTPException(401, { message: "Unauthorized" });
    c.set("agentId", key.agentId);
  }
  await next();
});

app.get("/admin/agents", async (c) => c.json({ agents: await db(c).select().from(agents).all() }));
app.post("/admin/agents", async (c) => {
  const input = await body(c, z.object({ name: headerText.max(200) }).strict());
  const row = { id: crypto.randomUUID(), name: input.name };
  await db(c).insert(agents).values(row);
  return c.json(row, 201);
});
app.get("/admin/agents/:agentId/keys", async (c) => {
  const row = await agent(c);
  return c.json({
    keys: await db(c)
      .select({ id: apiKeys.id, agentId: apiKeys.agentId, prefix: apiKeys.prefix })
      .from(apiKeys)
      .where(eq(apiKeys.agentId, row.id))
      .all(),
  });
});
app.post("/admin/agents/:agentId/keys", async (c) => {
  const row = await agent(c);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = `ae_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const record = { id: crypto.randomUUID(), agentId: row.id, prefix: key.slice(0, 11) };
  await db(c)
    .insert(apiKeys)
    .values({ ...record, hash: await hash(key) });
  return c.json({ ...record, key }, 201);
});
app.delete("/admin/agents/:agentId/keys/:keyId", async (c) => {
  await agent(c);
  const removed = await db(c)
    .delete(apiKeys)
    .where(and(eq(apiKeys.id, c.req.param("keyId")), eq(apiKeys.agentId, c.req.param("agentId"))))
    .returning({ id: apiKeys.id });
  if (!removed.length) throw missing();
  return c.body(null, 204);
});

async function createMailbox(c: C, agentId: string) {
  const input = await body(c, mailboxInput);
  const address = `${input.localPart ?? crypto.randomUUID()}@${c.env.EMAIL_DOMAIN.toLowerCase()}`;
  const database = db(c);
  if (
    await database
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(eq(mailboxes.address, address))
      .get()
  ) {
    throw new HTTPException(409, { message: "Address already exists" });
  }
  const row = { id: crypto.randomUUID(), agentId, address };
  try {
    await database.insert(mailboxes).values(row);
  } catch (error) {
    if (/unique constraint/i.test(String(error) + String((error as Error).cause))) {
      throw new HTTPException(409, { message: "Address already exists" });
    }
    throw error;
  }
  return c.json(row, 201);
}
app.get("/mailboxes", async (c) =>
  c.json({
    mailboxes: await db(c)
      .select()
      .from(mailboxes)
      .where(eq(mailboxes.agentId, c.get("agentId")))
      .all(),
  }),
);
app.post("/mailboxes", (c) => createMailbox(c, c.get("agentId")));
app.get("/mailboxes/:mailboxId", async (c) => c.json(await mailbox(c)));

app.get("/mailboxes/:mailboxId/messages", async (c) => {
  const row = await mailbox(c);
  const parsed = paginationSchema.safeParse(c.req.query());
  if (!parsed.success) throw invalid("Invalid pagination");
  const { limit, cursor } = parsed.data;
  let after: z.infer<typeof cursorSchema> | undefined;
  if (cursor) {
    try {
      after = cursorSchema.parse(JSON.parse(atob(cursor)));
    } catch {
      throw invalid("Invalid cursor");
    }
  }
  const rows = await db(c)
    .select({
      id: messages.id,
      mailboxId: messages.mailboxId,
      direction: messages.direction,
      from: messages.from,
      to: messages.to,
      cc: messages.cc,
      subject: messages.subject,
      messageId: messages.messageId,
      date: messages.date,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.mailboxId, row.id),
        after
          ? or(
              lt(messages.createdAt, after.createdAt),
              and(eq(messages.createdAt, after.createdAt), lt(messages.id, after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1)
    .all();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? btoa(JSON.stringify({ createdAt: last.createdAt, id: last.id }))
      : null;
  return c.json({ messages: page, nextCursor });
});
app.get("/messages/:id", async (c) => {
  const row = await message(c);
  const files = await db(c)
    .select({
      id: attachments.id,
      messageId: attachments.messageId,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
    })
    .from(attachments)
    .where(eq(attachments.messageId, row.id))
    .all();
  return c.json({ ...row, attachments: files });
});

function disposition(filename: string): string {
  // oxlint-disable-next-line no-control-regex -- strip unsafe filename characters
  const cleaned = filename.replace(/[\x00-\x1f\x7f-\x9f/\\]/g, "_").slice(0, 180) || "download";
  const fallback = cleaned.replace(/[^\x20-\x7e]|["\\]/g, "_");
  // RFC 5987 also requires escaping apostrophes, parentheses, and asterisks.
  const wellFormed = new TextDecoder().decode(new TextEncoder().encode(cleaned));
  const encoded = encodeURIComponent(wellFormed).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
async function download(c: C, key: string, filename: string, mimeType: string) {
  const object = await c.env.BLOBS.get(key);
  if (!object) throw missing();
  return new Response(object.body, {
    headers: {
      "Content-Type": /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mimeType)
        ? mimeType
        : "application/octet-stream",
      "Content-Disposition": disposition(filename),
      "Content-Length": String(object.size),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
    },
  });
}
app.get("/messages/:id/raw", async (c) => {
  const row = await message(c);
  if (!row.rawKey) throw missing();
  return download(c, row.rawKey, `${row.id}.eml`, "message/rfc822");
});
app.get("/messages/:id/attachments/:attachmentId", async (c) => {
  const row = await message(c);
  const file = await db(c)
    .select()
    .from(attachments)
    .where(and(eq(attachments.messageId, row.id), eq(attachments.id, c.req.param("attachmentId"))))
    .get();
  if (!file) throw missing();
  return download(c, file.key, file.filename, file.mimeType);
});

// Bound UTF-8 request bytes, not JS character count; leave ample room below D1's 2 MB row limit.
app.use(
  "/mailboxes/:mailboxId/send",
  bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: "Request body too large" }, 413),
  }),
);
app.post("/mailboxes/:mailboxId/send", async (c) => {
  const sender = await mailbox(c);
  const { to, subject, text, html } = await body(c, sendInput);
  let result: { messageId: string };
  try {
    result = await c.env.EMAIL.send({ from: sender.address, to, subject, text, html });
  } catch (error) {
    console.error("Email sending failed", error);
    throw new HTTPException(502, { message: "Email sending failed" });
  }
  const row = {
    id: crypto.randomUUID(),
    mailboxId: sender.id,
    direction: "outbound" as const,
    from: sender.address,
    to: [to],
    cc: [],
    subject,
    headers: [],
    messageId: result.messageId,
    date: new Date().toISOString(),
    text: text ?? null,
    html: html ?? null,
    rawKey: null,
    createdAt: Date.now(),
  };
  await db(c).insert(messages).values(row);
  return c.json(row, 201);
});

const webhookMetadata = { id: webhooks.id, agentId: webhooks.agentId, url: webhooks.url };
app.get("/webhooks", async (c) =>
  c.json({
    webhooks: await db(c)
      .select(webhookMetadata)
      .from(webhooks)
      .where(eq(webhooks.agentId, c.get("agentId")))
      .all(),
  }),
);
app.post("/webhooks", async (c) => {
  const { url } = await body(c, webhookInput);
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const row = { id: crypto.randomUUID(), agentId: c.get("agentId"), url, secret };
  await db(c).insert(webhooks).values(row);
  return c.json(row, 201);
});
app.patch("/webhooks/:id", async (c) => {
  const { url } = await body(c, webhookInput);
  const row = await db(c)
    .update(webhooks)
    .set({ url })
    .where(and(eq(webhooks.id, c.req.param("id")), eq(webhooks.agentId, c.get("agentId"))))
    .returning(webhookMetadata)
    .get();
  if (!row) throw missing();
  return c.json(row);
});
app.delete("/webhooks/:id", async (c) => {
  const rows = await db(c)
    .delete(webhooks)
    .where(and(eq(webhooks.id, c.req.param("id")), eq(webhooks.agentId, c.get("agentId"))))
    .returning({ id: webhooks.id });
  if (!rows.length) throw missing();
  return c.body(null, 204);
});

// Keep database references until blob cleanup succeeds, so a failed deletion can be retried.
async function removeBlobs(c: C, scope: ReturnType<typeof eq> | ReturnType<typeof inArray>) {
  const raw = await db(c).select({ key: messages.rawKey }).from(messages).where(scope).all();
  const files = await db(c)
    .select({ key: attachments.key })
    .from(attachments)
    .where(
      inArray(attachments.messageId, db(c).select({ id: messages.id }).from(messages).where(scope)),
    )
    .all();
  const keys = [
    ...new Set(
      [...raw, ...files].map((row) => row.key).filter((key): key is string => key !== null),
    ),
  ];
  for (let index = 0; index < keys.length; index += 1000)
    await c.env.BLOBS.delete(keys.slice(index, index + 1000));
}
app.delete("/messages/:id", async (c) => {
  const row = await message(c);
  const database = db(c);
  await removeBlobs(c, eq(messages.id, row.id));
  await database.delete(messages).where(eq(messages.id, row.id));
  return c.body(null, 204);
});
async function deleteMailbox(c: C, id: string) {
  const database = db(c);
  const scope = eq(messages.mailboxId, id);
  await removeBlobs(c, scope);
  await database.delete(mailboxes).where(eq(mailboxes.id, id));
  return c.body(null, 204);
}
app.delete("/mailboxes/:mailboxId", async (c) => deleteMailbox(c, (await mailbox(c)).id));
app.delete("/admin/agents/:agentId", async (c) => {
  const row = await agent(c);
  const database = db(c);
  const ownedMailboxes = database
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(eq(mailboxes.agentId, row.id));
  const scope = inArray(messages.mailboxId, ownedMailboxes);
  await removeBlobs(c, scope);
  await database.delete(agents).where(eq(agents.id, row.id));
  return c.body(null, 204);
});

export default app;
