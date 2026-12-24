**OpenClaw on Postgres, `gbrain watch` and `gbrain trust release` find your ordinary pages again after you connect iMessage or Apple Contacts.**

### Fixed
- Once a brain had an owner-only source (iMessage, Apple Contacts, or any source with `owner_only`), OpenClaw on Postgres got no page pointers and no always-loaded core memory, and `gbrain watch` printed nothing, even after the source was removed. Nothing said so. Both now leave out only the owner-only pages and what is made from them, as `gbrain search` always did (#13930).
- OpenClaw on Postgres stops showing an always-loaded page on the next turn once that page counts as made from an owner-only one, instead of up to a minute later.
- OpenClaw on Postgres reads the brain its settings name now; after a changed `database_url` it kept answering from the previous one until a restart.
- `gbrain trust release` no longer refuses to release a held fact onto an ordinary page with the message that the page is private.

Nothing to do after the upgrade except restart OpenClaw. Who may read an owner-only page hasn't changed.

Contributed by @DaCal90
