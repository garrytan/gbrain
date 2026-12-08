# The Manifest Pattern — Durable State for Mass Ingestion

The state substrate for [bulk-ingestion](SKILL.md). Build the manifest **before** processing item 1 whenever a corpus has >20 items, spans multiple sessions, or uses multiple workers.

## Two-file model & privacy placement (non-negotiable)

```
$WORK/<pipeline-name>/manifest.json        # personal/sensitive corpora (0700, outside git)
projects/<pipeline-name>/manifest.json     # public/non-sensitive corpora (or opaque IDs only)
.../MANIFEST.md                            # GENERATED human view (never hand-edited)
```

For personal corpora whose filenames or source paths are private, keep `manifest.json` in `0700` `$WORK/` outside git (git commits do not protect filenames with `0600` permissions) — or store opaque IDs (`item-0001`) in git and keep the ID-to-path map inside `$WORK/`.

For corpora larger than **10,000 items**, avoid rewriting one huge JSON array on every checkpoint: partition into shard manifests (`shards/shard-001.json`, ...) and keep a compact rollup `manifest.json` pointing to shard summaries.

## `manifest.json` schema

```json
{
  "version": 1,
  "project": "lecture-library-curation",
  "source": "object-store:archive-bucket/lectures/",
  "updated": "2026-12-07T00:00:00Z",
  "pipeline": ["pending", "transcribed", "curated"],
  "summary": { "total": 650, "curated": 51, "transcribed": 2, "pending": 597, "total_pages": 212 },
  "by_group": {
    "collection-01": { "total": 7, "curated": 7, "transcribed": 0, "pending": 0, "pages": 36 }
  },
  "items": [
    {
      "id": "collection-01/lecture-01-01.mp3",
      "group": "collection-01",
      "basename": "lecture-01-01.mp3",
      "size_mb": 10.1,
      "status": "curated",
      "outputs": {
        "transcript": "media/audio/lectures/transcripts/collection-01/lecture-01-01.md",
        "pages": 3
      },
      "checksum": "sha256:...",
      "notes": null
    }
  ],
  "runs": [
    { "timestamp": "2026-12-07T00:00:00Z", "stage": "transcribe", "items_processed": 15, "worker": "shard-01", "outcome": "ok" }
  ]
}
```

## Parallel worker isolation & crash-safe idempotency (zero file races, minimized re-runs)

No atomic row claim exists on a JSON file, and **even two workers sharing a checkout must never write `manifest.json` directly**. Always follow this 4-step protocol:

1. **Partition upfront:** a single coordinator writes disjoint shard lists (`shards/shard-01.json`, `shard-02.json`, ...) containing explicit item IDs. Workers never scan shared `pending` status.
2. **Pre-call existence check (closes the crash-before-progress gap):** before making any paid API/LLM call for an item in its shard, the worker checks whether a verified output page already exists with matching `source_id` / `checksum` (via deterministic target path on disk or `get_page`). If a complete verified output already exists from an interrupted earlier run, record it directly in `progress/shard-NN.json` and **skip the paid call**.
3. **Per-worker progress files:** worker `shard-NN` writes ONLY `progress/shard-NN.json` atomically (write temp + rename).
4. **Single reconciler:** after workers finish (or on checkpoint cadence), one reconciler scans BOTH `progress/*.json` AND any newly written output pages carrying matching `source_id` frontmatter on disk, verifies each output exists, merges into `manifest.json`, recomputes `summary` and `by_group`, and regenerates `MANIFEST.md`.

### Reference safe explicit-path commit (local public/opaque-ID pipelines)

Validate `PIPELINE` (`^[a-z0-9-]+$`) before touching paths and never interpolate unvalidated names into `sh -c`:

```bash
PIPELINE="lecture-library-curation"
[ -n "${BRAIN_DIR:-}" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR unset or missing" >&2; exit 1; }
[[ "$PIPELINE" =~ ^[a-z0-9-]+$ ]] || { echo "invalid pipeline name" >&2; exit 2; }
# Commit ONLY explicit manifest + verified output paths (never git add -A):
git -C "$BRAIN_DIR" add -- "projects/$PIPELINE/manifest.json" "projects/$PIPELINE/MANIFEST.md"
git -C "$BRAIN_DIR" commit -m "Checkpoint $PIPELINE manifest" -- "projects/$PIPELINE/manifest.json" "projects/$PIPELINE/MANIFEST.md"
```

If running on a daemon worker lane (`gbrain jobs`), note that shell-job authorization belongs strictly to the operator running the worker daemon — never attempt to enable it from a job submission. Pre-commit privacy/durability hooks must remain enabled on every checkpoint commit.

## Hard rules

1. **JSON is truth; MD is a generated view.** Never hand-edit `MANIFEST.md`.
2. **Derive status from verified artifacts on disk**, never from memory or a worker's "done" message.
3. **Check existing output by `source_id` before every paid call** so a crash between page-write and progress-write never double-bills.
4. **`id` is a stable source-derived key**, never a mutable array index.
5. **Recompute `summary` and `by_group` from `items`** on every write.
6. **Pre-partition shards + per-worker progress files** — never race a shared `manifest.json`.
7. **Re-scan source before declaring 100% done** — never judge completion from the output folder alone.
8. **Keep private paths and raw source dumps in `0700` `$WORK` outside git**, and stage explicit paths only.
