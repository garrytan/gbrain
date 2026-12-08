# Content-root setup

`gbrain init` runs content-root setup (`setupSharedBrainContent`, `src/core/shared-skills/setup.ts`) after it opens a
PGLite or Postgres brain. `gbrain init` has no `--rust` flag (`src/commands/init.ts` rejects it as an unknown flag), and
it never opens a Rust store: when the existing config already names the `rust` engine and no engine flag is given, init
reports the brain and leaves the config unchanged (`reportKeptRustBrain`, `src/commands/init-existing-engine.ts`). So no
Rust brain reaches content-root setup through init.

The setup's two reads still go through `executeRaw`, on PGLite and Postgres alike: the fresh-database check
(`isNewContentDatabase`, `to_regclass` of `pages`, `config` and `persistence_brain`) and the source row
(`SELECT id,incarnation,local_path FROM sources WHERE id=$1 AND NOT archived`). No TypeScript calls a typed member for
either, and `src/core/engine-sql/content-setup.ts` does not exist.

## What the store has

| Member | Answer |
| --- | --- |
| `readContentSetupSource(sourceId)` (`content_setup.rs`) | `{ id, incarnation, local_path }` of the source record when it exists and is not archived, else null |
| `info().created` | true when this open created the brain, which is what a fresh-database check would read |

Nothing in `src` calls either for content setup yet. A managed Rust brain is set up apart from init, by claiming a
checkout (`gbrain sources writer claim`).
