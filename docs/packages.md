# `packages/` — locally-authored, publishable-shape packages

Anything under `packages/` is a self-contained package shaped like
something we'd publish to a registry — same files, same layout —
kept local because we haven't decided to publish (or have actively
decided not to).

Two flavors live side-by-side:

| Flavor | Manifest | Test runner | Registry |
|---|---|---|---|
| npm-style (JS/TS) | `package.json` | `bun test` | npm |
| Hex-style (Elixir) | `mix.exs` | `mix test` | Hex |

The shape matches publishing intent because the moment we want to
publish, the change is "drop the local-only flag (or fill in the
right metadata) and run `npm publish` / `mix hex.publish`." No
moves, no renames, no restructuring.

CI's `packages` job dispatches per package by manifest presence —
`package.json` → `bun test`, `mix.exs` → `mix test`. A red package
suite blocks the merge regardless of which file changed.

## When to add a package vs. drop a folder under `docker/<image>/`

| Situation | Where it lives |
| --- | --- |
| Code that runs **inside** a harness runtime container, agent-axis (e.g. an OpenClaw plugin) | `packages/<name>/` |
| Code that runs in the GBrain Host BEAM | `lib/` (Elixir), `assets/` (JS for LiveView) |
| Glue specific to **one** runtime image (entrypoint shell, supervisord stanza) | `docker/<image>/` |
| Reusable JS we'd want to share between multiple runtime images, or eventually publish | `packages/<name>/` |

`docker/gbrain-runtime/email-collector/` is image-specific glue —
stays under `docker/`. `packages/openclaw-to-gbrain-host/` is an
OpenClaw plugin that any runtime image (current, future, GPU
variant, microVM) can install — lives under `packages/`.

## Naming: self-explaining, no internal jargon

The single most important rule: **someone reading the package name
in `bun install` output, `docker exec ... ls`, or
`openclaw plugins list` should understand what the package is for
without context.** A stranger or LLM with no prior knowledge of our
codebase should be able to reason about whether a package is
load-bearing.

Concrete:

- **No project-internal metaphors** in package names. "Mothership"
  is meaningful inside our team docs and is fine in `lib/`
  comments — but it's wrong in a package name visible to operators
  in production logs. Use the literal thing it connects to.
- **Describe relationships explicitly.** A package that connects A
  to B is named `a-to-b` or `a-b-bridge`, not "the link" or
  "connector."
- **Prefix with the system it plugs into** when the package is an
  extension. OpenClaw plugins start with `openclaw-`. Phoenix
  helpers might start with `phoenix-`. The prefix tells a reader
  *where this attaches* without needing to dig.

Example: `@gbrain/openclaw-to-gbrain-host` →
"OpenClaw plugin that connects to the GBrain Host." Self-evident.

Anti-example: `@gbrain/openclaw-mothership-link` (what we *almost*
shipped) → an LLM or rando dev would not be able to reason about
whether this is load-bearing or stale.

## Descriptions: rich enough to reason about

Every package's `package.json` `description` AND its
`README.md` head AND (for OpenClaw plugins) its `openclaw.plugin.json`
`description` field should answer:

1. **What does it do?** In one sentence, with the literal endpoints
   named (not "the link" — say "WebSocket from this OpenClaw runtime
   to the GBrain Host").
2. **Why does it exist?** What problem does it solve and what would
   break if you removed it? Link to the plan doc that has the full
   picture.
3. **What does it depend on?** Required env vars, sibling services,
   protocol contracts.
4. **What is the failure mode?** "If you delete this, the Host UI
   shows this harness as offline." Not abstract — concrete behavior.

This isn't documentation theater. The bar is: an LLM or
unfamiliar engineer doing operational work in a production
container should be able to read the description, decide what to do,
and get it right. If the description fails that bar, fix it.

## Layout

```
packages/<name>/
  package.json                # name, private, dependencies, scripts
  README.md                   # what + why + failure mode + how to test
  src/                        # source — TypeScript via Bun (no transpile step)
    index.ts                  # entry point
    ...other modules
  test/
    *.test.ts                 # bun test
  openclaw.plugin.json        # only for OpenClaw plugins
```

Bun handles `.ts` natively, so we don't ship a build pipeline.
Production install is `bun install --production` straight against
`src/`.

## Tests are mandatory and gated by CI

Every package owns its own test suite — no exceptions. The Elixir
suite doesn't cover JS, and JS bugs in a harness runtime can ship
silently into production if no one's running the package tests.

CI runs each package's tests as a dedicated job, gated as a hard
fail. The CI config knows to run a package's tests when:

- Any file under that package changes, OR
- A change to the rest of the repo could break it (e.g. a topic
  format change on the Elixir side breaks the matching JS-side
  fixture).

The simplest way to express the second condition is to run the
package suite on every PR to `main`, full stop. We do that.

## Publishing — explicit decision, not default

Default is `"private": true` in `package.json`. Flipping that to
`false` and running `npm publish` is a deliberate change — it adds
the package to the world's namespace, which is hard to undo. Leave
it private until there's a reason to publish.

If we publish: the package name in `package.json` is the npm name,
the path under `packages/` should match, and the description should
already be public-facing-quality (it is, if it followed the
"descriptions" rule above).

## Cross-language contracts

Where a package shares a contract with the Elixir side (e.g. a
WebSocket topic format, a JSON shape), the contract is encoded as
a function on each side:

- Elixir side: a function on the relevant context module.
- Package side: a peer helper.
- Both sides have round-trip tests that pin the contract from
  their perspective.

Inline string-munging across systems is the bug factory we are
explicitly preventing. See
`packages/openclaw-to-gbrain-host/src/topic.ts` for the canonical
pattern.
