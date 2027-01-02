# Credential vault (`gbrain creds`)

GBrain keeps outbound provider credentials in one provider-agnostic vault at `~/.gbrain/credentials.json` (mode `0600`, atomic writes, cross-process write lock, [encrypted](#encryption) once you've confirmed a recovery key) or the hosted `EngineVaultBackend` behind the same `CredentialVault` interface. Secrets stay out of the config plane, page files, and `sources.config`.

**Say to your agent:** *"Store my Exa API key from EXA_API_KEY in the GBrain credential vault"* (runs `gbrain creds set exa --from-env EXA_API_KEY`)

**Say to your agent:** *"Check which credentials are ready or missing in my GBrain vault"* (runs `gbrain creds status --json`)

**Say to your agent:** *"Rotate my Firecrawl credential from FIRECRAWL_API_KEY and replace the existing entry"* (runs `gbrain creds set firecrawl --replace --from-env FIRECRAWL_API_KEY`)

## Commands

| Command | Purpose |
|---|---|
| `gbrain creds list [--provider <p>] [--json]` | Redacted vault inventory (never prints secrets) |
| `gbrain creds set <provider> [options] (--from-env <VAR> \| --stdin) [--json]` | Store an `api_key` or `bearer` credential with fail-closed input rules and CAS generation protection |
| `gbrain creds status [--provider <p> \| --ids <csv>] [--json]` | Secret-free authoritative readiness snapshot (`ready`, `expired`, or `missing`) |
| `gbrain creds run --env <NAME>=<id> [--env ...] -- <command>` | [Start a program with saved keys](#run-a-program-with-a-saved-key) in its environment |
| `gbrain creds use <openai\|anthropic\|gemini\|voyage\|exa\|github> on\|off [--yes] [--json]` | Let GBrain call that provider with its saved key, or stop it and keep the key |
| `gbrain creds use github on\|off --source <id> [--expect <code> --yes] [--json]` | Let one GitHub source read with the saved GitHub key, after showing its repositories, or stop it |
| `gbrain creds encrypt \| decrypt [--json]` | [Encrypt the vault file](#encryption), or write it back as an older GBrain reads it |
| `gbrain creds 1password connect \| preview \| sync \| status \| test \| restore \| send \| keep \| disconnect` | [Take keys from one 1Password vault](onepassword-sync.md), follow every change, and send back the ones you pick |
| `gbrain creds remove <id> [--json]` | Remove a credential (records a generation tombstone so stale refreshes cannot write back) |
| `gbrain creds export --out <file> [--ids a,b] [--passphrase-env VAR] [--json]` | Write a passphrase-encrypted transfer bundle (`0600`) |
| `gbrain creds import <file> [--passphrase-env VAR] [--json]` | Import an encrypted transfer bundle with fresh grant generations |

The owner can do the same in a browser, save website logins, and look at what is saved, on the dashboard's [Credentials page](../mcp/ADMIN.md#credentials-on-the-dashboard). `gbrain creds` itself never prints a key. To move keys to another computer, use `export`; to give one to a program here, use `run`.

Provider-specific OAuth flows remain in their own commands (for example `gbrain google connect`, or `gbrain services login` for a [connected service](connected-services.md)).

## Storing credentials (`gbrain creds set`)

```bash
# Read from an environment variable (recommended for shells and automation)
gbrain creds set exa --from-env EXA_API_KEY --offline-capable --json

# Read from piped stdin (strips one trailing newline; never pass secrets on argv)
printf '%s' "$FIRECRAWL_API_KEY" | gbrain creds set firecrawl --kind bearer --scopes scrape --stdin --json

# Overwrite an existing credential (bumps grant_generation and revokes synced device copies on next sync)
gbrain creds set exa --account work --replace --from-env EXA_WORK_API_KEY --json
```

### Flags

- `<provider>` — lowercase slug matching `/^[a-z][a-z0-9_-]{0,47}$/` (allows single-character slugs such as `x`). Reserved OAuth-managed providers (such as `google`) are rejected with `creds_input_invalid`; use their connect command (`gbrain google connect`) instead.
- `--account <acct>` — account identifier (default `default`; lowercased and trimmed to form `<provider>:<account>`; whitespace, commas, colons, and control characters are rejected).
- `--kind api_key|bearer` — credential kind (default `api_key`; OAuth grants use their provider connect flow).
- `--scopes <csv>` — optional comma-separated capability scopes.
- `--label <text>` — optional single-line display label.
- `--offline-capable` — explicit opt-in metadata flag (`meta.offline_capable = true`; default `false`).
- `--mutating` — marks the credential's upstream API capability as external-state mutating (`meta.mutating = true`; default `false`).
- `--replace` — required to overwrite an existing `api_key` or `bearer` `<provider>:<account>` entry (existing `oauth2` grants are never overwritten and exit `2` with `creds_input_invalid`). Overwriting bumps `grant_generation`, prints the next-sync device revocation notice in text output, and returns `replaced: true` and `revokes_device_copies: true` in `--json`.
- `--from-env <VAR>` / `--stdin` — exact XOR: pass one or the other, never both and never neither.
- `--json` — structured redacted JSON output.

### Keys GBrain itself uses

GBrain calls OpenAI, Anthropic, Gemini and Voyage with the `default` key saved for each. Saving one, on the Connections page or with `creds set`, switches it on for every call, background jobs included. The usual spending limits and approvals still apply. It also uses a saved Exa key for `gbrain dedupe --exa`, and a saved GitHub key for GitHub sources you allow, as described under [Exa and GitHub](#exa-and-github). A Slack, Fireflies or iMessage source reads with the key saved as `slack:default`, `fireflies:default` or `imessage:default` when you haven't [signed in](#connector-sign-ins) another way. Other providers and accounts in the vault are stored for you and not used.

- **An environment variable or `config.json` wins,** unless you typed the key on the server's Credentials page. A save with `creds set` says so, for example `Saved, but OPENAI_API_KEY is in use.`
- **A key you type on the Credentials page goes first.** While the server has a key of its own, GBrain asks the provider about yours before it saves it. Once the provider accepts it, every call uses it, background jobs included. A key the provider refuses, or doesn't clearly accept, isn't saved, and the one in use stays. Remove your key, switch it off or let it expire, and the server's own key is used again from the next call. A key from an earlier version, from `creds set` or from an import never goes first by itself; type it again to change that.
- **Changes apply at once.** A running server or worker uses a saved, replaced, switched-off or removed key from its next call, with no restart.
- **To stop the spending and keep the key,** run `gbrain creds use openai off`. To switch it on again, run `gbrain creds use openai on`; it asks first, or takes `--yes`. A key you replace while it is off stays off, on the Connections page and with `creds set --replace`.
- **A stopped key stops its provider,** unless the server has a key of its own for it. After you remove a key or switch it off, calls to that provider fail with the reason. GBrain doesn't move the work to another key or provider, not even to a model in `chat_fallback_chain`. To change provider, choose another model. A key past the expiry date saved with it stops too. GBrain notes which providers it used a saved key for in `~/.gbrain/used-provider-keys.json`, which holds no key.
- **Keys saved before this feature stay off,** and so do imported ones, until you run `gbrain creds use <provider> on` or save the key again. `gbrain doctor --only embedding_key_source` lists each saved key and whether it is on.
- **Other people who use your brain can spend with your key, but not see or change it.** A saved key works for the whole brain, as a key from an environment variable does, so a teammate's search can call Voyage at your cost. Only someone with the admin login, or access to your account on this computer, can list, save, switch or remove keys.
- **A damaged `config.json` stops saved keys too,** because a key or an address in it would come first. Repair the file and they work again.
- **Saved keys belong to this computer's main brain.** With `--brain`, `GBRAIN_BRAIN_ID` or a `.gbrain-mount` file they aren't used, and the error says so. Set the environment variable there instead.
- **A saved key goes only to an address you set on this computer.** If the brain's own settings hold `provider_base_urls.voyage`, the saved Voyage key isn't used, because other people may be able to change the settings of a shared brain. Put the address in `config.json`, or set `VOYAGE_API_KEY`.

#### Exa and GitHub

The points above also hold for these two keys, with these differences:

- **`EXA_API_KEY` and `GH_TOKEN` always win** over the saved key, also over one you typed on the Credentials page.
- **Exa** is only called by `gbrain dedupe classes --exa` and `gbrain dedupe sample --exa`, after you turn on `dedupe.exa` and within its two caps ([web search](duplicate-people.md#web-search-exa)). If you stop the key during a run, no further search is sent.
- **GitHub** needs one more yes, for each source. Saving the key or switching it on lets no source read anything. `gbrain creds use github on --source <id>` asks GitHub which repositories the source would read, shows them, and asks you. Your yes counts for exactly that list.
- **A private repository that wasn't on the list isn't read,** also when it is added later, a public one turns private, another one takes over an allowed name, or you replace the key with one that sees more. Run the command again to see it and decide. Public repositories the source covers are read without asking again.
- **Only sources on the default `GH_TOKEN` can use the saved key,** and only while that variable is empty. A source with a GitHub App or its own `--token-env` keeps it.
- **To stop one source,** run `gbrain creds use github off --source <id>`. What it read before stays in the brain. If you switch off or remove the key itself, every source needs your yes again, and so does a new source with the name of one you removed.

### Fail-closed custody rules

1. **No secrets on the command line:** positional secret arguments and unknown flags are rejected immediately with exit code `2` and `nothing stored`, without echoing the rejected value.
2. **No interactive TTY hangs:** `--stdin` on an interactive TTY is refused before reading stdin (exit `2`, `creds_stdin_tty`).
3. **No blank, control-character, invalid-UTF-8, or multi-line values:** unset `--from-env` variables exit `2` with `creds_env_missing` (without echoing the supplied name, preventing accidental secret echo); empty, whitespace-only, tab/control-character, or multi-line values exit `2` with `creds_secret_empty`; invalid UTF-8 bytes on `--stdin` exit `2` with `creds_input_invalid`. Nothing is written.
4. **Compare-and-swap (CAS) generation writes:** `creds set` requires an atomic `GrantVault` backend (`commitGrant()`), refusing non-CAS backends and surfacing `vault_generation_changed` if a concurrent writer raced the same id.
5. **Redacted metadata with zero migrations:** `mutating`, `offline_capable`, `label`, and `grant_generation` live inside the existing `meta` JSON object on both `FileVaultBackend` and hosted `EngineVaultBackend` and are exposed through `redactEntry()` without ever serializing secret fields.
6. **Kept out of Git:** every save writes the same `.gitignore` as `gbrain init` into `~/.gbrain`, and refuses with `vault_tracked_by_git` when Git would still commit the file or can't say. If a key was committed before you turned encryption on, the old commit still holds it in readable form. GBrain doesn't change Git's history. Replace such a key at its service; `gbrain custody doctor` tells you when your Git has such commits.
7. **Scrubbed internal traces:** unexpected internal failures are wrapped as `creds_internal`, scrubbed against sensitive runtime values and common token shapes, and written best-effort to a `0600` trace file under `~/.gbrain/creds/logs/`.

## Run a program with a saved key

**Say to your agent:** *"This script needs my OpenAI key. Run it with the one GBrain has."*

```bash
gbrain creds run --env OPENAI_API_KEY=openai -- python summarize.py
gbrain creds run --env STRIPE_KEY=stripe:live --env EXA_API_KEY=exa -- ./report.sh --month 12
```

Agents and scripts don't need a key of their own this way, in a file or in a chat. `openai` means `openai:default`, and `gbrain creds list` shows every name. Everything after `--` is the program's. It gets your input, and its output, exit code and signals are its own.

- **It never starts without its key.** If a key isn't saved, GBrain says which one and how to add it. The program never starts with an empty variable.
- **Only saved API keys.** Google and other sign-ins, website logins, expired keys, 1Password's own tokens, and the recovery key or a backup of the encrypted credentials are refused.
- **A key of OpenAI, Anthropic, Gemini, Voyage, Exa or GitHub has to be switched on.** If its owner stopped it, `gbrain creds use openai on` switches it on again, and GBrain may then use it too.
- **Only on this computer.** No web call and no MCP tool starts it, so an agent that reaches your brain over the network can't.
- **Nothing is asked from 1Password.** A key that [comes from there](onepassword-sync.md) is given from the saved copy. Each start takes the key as it is then; a program that is running keeps the one it got.

**What it can't promise:** the program has the key and can print it, save it or send it somewhere. So start only programs you trust with it, and never `env` or `printenv`. Anyone who can run programs as you on this computer can get a saved key this way, as they can from the file itself.

<a id="encryption"></a>
## Encryption

**Say to your agent:** *"Are my saved keys encrypted, and what do I have to do for it?"* (runs `gbrain custody doctor` and `gbrain custody status`)

Out of the box `credentials.json` is a readable file that only your account can open. **To encrypt it, set up [encrypted credentials](credential-custody.md#set-up) once and confirm the recovery key,** at a terminal or [on the dashboard](../mcp/ADMIN.md#set-up-encryption-on-the-dashboard). At that moment GBrain encrypts the saved keys too, and keeps them encrypted from then on. The sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage [move in with them](#connector-sign-ins). A running server keeps working. If you confirmed a recovery key before GBrain could do this, the next save encrypts them, or run `gbrain creds encrypt` now. Then [make a new backup](credential-custody.md#back-up) of the encrypted store, because older ones lack the key of this file. With storage set up, GBrain does that itself, and tries again with the next save if it fails. `gbrain custody doctor` names the key while no backup has it.

- **Nothing to type afterwards.** GBrain opens the file with this computer's machine key, which is outside `~/.gbrain`. So a copy of the `.gbrain` folder no longer gives anyone your keys.
- **It doesn't protect against a program that runs as you,** because that can read the machine key too. Older copies of the file stay readable.
- **GBrain never encrypts before a recovery key is confirmed.** Without one, a lost machine key would lose every saved key. On Windows itself `gbrain custody` doesn't work yet, so the file stays readable there; it works in WSL.
- **`used-provider-keys.json` stays readable.** It holds provider names and dates, no key.

**Before you go back to an older GBrain,** run `gbrain creds decrypt`. An older version refuses the encrypted file and changes nothing in it. `decrypt` writes the file back as it was, and the sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage into the files an older version reads, so you don't have to sign in again. All of them stay readable until you run `gbrain creds encrypt`. It refuses where Git would commit the readable file.

<a id="connector-sign-ins"></a>
### Sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage

Without encryption, each is a readable file in `~/.gbrain/connectors/`. Once encryption is on, GBrain saves them in the encrypted file, as `slack:default` for example. It moves the ones you already had by itself: when you turn encryption on, after an update and when the server starts. You don't sign in again.

- **The readable file goes only after the encrypted sign-in has worked.** GBrain writes it encrypted, reads it back and compares it, and then tries it with the service. Until that has worked, both exist and GBrain uses the same sign-in from either. For iMessage the next sync, attachment read or Apple Contacts sync with that token is the try.
- **What is still readable is named** by `gbrain custody doctor` and on the dashboard, with the reason. GBrain never deletes a file it can't read as a sign-in, a copy you made yourself, or an old file that was put back later.
- **A file that is only a link stays.** If `~/.gbrain/connectors/slack.json` is a link to a file that another program keeps, for example, GBrain neither encrypts nor removes it, and a new key written there is used. `gbrain custody doctor` names the real file, which stays readable.
- **A key you saved yourself under the same name stays.** If you ran `gbrain creds set slack`, for example, GBrain reads Slack with that key. Signing in refuses and names it, and `gbrain connectors logout slack` leaves it and says so. `gbrain creds remove slack:default` removes it, and on the dashboard you can replace or remove it.
- **A setting that names the old file keeps working.** An Apple Contacts source whose token file is `~/.gbrain/connectors/imessage.json` gets the token from the encrypted file.
- **A connected service with the same name keeps its login.** If `gbrain services login slack --account default` saved one, the Slack sign-in stays readable, and `gbrain custody doctor` says how to give the service's login another name.
- **If you went back to an older GBrain without `gbrain creds decrypt`,** it shows these services as not connected. Nothing is lost: they are there again with the newer version, or run `decrypt` with the newer one first.

**Not covered: what another program keeps for itself.** GBrain can't encrypt the sign-in of a program it reads from, such as the Signal app, the browser or the AWS command line, because that program has to read it. Keys in `config.json` and in environment variables stay readable too.

**When the machine key is lost,** saved keys can't be read and nothing is written over them. Run `gbrain custody machine-key new` with your recovery key, and they work again. In a container, an update empties every folder that isn't on a volume, so the machine key needs a place that stays.

<a id="machine-key-from-the-host"></a>
**A host that has secret files can keep the machine key.** Then a copy or a backup of your data disk doesn't open the saved keys, and each update finds the key again. It still doesn't protect against a program that runs on the server as the same user.

This is worth it when your host keeps secrets apart from the disk and its copies, and no other keys lie readable on that disk, such as in a `.env` file. Otherwise leave the machine key where it is: whoever gets a copy of the disk has those other keys anyway.

1. Make a key: `gbrain custody machine-key make --out /dev/shm/gbrain-machine-key`. It prints no key and changes nothing else.
2. Give that one line to your host as a secret file, for example `/etc/secrets/gbrain-machine-key`, and delete the first file. Hosts usually add a secret file with the next deploy.
3. Check that the file is there. Then set up encryption and name that path as the machine key: on the dashboard, or with `gbrain custody init --machine-key /etc/secrets/gbrain-machine-key`. If encryption is on already, run `gbrain custody machine-key new --machine-key /etc/secrets/gbrain-machine-key` instead.

**Moving to it later needs no recovery key,** as long as the machine key in use works and the new file is there. Everything is encrypted again for the new key, and the saved keys also get a new key of their own. So a copy of the disk from before the move, with the old key in it, opens what was saved until then but nothing later. The store keeps the file's earlier keys, encrypted, so you can still put back an older copy of `credentials.json`. The recovery key stays the same. GBrain leaves the old key file where it is and names it; delete it when your saved sign-ins work. Make a new `gbrain custody backup` after the move.

GBrain uses a key file that is there already and never writes over it. On a disk that is mounted read-only, it may belong to root, be a link and be readable by others. Anywhere else it has to be a private file (0600) of the user that runs GBrain. **On a new server,** copy the data disk and put the same secret file in place. Without the secret file, `gbrain custody machine-key new` opens everything with the recovery key alone.

**On another computer** you need the vault file, a [custody backup](credential-custody.md#back-up) made after the encryption, and the recovery key:

1. Put `credentials.json` into `~/.gbrain`. A [PGLite backup](in-agent-setup.md#6-back-up-the-complete-local-database) brings it along when it is encrypted, and leaves it out when it isn't; look at its list of what it left out. **A Postgres brain has no such backup, so copy the file with the other files of the server.**
2. Run `gbrain custody restore <custody backup>`, and again with the options it prints.
3. Run `gbrain custody accept saved-keys --bundle-sha256 <the saved SHA-256>`. Run it again in a terminal with `--apply --expect <hash>`, and type yes. Until you do, the saved keys stay closed, also when you restore on the computer that made the backup. After it, they are as on the day of the backup: a key you have removed or switched off since then is back.

The key of the file is in the encrypted store under the name `saved-keys`. `gbrain custody` refuses to replace it, or to remove it while the file is encrypted.

## Checking readiness (`gbrain creds status`)

```bash
# All stored credentials
gbrain creds status --json

# Filter by provider
gbrain creds status --provider exa --json

# Probe specific credential IDs (absent IDs appear with readiness: "missing")
gbrain creds status --ids exa:default,google:alice@example.com,missing:default --json
```

`gbrain creds status --json` reads only redacted vault metadata and returns:

```json
{
  "ok": true,
  "authoritative": true,
  "checked_at": "2026-12-07T20:00:00.000Z",
  "credentials": {
    "exa:default": {
      "id": "exa:default",
      "provider": "exa",
      "account": "default",
      "kind": "api_key",
      "scopes": ["search"],
      "grant_generation": 1,
      "mutating": false,
      "offline_capable": true,
      "readiness": "ready"
    },
    "missing:default": {
      "id": "missing:default",
      "provider": "missing",
      "account": "default",
      "kind": null,
      "scopes": [],
      "grant_generation": 0,
      "mutating": false,
      "offline_capable": false,
      "readiness": "missing"
    }
  }
}
```

Readiness values:

- `ready` — present in the vault with no elapsed expiry (or an OAuth2 grant with a stored refresh capability whose short-lived access token refreshes on demand).
- `expired` — present in the vault with an elapsed `expiry` and no refresh capability.
- `missing` — requested via `--ids` and not present in the vault.

## Error codes

<a id="creds_env_missing"></a>
### `creds_env_missing`

- **Exit code:** `2`
- **Meaning:** The environment variable named by `--from-env <VAR>` is not set in this process; nothing stored.
- **Fix:** Export a non-empty value into the named variable and re-run the same `gbrain creds set` command, or pipe the value with `--stdin`.

<a id="creds_secret_empty"></a>
### `creds_secret_empty`

- **Exit code:** `2`
- **Meaning:** The value read from `--from-env` or `--stdin` is empty, whitespace-only, multi-line, or contains control characters; nothing stored.
- **Fix:** Supply a single-line non-empty secret via `--from-env <VAR>` or piped `--stdin` and re-run the same `gbrain creds set` command.

<a id="creds_stdin_tty"></a>
### `creds_stdin_tty`

- **Exit code:** `2`
- **Meaning:** `gbrain creds set --stdin` was run on an interactive TTY and refused before blocking; nothing stored.
- **Fix:** Pipe the value into the same command (`printf '%s' "$VAR" | gbrain creds set <provider> --account <account> --stdin`) or use `--from-env <VAR>`.

<a id="creds_input_invalid"></a>
### `creds_input_invalid`

- **Exit code:** `2`
- **Meaning:** Invalid arguments for `gbrain creds set` or `gbrain creds status` (missing or conflicting `--from-env`/`--stdin`, unexpected positional argument, unknown flag, invalid provider slug, unsupported `--kind`, or mutually exclusive `--provider` and `--ids`); nothing stored.
- **Fix:** Run `gbrain creds set --help` or `gbrain creds status --help` and re-run with valid flags.

<a id="creds_already_exists"></a>
### `creds_already_exists`

- **Exit code:** `2`
- **Meaning:** A credential already exists for `<provider>:<account>` and `--replace` was not passed; nothing stored.
- **Fix:** Re-run the same command with `--replace`, and with `--account` if you used it, because without it the command writes `<provider>:default`. It overwrites the stored credential, bumps `grant_generation`, and revokes synced device copies on next sync.

<a id="vault_tracked_by_git"></a>
### `vault_tracked_by_git`

- **Exit code:** `2`
- **Meaning:** The GBrain folder is inside a Git checkout, and Git already tracks the credential file or would add it. The next commit or push would publish the secret, so nothing was stored.
- **Fix:** In the folder named in the error, run `git rm --cached` on the file, cover it with a `.gitignore`, commit, then save again. If the error says Git could not answer, run `git status` there and fix what it reports, for example a checkout that belongs to another user. If the file was ever pushed, replace every key in it at its provider: removing it from Git now doesn't remove it from the history.

<a id="vault_key_unavailable"></a>
### `vault_key_unavailable`

- **Exit code:** `1`
- **Meaning:** The saved keys are encrypted, and GBrain can't open them. The machine key is missing or another one, a restored key hasn't been accepted yet, or the file is damaged. The error says which. Nothing was changed, and no save writes over the file.
- **Fix:** Run `gbrain custody doctor`. With a lost machine key, run `gbrain custody machine-key new` and enter the recovery key. On another computer, [restore and accept the key](#encryption). With a damaged file, put back a copy of `credentials.json`; every copy since the encryption opens with the same key.

<a id="vault_recovery_unconfirmed"></a>
### `vault_recovery_unconfirmed`

- **Exit code:** `2`
- **Meaning:** `gbrain creds encrypt` refused, because no recovery key is confirmed. Without one, a lost machine key would make every saved key unreadable for good.
- **Fix:** [Set up encrypted credentials](credential-custody.md#set-up) and confirm the recovery key from a saved copy. That encrypts the saved keys too.

<a id="creds_key_missing"></a>
### `creds_key_missing`

- **Exit code:** `2`
- **Meaning:** `gbrain creds run` didn't start the program, because a key it should get isn't saved, or went out of use when its item in 1Password did.
- **Fix:** The error names the key and the command that adds it or brings it back. `gbrain creds list` shows the names of the saved keys.

<a id="creds_key_refused"></a>
### `creds_key_refused`

- **Exit code:** `3`
- **Meaning:** `gbrain creds run` didn't start the program, because what it asked for isn't an API key, has expired, or isn't switched on.
- **Fix:** Ask the owner. For a key that is switched off, they run `gbrain creds use <provider> on`. A sign-in or login is never given to a program this way; use the command of that service.

<a id="creds_internal"></a>
### `creds_internal`

- **Exit code:** `1`
- **Meaning:** An unexpected internal error occurred while reading or writing the credential vault. All output and any trace file written under `~/.gbrain/creds/logs/` (mode `0600`) are scrubbed so raw secret values never leak.
- **Fix:** Inspect the scrubbed trace file if present, verify `0600` permissions on `~/.gbrain/credentials.json`, and re-run `gbrain creds status --json`.

<a id="vault_generation_changed"></a>
### `vault_generation_changed`

- **Exit code:** `1`
- **Meaning:** Another process modified or removed the same credential while this write was in flight, so the compare-and-swap commit refused instead of clobbering the newer state.
- **Fix:** Inspect `gbrain creds status --json` and re-run the same `gbrain creds set` command (with `--replace` if overwriting).

<a id="vault_lock_busy"></a>
### `vault_lock_busy`

- **Exit code:** `1`
- **Meaning:** Another gbrain process held `~/.gbrain/credentials.json.lock` for the full wait window, or took it over while this save was paused for more than a minute, for example because the computer slept. gbrain never writes unlocked, so nothing was changed.
- **Fix:** Run the command again after the other process finishes, or check for a stuck gbrain process.
