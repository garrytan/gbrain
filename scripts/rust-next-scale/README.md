# The rust-next engine with a large brain

Scripts that make a made-up brain of any size and measure the [opt-in Rust engine](../../docs/reference/engines-internals.md#the-rust-next-engine-a-preview) with it, beside Postgres on the same machine.
They call no paid model: `model.ts` answers as an embedding server does, with made-up vectors in which every passage has one right question.
Never point them at a brain or a database that anybody uses.

| Script | What it does |
|---|---|
| `brain.ts <new folder> <pages> [seed] [links]` | Makes the brain: five Git repositories with mail, people, notes, links, facts, private pages and a private source. The same numbers and seed give the same files |
| `copied.ts <new brain folder> <pages> <links a page> [yes or no] [share of private pages] [seed] [named]` | The same brain as one that `gbrain engine copy` made from another database, with any number of links and private pages. `no`: without embeddings. `named`: people and companies have names, other names and pages about them |
| `ask.ts <brain of copied.ts, named> <pages> <answers file> [--at-once n] [--saves] [--cold] [--rerank]` | 330 questions of 16 kinds, from a first name to a whole paragraph: how long each kind takes, and the slowest ones. `--compare <answers> <answers>` says whether two engines answered the same |
| `size.ts <brain> <work folder> [steps]` | Making the brain from Git, embedding, starting warm and cold, searching, saving, making it again without its database, and backing it up and restoring it: time, memory, size on disk |
| `agents.ts <brain> <GBRAIN_HOME> <results file> [searches] [saves per second] [seconds]` | The same questions and saves through `gbrain serve`, for either engine. For Rust, `GBRAIN_HOME` is `<work folder>/home` |
| `postgres.ts <brain> <new GBRAIN_HOME> <url of an empty database> [workers] [steps]` | The same brain in Postgres, by `gbrain import` and `gbrain embed` |
| `hours.ts <brain> <work folder> <results folder> [minutes] [saves per second]` | Several save and search while the engine is killed, the disk gets full and somebody commits by hand. Then it checks that each confirmed save is there once and that private pages stay private. It fills the disk that the brain is on, so give it one of its own |
| `move.ts <brain> <GBRAIN_HOME> <new folder> <results file> [pages to change] [seconds between saves]` | `gbrain engine move` for the Postgres brain of `postgres.ts`, while somebody saves, then changes on the Rust engine, and `gbrain engine back`: how long each part takes, how long nobody can save, and that no save is missing |
| `restore.ts <brain> <work folder> <new folder>` | Loses the machine: makes the brain again from clones and a backup of the older kind, one file, and compares what two people read and find |

Build the engine with `cargo build --release --locked -p gbrain-query --bin gbrain-engine` in `rust-next/stage1-integrated`, or name another one in `GBRAIN_RUST_NEXT_BIN`.
Cold starts and a full disk need Linux and `sudo` without a password. A million pages take about 60 GB and 16 GB of memory.

    bun scripts/rust-next-scale/brain.ts /tmp/pages 10000
    bun scripts/rust-next-scale/size.ts /tmp/pages /tmp/work
    bun scripts/rust-next-scale/agents.ts /tmp/pages /tmp/work/home /tmp/agents.jsonl
