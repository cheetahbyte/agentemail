import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  admin,
  capturedJobs,
  consume,
  inbox,
  json,
  mime,
  provision,
  receive,
  request,
  type Mailbox,
  type StoredMessage,
} from "./helpers";

describe("inbound email", () => {
  it("retrieves decoded multipart metadata, both bodies, original MIME and binary attachment through the API", async () => {
    const { token, mailbox } = await provision();
    expect(await receive(mailbox.address.toUpperCase())).toEqual([]);
    const listed = await inbox(token, mailbox.id);
    expect(listed).toHaveLength(1);
    const message = await json<StoredMessage>(token, `/messages/${listed[0].id}`);
    expect(message).toMatchObject({
      mailboxId: mailbox.id,
      direction: "inbound",
      from: "alice@example.org",
      to: ["header@example.org"],
      cc: ["copy@example.org"],
      subject: "Hello ✓",
      messageId: "<inbound-123@example.org>",
      date: "2026-03-10T12:34:56.000Z",
    });
    // Wire order matters: only the first Authentication-Results field is Cloudflare's.
    expect(message.headers.filter((header) => header.key === "authentication-results")).toEqual([
      {
        key: "authentication-results",
        value: "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
      },
      { key: "authentication-results", value: "forged.example; dmarc=fail" },
    ]);
    expect(message.text.trim()).toBe("Plain body.");
    expect(message.html.trim()).toBe("<p>HTML body.</p>");
    expect(message.attachments).toEqual([
      {
        id: expect.any(String),
        messageId: message.id,
        filename: "bytes.bin",
        mimeType: "application/octet-stream",
        size: 6,
      },
    ]);
    const raw = await request(token, `/messages/${message.id}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toBe("message/rfc822");
    expect(new TextDecoder().decode(await raw.arrayBuffer())).toBe(mime);
    const file = await request(
      token,
      `/messages/${message.id}/attachments/${message.attachments[0].id}`,
    );
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(file.headers.get("content-disposition")).toContain('filename="bytes.bin"');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(
      new Uint8Array([0, 1, 2, 255, 13, 10]),
    );
  });

  it.each(["unknown@mail.example.com", "unknown@elsewhere.example"])(
    "rejects unknown SMTP recipient %s without storing data",
    async (recipient) => {
      const { token, mailbox } = await provision();
      // A valid mailbox in MIME headers must never override the SMTP envelope.
      expect(await receive(recipient, mime.replace("header@example.org", mailbox.address))).toEqual(
        ["Unknown recipient"],
      );
      expect(await inbox(token, mailbox.id)).toEqual([]);
      expect((await env.BLOBS.list()).objects).toEqual([]);
      expect((await env.QUEUE_CAPTURE.list()).objects).toEqual([]);
    },
  );
});

it("paginates without repeating the cursor and deletes stored blobs with their mailbox", async () => {
  const { token, mailbox } = await provision();
  await receive(mailbox.address);
  await receive(mailbox.address);
  const path = `/mailboxes/${mailbox.id}/messages?limit=1`;
  type Page = { messages: StoredMessage[]; nextCursor: string | null };
  const first = await json<Page>(token, path);
  expect(first.messages).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const second = await json<Page>(token, `${path}&cursor=${encodeURIComponent(first.nextCursor!)}`);
  expect(second.messages).toHaveLength(1);
  expect(first.messages[0].id).not.toBe(second.messages[0].id);
  expect(second.nextCursor).toBeNull();
  expect((await env.BLOBS.list()).objects).toHaveLength(4);
  expect((await request(token, `/mailboxes/${mailbox.id}`, "DELETE")).status).toBe(204);
  expect((await env.BLOBS.list()).objects).toHaveLength(0);
  expect((await request(token, `/messages/${first.messages[0].id}`)).status).toBe(404);
});

describe("mailbox creation", () => {
  it("allocates different addresses when given empty objects", async () => {
    const { token } = await provision();
    const first = await json<Mailbox>(token, "/mailboxes", "POST", {}, 201);
    const second = await json<Mailbox>(token, "/mailboxes", "POST", {}, 201);
    expect(first.address).toMatch(/^[a-z0-9._+-]+@mail\.example\.com$/);
    expect(second.address).not.toBe(first.address);
    expect(await json<Mailbox>(token, `/mailboxes/${first.id}`)).toEqual(first);
  });
});

describe("webhook queue delivery", () => {
  async function pending() {
    const owner = await provision();
    const webhook = await json<{ id: string; url: string; secret: string }>(
      owner.token,
      "/webhooks",
      "POST",
      { url: "https://hooks.example.org/events" },
      201,
    );
    expect(await receive(owner.mailbox.address)).toEqual([]);
    const messages = await inbox(owner.token, owner.mailbox.id);
    const jobs = await capturedJobs();
    expect(jobs).toEqual([
      {
        eventId: expect.any(String),
        agentId: owner.agent.id,
        webhookId: webhook.id,
        messageId: messages[0].id,
      },
    ]);
    return { owner, webhook, jobs };
  }

  it("enqueues references on the real queue and POSTs an independently verified HMAC notification", async () => {
    const { owner, webhook, jobs } = await pending();
    const posts: Request[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      posts.push(new Request(input, init));
      return new Response(null, { status: 204 });
    });
    const result = await consume(jobs);
    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toEqual(["job-0"]);
    expect(posts).toHaveLength(1);
    const post = posts[0];
    expect(post.url).toBe(webhook.url);
    expect(post.method).toBe("POST");
    expect(post.redirect).toBe("manual");
    expect(post.headers.get("content-type")).toBe("application/json");
    const body = await post.text();
    expect(JSON.parse(body)).toEqual({
      id: jobs[0].eventId,
      type: "message.received",
      data: {
        id: jobs[0].messageId,
        mailboxId: owner.mailbox.id,
        from: "alice@example.org",
        to: ["header@example.org"],
        cc: ["copy@example.org"],
        subject: "Hello ✓",
      },
    });
    const timestamp = post.headers.get("x-agentemail-timestamp");
    expect(Number(timestamp)).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) - 5);
    expect(post.headers.get("x-agentemail-id")).toBe(jobs[0].eventId);
    expect(post.headers.get("x-agentemail-signature")).toBe(
      `v1=${createHmac("sha256", webhook.secret).update(`${timestamp}.${body}`).digest("hex")}`,
    );
  });

  it.each(["server error", "network error", "redirect"])(
    "retries only the failed subscription after a %s",
    async (failure) => {
      const { jobs, owner } = await pending();
      const other = await json<{ id: string }>(
        owner.token,
        "/webhooks",
        "POST",
        { url: "https://healthy.example.org/events" },
        201,
      );
      const healthy = { ...jobs[0], eventId: crypto.randomUUID(), webhookId: other.id };
      const delivered: string[] = [];
      let failing = true;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const post = new Request(input, init);
        if (post.url.startsWith("https://hooks.") && failing) {
          if (failure === "network error") throw new TypeError("Connection refused");
          return new Response(null, { status: failure === "redirect" ? 302 : 503 });
        }
        delivered.push(post.headers.get("x-agentemail-id")!);
        return new Response(null, { status: 204 });
      });
      const result = await consume([...jobs, healthy]);
      expect(result.explicitAcks).toEqual(["job-1"]);
      expect(result.retryMessages).toEqual([{ msgId: "job-0" }]);
      expect(delivered).toEqual([healthy.eventId]);
      failing = false;
      const retried = await consume(jobs, 2);
      expect(retried.retryMessages).toEqual([]);
      expect(retried.explicitAcks).toEqual(["job-0"]);
      expect(delivered).toEqual([healthy.eventId, jobs[0].eventId]);
    },
  );

  it("drops an already queued delivery after webhook revocation", async () => {
    const { owner, webhook, jobs } = await pending();
    const response = await request(owner.token, `/webhooks/${webhook.id}`, "DELETE");
    expect(response.status).toBe(204);
    let attempted = false;
    vi.stubGlobal("fetch", async () => {
      attempted = true;
      throw new Error("Revoked URL must not be contacted");
    });
    const result = await consume(jobs);
    expect(result.explicitAcks).toEqual(["job-0"]);
    expect(result.retryMessages).toEqual([]);
    expect(attempted).toBe(false);
  });
});

describe("outbound email", () => {
  it("persists the externally sent message for later API retrieval", async () => {
    const { token, mailbox } = await provision();
    const sent: unknown[] = [];
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`https://api.example.com/mailboxes/${mailbox.id}/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          to: "recipient@example.org",
          subject: "Outbound",
          text: "Text",
          html: "<p>HTML</p>",
        }),
      }),
      {
        ...env,
        EMAIL: {
          send: async (value: unknown) => {
            sent.push(value);
            return { messageId: "provider-123" };
          },
        } as SendEmail,
      },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(201);
    const created = await response.json<StoredMessage>();
    expect(sent).toEqual([
      {
        from: mailbox.address,
        to: "recipient@example.org",
        subject: "Outbound",
        text: "Text",
        html: "<p>HTML</p>",
      },
    ]);
    const stored = await json<StoredMessage>(token, `/messages/${created.id}`);
    expect(stored).toMatchObject({
      id: created.id,
      mailboxId: mailbox.id,
      direction: "outbound",
      from: mailbox.address,
      to: ["recipient@example.org"],
      cc: [],
      subject: "Outbound",
      messageId: "provider-123",
      text: "Text",
      html: "<p>HTML</p>",
      rawKey: null,
      attachments: [],
    });
    expect((await inbox(token, mailbox.id)).map((message) => message.id)).toEqual([created.id]);
  });
});

