# Plan: `./gb` dispatcher + namespaced operator credentials

**Status:** designing 2026-05-05. Cross-ref: [docs/runbooks/target-setup.md](../runbooks/target-setup.md), [docs/architecture.md](../architecture.md) (Targets section).

## What we're solving

Operator-side Fly credentials need to vary per deploy target (staging in `gbrain` org, production in `gbrain-production` org), each requiring a per-developer access token. Today's layout is messy:

```
.env             PORT, FLY_ACCESS_TOKEN (staging-scoped)
.production.env  FLY_ACCESS_TOKEN (prod-scoped), FLY_ORG    # manually loaded
```

Pain points:
- Two files holding the same env var name with different values invites wrong-target deploys.
- `.production.env` isn't auto-loaded by dotenv tooling — operator has to remember to `source` it.
- Adding a third target compounds the mess.
- Every raw `flyctl` command from the repo root errors because no `fly.toml` lives there (it's in `targets/<target>/fly.toml`).

We are not going to:
- Move deploys to CI (operator's call).
- Use `flyctl auth signin` for personal auth (the team uses deploy-scoped org tokens, per-dev).
- Adopt a custom secret store (1Password CLI, vault). Plain dotenv stays the operator-side mechanism.

## The shape

**One dispatcher script, namespaced env vars, per-target committed config.**

```
./gb                          # single dispatcher script (executable)
.env                          # gitignored — namespaced operator tokens + PORT
.env.example                  # committed — template
.envrc                        # committed — direnv adds . to PATH (opt-in)

targets/                      # unchanged structure, with one new file per target
├── staging/
│   ├── public.env            # NEW — committed, holds FLY_ORG=gbrain
│   ├── manifest.exs          # (existing)
│   ├── credentials.yml.enc   # (existing)
│   ├── credentials.key       # (existing, gitignored)
│   ├── secrets.env           # (existing, gitignored)
│   └── fly.toml              # (existing)
└── production/
    └── ...
```

Operator's `.env` (gitignored, per-dev):
```
PORT=4300
STAGING_FLY_ACCESS_TOKEN=fo1_...
PRODUCTION_FLY_ACCESS_TOKEN=fo1_...
```

Per-target `public.env` (committed, same for all devs):
```
# targets/staging/public.env
FLY_ORG=gbrain
```

```
# targets/production/public.env
FLY_ORG=gbrain-production
```

## The `./gb` dispatcher

Single bash script at the repo root. Takes target as `$1`, dispatches:

- **`./gb setup <target>`** — bootstrap mode. Generates a Fly deploy token via `flyctl tokens create`, writes the namespaced var to `.env`. New devs run this once per target instead of copy-pasting tokens.
- **`./gb <target>`** (no further args) — drops into a colored subshell with env loaded. Inside the subshell, `fly`/`flyctl` is aliased to inject `--config`. Type `exit` to leave.
- **`./gb <target> <cmd...>`** — one-shot. Loads env, execs `$@`. Special case: if `$@` starts with `fly` or `flyctl`, injects `--config targets/<target>/fly.toml` automatically.

### Behavior details (the 6 improvements baked in)

1. **Fail-fast on missing token.** If `<UPPER_TARGET>_FLY_ACCESS_TOKEN` isn't set in `.env`, exit immediately with: `Missing STAGING_FLY_ACCESS_TOKEN in .env. See .env.example or run: ./gb setup staging`.

2. **Better target validation.** Unknown target lists what's available: `Unknown target: foo. Available: staging, production.`

3. **Subshell mode.** No args after target → spawn `bash --rcfile` with a custom prompt (`production>` red, `staging>` yellow). Sources `.env` + `targets/<target>/public.env`, defines `fly`/`flyctl` shell functions that auto-inject `--config`.

4. **Generic exec with `fly`/`flyctl` special case.** Doesn't hardcode flyctl — `./gb staging mix something.task` works. But when the first arg is `fly` or `flyctl`, the script injects `--config targets/<target>/fly.toml` so raw flyctl commands don't error on missing config.

5. **direnv PATH-add (opt-in).** A `.envrc` is committed at the root with `PATH_add .`. Devs who use direnv get `gb` on PATH after `direnv allow .` (one-time per checkout). Non-direnv devs use `./gb`. Either works.

6. **`gb setup <target>` bootstrap.** Generates a Fly deploy token via `flyctl tokens create deploy --org <org> --name "$(whoami)-<target>"` and appends the namespaced var to `.env`. Reads `FLY_ORG` from `targets/<target>/public.env` to know which org to scope the token to. New devs run `./gb setup staging` and `./gb setup production` once.

## How existing mix tasks behave

`mix gbrain.brain.ssh TARGET=staging BRAIN=42` (and similar mix tasks that don't go through `gb`) need to resolve the right token themselves. **Update `GBrain.Targets.CLI.ensure_fly_token!/0`:** check `<UPPER_TARGET>_FLY_ACCESS_TOKEN` first, fall back to existing `FLY_ACCESS_TOKEN`/`FLY_API_TOKEN`/`.env` lookups.

So both invocation paths work:
- `./gb staging mix gbrain.brain.ssh BRAIN=42` — `gb` exports `FLY_ACCESS_TOKEN` → mix sees it directly via existing check.
- `mix gbrain.brain.ssh TARGET=staging BRAIN=42` — no wrapper → `ensure_fly_token!/0` reads `STAGING_FLY_ACCESS_TOKEN` from `.env`.

## Migration

One PR:

1. **Create `./gb`** at repo root, executable.
2. **Create `targets/staging/public.env`** with `FLY_ORG=gbrain`. **Create `targets/production/`** directory (if not exists) with `public.env` containing `FLY_ORG=gbrain-production`.
3. **Migrate `.env`:**
   - Keep `PORT=4300`.
   - Rename `FLY_ACCESS_TOKEN` → `STAGING_FLY_ACCESS_TOKEN`.
   - Append `PRODUCTION_FLY_ACCESS_TOKEN=...` from `.production.env`.
4. **Delete `.production.env`.**
5. **Create `.env.example`** with the namespaced keys + placeholder values.
6. **Create `.envrc`** with `PATH_add .` (committed).
7. **Update `GBrain.Targets.CLI.ensure_fly_token!/0`** for the namespaced lookup.
8. **Update CLAUDE.md** "Operating remote targets" with the `gb` workflow + onboarding snippet.
9. **Update `docs/runbooks/target-setup.md`** with the `./gb setup <target>` step.

## Daily usage after migration

```sh
# Subshell (interactive)
$ ./gb production
→ production environment loaded. Type exit to leave.
production> fly logs
production> fly status -a gbrain-production
production> exit

# One-shot
$ ./gb staging fly deploy
$ ./gb production mix gbrain.runtime.publish
$ ./gb staging mix gbrain.brain.ssh BRAIN=42

# Onboarding (first time per target)
$ ./gb setup staging
$ ./gb setup production
```

With direnv + `direnv allow .` once: drop the `./` prefix → `gb production`, `gb staging fly deploy`, etc.

## Out of scope (separate plans)

- **`secrets.env` cleanup** — moving runtime secrets into `credentials.yml.enc`, removing `mix targets.fly_secrets`. Worth doing; not bundled here.
- **`mix targets.deploy` removal** — wraps flyctl in mix (anti-pattern per [feedback memory](.claude memory)). Operators run `./gb <target> fly deploy` instead. Could remove the mix task as a follow-up.
- **CI deploys** — operator's call, deferred indefinitely.
