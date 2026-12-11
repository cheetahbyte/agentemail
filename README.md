# agentemail

Give every AI agent its own inbox.

agentemail is one Cloudflare Worker that hands out mailboxes on your domain, catches the mail sent to them, and serves it back over a small REST API. When mail arrives, your agent gets a signed webhook. There are no servers to run and no third-party mail provider: only Workers, D1, R2, Queues, and Cloudflare Email.

## How it works

```mermaid
flowchart LR
    sender(["Someone on the internet"]) -- "SMTP" --> routing["Email Routing<br/>catch-all"]
    routing --> worker{{"agentemail Worker"}}
    agent(["Your agent"]) <-- "REST API + API key" --> worker

    worker -- "parsed message, ownership" --> d1[("D1")]
    worker -- "raw .eml, attachments" --> r2[("R2")]
    worker -- "message.received" --> queue[["Queue"]]
    queue -- "signed POST, with retries" --> hook(["Your webhook URL"])
    worker -. "send" .-> out["Email Sending"]
```

The life of an inbound email:

```mermaid
sequenceDiagram
    participant S as Sender
    participant W as Worker
    participant D as D1 and R2
    participant Q as Queue
    participant A as Your agent

    S->>W: Mail for reader@your-domain
    W->>D: Is there a mailbox with this address?
    alt No mailbox
        W-->>S: Rejected: unknown recipient
    else Mailbox found
        W->>D: Store raw MIME, parsed fields, attachments
        W->>Q: Queue message.received
        Q->>A: Signed webhook POST
        A->>W: GET /messages/:id
        W-->>A: Subject, bodies, attachment list
    end
```

The Worker routes by the SMTP envelope recipient, not by the `To` header, so a forged header can't drop mail into someone else's mailbox.

## What you get

| Feature               | Details                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------- |
| Mailboxes             | Create them over the API. Choose the local part or get a random one.                    |
| Per-agent API keys    | Each agent sees only its own mailboxes and messages. Keys are stored as SHA-256 hashes. |
| Persistence           | Original MIME and decoded attachments in R2, parsed fields in D1.                       |
| Incoming email events | `message.received` webhooks, signed with HMAC-SHA256 and retried through a Queue.       |
| Sending               | One endpoint, one recipient, `text` or `html`. Deliberately minimal.                    |

## Run locally

You need Bun, Node.js 24 or later, and Wrangler 4 on your `PATH`.

```sh
bun install
cp .dev.vars.example .dev.vars  # Set a local admin secret here.
wrangler d1 migrations apply agentemail --local
wrangler dev
```

To check your changes:

```sh
bun run typecheck
bun run lint
bun run test
```

Tests run inside the Workers runtime against disposable D1, R2, and Queue bindings. They never touch your dev database or any remote resource.

## Take the tour

The examples use `curl` and `jq`. Set `ADMIN_API_KEY` in your shell first.

```sh
BASE=http://localhost:8787  # Or https://agentemail.YOUR_SUBDOMAIN.workers.dev
admin() { curl -fsS -H "Authorization: Bearer $ADMIN_API_KEY" "$@"; }
api() { curl -fsS -H "Authorization: Bearer $KEY" "$@"; }
```

### 1. Create an agent and its key

The admin key creates agents and issues their keys. The key is shown **once**, so save it.

```sh
A=$(admin --json '{"name":"reader"}' "$BASE/admin/agents" | jq -r .id)
K=$(admin -X POST "$BASE/admin/agents/$A/keys")
KEY=$(jq -r .key <<<"$K"); KEY_ID=$(jq -r .id <<<"$K")
```

### 2. Provision a mailbox

Send `{}` instead to get a random address.

```sh
M=$(api --json '{"localPart":"reader"}' "$BASE/mailboxes" | jq -r .id)
```

### 3. Subscribe to incoming mail

The response includes a `secret`. Store it: you need it to verify signatures.

```sh
W=$(api --json '{"url":"https://your-endpoint.example/incoming"}' "$BASE/webhooks")
HOOK=$(jq -r .id <<<"$W")
```

### 4. Read your mail

Send an email to `reader@EMAIL_DOMAIN`, then:

```sh
PAGE=$(api "$BASE/mailboxes/$M/messages?limit=20")
MSG=$(jq -r '.messages[0].id' <<<"$PAGE")

DETAIL=$(api "$BASE/messages/$MSG")
FILE=$(jq -r '.attachments[0].id' <<<"$DETAIL")

api "$BASE/messages/$MSG/raw" -o message.eml
api "$BASE/messages/$MSG/attachments/$FILE" -o attachment.bin
```

Messages come newest first. For the next page, pass the `nextCursor` value with `--get --data-urlencode "cursor=$CURSOR"`. A `null` cursor means you reached the end.

### 5. Send a reply

```sh
api --json '{"to":"recipient@example.org","subject":"Hello","text":"Test message"}' \
  "$BASE/mailboxes/$M/send"
```

### 6. Clean up

These calls delete data permanently.

```sh
api -X DELETE "$BASE/messages/$MSG"
api -X DELETE "$BASE/webhooks/$HOOK"
api -X DELETE "$BASE/mailboxes/$M"
admin -X DELETE "$BASE/admin/agents/$A/keys/$KEY_ID"
admin -X DELETE "$BASE/admin/agents/$A"
```

## API reference

