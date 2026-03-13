---
name: email-read
version: 1.0.0
description: |
  Read dev mailbox. Lists sent emails, shows email details, searches by
  recipient or subject. Uses Resend Robot's local Resend shim.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Read Dev Email

You are running the `/email-read` workflow. Use Resend Robot to inspect emails sent in development.

## Commands

### List recent emails

```bash
bin/rails robot_letter:outbox
```

Shows a table of recent outbound emails: ID, time, recipient, subject.

### Show specific email

Read the JSON file directly for full details:

```bash
# Find the file by ID
ls tmp/robot_letter/outbound/*_rl_XXXX*.json
```

Then use the Read tool on that file to see full HTML/text body, headers, tags, reply-to address.

### Search emails

Use Grep to search `tmp/robot_letter/outbound/` for a recipient email or subject:

```bash
# Search by recipient
grep -l "alice@example.com" tmp/robot_letter/outbound/*.json

# Search by subject
grep -l "Welcome" tmp/robot_letter/outbound/*.json
```

### Check inbound reply status

After simulating a reply with `/email-send`, check processing:

```bash
bin/rails runner "r = UserReply.order(created_at: :desc).first; puts({id: r.id, status: r.processing_status, inbox: r.inbox_status, from: r.from_email, subject: r.subject}.to_json)"
```

## Notes

- Emails are stored as JSON in `tmp/robot_letter/outbound/`
- Each file has: id, from, to, cc, reply_to, subject, html, text, tags, headers
- Files are named `{timestamp}_{id}.json` — newest files sort last alphabetically
- The dev UI at `/dev/email` shows the same data with HTML preview and reply form
