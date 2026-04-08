# /newsroom — NOT in scope

Items considered during planning and explicitly deferred.

## Deferred to future projects

- **Turbo-native post editor** — the edit page at /admin/posts/:id/edit is React-heavy (tabs, media gallery, admin bar sidebar). Currently /newsroom/posts/:id/edit redirects there. Building a Turbo replacement is ~2-3 hours CC but is a separate project. The existing editor works and is newsroom-scoped.

- **Rich editorial dashboard** — command center with pipeline status (generating/failed counts), recent activity, bookmarked posts, "needs attention" section. Phase A ships a simple dashboard with nav counts + quick actions. Expand when there's signal on what editors actually need.

- **BundleMergeGroup UI in /newsroom** — dedup review (merge/dismiss duplicate posts). Currently admin-only. Within-newsroom feature (not cross-newsroom). Revisit when RA has enough ingestion volume to generate merge candidates.

## Stays in /admin (system-admin tools)

These are ops/system-admin tools, not editorial workflow. They don't need /newsroom equivalents:

- Elections, Races, Candidates, Ballot Measures
- Odo Workbench (voice/context lab)
- Deliverability, Email Stats
- Events, Event Email Runs
- News Bias analysis
- Blocked Accounts, IP/Device/Identity Blocks
- Feature Flags
- Users, User Notes, User Maps
- Stuck Jobs, Cron Dashboard, API Costs, Audit Events
- Processing Runs (admin diagnostics)
- Captain (LLM testing)
- Highlighter
- Duplicates, Takedowns
- Publications (global reference data)

## Not needed (scoping inherits transitively)

These models don't need `newsroom_id` — they inherit scope through their parent relationships. Raw ingested content (bundles, sources, media, x_posts) is **globally shared**; newsroom visibility is derived through the `newsroom_x_accounts` follow table (Phase C).

- ContentBundle — global raw material, newsroom visibility via `ingesting_x_account → newsroom_x_accounts`
- ContentMedia — scoped through ContentSource → ContentBundle → XAccount follows
- ContentSource — scoped through ContentBundle → XAccount follows
- XPost — scoped through ContentBundle → XAccount follows, or through `Post.newsroom_id` once written
- ProcessingRun — scoped via belongs_to :post
- PostVersion — scoped via belongs_to :post
- PostNote — scoped via belongs_to :post
- WritingVoice — per-user
- WritingContext — per-user/global
- Publication — global reference data
