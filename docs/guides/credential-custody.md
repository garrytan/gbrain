# Encrypted credentials

`gbrain custody` keeps an SSH private key, an `rclone` configuration or any other small secret file encrypted on your
machine, and makes backups of it that open on another machine with one key that you keep.

```bash
gbrain custody init --recovery-out /run/user/$(id -u)/gbrain-recovery.key
gbrain custody put deploy-key --type ssh_private_key --from-file ~/.ssh/deploy_key
gbrain custody backup --out ~/gbrain-credentials.age
```

It needs no account, no server and no brain. Nothing leaves your machine unless you set up storage or copy a file yourself.
It is separate from [`gbrain creds`](credential-vault.md), which holds sign-ins that gbrain itself renews, and from the
[secret store](secret-store.md), which holds text that gbrain redacted from pages.

## The two keys

| Key | Where it is | What it opens |
|---|---|---|
| **Recovery key**, one line | Written once, to the file you name. You keep it, away from this machine | Every credential and every backup |
| **Machine key**, one line | `~/.config/gbrain-machine-key/`, readable only by you | This machine's credentials. No backup |

The encrypted files are in `~/.gbrain/creds/` and `~/.gbrain/custody/`. Neither key is ever put there, in a backup, in a
log or on the screen.

- **If you lose the recovery key and this machine, your backups can't be opened.** Nobody can reset it. Keep two copies.
- **Anyone who has the recovery key and one of your backups can read everything in it.**
- A copy of `.gbrain` alone opens nothing. **A copy of your whole home folder also holds the machine key, so it can open
  the credentials**, and it holds your ordinary key files anyway. If your machine backup copies more than `.gbrain`, put
  the machine key somewhere that it doesn't copy: `gbrain custody init --machine-key <path>`.

## Set up

1. **Make the keys.** On Linux, `/run/user/<your id>/` is in memory, so no machine backup copies it:

   ```bash
   gbrain custody init --recovery-out /run/user/$(id -u)/gbrain-recovery.key
   ```

   Where that folder doesn't exist, such as on macOS or in a container, name a file that your machine backup doesn't
   copy, for example `/tmp/gbrain-recovery.key`, and remove it as soon as you've saved the key.

2. **Save the line in that file in two places away from this machine:** a printed page, a USB drive, another computer or
   a password manager. Write the recovery id (`rk_…`) next to it. Never save it inside a backup that also holds
   `.gbrain`, and never on a machine that keeps your backup files.

3. **Check each saved copy** by reading it back from where you saved it. From another computer:

   ```bash
   ssh keyhost cat gbrain-recovery.key | gbrain custody recovery confirm --recovery-key-stdin
   ```

   For a printed copy, run `gbrain custody recovery confirm` in a terminal and type it. It doesn't show.

4. **Delete the first file, then check one saved copy once more.** gbrain says the key is confirmed only when no copy of it
   that gbrain knows about is still on this machine.

## Store a credential

```bash
gbrain custody put deploy-key --type ssh_private_key --from-file ~/.ssh/deploy_key
gbrain custody put cloud --type rclone_config --remote backup --from-file ~/.config/rclone/rclone.conf
some-command | gbrain custody put api-token --type secret_file --stdin
```

- The bytes are kept exactly, final newline included. Limits: 64 KiB for an SSH key, 1 MiB for the other types.
- A public key, a certificate or a damaged SSH key is refused. A key with a passphrase keeps its passphrase.
- **The original file isn't changed or deleted, and programs keep reading it.** It is still readable as it is today.
- If the file is inside a folder that gbrain imports as pages, its text may already be a page. Encrypting a copy doesn't
  change that. gbrain warns you.
- `put --replace` keeps the version before it. gbrain refuses to drop a version that no proven backup holds unless you
  add `--accept-loss`.
- Never type a secret as part of a command. gbrain refuses it without repeating it, but your shell history keeps it.

`gbrain custody list` shows what is stored. `gbrain custody get deploy-key --out <new file>` writes one to a private file.
It asks you at the terminal first, or takes the recovery key.

## Back up

**To a file that you move yourself:**

```bash
gbrain custody backup --out ~/gbrain-credentials.age
```

Save the SHA-256 that it prints next to your recovery key. It proves later that a backup is the one you made. gbrain
can't see where you put the file, so it never counts it as protection.

**To storage that gbrain is set up to use:** when `storage` is configured in `~/.gbrain/config.json`, every change
uploads a new encrypted backup by itself. `gbrain custody auto-backup off` stops that, and
`gbrain custody backup --to-storage` makes one now.

A credential counts as **protected** only when all of these are true: a backup in storage away from this machine holds
that exact version, your saved recovery key is confirmed, and a complete trial restore with that key succeeded. Run
`gbrain custody recovery confirm` again after the first upload to do the trial. `gbrain custody status` shows what is
missing.

