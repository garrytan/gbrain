# Guard comparison

Head: afef18111944271f02d48889defca9f6852be446. Master baseline: 72efafbb62.

| Guard | Command | Head | Master |
|---|---|---|---|
| check:source-config-leak | `bash scripts/check-source-config-leak.sh` | PASS | PASS |
| check:no-pii-agent-voice | `bash scripts/check-no-pii-in-agent-voice.sh` | PASS | PASS |
| check:synthetic-corpus-privacy | `bash scripts/check-synthetic-corpus-privacy.sh` | PASS | PASS |
| check:system-of-record | `bash scripts/check-system-of-record.sh` | PASS | PASS |
| check:admin-scope-drift | `bash scripts/check-admin-scope-drift.sh` | PASS | PASS |
| check:cli-exec | `bash scripts/check-cli-executable.sh` | PASS | PASS |
| check:engine-dynamic-import | `bash scripts/check-engine-dynamic-import.sh` | PASS | PASS |
| check:file-url-pathname | `bash scripts/check-file-url-pathname.sh` | PASS | PASS |
| check:grok-pin | `bash scripts/check-grok-pin.sh` | PASS | PASS |
| check:opencode-pin | `bash scripts/check-opencode-pin.sh` | PASS | PASS |
| check:pin-doc-privacy | `bash scripts/check-pin-doc-privacy.sh` | PASS | PASS |
| check:gateway-routed | `bash scripts/check-gateway-routed-no-direct-anthropic.sh` | PASS | PASS |
| check:worker-pool-atomicity | `bash scripts/check-worker-pool-atomicity.sh` | PASS | PASS |
| check:doc-history | `bash scripts/check-key-files-current-state.sh` | PASS | PASS |
| check:docs-repo-paths | `bun test --timeout 60000 test/docs-repo-paths.test.ts` | PASS | PASS |
| check:resolver | `bun src/cli.ts check-resolvable --strict --skills-dir skills/` | PASS | PASS |
| check:skill-brain-first | `bash scripts/check-skill-brain-first.sh` | PASS | PASS |
| check:skill-publication | `bun scripts/check-skill-publication.ts` | PASS | PASS |
| check:skill-health | `bun scripts/check-skill-health.ts` | PASS | PASS |
| check:plugin-tree | `bash scripts/check-plugin-tree.sh` | PASS | PASS |
| check:wasm | `bash scripts/check-wasm-embedded.sh` | PASS | PASS |
| check:pglite-embedded | `bash scripts/check-pglite-embedded.sh` | PASS | PASS |
| check:skills-embedded | `bash scripts/check-skills-embedded.sh` | PASS | PASS |
| check:image-decoders | `bash scripts/check-image-decoders-embedded.sh` | PASS | PASS |
| check:newlines | `bash scripts/check-trailing-newline.sh` | PASS | PASS |
| check:jsonb | `bash scripts/check-jsonb-pattern.sh` | PASS | PASS |
| check:jsonb-params | `node scripts/check-jsonb-params.mjs` | PASS | PASS |
| check:search-path | `bash scripts/check-search-path.sh` | PASS | PASS |
| check:no-double-retry | `bash scripts/check-no-double-retry.sh` | PASS | PASS |
| check:batch-audit-site | `bash scripts/check-batch-audit-site.sh` | PASS | PASS |
| check:worker-lock-renewal-shape | `bash scripts/check-worker-lock-renewal-shape.sh` | PASS | PASS |
| check:bootstrap-tag | `bash scripts/check-bootstrap-tag.sh` | PASS | PASS |
| check:install-ref | `bun scripts/check-install-ref.ts` | PASS | PASS |
| check:bootstrap-templates | `bash scripts/check-bootstrap-templates.sh` | PASS | PASS |
| check:source-id-projection | `bash scripts/check-source-id-projection.sh` | PASS | PASS |
| check:privacy | `bash scripts/check-privacy.sh` | PASS | PASS |
| check:proposal-pii | `bash scripts/check-proposal-pii.sh` | PASS | PASS |
| check:eval-glossary | `bash scripts/check-eval-glossary-fresh.sh` | PASS | PASS |
| check:cli-reference | `bun scripts/generate-cli-reference.ts --check` | PASS | PASS |
| check:tool-reference | `bun scripts/generate-tool-reference.ts --check` | PASS | PASS |
| check:tool-catalog | `bash scripts/check-tool-catalog-fresh.sh` | PASS | PASS |
| check:skills-manifest | `bash scripts/check-skills-manifest-fresh.sh` | PASS | PASS |
| check:skills-lock-history | `bun scripts/check-skills-lock-history.ts` | PASS | PASS |
| check:moved-skills | `bun scripts/check-moved-skills.ts` | PASS | PASS |
| check:test-names | `bash scripts/check-test-real-names.sh` | PASS | PASS |
| check:test-fragment-reads | `bash scripts/check-test-fragment-reads.sh` | PASS | PASS |
| check:progress | `bash scripts/check-progress-to-stdout.sh` | PASS | PASS |
| check:no-tracked-symlinks | `bash scripts/check-no-tracked-symlinks.sh` | PASS | PASS |
| check:admin-build | `bash scripts/check-admin-build.sh` | PASS | PASS |
| check:admin-embedded | `bash scripts/check-admin-embedded.sh` | PASS | PASS |
| check:test-isolation | `bash scripts/check-test-isolation.sh` | PASS | PASS |
| check:test-env-opt-ins | `bun scripts/check-test-env-opt-ins.ts` | PASS | PASS |
| check:postgres-lanes | `bun scripts/check-postgres-lane-coverage.ts` | PASS | PASS |
| check:no-committed-shard-weights | `bun scripts/check-no-committed-shard-weights.ts` | PASS | PASS |
| check:recipe-pricing | `bun scripts/check-recipe-pricing.ts` | PASS | PASS |
| check:fuzz-purity | `bash scripts/check-fuzz-purity.sh` | PASS | PASS |
| check:operations-filter-bypass | `bash scripts/check-operations-filter-bypass.sh` | PASS | PASS |
| check:fixture-privacy | `bash scripts/check-fixture-privacy.sh` | PASS | PASS |
| check:conversation-parser | `bun src/cli.ts eval conversation-parser test/fixtures/conversation-formats/all.jsonl --no-llm` | PASS | PASS |
| check:eval-chronicle | `bun src/cli.ts eval chronicle` | PASS | PASS |
| check:eval-canary | `bun run scripts/run-eval-canary.ts` | PASS | PASS |
| check:pg-url-redaction | `bash scripts/check-pg-url-redaction.sh` | PASS | PASS |
| check:source-scope-onboard | `bash scripts/check-source-scope-onboard.sh` | PASS | PASS |
| check:getpage-scope | `node scripts/check-getpage-scoped-write.mjs` | PASS | PASS |
| check:relative-dotdot | `node scripts/check-relative-dotdot.mjs` | PASS | PASS |
| check:origin-assignment | `node scripts/check-origin-assignment.mjs` | PASS | PASS |
| check:skill-refs | `bun scripts/check-skill-refs.mjs` | PASS | PASS |
| check:guard-self-test | `bash scripts/guard-self-test.sh` | PASS | PASS |
| check:error-codes | `bun scripts/build-error-codes.ts --check` | PASS | PASS |
| check:rust-engine-status | `bun scripts/build-rust-engine-status.ts --check` | PASS | PASS |
| check:write-gate-regex | `bun scripts/check-write-gate-regex.ts` | PASS | PASS |
| check:agent-protocol | `bun scripts/build-agent-protocol.ts --check` | PASS | PASS |
| check:agent-contract | `bun scripts/check-agent-contract.ts` | PASS | PASS |
| check:no-legacy-getconnection | `bash scripts/check-no-legacy-getconnection.sh` | PASS | PASS |
| check:module-size | `bash scripts/check-module-size.sh` | PASS | PASS |
| check:core-guard-coverage | `node scripts/check-core-guard-coverage.mjs` | PASS | PASS |
| check:function-size | `bun scripts/check-function-size.ts` | PASS | PASS |
| check:item-allowlist-catches | `bun scripts/check-item-allowlist-catches.ts` | PASS | PASS |
| check:silent-read-catches | `bun scripts/check-silent-read-catches.ts` | PASS | PASS |
| check:layering | `bun scripts/check-layering.ts` | PASS | PASS |
| check:ai-sdk-importers | `bun scripts/check-ai-sdk-importers.ts` | PASS | PASS |
| check:durable-flush | `bun scripts/check-durable-flush.ts` | PASS | PASS |
| check:schema-error-predicates | `bun scripts/check-schema-error-predicates.ts` | PASS | PASS |
| check:dynamic-ci | `bun scripts/check-dynamic-ci.ts` | PASS | PASS |
| check:windows-hide | `bun scripts/check-windows-hide.ts` | PASS | PASS |
| check:engine-sql-ratchet | `bun scripts/check-engine-sql-ratchet.ts` | PASS | PASS |
| check:engine-raw-sql-ratchet | `bun scripts/check-engine-raw-sql-ratchet.ts` | PASS | PASS |
| check:engine-kind-branches | `bun scripts/check-engine-kind-branches.ts` | PASS | PASS |
| check:core-world-reads | `bun scripts/check-core-world-reads.ts` | PASS | PASS |
| check:derived-census | `bun scripts/check-derived-census.ts` | PASS | PASS |
| check:chunk-visibility | `bun scripts/check-chunk-visibility.ts` | PASS | PASS |
| check:page-body-readers | `bun scripts/check-page-body-readers.ts` | PASS | PASS |
| check:engine-sql-dynamic | `bun scripts/check-engine-sql-dynamic.ts` | PASS | PASS |
| check:migration-projection | `bun scripts/check-migration-projection.ts` | PASS | PASS |
| check:remote-privacy-reads | `bun scripts/check-remote-privacy-reads.ts` | PASS | PASS |
| check:engine-sql-brands | `bun scripts/check-engine-sql-brands.ts` | PASS | PASS |
| check:sync-run-state | `bun scripts/check-sync-run-state.ts` | PASS | PASS |
| check:schema-migrations | `bash scripts/check-schema-migrations-fresh.sh` | PASS | PASS |
| check:schema-fresh | `bash scripts/check-schema-fresh.sh` | PASS | PASS |
| check:pglite-fresh-schema | `bash scripts/check-pglite-fresh-schema.sh` | PASS | PASS |
| check:retired-phrases | `bash scripts/check-retired-phrases.sh` | PASS | PASS |
| check:shared-tree-git | `bash scripts/check-shared-tree-git.sh` | PASS | PASS |
| check:bash32 | `bash scripts/check-bash32.sh` | PASS | PASS |
| check:schema-migration-order | `bun scripts/check-schema-migration-order.ts` | PASS | PASS |
| check:behavior-since | `bun scripts/check-behavior-since.ts` | PASS | PASS |
| check:public-surface | `bun scripts/check-public-surface.ts` | PASS | PASS |
| check:changelog-headings | `bun scripts/check-changelog-headings.ts` | PASS | PASS |
| check:readme-append | `bun scripts/check-readme-append.ts` | PASS | PASS |
| check:compile-autoload | `bash scripts/check-compile-autoload.sh` | PASS | PASS |
| check:vendor-postgres | `bash scripts/check-vendor-postgres.sh` | PASS | PASS |
| check:structural-manifest | `bash scripts/check-structural-manifest.sh` | PASS | PASS |
| check:regen-all | `bun scripts/regen-all.ts --check` | PASS | PASS |
| check:orphan-modules | `node scripts/check-orphan-modules.mjs` | PASS | PASS |
| check:test-placeholders | `node scripts/check-test-placeholders.mjs` | PASS | PASS |
| EXTRA:bun-test-timeout | `bash scripts/check-bun-test-timeout.sh` | PASS | PASS |
| EXTRA:bytecode-parity | `bun scripts/check-bytecode-parity.ts` | PASS | FAIL (1) |
| EXTRA:store-boundaries-selftest | `node rust/scripts/check-store-boundaries.mjs --self-test` | PASS | PASS |
| EXTRA:store-boundaries | `node rust/scripts/check-store-boundaries.mjs` | PASS | PASS |

118/118 passed at head. 117/118 passed at master. Master bytecode parity failed for embed and doctor; the head rerun passed all 14 commands. The earlier head run also failed embed and doctor, so record the check as flaky rather than a proven branch fix.
