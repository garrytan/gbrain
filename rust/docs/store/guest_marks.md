# The brain store: Guest marks

Part of the store contract in [rust/README.md](../README.md) ("The brain store"): the rules there apply to every method here.

A guest note's publication (`src/core/guests/admission.ts`) and the guest stamp (`src/core/guests/marker.ts`) run
their statements on the `guest_marks` table (`src/core/guests/schema.ts`) through `executeRaw`, and no TypeScript calls
the store members below yet. `src/core/engine-sql/guest-notes.ts` does not exist. The store module is
`rust/crates/gbrain-store/src/guest_marks.rs`.

Keys: `keys::GUEST_MARK` (`~g`, a two-byte family tag), then the page id (8 big-endian bytes), holds the page's one mark as
JSON `{source_id, slug_at_write, audience_member, group_slug, sender_label, saved_at_us, writer_kind, writer_id, request_id?,
created_at_us}`. A page deleted for good takes its mark with it (`cascade::remove_page_rows`, the table's `ON DELETE
CASCADE`); a soft delete keeps it.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.insertGuestMark({sourceId, slug, audienceMember, groupSlug, senderLabel, writerKind, writerId, requestId})` | how many rows it wrote: 1 for the page at `(sourceId, slug)`, live or soft-deleted, saved and created now; 0 when no page is there. A page that already has a mark is `constraint_violation` (`guest_marks_pkey`) and writes nothing. Text holding a NUL byte is `invalid_argument` | `insertGuestMark` |
| `brain.readGuestMarks(pageIds)` | `{page_id, sender_label, group_slug, audience_member, saved_at, writer_kind, writer_id, promoted}` for each page id that has a mark, once each, by page id; `saved_at` is ISO time. `promoted` is whether the page has a guest_promotions record | `readGuestMarks` |

## Publication on a Rust brain is not served

A guest note cannot be published on a Rust brain yet. `guardGuestPublication` (`src/core/persistence/page-prepare.ts`)
calls `assertGuestWriterAtPublication`, which reads the source's guest row and sets `gbrain.guest_note` with one raw
statement (`src/core/guests/admission.ts`), and `insertGuestMark` there inserts the mark by raw SQL, so this engine
refuses both. The Rust transaction refuses `gbrain.guest_note` by name with `engine_capability_missing`
(`SCHEMA_READ_SETTINGS`, `src/core/rust-engine/store-members/transactions.ts`) instead of forwarding it through
`applyWriteTrust`, although the store reads that setting (`write_trust.rs`, `WRITE_GUEST_NOTE`).

The seed copies `guest_marks` rows after the pages (seed/privacy.rs), and the shadow follower removes a mark by its page id.

`promoted` of `readGuestMarks` reads the guest_promotions records ([guest_promotions.md](guest_promotions.md)).
