# Fresh r2 orphan placement closure

## Approach

Keep each module with its first existing runtime consumer. Do not advance later capabilities only to make an orphan check pass.

The exact r2 trees contain 16 hard orphans in 5.1c and 39 in 5.1d. Both trees contain four stale checker rows.

The 47 unique hard-orphan paths do not exist in master. Their early placements are whole files or isolated type, helper, or export units.

The proposed recipe changes 30 `files` rows and 58 `hubs` rows. It does not change source bytes or consumer contracts.

Use `/var/tmp/p164/orphan-placement-r2/row-recipe.json` for all 88 exact keys, old phases, new phases, and source blobs.

## Design and important details

### Pinned inputs

- Evidence candidate SHA256: `da0572026fe49308dc7e7c559d37d70486663ad168763cb4e978f4eb7bf70bf7`.
- During final checks, another owner changed the candidate to `2045ed3a7c7545e956bbda7737530e7a83042643da3822187385daed7b5d732d`. All 88 old row values still match.
- Replay the recipe after composition. The existing c/d evidence remains pinned to the original candidate.
- Master: `0b9bb486b6d10cd371caa022e875107b6d363033`.
- Source tree: `7834346b7a26ae950aaf370edd19744376a6ea63`.
- Source maps and exact importers: `/var/tmp/p164/orphan-placement-r2/inventory.json`.

### Module receiver map

`SQL/` means `src/core/engine-sql/`. `Rust/` means `src/core/rust-engine/store-members/`.
`P/` means `src/core/persistence/`. `R/` means `src/core/repair/`.

The receiver is the first runtime-reachable phase in the unchanged candidate. The final column names the direct import receiver.