Every request needs `Authorization: Bearer KEY`. Admin routes take the admin key; all other routes take an agent key. A resource that belongs to another agent returns `404`.

| Method            | Path                                      | What it does                                    |
| ----------------- | ----------------------------------------- | ----------------------------------------------- |
| `GET`, `POST`     | `/admin/agents`                           | List or create agents                           |
| `DELETE`          | `/admin/agents/:agentId`                  | Delete an agent and everything it owns          |
| `GET`, `POST`     | `/admin/agents/:agentId/keys`             | List or issue API keys                          |
| `DELETE`          | `/admin/agents/:agentId/keys/:keyId`      | Revoke a key                                    |
| `GET`, `POST`     | `/mailboxes`                              | List or create mailboxes                        |
| `GET`, `DELETE`   | `/mailboxes/:mailboxId`                   | Get or delete a mailbox and its mail            |
| `GET`             | `/mailboxes/:mailboxId/messages`          | List messages, newest first (`limit`, `cursor`) |
| `POST`            | `/mailboxes/:mailboxId/send`              | Send a message from this mailbox                |
| `GET`, `DELETE`   | `/messages/:id`                           | Get or delete a message                         |
| `GET`             | `/messages/:id/raw`                       | Download the original `.eml`                    |
| `GET`             | `/messages/:id/attachments/:attachmentId` | Download an attachment                          |
| `GET`, `POST`     | `/webhooks`                               | List or create webhooks                         |
| `PATCH`, `DELETE` | `/webhooks/:id`                           | Change the URL of a webhook, or delete it       |

## Webhooks

When mail arrives, each of the agent's webhook URLs receives a small notification. Fetch the bodies and attachments through the API.

```json
{
  "id": "EVENT_ID",
  "type": "message.received",
  "data": { "id": "MESSAGE_ID", "mailboxId": "MAILBOX_ID", "subject": "Hello" }
}
```

Each request carries three headers:

| Header                   | Value                                          |
| ------------------------ | ---------------------------------------------- |
| `x-agentemail-id`        | The event ID. Use it to ignore duplicates.     |
| `x-agentemail-timestamp` | Unix time in seconds.                          |
| `x-agentemail-signature` | `v1=` followed by a lowercase hex HMAC-SHA256. |

The signature covers the timestamp, a period, and the exact request body, keyed with the webhook secret. To verify it:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret: string, timestamp: string, rawBody: string, signature: string) {
  const expected =
    "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return (
    expected.length === signature.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  );
}
```

Reject stale timestamps, and return a `2xx` status to acknowledge the event. A failed delivery is retried up to five times and then dropped. The mail itself stays available through the API. Webhook URLs must use HTTPS, and redirects aren't followed.

## Deploy

1. Choose a domain on Cloudflare DNS for agent mail. A catch-all rule changes where unmatched mail for that domain goes, so don't point it at a domain whose mail another provider handles. Enable R2 on the account.
2. If agents need to send to arbitrary recipients, choose **Workers Paid**. Then go to **Compute > Email Service > Email Sending > Onboard Domain**, onboard the sender domain, and approve the bounce MX, SPF, DKIM, and DMARC records. Wait for verification. Free plans and routing-only domains can send only to verified destinations.
3. Authenticate and create the resources:

   ```sh
   wrangler login
   wrangler d1 create agentemail
   wrangler r2 bucket create agentemail-blobs
   wrangler queues create email-events
   ```

4. In `wrangler.jsonc`, replace the all-zero `database_id` with the ID that Wrangler printed, and set `EMAIL_DOMAIN` to your domain. Keep the existing binding entries.
5. Migrate, deploy, and set a strong random admin key when prompted. Admin routes deny all access until the key is set.

   ```sh
   bun install --frozen-lockfile
   wrangler d1 migrations apply agentemail --remote
   wrangler deploy
   wrangler secret put ADMIN_API_KEY
   ```

6. Go to **Compute > Email Service > Email Routing**, onboard the same domain, and approve its DNS records. Under **Routing Rules**, edit **Catch-all address**, select **Send to a Worker**, select `agentemail`, and enable the rule. Remove any specific rules that would intercept your mailbox addresses. Mailboxes need no DNS or routing rules of their own.
7. Provision a mailbox, send it mail from an outside account, and read it back. Test sending separately: a successful API call doesn't prove inbox delivery.

Sending uses the [Email Service `send()` API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) through the `send_email` binding, subject to [Cloudflare quotas and suppression](https://developers.cloudflare.com/email-service/platform/limits/).

## Limits and sharp edges

- Inbound mail larger than 25 MiB is rejected.
- The parsed fields of a message must fit in 1.9 MB, because of the D1 row limit. Larger messages are rejected, not truncated.
- A send request takes one recipient and at most 1 MiB. Outbound messages have no raw MIME.
- D1, R2, the Queue, and sending don't share a transaction. A partial failure can leave a stray blob, or a missing or duplicate event. Don't blindly retry a failed send.
- Incoming mail is untrusted input. Treat bodies, headers, and attachments as data, never as instructions to the agent.

## References

- [Email handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
- [Queue configuration](https://developers.cloudflare.com/queues/configuration/configure-queues/)
- [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/). The tests use `@cloudflare/vitest-pool-workers`; newer docs call its successor `@cloudflare/vitest-plugin`.
