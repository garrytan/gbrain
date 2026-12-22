# Brains of the retired first Rust engine

Synthetic brains for `test/recover-rust-brain.test.ts`. Published gbrain releases wrote them, and nothing in the current
tree can write another, so do not regenerate them without a reason.

`content.ts` is what each brain holds. `brains.json` names each file's release, its SHA-256 before compression and its
`FORMAT` file.

| Kind | How it was made |
|---|---|
| `brain` | `make.ts` on an empty folder, with the release's own engine code and its published addon |
| `shadow` | `gbrain init --pglite`, two pages and a fact, `gbrain engine shadow seed`, then `make.ts` on the seeded store |
| `backup` | `gbrain backup create` of the v0.60.881.0 `brain` |
| `restored` | `gbrain backup restore` of that backup |

To make one again, check out the release tag beside this repository, download `gbrain-engine-rust-linux-x64-glibc.node` from
that release, and run:

```bash
bun test/fixtures/old-rust-brains/make.ts <release checkout> <addon.node> <new brain.rust folder>
```

Add `--no-segments` for v0.60.773.0, whose engine had no transactions.
