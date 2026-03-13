---
name: email-send
version: 1.0.0
description: |
  Simulate receiving an inbound email in dev. Sends through the real Resend
  webhook pipeline (InboundEmailHandler, ProcessUserReplyJob) via Resend Robot.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Send Dev Email (Simulate Inbound)

You are running the `/email-send` workflow. Use Resend Robot to simulate receiving an inbound email through the real webhook pipeline.

## Commands

### Reply to most recent outbound email

```bash
bin/rails "robot_letter:reply[0,Thanks for the email!]"
```

This finds the most recent outbound email, uses its recipient as `from` and its reply-to address as `to`, then:
1. Stores the inbound email JSON
2. POSTs to the webhook endpoint
3. `ResendWebhooksController` processes it through the real pipeline
4. Creates a `UserReply` and runs `InboundEmailHandler`

The first argument is the index (0 = most recent, 1 = second most recent, etc.).

### Reply to a specific outbound email

First find the email index:

```bash
bin/rails robot_letter:outbox
```

Then reply to it:

```bash
bin/rails "robot_letter:reply[2,I have a question about this]"
```

### Send from a specific address

```bash
bin/rails "robot_letter:receive[stranger@gmail.com,,Question about membership,Is this open to everyone?]"
```

Arguments: `[from, to, subject, body]`

- If `to` is empty, Resend Robot auto-generates a `cold-{hex}@reply.garryslist.org` address
- The `to` must be on the reply domain (`reply.garryslist.org`) for the webhook controller to accept it

### Check processing result

After sending, the `UserReply` is created but `ProcessUserReplyJob` runs async via SolidQueue. Poll to check:

```bash
bin/rails runner "r = UserReply.order(created_at: :desc).first; puts({id: r.id, status: r.processing_status, inbox: r.inbox_status, from: r.from_email}.to_json)"
```

## Common Patterns

- **Reply to welcome email:** `robot_letter:reply[0,Thanks Garry! Excited to join.]`
- **Cold inbound:** `robot_letter:receive[stranger@gmail.com,,Question,Is this open?]`
- **Test full cycle:** Send email → `/email-read` to verify → `/email-send` to reply → check UserReply status

## Important

- The dev server must be running (`bin/dev`) for inbound simulation to work
- `ProcessUserReplyJob` runs async — poll for completion
- All inbound emails go through the REAL production webhook pipeline (same code path as prod)