| Module | Fails | Current placement | Receiver | Direct receiver | Source blob |
|---|---|---|---|---|---|
| `SQL/access-grants.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `4ce37b566883f2d14d2a5c00cfca0e7af39a6492` |
| `SQL/access-policy.ts` | c | 5.1c | 5.1d | `core/postgres-engine.ts` | `68ce46c14f5b2dccb6c73c5d452a1254da286086` |
| `SQL/access-setup.ts` | c,d | hub: 5.1a,5.1d | 5.1e | `core/postgres-engine.ts` | `1bd13390bb1b20fb47c636d99988d785eea9f4c4` |
| `SQL/client-grants.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `0b35e82384c5b3b5e3151b87cb1a35e4c5631cfa` |
| `SQL/connector-attempts.ts` | d | 5.1d | 5.1e | `P/connector-state.ts` | `9a8b0dc0f9ccff9d2d4fba399838d0203a03993d` |
| `SQL/content-setup.ts` | c,d | 5.1a | 5.1h | `core/postgres-engine.ts` | `fb4c311a945c9a233160d4752b20a2bd478df86d` |
| `SQL/dream-cycle.ts` | c,d | 5.1a | 5.1g | `core/engine.ts` | `311aaa1cfc172ffc0f40098ac2eda6d075689ec0` |
| `SQL/facts-doctor.ts` | c | 5.1a | 5.1d | `SQL/fact-relink-writes.ts` | `b10b7627a8c7b27e2c913152d42b3a2475448895` |
| `SQL/fence-projection.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `724eae831f48fc341d190b10b44d1ac78c0cb255` |
| `SQL/handover-reads.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `ec3b3a753d130d50ffed8ecdfdde07c07d80a171` |
| `SQL/jobs-queue.ts` | d | 5.1d | 5.1g | `SQL/jobs-spend.ts` | `a558e6f2073740d6840ff39221409b193c46624e` |
| `SQL/jobs-wake.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `08927a85ccd6a6ba8ffd75348330f7ffb59ab8d1` |
| `SQL/jobs.ts` | d | 5.1d | 5.1g | `SQL/jobs-queue.ts` | `afc35e9b24a138638e6e6909617750227f561a83` |
| `SQL/label-door.ts` | d | 5.1d | 5.1f | `SQL/origin-holds.ts` | `8cf7d777b6257b67839b750642dc98659836b45f` |
| `SQL/managed-connector-statements.ts` | c | 5.1a | 5.1d | `SQL/managed-sync-store.ts` | `556ff6418d87ed7cda303dfe62bd45c0f915fac4` |
| `SQL/oauth-revocation.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `4a3c8145a97e0c4b7c62b38bd87876fddc48d0c4` |
| `SQL/page-purge.ts` | c | 5.1a | 5.1d | `SQL/page-purge-sweep.ts` | `7ca532bc56622496ad2210c08325905bf6237ef4` |
| `SQL/page-spend.ts` | d | 5.1d | 5.1e | `core/postgres-engine.ts` | `1600651afd8624e2bea39f89768b480835e81a75` |
| `SQL/rename-alias-rows.ts` | c | 5.1a | 5.1d | `core/postgres-engine.ts` | `ad49542e1b2ec9f2845c492028d3ff5adefc21f8` |
| `SQL/repair-plan-scans.ts` | d | 5.1d | 5.1e | `core/engine.ts` | `4b7da2a23141706d9ebb0b9c9500330c7670768f` |
| `SQL/row-tier.ts` | d | 5.1d | 5.10 | `core/postgres-engine.ts` | `65b427f3e8f8dddfbca196f6b3932789fbcb7f72` |
| `SQL/source-archive.ts` | d | hub: 5.1d | 5.1e | `core/postgres-engine.ts` | `71134043184298e040da82dc2aa25e61f452faa5` |
| `SQL/take-proposals.ts` | c,d | hub: 5.1a | 5.1f | `core/postgres-engine.ts` | `8ea8254320e298857426d9e75f7f04f4653678e9` |
| `SQL/timeline-repair-reads.ts` | d | 5.1d | 5.1e | `core/engine.ts` | `460f63cccd2ead61283666242da28ac61635e42a` |
| `SQL/trust-fence.ts` | d | 5.1d | 5.1e | `core/engine.ts` | `46a7624b0c4e6faeb8b2593a745dc5925df5aa7c` |
| `SQL/unwithdrawn-restore.ts` | d | 5.1d | 6.7 | `core/postgres-engine.ts` | `2fcfc61a4eb192792890c28d7f8837bc65376755` |
| `P/retention-purge-sql.ts` | d | 5.1d | 5.1e | `SQL/retention-purge.ts` | `590d374d994f6591f3f1b578bee282cf904f1093` |
| `P/sync-pass-pages-sql.ts` | c | 5.1a | 5.1d | `P/sync-holds.ts` | `24d7e5121feae69493a246e018e2a7692a711fa8` |
| `P/sync-run-sql.ts` | c | 5.1a | 5.1d | `SQL/managed-sync-store.ts` | `3163e5fcce72229bb62b2940f9965bd507a03013` |
| `P/sync-status-sql.ts` | d | 5.1d | 5.1e | `P/retention-purge-sql.ts` | `70a96853e3ae8678f2655ab61a8e03c6ce34834c` |
| `P/topology-stop.ts` | c | 5.1a | 5.1d | `P/topology-recovery.ts` | `7f91d543e5e17912d2c3c88c3b81c437057ef426` |
| `R/dependents-sql.ts` | d | 5.1d | 5.1f | `SQL/label-door.ts` | `f1fdaf6f2000dbb0d0d3d7c0e9982aad3937cb6c` |
| `Rust/access-grants.ts` | d | hub: 5.1d | 5.1e | `Rust/index.ts` | `1ec709ec26dba1c598530693a0908f301ad6b254` |
| `Rust/constraint-errors.ts` | d | 5.1d | 5.1e | `Rust/cli-sources.ts` | `9612e5b7e065d6bf126d7efe7d41c3cfafce2e0b` |
| `Rust/doctor-derived.ts` | c,d | hub: 5.1a | 5.1g | `Rust/index.ts` | `fe1982221bb0ca0f4974e5944dd35c1e3f71010c` |
| `Rust/doctor-join.ts` | d | hub: 5.1d | 5.1e | `Rust/index.ts` | `bd6e3acaca7ee779d56b942389638c8ca91b27a5` |
| `Rust/doctor-sources.ts` | d | hub: 5.1d | 5.1h | `Rust/index.ts` | `bc3aac327b59fdc7b880dbf68629e94145305a02` |
| `Rust/fence-projection.ts` | d | hub: 5.1d | 5.1e | `Rust/index.ts` | `11251cf8e0b37f93b95c6e87336ff2017ec8d436` |
| `Rust/jobs-access-tokens.ts` | d | hub: 5.1d | 5.1f | `Rust/jobs.ts` | `70acc26c25a915f5e536e12e8d8bfa6d4718b2cc` |
| `Rust/jobs-client-grants.ts` | d | hub: 5.1d | 5.1f | `Rust/jobs.ts` | `7aab1931d1836300f595bad5cdee423aa4839225` |
| `Rust/jobs-oauth-clients.ts` | c,d | hub: 5.1a | 5.1e | `Rust/access-grants.ts` | `5b2eada657ee21ac2f4c8527e45f3d263c607806` |
| `Rust/jobs-wake.ts` | d | hub: 5.1d | 5.1g | `Rust/jobs.ts` | `d9b0584229146c7471187d5e80ec7a8961af0a90` |
| `Rust/secret-store.ts` | c,d | hub: 5.1a | 5.7 | `Rust/index.ts` | `50e98f929e704063294f4967cdb779e5d5bee9c0` |
| `Rust/shared-skill-members.ts` | d | hub: 5.1d | 5.1g | `Rust/index.ts` | `eeb80c8395a8fd270efe029d61d73b8ec6ff6dfe` |
| `Rust/source-archive.ts` | d | hub: 5.1d | 5.1e | `Rust/index.ts` | `eb2dcdd629d72cda966b7127c62f6a0cf4e2ada2` |
| `Rust/timeline-repair-reads.ts` | d | hub: 5.1d | 5.1e | `Rust/index.ts` | `c4670bb99abc160f45a783d0d3a60f04d482b7e2` |
| `Rust/trust-fence.ts` | c,d | hub: 5.1c | 5.1e | `Rust/index.ts` | `c23234fd91a5404ed61eb764815726d101227b5e` |

