#!/bin/bash
cd /code/garrytan/gbrain-part9
source /var/tmp/p9/b3/mig01b/env.sh
export GBRAIN_TEST_ALLOW_DATABASE_URL=1 PART5_RULE409_REACHABLE_PRODUCT=1
O=/var/tmp/p9/b3/coll/final
FILES="test/part9-master-order-pin.test.ts test/engine-parity/text-order-pin.test.ts test/engine-parity/access-setup-members.test.ts test/engine-swap-collation-report.test.ts test/integrity.test.ts test/e2e/integrity-batch.test.ts test/large-pages/segmented-maintenance-commands.test.ts test/people-synthesize-9906.test.ts test/community-wave-2026-12-01.test.ts test/managed-phase-matrix.test.ts test/maintenance-ghost-breaker-6696.test.ts test/storage-manifest-adopt.test.ts test/storage-manifest-adopt-hosted.test.ts test/serve-http-ingest-legacy-key-retry.test.ts test/ingest-capture-no-default-fallback.test.ts test/rust-owner-ipc-remote.test.ts test/mcp-sources-not-readable.test.ts test/serve-http-github-webhook.test.ts test/serve-http-github-items-8799.test.ts test/serve-http-github-push-webhook.test.ts test/shared-exposure-serves.test.ts test/access-serves-source-gst4069.test.ts test/household-template.test.ts test/household-template-matrix.test.ts test/read-meta-diag.test.ts"
echo "== pglite"; DATABASE_URL= timeout 2400 bun test $FILES > $O/related-pglite.txt 2>&1; echo "pglite rc=$?"
echo "== postgres"; DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5453/gbrain_test_s1 timeout 3000 bun test $FILES > $O/related-pg.txt 2>&1; echo "pg rc=$?"
for f in related-pglite related-pg; do echo "$f"; grep -E "^\(fail\)|^ *[0-9]+ (pass|fail|skip)" $O/$f.txt | cut -c1-200; done
