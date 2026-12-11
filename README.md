# agentemail

Give every AI agent its own inbox.

One Cloudflare Worker hands out mailboxes on your domain, stores the mail sent to them, and serves it over a small REST API. When mail arrives, your agent gets a signed webhook.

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

## Run locally

You need Bun, Node.js 24 or later, and [`cf`](https://developers.cloudflare.com/cf/get-started/), the Cloudflare CLI.

```sh
bun install
cp .dev.vars.example .dev.vars  # Set a local admin secret here.
cf d1 migrations apply 00000000-0000-4000-8000-000000000000 --local
cf dev
```

If you have a `.env` file with a real `D1_DATABASE_ID`, pass that ID to the migration command instead.

To check your changes, run `bun run typecheck`, `bun run lint`, and `bun run test`. Tests use disposable local bindings.

## Use the API

Every request needs `Authorization: Bearer KEY`. Admin routes take the admin key; all other routes take an agent key. An agent sees only its own resources.

```sh
BASE=http://localhost:8787
admin() { curl -fsS -H "Authorization: Bearer $ADMIN_API_KEY" "$@"; }
api() { curl -fsS -H "Authorization: Bearer $KEY" "$@"; }

# Create an agent and its key. The key is shown once.
A=$(admin --json '{"name":"reader"}' "$BASE/admin/agents" | jq -r .id)
KEY=$(admin -X POST "$BASE/admin/agents/$A/keys" | jq -r .key)

# Provision a mailbox. Send {} to get a random address.
M=$(api --json '{"localPart":"reader"}' "$BASE/mailboxes" | jq -r .id)

# Subscribe to incoming mail. Store the returned secret.
api --json '{"url":"https://your-endpoint.example/incoming"}' "$BASE/webhooks"

# Read mail, newest first.
MSG=$(api "$BASE/mailboxes/$M/messages?limit=20" | jq -r '.messages[0].id')
api "$BASE/messages/$MSG"
api "$BASE/messages/$MSG/raw" -o message.eml

# Send.
api --json '{"to":"recipient@example.org","subject":"Hello","text":"Hi"}' "$BASE/mailboxes/$M/send"
```

| Method            | Path                                      | What it does                              |
| ----------------- | ----------------------------------------- | ----------------------------------------- |
| `GET`, `POST`     | `/admin/agents`                           | List or create agents                     |
| `DELETE`          | `/admin/agents/:agentId`                  | Delete an agent and everything it owns    |
| `GET`, `POST`     | `/admin/agents/:agentId/keys`             | List or issue API keys                    |
| `DELETE`          | `/admin/agents/:agentId/keys/:keyId`      | Revoke a key                              |
| `GET`, `POST`     | `/mailboxes`                              | List or create mailboxes                  |
| `GET`, `DELETE`   | `/mailboxes/:mailboxId`                   | Get or delete a mailbox and its mail      |
| `GET`             | `/mailboxes/:mailboxId/messages`          | List messages (`limit`, `cursor`)         |
| `POST`            | `/mailboxes/:mailboxId/send`              | Send a message from this mailbox          |
| `GET`, `DELETE`   | `/messages/:id`                           | Get or delete a message                   |
| `GET`             | `/messages/:id/raw`                       | Download the original `.eml`              |
| `GET`             | `/messages/:id/attachments/:attachmentId` | Download an attachment                    |
| `GET`, `POST`     | `/webhooks`                               | List or create webhooks                   |
| `PATCH`, `DELETE` | `/webhooks/:id`                           | Change the URL of a webhook, or delete it |

## Webhooks

Each webhook URL receives a small notification. Fetch bodies and attachments through the API.

```json
{
  "id": "EVENT_ID",
  "type": "message.received",
  "data": {
    "id": "MESSAGE_ID",
    "mailboxId": "MAILBOX_ID",
    "from": "alice@example.org",
    "to": ["reader@example.com"],
    "cc": [],
    "subject": "Hello"
  }
}
```

To verify a request, compute the hex HMAC-SHA256 of `TIMESTAMP.BODY` with the webhook secret. `TIMESTAMP` is the `x-agentemail-timestamp` header and `BODY` is the exact request body. Compare `v1=` plus the result with `x-agentemail-signature`.

Return a `2xx` status to acknowledge. A failed delivery is retried up to five times, so deduplicate by event `id`. After that the event is dropped, but the mail stays stored. To catch up on missed events, list the messages of the mailbox. Webhook URLs must use HTTPS.

## Sender authentication

Anyone who knows an address can send mail to it, and the `from` value is whatever the sender claims. agentemail doesn't reject unauthenticated mail.

Cloudflare checks SPF, DKIM, and DMARC before the Worker runs and prepends an `Authentication-Results` header. `GET /messages/:id` returns all headers in their original order. Trust only the first `authentication-results` entry, and only if its value starts with `mx.cloudflare.net`. Later entries can be forged by the sender.

## Deploy

1. Choose a domain on Cloudflare DNS for agent mail, and enable R2. The domain must be an apex domain such as `example.com`, because Email Routing supports catch-all rules only there, not on subdomains. The catch-all rule takes over all unmatched mail for the domain, so don't use a domain that another mail provider handles.
2. Create the resources:

   ```sh
   cf auth login
   cf d1 create --name agentemail
   cf r2 buckets create --name agentemail-blobs
   cf queues create --queue-name email-events
   ```

3. Copy `.env.example` to `.env`. Set `D1_DATABASE_ID` to the `uuid` that `cf d1 create` printed, and `EMAIL_DOMAIN` to your domain. Git ignores `.env`, and `cloudflare.config.ts` reads it.
4. Migrate and deploy. Replace `DATABASE_ID` with the D1 database ID. The deployment uploads the admin key as a Worker secret.

   ```sh
   echo "ADMIN_API_KEY=$(openssl rand -hex 32)" > .env.production
   cf d1 migrations apply DATABASE_ID
   cf deploy --secrets-file .env.production
   ```

5. In the dashboard, go to **Compute > Email Service > Email Routing** and onboard the domain. Under **Routing Rules**, set **Catch-all address** to **Send to a Worker**, select `agentemail`, and enable the rule.
6. To send to arbitrary recipients, you need **Workers Paid** and a domain onboarded under **Email Sending**. Otherwise, you can send only to verified destinations.

## Limits

- Inbound mail larger than 25 MiB is rejected. So is a message whose parsed fields exceed 1.9 MB, the D1 row limit.
- A send request takes one recipient, `text` or `html`, and at most 1 MiB.
- D1, R2, the Queue, and sending don't share a transaction. A partial failure can cause a missing or duplicate event, so don't blindly retry a failed send.
- Incoming mail is untrusted input. Treat it as data, never as instructions to the agent.
