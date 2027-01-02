# Use the Rust engine

GBrain can keep a brain in a new engine of its own, written in Rust, instead of PGLite or Postgres. You switch it on yourself and can go back
with one command. If you don't, nothing changes: GBrain neither downloads nor runs it.

## Who it's for

It's a preview, for people who want to try it and can do without the parts below. Expect about the same answers, sooner: with a reranker on both, search is about
level with Postgres and about twice as fast, and it needs no database. If you count on the nightly upkeep, wait.

It runs on Mac and Linux, on Intel and ARM. Linux needs glibc 2.28 or later (2018), so it doesn't run on Alpine. It needs Git 2.40 or newer: Debian 12 and Ubuntu 22.04 come with an older one. There is none for Windows.

## What doesn't work yet

- There is no upkeep at night: `gbrain dream` doesn't work on it. `gbrain autopilot` takes in what is new in your folders, at Google and at the services that `gbrain sources add <name> --kind <service>` reads, [backs up the brain](rust-engine-backups.md) once a day, and saves your chats once you ran `gbrain transcripts archive on`, but does nothing more.
- Other commands that the engine doesn't have say `engine_capability_missing` and change nothing. [What it has](../reference/engines-internals.md#the-rust-next-engine-a-preview) is listed in the reference.

## Switch it on

Update GBrain first (`gbrain upgrade`). On Postgres you can go on reading and saving while the brain moves, and only the last part takes no saves. Nothing else can use a PGLite brain until it's done.

```bash
gbrain engine move --to ~/brain-rust
gbrain doctor                          # says "Engine: rust-next"
```

`move` copies the brain into the new folder, compares both row by row, and switches only if nothing is missing. It names what it can't take before it changes
anything, and `--leave-out` moves the rest. Your old brain stays where it is.
Then restart every `gbrain serve` and every agent that uses the brain. If the brain reads Gmail, contacts or calendar, run `gbrain sources add <name> --kind google` once for each of those sources: nothing new
arrives before that, and a few can't go on yet. Chats go on being saved if you had turned that on yourself and nobody else reads the brain, and stay off if you had turned it off. Otherwise they are saved once you run `gbrain transcripts archive on`. [All of it, step by step](move-to-rust-engine.md).

A new brain takes the same way: `gbrain init`, then the command above. To try the engine without switching, [make a copy](copy-to-rust-engine.md).

## Go back

```bash
gbrain engine back
```

It brings what you saved in the meantime into the old brain, checks that it's all there, and uses that one again.

## The engine's program

GBrain downloads the program when it first needs it, 3 to 4 MB from the same GitHub release as your GBrain, and checks that our release workflow built it before
starting it. You need no Rust and no compiler. `gbrain engine install rust-next` does only that, for example before you go offline. An upgrade of GBrain brings the program that goes with it.
It never opens a brain whose format it doesn't know: it says so and leaves it alone. If you go back to an earlier GBrain after a later one changed the brain so, GBrain goes on with the later program, as long as that is still in `~/.gbrain/engines`.
Only `gbrain engine back` needs the later GBrain then.

`gbrain engine status` shows the program and the folder. To remove the engine after you went back, delete `~/.gbrain/engines`, the brain's folder and its backups, which are in `<brain>-backups` beside it unless you chose another place.
