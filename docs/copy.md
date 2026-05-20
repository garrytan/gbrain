# Copy & voice

The marketing surface (everything anyone-can-load: `/`, `/home`,
`/abilities/<id>`, `/branding`, `/trust/*`, `/articles`, `/privacy`,
`/waitlist/*`) carries the brand voice. Workspace UI is functional
copy and follows the same rules but with less prose. These rules
apply to anything a user reads.

## Voice

- **Plain words over clever words.** "Reads the documents you don't
  have time for" beats "ingests longform corpus material."
- **Concrete over abstract.** Name the thing (a 90-page staff report,
  the SEC, City Hall) instead of describing the category (long
  documents, regulatory bodies, government).
- **Talk to humans, not engineers.** We aren't selling AI to tech
  folks. Skip the ML / dev vocabulary even when it would technically
  be correct: "inference" → "credit" or "usage", "tokens" → don't
  surface them at all if you can avoid it, "context window" →
  describe the limit in human terms ("a few hundred pages of
  reading at a time"), "model" → "this brain". The reader knows
  there's an AI under the hood; they don't need the receipt.
- **Never dumb it down.** A technical reader should not roll their
  eyes. A non-technical reader should not get lost. Both are reading
  the same sentence.
- **Don't apologize, don't hype.** Skip "we're excited," "blazing
  fast," "AI-powered" boilerplate. State what it does.

## Punctuation

### No em dashes (`—`) in user-facing copy

Replace every `—` with one of:
- a period (two ideas, both worth their own beat)
- a comma (an aside, a list separator)
- a colon (a label introducing a phrase: like this)
- parentheses (genuinely parenthetical)
- a restructured sentence

Why: em dashes pile up fast in machine-generated and
quickly-edited prose. They read as "I didn't decide what this
break was for." Picking the right punctuation forces a small,
useful editorial decision every time. The rule is enforceable
with `grep -rn "—"`; it should return zero hits in marketing
copy.

**Exempt:** code comments, `@moduledoc`s, `priv/plans/*` and
`priv/abilities/*` frontmatter that's only read by other code,
and anything inside `<code>` / fenced code blocks. The rule is
about prose the user reads, not symbols in a regex.

### Other small things

- **Apostrophes are real apostrophes** (`'`), not straight quotes,
  in prose. Code identifiers stay ASCII.
- **Smart quotes** (`"…"`) in prose; ASCII (`"…"`) inside code.
- **Middle dot** (`·`) is the safe separator when a line genuinely
  needs one (e.g. browser titles: `gbrain · join the waitlist`).

## Naming

The brand is **`gbrain`** (lowercase) and the domain is
**`gbrain.io`** (lowercase). Never `GBrain.io`, `Gbrain`, `GBRAIN`,
or anything else cased differently in user-facing copy. The Elixir
module `GBrain` is a code identifier (CamelCase per language
convention); the brand is not the same string.

The legal entity is **The Overton Window Company, Inc.** when one
is needed (terms of service, contracts, governing-law clauses).
Otherwise it's "Overton" or just "we." Marketing copy doesn't
mention the legal entity at all.

## Where this applies

The `marketing/` controllers and templates, plus
`priv/content/*.md`. If you add a new marketing surface, the
rule travels with it.
