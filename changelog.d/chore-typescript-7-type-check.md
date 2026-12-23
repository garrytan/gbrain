**The type check runs on TypeScript 7 and takes about half a minute instead of four.**

### Changed
- For contributors: `bun run typecheck` uses the native compiler from `typescript@7.1.2`, installed next to TypeScript 5 as the development dependency `typescript-7`. A check from scratch takes 24 to 38 seconds and 6.2 GB on 4 cores, down from 262 seconds and 11 GB, so it fits on an 8 GB machine. Run `bun install` once after you update your checkout.
- The guard scripts and tests that read our source stay on TypeScript 5. Nothing changes for people who install GBrain.