**These backups hold credentials only.** Pages and facts need [their own backup](in-agent-setup.md#6-back-up-the-complete-local-database).
No gbrain command tells you that a machine is safe to erase. Restore both on another machine and check them first.

## Restore on another machine

You need gbrain ([install it](../../INSTALL_FOR_AGENTS.md#step-1-install-gbrain)), the backup, and the recovery key. No
brain is needed.

1. **Look first.** This changes nothing. Leave out `--recovery-key-file` to be asked for the key instead:

   ```bash
   gbrain custody restore gbrain-credentials.age --recovery-key-file /path/to/gbrain-recovery.key --bundle-sha256 <the saved SHA-256>
   ```

   From storage, first set up the same storage, then use `gbrain custody backup --list` and
   `restore --from-storage <object>`.

2. **Restore.** Run the same command again with the options that the preview printed: `--apply --expect <hash>`. This
   machine gets its own new machine key.

3. **Write out what you need:**

   ```bash
   gbrain custody get deploy-key --recovery-key-file /path/to/gbrain-recovery.key --out ~/.ssh/deploy_key
   ```

   The file is private (0600), and an existing file is never replaced unless you add `--replace`.
   `restore --write-files <new folder>` writes them all into one new folder instead.

4. **Remove the recovery key file from this machine**, and check a saved copy as in the set-up steps.

**Without `--bundle-sha256`, the credentials are restored but stay inactive.** Someone who copied your machine's record and
key could have made a false backup, and gbrain can't tell. `gbrain custody accept <name>` shows what it knows about each
one. Accept with the saved hash, with an SSH key's fingerprint, or with `--owner-checked` when you checked it yourself.

A name that is already used here with different content stops the whole restore, and nothing is written. Restore the others
with `--only name,name`.

## When something is lost or leaked

| What happened | What to do |
|---|---|
| The machine key is lost | `gbrain custody machine-key new --recovery-key-file <file>`. Everything opens again |
| The recovery key is lost, the machine still works | `gbrain custody recovery rotate --recovery-out <file>` at a terminal, then back up. **Older backups still need the old key** |
| Both are lost | Nothing opens. Make new credentials. `gbrain custody init --start-over` begins again and keeps the old files |
| Someone else may have the recovery key | Rotate it, back up, delete older backups, and **replace the credentials themselves**. The old key still opens every old backup |
| Someone else may have the machine key | `machine-key new`, then `recovery rotate`, and replace the credentials themselves |
| A credential file is damaged | Keep this machine and every backup. Try `get --previous`, then an older backup |

After rotating, keep the old key until the new one is confirmed, a restore with it has succeeded, and you need no older
backup.

## Open a backup without gbrain

Backups and credential files are ordinary [age](https://github.com/FiloSottile/age/releases) files. Use age 1.3 or later.
The version in Ubuntu 24.04 is too old. **The output is the secret,** so write it to a private folder and never to the
screen. This skips gbrain's check of who made the backup.

```bash
umask 077; mkdir -p /dev/shm/open && cd /dev/shm/open
age -d -i /path/to/gbrain-recovery.key -o bundle.txt ~/gbrain-credentials.age
tail -n +2 bundle.txt | jq -r '.entries[] | select(.id == "deploy-key" and .role == "current") | .sealed_b64' | base64 -d > one.age
age -d -i /path/to/gbrain-recovery.key -o one.txt one.age
```

`one.txt` has one line for gbrain and then a short YAML file. If it has `value_base64`, this gives the exact bytes:

```bash
sed -n 's/^value_base64: //p' one.txt | base64 -d > deploy_key
```

If it has `value: |`, the text below it is the value, with two spaces before each line. `value: |-` means that the
original had no newline at the end. Delete the folder when you're done.

## What it does not protect against

- **A program that runs as you.** It can read your machine key, your ordinary key files and this folder. Encryption helps
  when a copy of the files leaves the machine, not against software on it.
- **The original file.** Until you remove it, it is as readable as before.
- **Your names.** Credential names, sizes, dates and file paths can be read in `~/.gbrain/custody/state.json`. Don't put a
  secret in a name.
- **A copy made during a change.** A backup program that copies `.gbrain` file by file while gbrain writes can catch the
  older version and miss the newest one. Its next run has both.
- **A deleted file.** Deleting a file doesn't wipe the disk.

Agents connected over MCP can't use any of this. There is no MCP tool for it, and a member with restricted access is
refused.

## Checks and errors

`gbrain custody doctor` names every problem and one safe next step, and `gbrain doctor` shows a count. Every command takes
`--json`, and every error has a `code`, what `changed`, and a `fix`: see the [error codes](error-codes.md).
