import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Requests traverse the real Worker router and auth middleware in workerd.
const protectedRoutes = [
  ["POST", "/admin/agents"],
  ["POST", "/admin/agents/another-agent/keys"],
  ["GET", "/mailboxes/another-mailbox/messages"],
  ["GET", "/messages/another-message"],
  ["GET", "/messages/another-message/raw"],
  ["GET", "/messages/another-message/attachments/another-attachment"],
  ["POST", "/mailboxes/another-mailbox/send"],
  ["POST", "/webhooks"],
] as const;

describe("authentication", () => {
  it.each(protectedRoutes)("rejects anonymous %s %s", async (method, path) => {
    const response = await SELF.fetch(`https://api.example.com${path}`, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    });
    expect(response.status).toBe(401);
    await response.arrayBuffer();
  });

  it.each(protectedRoutes)("rejects an invalid bearer token on %s %s", async (method, path) => {
    const response = await SELF.fetch(`https://api.example.com${path}`, {
      method,
      headers: {
        authorization: "Bearer invalid-agent-token",
        "content-type": "application/json",
      },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    expect(response.status).toBe(401);
    await response.arrayBuffer();
  });
});
