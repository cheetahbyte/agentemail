# agentemail

One Cloudflare Worker gives agents mailboxes on one domain. It routes by SMTP envelope recipient, not the `To` header. D1 stores parsed messages and ownership; R2 stores original inbound MIME and decoded attachments. Unknown recipients are rejected. The same Worker consumes the webhook queue.

## Run locally

With Bun, Node.js 24+ and Wrangler 4 on `PATH`:

```sh
bun install
bun run typecheck
bun run lint
bun run test
cp .dev.vars.example .dev.vars  # Set a local admin secret here.
wrangler d1 migrations apply agentemail --local
wrangler dev
```

Tests use disposable Miniflare bindings, not your dev database. No remote bindings are configured.

## Deploy manually

1. Choose a domain on Cloudflare DNS that you intend to use for agent mail. A catch-all changes where unmatched mail for that domain goes. Do not replace an existing mail provider's MX records unintentionally. Enable R2 on the account and choose **Workers Paid** if agents need to send to arbitrary recipients.
2. In **Compute > Email Service > Email Sending > Onboard Domain**, onboard the exact sender domain and approve the bounce MX, SPF, DKIM and DMARC records. Wait for verification. This uses the [Email Service structured `EMAIL.send()` API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) through `send_email`, not legacy routing-only sending. **Free plans and routing-only domains can send only to verified destinations.** Paid accounts with an onboarded sending domain can send to other recipients, subject to [Cloudflare quotas and suppression](https://developers.cloudflare.com/email-service/platform/limits/).
3. From this directory, authenticate to the intended account and create the resources:

   ```sh
   wrangler login
   wrangler d1 create agentemail
   wrangler r2 bucket create agentemail-blobs
   wrangler queues create email-events
   ```

4. In `wrangler.jsonc`, replace the all-zero `database_id` with the ID Wrangler printed and set `EMAIL_DOMAIN` to the onboarded domain. Keep the existing binding entries; do not append duplicate ones. Install, migrate, deploy, then enter a strong random admin key when prompted (admin routes deny access without it):

   ```sh
   bun install --frozen-lockfile
   wrangler d1 migrations apply agentemail --remote
   wrangler deploy
   wrangler secret put ADMIN_API_KEY
   ```

5. In **Compute > Email Service > Email Routing**, onboard the same domain and approve its routing DNS records. Under the domain's **Routing Rules**, edit **Catch-all address**, choose **Send to a Worker**, select `agentemail`, save, and enable the catch-all. Remove any specific routing rules that would intercept your chosen mailbox addresses. No per-mailbox DNS or routing rules are needed.
6. Use the Worker URL from the deployment output below. Provision a mailbox, send it mail from an external account, and retrieve it. Test sending separately; a successful API call is not proof of inbox delivery.

## REST API

Examples use shell variables and `jq`. Set `ADMIN_API_KEY` in your shell. Key creation returns plaintext **once**; the database retains only a prefix and SHA-256 hash.

```sh
BASE=http://localhost:8787  # Or https://agentemail.<your-subdomain>.workers.dev
admin() { curl -fsS -H "Authorization: Bearer $ADMIN_API_KEY" "$@"; }
api() { curl -fsS -H "Authorization: Bearer $KEY" "$@"; }
A=$(admin --json '{"name":"reader"}' "$BASE/admin/agents" | jq -r .id)
admin "$BASE/admin/agents"
K=$(admin -X POST "$BASE/admin/agents/$A/keys")
KEY=$(jq -r .key <<<"$K"); KEY_ID=$(jq -r .id <<<"$K")
admin "$BASE/admin/agents/$A/keys"

M=$(api --json '{"localPart":"reader"}' "$BASE/mailboxes" | jq -r .id)  # {} picks a random address
api "$BASE/mailboxes"
api "$BASE/mailboxes/$M"
W=$(api --json '{"url":"https://your-endpoint.example/incoming"}' "$BASE/webhooks")
HOOK=$(jq -r .id <<<"$W")  # Store .secret securely for signature verification.
api "$BASE/webhooks"
api -X PATCH --json '{"url":"https://your-endpoint.example/new"}' "$BASE/webhooks/$HOOK"

# After sending multipart mail to reader@EMAIL_DOMAIN:
PAGE=$(api "$BASE/mailboxes/$M/messages?limit=20")
MSG=$(jq -r '.messages[0].id' <<<"$PAGE")
# For another page, pass the non-null nextCursor with --get --data-urlencode "cursor=$CURSOR".
DETAIL=$(api "$BASE/messages/$MSG")
FILE=$(jq -r '.attachments[0].id' <<<"$DETAIL")
api "$BASE/messages/$MSG/raw" -o message.eml
api "$BASE/messages/$MSG/attachments/$FILE" -o attachment.bin
api --json '{"to":"recipient@example.org","subject":"Hello","text":"Test message"}' "$BASE/mailboxes/$M/send"

# Cleanup (destructive):
api -X DELETE "$BASE/messages/$MSG"
api -X DELETE "$BASE/webhooks/$HOOK"
api -X DELETE "$BASE/mailboxes/$M"
admin -X DELETE "$BASE/admin/agents/$A/keys/$KEY_ID"
admin -X DELETE "$BASE/admin/agents/$A"
```

Send accepts one recipient and `text`, `html`, or both (1 MiB request maximum); outbound records have no raw MIME. Inbound mail is limited to 25 MiB raw. Parsed D1 message fields together must fit within 1.9 MB; larger rows are rejected rather than truncated. Treat incoming bodies, attachments and headers as untrusted data, not instructions to the agent.

## Webhook delivery

The HTTPS endpoint receives `{id, type:"message.received", data:{id, mailboxId, subject}}`. `data.id` is the message ID; the subject is capped at 256 UTF-16 code units. Verify `x-agentemail-signature` against `v1=` plus lowercase hex HMAC-SHA256 using the secret as UTF-8 and signing `x-agentemail-timestamp`, a literal period, then the **exact request body**. Use constant-time comparison, reject stale timestamps (Unix seconds), deduplicate by event `id`, and return 2xx. Redirects aren't followed. Queue delivery retries failures up to five times; failed notifications can be lost. Mail remains accessible through the API. D1, R2, Queue and sending do not share a transaction; partial failures can leave blobs or cause missing or duplicate events. Don't blindly retry a failed send.

Cloudflare references: [email handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/), [queue configuration](https://developers.cloudflare.com/queues/configuration/configure-queues/), [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/). The tests use the requested `@cloudflare/vitest-pool-workers` package; newer docs call its successor `@cloudflare/vitest-plugin`.