### Natural placement versus early closure

- Whole modules move to the listed receiver. Hub changes move only rows currently assigned through 5.1d.
- Keep later rows unchanged. Do not replace hub files with complete target files.
- The eight c-only modules become reachable naturally at d. Their consumer placements need no change.
- For direct Rust modules, the existing `STORE_MEMBERS` spread defines the import receiver.
- Jobs modules use `store-members/jobs.ts` re-export rows. The OAuth-client module also serves `access-grants.ts` at 5.1e.
- SQL modules use existing Postgres and PGLite delegate methods or another SQL module. The inventory records exact unit keys and phases.
- For an early closure, move the real consumer, interface, both SQL delegates, Rust export, registry, and owner route together.
- Compose such changes into every active engine override. A hub-row edit alone cannot override an active whole-file bridge.
- An added unused import, unused index spread, or test-only reference is not a coherent early closure.
- No early capability advancement is necessary for the requested c/d result. Natural placement avoids new methods and module-budget growth.

### Exact stale checker rows

Use the existing stored blob `d1f0daa6235dc7e798299d8a0bdda64fb711ba57` as a 5.1c override for `scripts/check-orphan-modules.mjs`.
Keep its existing `files` receiver at 9.4. This blob deletes only these four rows:

- `src/core/engine-sql/persistence-admission.ts`.
- `src/core/engine-sql/memory-mutation-reads.ts`.
- `src/core/engine-sql/retrieval-coverage.ts`.
- `src/core/shared-skills/rust-publication.ts`.

The first row belongs to `PERMITTED_TEST_ONLY`. The other three belong to `ALLOWLIST`.
Keep the writer-status and projection-backlog rows. Do not copy the whole final checker or add permissions.

### Focused verification

- The authoritative `contentAt` and `rebuild` model removes exactly 16 files from c and 39 from d.
- Every other source file remains byte-identical. The model adds zero dangling relative imports in either cut.
- The original checker algorithm passes against both virtual trees after only the four stale-row deletions.
- c reports 4,600 modules, 36 entrypoints, two retained allowlisted modules, and 22 permitted test-only modules.
- d reports 4,642 modules with the same entrypoint and permission counts.
- The original logs remain unchanged. No emitted tree, candidate, source, baseline, or frozen receipt changed.

Proof files: `/var/tmp/p164/orphan-placement-r2/proposed-model-proof.json` and `/var/tmp/p164/orphan-placement-r2/proof.json`.

These are model and virtual-checker proofs, not new emitted-cut acceptance receipts. Emit fresh c/d trees before claiming current verification passes.

Later phases remain outside this proof. Some delayed modules receive other units before runtime reachability.
At each later phase, retain helper and type units when their first importing module appears, even if that importer is not runtime-reachable yet.
Do not claim all-phase closure from the receiver table.

### Preserved boundaries

B3 raw callers, the eval world row, D-cap SQL identities, ai-sdk, sync-prepare, and the catalog/hold/flag triple remain unchanged.
No runtime, database, native build, TypeScript check, full verify, or source test ran.

Tool preflight: `gstack: ok 1.109.0.0 for=ship`; closest available profile, project pins skipped. No gstack workflow ran.
0 VMs left.
