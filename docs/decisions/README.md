# Architecture Decision Records

Short, dated records of decisions whose *why-this-and-not-that* is
load-bearing for future maintenance AND wouldn't fit in a GitHub
issue body. Most work doesn't need one — the issue body's Why
section is enough.

## When to write an ADR

- A framework / library choice with consequences across the codebase
  (e.g., Phoenix LiveView vs HTMX, Oban vs Quantum).
- A storage shape that's hard to reverse (e.g., per-tenant DB vs
  shared tables, schemas, partitioning).
- A security posture (e.g., where real provider keys live and don't
  live).
- A protocol choice (e.g., WS vs HTTP for the harness control channel).

If the next person reading the code would predictably ask "wait, why
this and not that obvious alternative?" — write the ADR. Otherwise
don't.

## Filing format

`docs/decisions/<NNNN>-<slug>.md`, where `<NNNN>` is a zero-padded
sequence (`0001`, `0002`, …). One file per decision, ever.

Template:

```markdown
# <Title>

Date: 2026-MM-DD

## Context

One or two paragraphs. The problem. The forces in tension.

## Decision

What we're going with. State it directly.

## Alternatives considered

- **Option A** — what it'd look like, why we passed.
- **Option B** — what it'd look like, why we passed.

## Consequences

What we gain. What we give up. What constraint this places on future
work.
```

## Lifecycle

ADRs are append-only. If a decision gets reversed, write a NEW ADR
that supersedes the old one — don't edit the original. Link them
together at the top of the new one.

If an ADR turns out to be wrong before it's superseded, that's fine —
the record is a snapshot of what was true at the time, not a
prediction.

## Don't

- Don't write an ADR speculatively. Make the decision first; record
  it second.
- Don't put status fields in the file ("status: proposed / accepted /
  deprecated"). The git log is the timeline. New ADRs replace old
  ones explicitly.
- Don't put ADR content in a GitHub issue. Issues are work-tracking;
  ADRs are reference. Issue bodies can *link* to an ADR when long-form
  design is needed.
