# Storage correctness contract

What any GBrain storage engine has to do with your notes, and how it shows that it does.
The contract is a set of scenarios in `test/storage-contract/`. Each one describes a
situation and its only correct outcome. The same scenarios run on PGLite, PostgreSQL and
the Rust engine. They use what you and your agents use, the command line, MCP and the
page files, and never look into an engine's tables.

## What is checked

| Promise | Scenario | Correct outcome |
|---|---|---|
| Lossless writes | W1 | Reading a page and saving it back three times changes nothing, by any save route |
| | W2 | Changing one word changes only that word. Part of a page sent as the whole page is refused |
| | W4 | Of two saves on the same revision one wins and the other is told so. No appended line is lost or doubled |
| Stable identity | I1 | A page whose file moves keeps its facts, history, dated events and links |
| | I2 | Names that differ by an accent, a script or punctuation stay separate, also after maintenance |
| | I3 | Importing the same files again changes nothing. A new brain from the same files has the same pages |
| | I4 | When two files want one page name, neither text is lost and the refused file is named |
| Durable withdrawal | D1 | Forgotten facts and deleted pages stay gone, and nothing else goes with them |
| | D2 | A corrected fact stays corrected after its note is edited and read again |

The outcomes were written before any engine ran the scenarios, by people who don't build an
engine. An engine that can't meet one is reported as failing it; the outcome doesn't change.

## What a result means

| Result | Meaning |
|---|---|
| `pass` | Every step had the correct outcome |
| `known failure` | Exactly the steps listed in `known-failures.ts` broke. Each has an open issue. This is not a pass |
| `fail` | Another step broke, or a listed step passes again and has to come off the list |
| `unsupported` | The engine lacks a feature the scenario needs. This is not a pass |
| `incomplete` | Part of the scenario could not be tested on this engine. This is not a pass |
| `could not run` | The setup or the engine crashed. This is not a pass |

A scenario only counts if it can fail. `faults.ts` plants one fault at a time between the
scenario and the engine, for example a save that drops a line of a table. The scenario has
to notice each of them, on a small in-memory model and on every real engine.

**The Rust engine is `unsupported` in every scenario today**, because its public surface can't
save, read a page or import files yet.

## Run it

```bash
bun test/storage-contract/check-engine.ts pglite
bun test/storage-contract/check-engine.ts pglite --only W1,I2 --planted
STORAGE_CONTRACT_POSTGRES_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres \
  bun test/storage-contract/check-engine.ts postgres
```

PostgreSQL needs a server on this machine with pgvector, and a user who may create databases.
Each scenario gets its own new database and drops it afterwards. No model key is needed: a
local stub does the fact extraction. `--checkout <dir>` tests another gbrain checkout,
`--out <dir>` saves every result as JSON, and `STORAGE_CONTRACT_KEEP=1` keeps the brains.

- **Every night,** `.github/workflows/storage-contract-nightly.yml` runs every scenario and
  every planted fault on all three engines. A red run opens or updates the nightly issue.
- **Before a merge,** the full test suite runs the core scenarios on PGLite
  (`pglite-core.slow.test.ts`). It fails on a newly broken step only; a fixed known failure is
  printed there and fails the nightly run until it's off the list.

## Fixing a known failure

1. Run the scenario with `--only` on your branch, on PGLite and on PostgreSQL.
2. The run fails with `fixed, so take it off the list of known failures`. Remove those steps
   from `known-failures.ts` in the same pull request.
3. Don't change a scenario to make an engine pass. If an outcome looks wrong, open an issue
   that names the step and says why.

## Adding an engine

Write an adapter for `types.ts` in `adapters/`, list the features it supports, and add it to
`check-engine.ts` and to the nightly matrix. A scenario starts to count when the engine lists
the features it needs. An engine meets the contract when every scenario is a `pass` and every
planted fault is caught on it. Retiring an engine removes its adapter; the scenarios stay.
