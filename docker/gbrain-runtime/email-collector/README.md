# gbrain-email-collector

Deterministic Gmail → disk grabber. Ships pre-built in the `gbrain-runtime` image
so every tenant has the *same* collector code.

## Why pre-built (vs. gbrain's default "LLM writes it per install")

The upstream `email-to-brain` recipe tells the installing agent to author a
Node.js collector from scratch at install time. That works for solo CLI users
on their own laptops but fails for a hosted product:

- **Browser OAuth can't run in a headless server** — no desktop, no consent popup.
- **Every tenant gets a different AI-authored collector** — no two installs agree
  on file shape, pagination, or error handling. Debugging is impossible.
- **Can't upgrade** — which tenant has which version of the LLM-authored script?
- **Slow & expensive install** — ~20 minutes of LLM runtime per tenant just to
  write boilerplate the recipe body already specifies.

This collector is the deterministic "code for data" layer the recipe body
already calls for. The agent-driven "LLM for judgment" layer (entity
extraction, person/company page enrichment) is unchanged — openclaw still
reads the digests this collector writes and does the judgment work.

## Env

| Var | Purpose |
|---|---|
| `GBRAIN_HOSTED_URL` | Phoenix control-plane URL (e.g. `http://host.docker.internal:4300`) |
| `GBRAIN_TENANT_TOKEN` | Per-tenant bearer token (Phoenix mints, stores `tenants.mcp_token_encrypted`) |
| `GBRAIN_TENANT_SLUG` | e.g. `brain-people-notes-cc6273` |
| `GBRAIN_DATA_DIR` | Output root (default `/data/email-collector`) |

## Commands

```bash
collector.mjs collect --since 3d    # pull messages from each connected Google account
collector.mjs digest                # produce markdown digests for today's messages
```

## Output shape

```
$GBRAIN_DATA_DIR/
├── state/
│   └── <account>.json              # knownIds, lastCollect
├── messages/
│   └── YYYY-MM-DD/
│       └── <account>.json          # array of message records
└── digests/
    └── YYYY-MM-DD/
        └── <account>.md            # agent-readable digest
```

## Data exposure note

The collector writes email **subjects, senders, and snippets** to
`$GBRAIN_DATA_DIR/messages/*.json` and `$GBRAIN_DATA_DIR/digests/*.md`
in plain text. This is PII at rest on the tenant's volume.

Mitigations in place today:

- Each tenant runs in its own container with its own volume. Cross-tenant
  access requires host-level compromise.
- Fly volumes are encrypted at rest (platform-level).
- Collector uses Gmail `format: metadata` — headers + snippet only, not
  full message bodies.

Mitigations still TODO (tracked as follow-up):

- Per-tenant envelope encryption of digest files so even a compromised
  container can't read past digests without a key we rotate.
- Retention policy: drop `messages/*.json` older than N days after
  enrichment has successfully consumed them.
- Access audit: log every `gbrain-email-collector` invocation so
  operators can spot shell-session reads.

## Philosophy alignment

This is NOT a pivot away from gbrain's agent-driven model. Gbrain's recipe
itself classifies the collector as deterministic code and carves out "LLM for
judgment" for page enrichment. We honor both layers — we just stop asking the
LLM to re-author the deterministic layer every install.

Long-term: upstream this to `garrytan/gbrain` as an opt-in reference
implementation so solo users can also skip the 20-minute install.
