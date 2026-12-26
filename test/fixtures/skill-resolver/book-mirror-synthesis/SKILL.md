---
name: book-mirror-synthesis
version: 1.0.0
description: |
  After a book-mirror is done, write the ten-section synthesis: what the book,
  read against this reader's life, actually revealed. Not a chapter summary
  (the mirror already is one) but the patterns that run across chapters, each
  tied to a specific moment, person or quote from the reader's own notes, with
  honest notes where the book does not fit. Saved as a private brain page
  linked from the mirror, with an optional PDF.
triggers:
  - "book mirror synthesis"
  - "synthesize the book mirror"
  - "what did the book mirror tell me"
  - "ten page synthesis of the mirror"
  - "boil down my personalized book"
tools:
  - exec
  - read
  - search
  - get_page
  - put_page
  - edit_page
mutating: true
proactive: on-request
env:
  - GSKILLS_PDF_ENGINE
writes_pages: true
writes_to:
  - media/books/
---

# Book mirror synthesis

`book-mirror` turns a book into a page where each chapter sits beside the
reader's own life (`media/books/<slug>-personalized.md`). That page is long
and goes chapter by chapter. This skill reads all of it and writes the short
version a reader actually rereads: ten sections, each naming one pattern the
mirror surfaced across several chapters.

## Input

- A finished mirror page at `media/books/<slug>-personalized.md`. If there is
  none, run `book-mirror` first; never write a synthesis from the book alone.
- The reader's context from the brain: `gbrain search` for the people,
  situations and themes the mirror's strongest entries point to, so each
  section rests on the reader's own words and dates, not on guesses.

## The ten sections

```markdown
# What <Book Title> tells you about your life

## 1. <Pattern name, short and direct>

(200 to 300 words naming one pattern that appears in several chapters,
with at least one date, name, situation or quote from the reader's notes.)

...

## 10. <The closer>

(What this book, read through this life, means for what comes next. If the
honest answer is unresolved, leave it unresolved.)
```

About 2,400 words in all, roughly ten pages as a PDF.

## The bar

- **Structural parallels, not surface ones.** "The author's sudden decision on
  a train has the same shape as the week you quit the first company: months of
  doubt, then one conversation" is a structural parallel. "The author also felt
  lonely sometimes" is surface. Cut surface parallels.
- **Specific.** Each section needs at least one concrete anchor from the
  reader's notes. A section that would fit anyone is too generic: find a real
  link or say plainly that the book does not apply there.
- **New, not copied.** Combine several mirror entries into something the
  chapters did not say on their own. Never paste a mirror entry back.
- **Honest about mismatches.** "The book assumes X; your situation is Y, so the
  advice breaks at Z" is more useful than a forced fit.
- **Plain voice.** Direct, no hedging, no therapy language ("perhaps this is an
  invitation to…", "it may be worth exploring…"), no flattery, no tidy bow.
  Observe; the reader decides what to do.
- **Earned ending.** Build through nine sections of patterns; let the tenth
  land.

(The examples here are invented.)

## Steps

1. **Read the whole mirror** with `get_page`. A long page can come back in
   parts or as an outline; keep reading until you have every chapter. Note
   themes that recur across chapters (with the chapter numbers), the entries
   that map most precisely, and where the book's frame breaks for this reader.
2. **Gather context** with `gbrain search` for the anchors you need.
3. **Draft** the ten sections into a local file, `synthesis.md`. End each
   section with the mirror chapters it draws on ("Chapters 2, 5, 9"), so the
   reader can check it.
4. **Check it**:

   ```bash
   node skills/book-mirror-synthesis/scripts/check.mjs synthesis.md
   ```

   It fails a draft that does not have exactly ten numbered sections, has a
   section outside 150 to 400 words, falls outside 1,800 to 3,200 words in
   all, or uses the hedging and flattery phrases listed in the script. It
   cannot judge whether a parallel is structural; reread each section and ask:
   is there a concrete anchor, is this new, would it fit anyone? Rewrite weak
   sections once.
5. **Save.** Saving to the brain can cost money. GBrain's fact extraction is
   on by default: when GBrain has a key for a chat model (Anthropic, OpenAI or
   a provider you set up), each page you write or change can start a paid
   model call that reads the new text. `gbrain config set
   facts.extraction_enabled false` turns it off for the whole brain. So before
   the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list
   what you would have saved in your report. To add to a page that already
   exists, append to it (`append_page`) instead of replacing it, unless this
   skill says otherwise. First check with `get_page` whether
   `media/books/<slug>-personalized-synthesis` already exists. If it does, the
   reader may have edited it: do not overwrite it; save the new draft as
   `media/books/<slug>-personalized-synthesis-<YYYY-MM-DD>` and tell them.
   Check that dated slug with `get_page` too: if it exists (an earlier run
   today), add `-2`, `-3` and so on until `get_page` finds nothing. Never
   `put_page` onto a slug that already exists. Save with `put_page`, with
   `visibility: private` in its frontmatter (it is about the reader's life;
   GBrain's page-privacy convention), `type: book-synthesis`, and `source:
   media/books/<slug>-personalized`.
6. **Link it** from the mirror page: if the mirror has no `## Synthesis`
   section yet, add a short one near the top with `edit_page`, linking to the
   new page; if it has one, add the new link to it. Do not rewrite the rest of
   the mirror.
7. **PDF, if asked**:

   ```bash
   node skills/book-mirror-synthesis/scripts/check.mjs synthesis.md --pdf synthesis.pdf
   ```

   It renders only a draft that passes the checks, through pandoc and a PDF
   engine (both must be installed; set `GSKILLS_PDF_ENGINE` to pick the
   engine, typst by default). Write the PDF somewhere private to the user and
   open it before handing it over.

The synthesis is about the reader. Keep it in their own conversation and their
brain; do not quote it anywhere else.
