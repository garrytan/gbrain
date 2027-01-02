# Keys from 1Password

Save an API key in one 1Password vault, on your phone or computer, and GBrain uses it. Change it there, and GBrain follows. You never paste a key into GBrain again.

GBrain reads one vault and nothing else, and takes only the items you tag for it. It writes nothing to 1Password until you [pick keys that should go there too](#send-keys-to-1password).

**Say to your agent:** *"Which keys would GBrain take from 1Password?"* (runs `gbrain creds 1password preview`)

**Say to your agent:** *"I just changed a key in 1Password. Get it now."* (runs `gbrain creds 1password sync`)

**Say to your agent:** *"This script needs my OpenAI key. Run it with the one GBrain has."* (runs `gbrain creds run --env OPENAI_API_KEY=openai -- <command>`)

**Never paste the token or a key into a chat.** Your agent never needs to see either one.

## Before you start: where the keys are saved

GBrain keeps a copy of each key on its own computer, so it works when 1Password can't be reached.

**As long as encryption is off, those copies and the token are readable text in a file** (`~/.gbrain/credentials.json`) that only that computer's user account may open. GBrain says so before you enter the token. To encrypt them, [set up `gbrain custody`](credential-custody.md) first. That also encrypts the keys that are there already.

## Set it up

You do this once. You need a 1Password account that may create service accounts and a computer with a browser.

1. **Make a vault of its own in 1Password,** such as "GBrain". 1Password lets no service account into its built-in vaults (Personal, Private, Employee or the default Shared one).
2. **Make a service account** on 1password.com: **Developer > Directory**, then **Other** under "Infrastructure Secrets Management", then **Create a Service Account** ([1Password's steps](https://developer.1password.com/docs/service-accounts/get-started/#create-a-service-account)). Give it only that vault. Permission to read items is enough; choose "Read & write" only if you also want to [send keys to 1Password](#send-keys-to-1password). Neither can be changed later; you'd make a new service account.
3. **Copy its token.** It begins with `ops_`, and 1Password shows it only once. Save it in 1Password, in another vault.
4. **Hand it to GBrain,** in a terminal on GBrain's computer. On a Mac with the token on the clipboard:

   ```bash
   pbpaste | gbrain creds 1password connect --stdin
   ```

   If the service account opens several vaults, GBrain lists them. Name one: `--vault GBrain`. No key comes in yet; you see what would happen.
5. **Start it:**

   ```bash
   gbrain creds 1password sync
   ```

From then on GBrain looks every hour by itself, as long as `gbrain serve` or `gbrain autopilot` runs. To get a change at once, run `sync` again.

## Keep the token in a file of your host

Many hosts can put a secret into a file that only your program reads, such as `/etc/secrets/onepassword-token`. GBrain can take the token from there, so that none is saved with the keys.

This is worth it when your host has such a place for secrets and no other readable key or token lies on GBrain's disk. Otherwise a copy of that disk gives away the others all the same, and the token can stay where it is.

1. Make the secret file at your host. Put only the token in it. In a folder of your own, run `chmod 600` on it; on a disk that the host mounts read-only, its permissions don't matter.
2. On that computer, run this with the whole path:

   ```bash
   gbrain creds 1password connect --token-file /etc/secrets/onepassword-token
   ```

It works the same for a new connection and for one that is already there. GBrain first reads the file, opens the vault with its token and lists the items once. A token for another vault, or one that doesn't work, changes nothing. Only then is the saved token removed from `credentials.json`; every key, and the hourly sync, goes on as before.

To check it: `gbrain creds 1password status` names the file, and `gbrain creds 1password test` opens the vault with its token.

GBrain reads the file each time. To change the token, change the file. If the file is missing or wrong after a new deploy, `status` and `gbrain doctor` say so, every key stays in use as it was, and the sync goes on within an hour of the file being back. GBrain doesn't go back to an older token.

Copies and backups of `credentials.json` from before the move still have the old token, and a disk can keep what was deleted. If that matters, make a new service account for the same vault, put its token in the file, and delete the old account in 1Password. If you go back to a GBrain older than 0.60.898.0, leave the token in the file. That one says 1Password isn't connected and syncs nothing; every key stays, and the sync goes on once you update again.

To save the token in GBrain again: `gbrain creds 1password connect --stdin`.

## Give GBrain a key

1. In 1Password, make an item of the type **API Credential** and put the key in the field **credential**. A **Password** item works too.
2. Put it in the GBrain vault.
3. Add a tag. On the phone: open the item, **Edit**, **Add tag**, type the tag, **Save**.

| Tag | What GBrain uses the key for |
|---|---|
| `gbrain/openai` | OpenAI |
| `gbrain/anthropic` | Anthropic |
| `gbrain/gemini` | Google Gemini |
| `gbrain/voyage` | Voyage |
| `gbrain/exa` | Exa's web search |
| `gbrain/github` | GitHub sources (each one still needs your yes: `gbrain creds use github on --source <id>`) |
| `gbrain/weather`, or another name | Nothing in GBrain itself. It is saved as `weather:default` for [programs you start with it](#give-a-key-to-a-script-or-an-agent) |
| `gbrain/openai/work` | A second key, saved as `openai:work`. GBrain itself uses only the first kind |

A sync doesn't open an item without one of these tags, whatever other tags it has. `gbrain creds 1password preview` says how many there are. If you take the tag off later, GBrain has read that key already; make a new one at the service if it shouldn't have it.

The tag is your permission: GBrain calls that service with the key from then on, background jobs included, within your spending limits. `gbrain creds use openai off` stops that and keeps the key.

A key in the environment (such as `OPENAI_API_KEY`) or in `config.json` still goes first.

**What never comes in,** whatever its tag: cards, logins, notes, 1Password's own service account tokens, and the [recovery key](credential-custody.md) of GBrain's encrypted credentials or a backup of them. A sync doesn't open an item without a GBrain tag. GBrain sees only what 1Password's list shows, such as its name.

## Give a key to a script or an agent

```bash
gbrain creds run --env OPENAI_API_KEY=openai -- python summarize.py
```

The script finds the key in `OPENAI_API_KEY`. It comes from GBrain's saved copy, so 1Password is asked nothing, however often you run it, and a new key from 1Password is there from the next start. **Use this instead of `op run` or `op read`:** with a service account, each of those counts against your account's [daily limit](#limits-of-1password), and ten agents that do it all day can use it up.

It gives out only saved API keys, never the 1Password token. The program can print the key it gets, so agents use it for a program that needs one, never with `env` or `printenv`. [All about it](credential-vault.md#run-a-program-with-a-saved-key).

## What GBrain does with a change

| In 1Password | In GBrain |
|---|---|
| **You change a key** | GBrain first asks the service whether it accepts the new one, with a call that costs nothing. Only then does it replace the old one |
| **The new key is wrong** | GBrain keeps the old one, says which key is refused, and tries again after 1, 2, 4 hours and so on, later once a day. A changed item is read at the next sync, and `sync` tries each one at once |
| **The service can't be reached** | GBrain keeps the old key and tries again by itself, at least every six hours |
| **GBrain can't try keys for that service** | It takes the key and says "not tried" |
| **You delete the item, archive it or remove its tag** | GBrain stops using the key. Another key for the same service, such as one in the environment, is used as always. An older one never comes back by itself |
| **You mistype a tag** (`gbrain/opnai`) | Nothing comes in, and the status says "Did you mean gbrain/openai?" |
| **1Password is down, the token is revoked or the vault is gone** | Nothing changes. GBrain goes on with what it has and says what is wrong |

**A key you set in GBrain by hand** is never changed or removed by the sync. If an item has the same name, the status shows both. To use the one in 1Password, remove the other one: `gbrain creds remove openai:default`.

**A key you remove in GBrain** stays out, until you change its item in 1Password. Its item stays there, unless you [picked the key to go there too](#send-keys-to-1password).

## Send keys to 1Password

This direction is off until you pick keys by name. First see what could go. Nothing is sent, and no key is shown:

```bash
gbrain creds 1password send
```

Then name the ones you want:

```bash
gbrain creds 1password send openai:default exa:default
```

Your pick is your yes for those keys only. Each gets an item in the vault, with the tag that belongs to it. If an API Credential or a Password has that tag already, GBrain uses that one and makes no second. **Agents: show the list and let the user pick. Never pick for them.**

The service account needs "Read & write" access to the vault. With a token that may only read, keys still come in, and the status says what the other direction needs. To change it, make a new service account for the same vault and connect again with its token.

| For a picked key | What happens at the next sync |
|---|---|
| **You change it in GBrain** | The key in its item changes. Everything else in the item stays. 1Password keeps the version before it in the item's history |
| **You change it in 1Password** | It comes in, as always |
| **You change it on both sides** | Nothing, on either side. The status says so, and you choose: `gbrain creds 1password keep openai:default --from gbrain`, or `--from 1password`. A GBrain key that loses is kept for 30 days |
| **You say which side counts** | That one does, also when only the other one changed. If it doesn't get through, both stay and the status asks you again. GBrain doesn't repeat your choice later, when one of them may be newer |
| **You remove it in GBrain** | Its item goes to 1Password's archive, where you can restore it ([not with a Connect server](#use-your-own-1password-connect-server)). The pick ends. To leave the item where it is, run `send --stop` for the key first, or before the next sync |
| **You delete or archive its item, or take the tag off** | GBrain stops using the key and keeps it for 30 days. The pick ends |
| **You change it in GBrain and delete its item** | Nothing. You choose with `keep`, as above |

These never go to 1Password: website logins, sign-ins such as Google's, keys that run out by themselves, the payment browser's key, 1Password's own tokens, and the recovery key or a backup of GBrain's encrypted credentials.

To stop it: `gbrain creds 1password send --stop openai:default`. The key stays on both sides. If the key that is there now was set in GBrain, it is your own again: whatever happens to its item, GBrain keeps the key. The status then says that it leaves the item alone, until you take the tag off. One that came from 1Password goes on following its item. Disconnecting does the same for every picked key.

A GBrain older than 0.60.898.0 that syncs with a token saved in it forgets what you picked. After you update again, run `gbrain creds 1password send` and pick the keys once more.

## See how it stands

```bash
gbrain creds 1password status
```

It shows when the last sync ran, each tagged item, what was skipped and why, and every key that is gone: since when, what stands still without it, and how to bring it back. `gbrain doctor` warns about the same things. None of them shows a key.

## Bring a deleted key back

GBrain keeps a deleted key for 30 days:

```bash
gbrain creds 1password restore openai:default
```

It is your own key after that, and the sync leaves it alone. If you had picked it to go to 1Password too, that ends, so that it isn't written over the key there. Or undo the deletion in 1Password (**Recently Deleted**, or add the tag again); then it goes on being synced.

## Stop it

```bash
gbrain creds 1password disconnect
```

GBrain forgets the token and stops looking. Every key stays, in GBrain and in 1Password. To end the token itself, delete the service account in 1Password, or the access token of your Connect server. If the token comes from `OP_CONNECT_TOKEN`, take that variable away first.

To change only the token, connect again with the new one, or change [its file](#keep-the-token-in-a-file-of-your-host).

After a disconnect, connecting starts afresh: every tagged item comes in at the next sync, also a key that you had removed in GBrain. `preview` shows which. What you picked to send is forgotten too; to go over to another vault and keep it, [move](#move-to-another-vault-or-1password-account).

## Move to another vault or 1Password account

Make the vault and its service account as in [Set it up](#set-it-up), then hand GBrain the new token with `--move`:

```bash
pbpaste | gbrain creds 1password connect --stdin --move
gbrain creds 1password sync
```

**Every key stays in use, and so does every pick.** Nothing is deleted in the old vault. Nothing runs by itself until you start the first sync, so you can look at `preview` first.

| In the new vault | What happens to a key from the old one |
|---|---|
| **An item with its tag and the same key** | GBrain follows that item from now on |
| **An item with its tag and another key** | Nothing. You choose: `gbrain creds 1password keep openai:default --from 1password`, or `--from gbrain`. A GBrain key that loses is kept for 30 days |
| **Two items with its tag** | Nothing, until only one has the tag |
| **No item** | GBrain goes on using it and the status says so. One you had picked gets an item there; to send another: `gbrain creds 1password send openai:default` |

## Use your own 1Password Connect server

**You don't need this for normal use.** GBrain asks 1Password only when it syncs, about once an hour, and stays far below the daily limit. Connect is worth it when other programs use up that limit, or when you bring in hundreds of keys. It is a server of 1Password's that you run yourself. It keeps its own encrypted copy of the vault, and GBrain asks that copy, so no daily limit counts.

It needs Docker. **GBrain installs neither Docker nor Connect.** Agents: offer it only where `docker info` already works on GBrain's computer.

1. **Make a Connect server** on 1password.com: **Developer > Directory**, then **Other** under "Infrastructure Secrets Management", then **Create a Connect server** ([1Password's steps](https://developer.1password.com/docs/connect/get-started/)). Give it only the vault for GBrain. You get a file, `1password-credentials.json`, and an access token. Let the token write only if you also [send keys to 1Password](#send-keys-to-1password).
2. **Start it.** Put the file into a folder of its own, next to 1Password's [`docker-compose.yaml`](https://i.1password.com/media/1password-connect/docker-compose.yaml), and run `docker compose up -d` there. With that example, everyone on your network can reach the server. To open it only to this computer, write `"127.0.0.1:8080:8080"` and `"127.0.0.1:8081:8080"` under `ports`.
3. **Hand GBrain its address and the token:**

   ```bash
   pbpaste | gbrain creds 1password connect --server http://localhost:8080 --stdin
   gbrain creds 1password sync
   ```

If `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` are set where GBrain runs, as for 1Password's own programs, `gbrain creds 1password connect` alone is enough. GBrain then saves no token, and these two go before any token it has saved.

**If a service account is connected already,** these steps go over to Connect with the same vault. Every key and every pick stays. Another vault needs [`--move`](#move-to-another-vault-or-1password-account). To go back, connect again with the service account's token and without `--server`, and take the two variables away.

Everything on this page works the same way, with these differences:

| With Connect | What is different |
|---|---|
| **The server is down** | Every key stays in use, and the status names the server. GBrain doesn't ask 1Password some other way; it goes on when the server is back |
| **You change or add an item in 1Password** | The server can take a little while to get it. Until then GBrain sees the old one, and never puts an older key in place of a newer one |
| **You remove a picked key in GBrain** | Its item stays in 1Password, because a Connect server can only delete for good. If you don't need it, delete it there yourself |
| **The item has a file or an unusual field** | GBrain reads its key but doesn't write to it, so that nothing else in it gets lost |

Use `http` only for a server on the same computer or in your own private network, because it sends the token and the keys readable. For anything else, [give the server a certificate](https://developer.1password.com/docs/connect/connect-server-configuration/) and use `https`.

## Who can change what GBrain uses

**Everyone who may edit that vault can change which key GBrain uses.** Someone could put in a key of their own account and then see there what GBrain sends. Keep the vault to people you trust with your brain. They can't replace a key you set by hand, your Google sign-in, or anything that didn't come from the vault.

Everyone who can open that vault can read the keys you send there. Somebody who takes the token can read that one vault, and change it if the token may write, until you delete the service account or the access token.

**If the recovery key of your encrypted credentials and a backup of them are in that vault, whoever can read the vault can also open the encrypted keys.** That goes for the token too.

## Limits of 1Password

1Password allows personal and Families accounts 1,000 requests a day, Teams 5,000 and Business 50,000. That is for the whole account: every service account and every program that uses one counts ([1Password's list](https://developer.1password.com/docs/service-accounts/rate-limits/)). Writing is limited to 100 an hour for most accounts.

**Only the sync and the commands on this page ask 1Password.** Everything GBrain does with a key uses its saved copy, so a thousand calls cost nothing. A script of your own that asks 1Password, such as with `op`, counts against the same limit. Give it its key with [`gbrain creds run`](#give-a-key-to-a-script-or-an-agent) instead, and it asks nothing.

- **A quiet hour** signs in, lists the vault and its items, and opens none.
- **GBrain counts what it sends.** `gbrain creds 1password status` shows the requests of the last 24 hours and the items it opened. It can't show what is left, because 1Password doesn't tell programs. 1Password's own command does: `op service-account ratelimit`.
- **A big job pauses and goes on by itself.** Once GBrain has used 400 in 24 hours, a sync opens or writes only ten more, and the rest waits for the next ones. Each opened item counts as one, because 1Password doesn't say how it counts many in one request. What has come in is saved, and nothing is opened twice. Keys in use go first.
- **At 600 the hourly sync waits** until it is less. Every key stays in use, the status says so, and `sync` still works.
- **It writes at most 80 keys an hour.**

If the limit is reached all the same, GBrain keeps what came in before it, waits an hour, then longer, up to six hours.

With [your own Connect server](#use-your-own-1password-connect-server) none of this applies, and nothing waits.

## For programs and the dashboard

Every command takes `--json`. The same calls are on the web dashboard's API for the signed-in owner, under `/admin/api/v1/onepassword`: `GET` for the status, `POST` to `/connect`, `/test`, `/preview`, `/sync`, `/restore`, `/send`, `/keep` and `/disconnect`. In `/connect`, `move: true` is `--move` and `server` is `--server`. `via` in the status says whether GBrain asks 1Password or your Connect server. No answer has a key or the token in it. It works with every engine, the Rust engine included; the web API needs the PGLite or Postgres engine, which have the dashboard.

## Errors

<a id="onepassword_not_connected"></a>
**`onepassword_not_connected`.** GBrain has no token. [Set it up](#set-it-up).

<a id="onepassword_token_invalid"></a>
**`onepassword_token_invalid`.** 1Password, or your Connect server, refuses the token: it wasn't copied whole, it ran out, or the service account or access token was deleted or replaced. Connect again with a new token for the same vault. Every key stays meanwhile.

<a id="onepassword_token_file"></a>
**`onepassword_token_file`.** The token should come from [a file of your host](#keep-the-token-in-a-file-of-your-host), and that file is missing, holds something else, or other users may open it. The message names the file and what is wrong. Put it back at the same path, and the sync goes on by itself. Or save the token in GBrain: `gbrain creds 1password connect --stdin`. Every key stays meanwhile.

<a id="onepassword_rate_limited"></a>
**`onepassword_rate_limited`.** 1Password had too many requests from your account, perhaps from other programs. GBrain tries again by itself.

<a id="onepassword_unreachable"></a>
**`onepassword_unreachable`.** No connection, or 1Password or your Connect server is down. The message names the server if you use one: see there with `docker compose ps` whether both of its containers run. GBrain tries again by itself. If it stays, look at [1Password's status page](https://status.1password.com).

<a id="onepassword_vault_choice"></a>
**`onepassword_vault_choice`.** The token opens several vaults, or none with that name. Connect again with `--vault` and one of the names it lists.

<a id="onepassword_vault_other"></a>
**`onepassword_vault_other`.** Another vault is connected. To go over to this one and keep every key and pick, connect with `--move` ([more](#move-to-another-vault-or-1password-account)).

<a id="onepassword_vault_missing"></a>
**`onepassword_vault_missing`.** The token no longer opens the vault, or the vault was deleted. GBrain doesn't take that as "the keys are gone". Service accounts can't be given another vault later, so make a new one for the vault and connect with its token. With a Connect server, make an access token that opens the vault.

<a id="onepassword_vault_empty"></a>
**`onepassword_vault_empty`.** The vault came back empty although keys had come from it. That can be a mistake, so GBrain changes nothing. If you did empty it, say so: `gbrain creds 1password sync --vault-is-empty`.

<a id="onepassword_busy"></a>
**`onepassword_busy`.** Another sync is running. Try again in a minute.

<a id="onepassword_cannot_restore"></a>
**`onepassword_cannot_restore`.** No deleted key has that name, or another key has it now. `gbrain creds 1password status` lists what can come back.