describe("agent isolation", () => {
  it("never queues one agent's inbound notifications for another agent's subscription", async () => {
    const alice = await provision("Alice");
    const bob = await provision("Bob");
    const aliceHook = await json<{ id: string }>(
      alice.token,
      "/webhooks",
      "POST",
      { url: "https://alice.example.org/events" },
      201,
    );
    const bobHook = await json<{ id: string }>(
      bob.token,
      "/webhooks",
      "POST",
      { url: "https://bob.example.org/events" },
      201,
    );
    await receive(alice.mailbox.address);
    await receive(bob.mailbox.address);
    const aliceMessage = (await inbox(alice.token, alice.mailbox.id))[0];
    const bobMessage = (await inbox(bob.token, bob.mailbox.id))[0];
    const jobs = await capturedJobs(2);
    expect(jobs).toEqual(
      expect.arrayContaining([
        {
          eventId: expect.any(String),
          agentId: alice.agent.id,
          webhookId: aliceHook.id,
          messageId: aliceMessage.id,
        },
        {
          eventId: expect.any(String),
          agentId: bob.agent.id,
          webhookId: bobHook.id,
          messageId: bobMessage.id,
        },
      ]),
    );
    let contacted = false;
    vi.stubGlobal("fetch", async () => {
      contacted = true;
      return new Response(null, { status: 204 });
    });
    const original = jobs.find((job) => job.agentId === alice.agent.id)!;
    const result = await consume([
      { ...original, webhookId: bobHook.id },
      { ...original, messageId: bobMessage.id },
    ]);
    expect(result.explicitAcks).toEqual(["job-0", "job-1"]);
    expect(result.retryMessages).toEqual([]);
    expect(contacted).toBe(false);
  });

  it("hides other agents' mailboxes, messages, raw MIME, attachments and webhooks", async () => {
    const alice = await provision("Alice");
    const bob = await provision("Bob");
    await receive(alice.mailbox.address);
    await receive(bob.mailbox.address);
    const aliceMessage = (await inbox(alice.token, alice.mailbox.id))[0];
    const bobMessage = (await inbox(bob.token, bob.mailbox.id))[0];
    const file = (await json<StoredMessage>(alice.token, `/messages/${aliceMessage.id}`))
      .attachments[0];
    const webhook = await json<{ id: string }>(
      alice.token,
      "/webhooks",
      "POST",
      { url: "https://hooks.example.org/events" },
      201,
    );
    expect(await json(bob.token, "/mailboxes")).toEqual({ mailboxes: [bob.mailbox] });
    expect(await json(bob.token, "/webhooks")).toEqual({ webhooks: [] });
    for (const [method, path] of [
      ["GET", `/mailboxes/${alice.mailbox.id}`],
      ["GET", `/mailboxes/${alice.mailbox.id}/messages`],
      ["DELETE", `/mailboxes/${alice.mailbox.id}`],
      ["POST", `/mailboxes/${alice.mailbox.id}/send`],
      ["GET", `/messages/${aliceMessage.id}`],
      ["DELETE", `/messages/${aliceMessage.id}`],
      ["GET", `/messages/${aliceMessage.id}/raw`],
      ["GET", `/messages/${aliceMessage.id}/attachments/${file.id}`],
      ["GET", `/messages/${bobMessage.id}/attachments/${file.id}`],
      ["DELETE", `/webhooks/${webhook.id}`],
    ]) {
      const response = await request(bob.token, path, method, method === "POST" ? {} : undefined);
      expect(response.status, `${method} ${path}`).toBe(404);
      await response.arrayBuffer();
    }
    expect(
      (await json<StoredMessage>(alice.token, `/messages/${aliceMessage.id}`)).attachments,
    ).toHaveLength(1);
    expect(await json(alice.token, "/webhooks")).toMatchObject({ webhooks: [{ id: webhook.id }] });
    const response = await request(bob.token, "/admin/agents");
    expect(response.status).toBe(401);
    await response.arrayBuffer();
  });

  it("rejects a revoked key while another key for the same agent remains usable", async () => {
    const { token, agent, key, mailbox } = await provision();
    const replacement = await json<{ key: string }>(
      admin,
      `/admin/agents/${agent.id}/keys`,
      "POST",
      {},
      201,
    );
    expect(await json<Mailbox>(token, `/mailboxes/${mailbox.id}`)).toEqual(mailbox);
    const revoked = await request(admin, `/admin/agents/${agent.id}/keys/${key.id}`, "DELETE");
    expect(revoked.status).toBe(204);
    const denied = await request(token, `/mailboxes/${mailbox.id}`);
    expect(denied.status).toBe(401);
    await denied.arrayBuffer();
    expect(await json<Mailbox>(replacement.key, `/mailboxes/${mailbox.id}`)).toEqual(mailbox);
  });
});
