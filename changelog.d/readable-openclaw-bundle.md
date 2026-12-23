**Two pull requests that both change the OpenClaw plugin bundle no longer conflict on every line.**

### For contributors
- `plugins/gbrain-context-engine/index.js` is no longer minified, so Git merges it line by line. It grows from 0.79 MB to 1.39 MB, and the plugin's size cap goes from 1 MB to 2 MB.
- `check:openclaw-plugin` still fails when the bundle doesn't match its source. After a conflict in that file, run `bun run build:openclaw-plugin`.
