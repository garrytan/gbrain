# Spending limits: an example program for `spend.hook`

**Unsupported, best effort.** GBrain runs the program you name in `spend.hook` before and after every paid model call and
does what it answers. Whether a limit holds is up to the program, and that is yours. This one is a starting point: one
script, no dependencies, meant to be read and changed. Several calls at once can pass a limit, and it counts only the
machine it runs on.

```bash
mkdir -p ~/.gbrain
cp examples/spend-limits/spend-limits.mjs ~/.gbrain/
echo '{ "limits": [ { "usd": 20, "per": "day" } ] }' > ~/.gbrain/spend-limits.json
gbrain config set spend.hook "[\"$(command -v bun)\", \"$HOME/.gbrain/spend-limits.mjs\"]"
```

`spend-limits.json` is read on every call, so a change works at once. The fields are explained at the top of
[spend-limits.mjs](spend-limits.mjs). When GBrain changes the file, the version before stays next to it as `spend-limits.json.before-gbrain-1`, `-2` and so on. The count is in `spend-limits.sqlite` next to it; delete that file to start at 0.
Calls no limit covers aren't counted, so a new limit starts at 0. The count is written without waiting for the disk, so a power
cut can lose the last amounts, and a damaged file is set aside as `spend-limits.sqlite.damaged`.

```json
{
  "limits": [
    { "usd": 20, "per": "day" },
    { "usd": 2, "per": "run", "feature": "synthesize" },
    { "usd": 1, "per": "day", "client": "*", "note": "every guest" },
    { "usd": 5, "per": "day", "feature": "embed-backfill", "each": "source", "unknown": "stop" }
  ]
}
```

What GBrain sends, and what happens after a "stop":
[docs/operations/spend-controls.md](../../docs/operations/spend-controls.md#your-own-spending-hook).
