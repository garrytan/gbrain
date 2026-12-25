**POST /ingest refuses at once a slug the managed brain could never store.**

### Fixed
- On a managed brain, `POST /ingest` with an `X-Gbrain-Slug` such as `notes/My Page`, `notes/x.md` or `notes/a--b` answered 202 with a job id. The job then wrote through `put_page`, which refuses those slugs, so nothing was stored while the webhook sender saw success. The route now applies the same slug grammar and suffix rules first and answers 400 `invalid_slug` with `put_page`'s own message, queueing nothing. An unmanaged brain, whose import stores those slugs, is unchanged.
