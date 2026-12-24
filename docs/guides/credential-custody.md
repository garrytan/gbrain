# Encrypted credentials

`gbrain custody` keeps an SSH private key, an `rclone` configuration or any other small secret file encrypted on your
machine, and makes backups of it that open on another machine with one key that you keep.

**Say to your agent:** *"Is every credential in my encrypted store backed up, and what is missing?"* (runs `gbrain custody status` and `gbrain custody doctor`)

**Say to your agent:** *"Make an encrypted backup of my stored credentials and tell me the SHA-256 to save"* (runs `gbrain custody backup --out <file>`)

**Never give your agent a secret or the recovery key in a message.** Run the commands that need one yourself, in a terminal.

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

2. **Save the line in that file in two places away from this machine:** a printed page, a password manager, another computer
   or [a USB drive](#a-copy-on-a-usb-drive). Write the recovery id (`rk_…`) next to it. Save a copy of [the script that opens a backup without
   gbrain](open-custody-backup.py) there too. Never save it inside a backup that also holds
   `.gbrain`, and never on a machine that keeps your backup files.

3. **Check each saved copy** by reading it back from where you saved it. From another computer:

   ```bash
   ssh keyhost cat gbrain-recovery.key | gbrain custody recovery confirm --recovery-key-stdin
   ```

   For a printed copy, run `gbrain custody recovery confirm` in a terminal and type it. It doesn't show.

4. **Delete the first file, then check one saved copy once more.** gbrain says the key is confirmed only when no copy of it
   that gbrain knows about is still on this machine.

### A copy on a USB drive

**gbrain writes a key only where a file can really be kept to your account.** Most USB drives can't do that: every user of a
computer can read what is on them. So `--recovery-out` refuses such a drive before it writes anything. The same holds for
Windows folders, network folders, a folder that a host shares into a container, and any disk on which a Mac ignores
who owns the files. gbrain trusts the disk that the system itself runs from. **On Windows itself gbrain can't check this
yet, so `gbrain custody` makes no store there.** It works in WSL, on the disk of WSL.

**Every folder on the way has to be one that no other user can change.** This holds for keys and for readable copies. So
gbrain also refuses a path below a folder that belongs to another user or that others can write to, and names that folder.
It looks at every link on the way too. A new file directly in `/tmp` works. For a new folder there, make it yourself first:
`mkdir -m 700 /tmp/mine`.
A volume that a whole group may change, as with `fsGroup` in Kubernetes, is refused, because gbrain can't see who else
is in that group. Its owner can run `chmod +t` on it. Then make your own folder there with `mkdir -m 700` and use that.

Write the key to this computer's own disk first, as above. Then use one of these for the drive:

- **An encrypted file, on any drive.** [age](https://github.com/FiloSottile/age/releases) asks for a passphrase, or makes one:

  ```bash
  age -p -o /path/to/usb/gbrain-recovery.key.age /tmp/gbrain-recovery.key
  ```

  Check it from the drive: `age -d /path/to/usb/gbrain-recovery.key.age | gbrain custody recovery confirm --recovery-key-stdin`.
  **This copy opens only with that passphrase.** Keep the passphrase somewhere else, and make your second copy one that
  doesn't need it.
- **An encrypted drive that keeps permissions:** LUKS with ext4 on Linux. On a Mac, an encrypted APFS drive, after
  `sudo diskutil enableOwnership /Volumes/<name>`. `--recovery-out` can write there directly.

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

### Change a credential

**One that exists only encrypted** opens in an editor, and is encrypted again when you save:

```bash
gbrain custody edit api-token
gbrain custody edit new-token --type secret_file    # makes a new one
```

A line `backup: false` in that text keeps the credential out of every backup, and `backup: true` brings it back in. While it is out, the only copy of it is on this machine, so `gbrain custody list` shows `backup: none` for it.

- **The open text is only in memory, never in a normal file.** A second gbrain process watches the editor. When the edit ends, also
  through a crash or a closed terminal, it stops everything that the editor started and deletes the text.
- It opens in `vim`, `nvim`, `nano` or terminal `emacs`, without your own settings, so that no backup, swap or history file is made.
  Another `$EDITOR` isn't used, because gbrain can't tell where it keeps copies.
- **Save under the same name.** A file that you save there under another name isn't stored and isn't deleted. gbrain names it, keeps
  that folder in memory for you, and ends with exit code 1.
- When the text isn't valid, or another command changed the credential meanwhile, gbrain says so and opens your text again.
- **It needs you at a terminal.** In an agent's session the text would end up in its transcript. An agent pipes a new value into
  `gbrain custody put`.
- Text that you hadn't saved is lost after a crash. The stored version stays.
- If both gbrain processes are killed at once, the text stays in memory until a restart. Every later command names the folder and
  the line that deletes it.
- gbrain never stops a program that the editor didn't start, also when it works in that folder. It names the program instead. On
  macOS the folder then stays too, without the text, and a program that leaves the editor right after its start is only named as
  well, because nothing there shows where it came from.
- On Linux, memory can be written to swap. gbrain asks you first when that isn't encrypted.
- **What gbrain can't rule out:** a computer that hibernates writes its whole memory to disk. On macOS a helper that an editor
  starts and that detaches itself at once can go on running with text in its memory. gbrain names it when it works in that folder.

**One that programs read from an ordinary file** you change in that file, with your own editor. gbrain encrypts the new version
and keeps the one before, as the next part says. `edit` opens only its description, and gbrain never writes your file.

### When a key file changes

With `--source`, gbrain knows which file programs read. When you or a program change that file, store it again:

```bash
gbrain custody reload
```

- **The file is only read, never changed.** The new bytes become the current version, and the version before is kept.
- gbrain's own maintenance pass does the same by itself, and so does `gbrain custody backup`. Until then, `status` says that the
  file changed, and the credential doesn't count as protected.
- With storage set up, the maintenance pass also uploads what the storage lacks. For an `rclone_config`, whose token renews
  itself, that is at most once a day. `gbrain custody auto-backup off` stops every upload that you didn't ask for.
- **An older version goes only when a backup in storage holds it and you proved that backup.** Otherwise `reload` changes nothing
  for that credential, exits with 3 and prints the way out. A backup made in the meantime carries the newest bytes too.
- A file that is damaged, open to others, or still being written isn't stored. gbrain names it and keeps the good version.
- **When two changes come before gbrain looks,** the one in between was never stored.

## Give a program access

**A stored credential is visible to your own command line and to no program** until you name it in the policy file. A program
learns where the file is, or only that it is ready. **It never gets the secret from gbrain:** it reads the ordinary file, as
it does today.

1. **Store the credential together with the file that programs read:**

   ```bash
   gbrain custody put deploy-key --type ssh_private_key --from-file ~/.ssh/deploy_key --source ~/.ssh/deploy_key
   ```

   The two have to hold the same bytes. gbrain never changes that file. It has to be private (0600), belong to you, be no link,
   and be outside gbrain's folders and your brain folders. No other user may be able to write to a folder on the way to it,
   also behind a link. A credential that you stored without `--source` gets one only when you
   store it again under another name.

2. **Print the grant,** then paste it into `~/.gbrain/custody-policy.yaml`. No gbrain command writes that file:

   ```bash
   gbrain custody doctor --grant deploy-key --principal sdk:deploy-tool
   ```

   ```yaml
   version: 1
   grants:
     - principal: sdk:deploy-tool
       credentials:
         - id: deploy-key
           type: ssh_private_key
           source:
             path: ~/.ssh/deploy_key
       actions: [metadata, reference]
       expires_at: 2027-01-31T00:00:00Z   # optional
   ```

3. **Check it:** `gbrain custody doctor` names a mistake in the file with its line. One mistake anywhere denies everything.

| Program | `principal` | It can have |
|---|---|---|
| Your own program, through [`gbrain/credentials`](#from-your-own-program) | `sdk:<name>`, a name you choose | `metadata`, `reference` |
| An agent over MCP on this machine, and `gbrain call` | `mcp-stdio` | `metadata` |
| An agent over MCP with a token | `mcp:legacy_token:<id>` or `mcp:oauth_client:<id>` | `metadata` |

`metadata` is the name, the type and whether it is ready. `reference` is also where the file is.

- **A grant is for one name, one type and one file.** There is no way to grant all of them. When another file is stored under
  that name, the grant stops working. A new key in the same file keeps it.
- **Take a grant out, and the next request is refused,** in open sessions too.
- `~/.gbrain/audit/` keeps one line for each request: who, what and whether it was allowed. When gbrain can't write that line,
  it refuses the request.
- **An old copy of `.gbrain` brings back the policy of that day.** A backup made with `gbrain custody backup` holds no policy.
- When a policy already grants a restored credential, `accept` says to whom and needs `--allow-existing-grant`.

**The policy limits agents that connect from elsewhere and programs that behave. It doesn't stop a program that runs as you:**
that one can change the policy, call itself by another name, or read the file directly. For a real limit, run it under another
user account.

### An agent with a token

The token has to name the two tools as well. **Don't leave out the ones it already has.** Find the id with `gbrain auth list`
or `gbrain auth clients`, on the machine that hosts the brain.

```bash
# A token from "gbrain auth create": this adds to its list.
gbrain auth rescope --token <name> --refresh-operations --add credentials_list,credentials_status

# An OAuth client: this replaces its list, so give the whole list back with the two added.
gbrain auth clients --json
gbrain auth rescope --client <client_id> --operations <every operation it has>,credentials_list,credentials_status
```

The agent then sees `credentials_list` and `credentials_status`. They answer with names, types and `ready` or `unavailable`, for
what the policy grants to that token, and nothing about anything else. A token of a brain member other than the owner is always
refused. **On a brain that serves several people, bind the agent to yourself first:** `gbrain auth rescope --token <name> --member <you>`
for a token, and `gbrain setup claude-code --stdio-member <you>` (or `codex`) for an agent on this machine. A connection that is bound
to nobody, or that acts for several people, gets nothing there, whatever the policy says.

### From your own program

```bash
bun add github:garrytan/gbrain#stable
```

**The npm package named `gbrain` is something else.** Don't install it. The program has to run on [Bun](https://bun.sh); Node can't load it.

```ts
import { openCredentials } from 'gbrain/credentials';

const credentials = openCredentials({ principal: 'sdk:deploy-tool' });
const key = await credentials.reference('deploy-key');   // { kind: 'file', type: 'ssh_private_key', path: '/home/you/.ssh/deploy_key' }
```

`list()` and `status(id)` also show a granted credential that isn't ready. `reference(id)` throws then. Each error has a `code`, a
`why` and a `fix`.

### When an administrator keeps the policy

If the folder `/etc/gbrain/custody/` exists, only `policy.yaml` in it counts, and `~/.gbrain/custody-policy.yaml` is ignored. An
administrator owns both as root, with modes 0755 and 0644. A missing or wrong file there denies everything. **On a machine whose
`/etc` is rebuilt at each deploy, put that folder in the image.** Without it the owner's file counts again. `gbrain custody status`
says which one is in force.

## Back up

**To a file that you move yourself:**

```bash
gbrain custody backup --out ~/gbrain-credentials.age
```

**Save the SHA-256 that it prints next to your recovery key, away from this machine.** It is the only proof that a backup is
yours if someone took this machine's key and files, because they can make one that passes every other check. A SHA-256
worked out later from the backup file itself proves nothing. gbrain can't see where you put the file, so it never counts it as protection.
gbrain refuses to write a backup into its own folders, because it has to outlive them.

**To storage that gbrain is set up to use:** when `storage` is configured in `~/.gbrain/config.json`, every change
uploads a new encrypted backup by itself, also when [a key file changed](#when-a-key-file-changes). `gbrain custody auto-backup off` stops that, and
`gbrain custody backup --to-storage` makes one now.

A credential counts as **protected** only when all of these are true: a backup in storage away from this machine holds
that exact version, your saved recovery key is confirmed, and a complete trial restore with that key succeeded. Run
`gbrain custody recovery confirm` again after the first upload to do the trial. `gbrain custody status` shows what is
missing. Storage at an address or a name of this machine doesn't count, and an earlier backup there stops counting when its
storage moves onto this machine. When gbrain can't look up where the storage is, `backup` and `status --require-protected` don't count it, and `list`, `status`
and `doctor` count it as before and say that it couldn't be checked just now.
**gbrain can't tell when the storage runs in another
container on this machine or on another computer in the same room,** so choose storage that isn't lost together with it.

**These backups hold credentials only.** Pages and facts need [their own backup](in-agent-setup.md#6-back-up-the-complete-local-database).
No gbrain command tells you that a machine is safe to erase. Restore both on another machine and check them first.

## Restore on another machine

You need gbrain ([install it](../../INSTALL_FOR_AGENTS.md#step-1-install-gbrain)), the backup, and the recovery key. No
brain is needed.

1. **Look first.** This changes nothing. Leave out `--recovery-key-file` to be asked for the key instead:

   ```bash
   gbrain custody restore gbrain-credentials.age --recovery-key-file /path/to/gbrain-recovery.key \
     --bundle-sha256 <the saved SHA-256> --write-files <new folder>
   ```

   `--write-files` also writes the newest version of each credential as a readable file into one new folder. On Linux, a
   folder under `/dev/shm/` is in memory only. Leave the option out if you only want the encrypted copies. The preview names
   every credential that has an older version, with the exact line that gets it.

   From storage, first set up the same storage, then use `gbrain custody backup --list` and
   `restore --from-storage <object>`.

2. **Restore.** Run the same command again with the options that the preview printed: `--apply --expect <hash>`. This
   machine gets its own new machine key. The readable files are in `<new folder>/files/`, each under its credential's name.

3. **Get one file, or an older version,** at any time:

   ```bash
   gbrain custody get deploy-key --recovery-key-file /path/to/gbrain-recovery.key --out ~/.ssh/deploy_key
   gbrain custody get deploy-key --previous --recovery-key-file /path/to/gbrain-recovery.key --out <new file>
   ```

   The file is private (0600). When there is more than one older version, choose with `--version <version_id>`.

   **gbrain never replaces an existing file.** To put a credential where an old file is, close the programs that use that
   file and move it to another folder. For a database such as `credentials.db`, also move the files beside it whose names
   begin with its name, for example `credentials.db-wal`. Then run the command again. gbrain writes nothing while such a file
   still holds rows, because SQLite would mix them into the new one. When one arrives while gbrain writes, the answer is an
   error that names it. Move it away before anything opens the new file.

4. **Delete the readable folder** when you have copied what you need. Any program that runs as you can read it.

5. **Remove the recovery key file from this machine**, and check a saved copy as in the set-up steps.

### If a restore is interrupted

- **You stop it, or a file can't be written:** gbrain deletes the readable files that it had written, keeps the encrypted
  copies, and says how each part ended. If something in the new folder isn't exactly what gbrain put there, it deletes
  nothing in it and names what is left.
  When the restore was already saved as done, it has succeeded: a stop changes nothing, and gbrain lists the files.
- **The computer stops, or something kills the process:** a readable file gets its name only when it is complete, so a
  half-written one is never left. All files are written first and then named one right after another. **If the process is
  killed in that short moment, some complete readable files are left in your new folder.** Every `gbrain custody` command
  names them, with the line that deletes them. gbrain doesn't delete them itself, because it can't show any more that they
  are the ones that it wrote. Look at them first.
- **Some disks can't hold a file without a name:** most USB drives, and the own disk of a container
  under Linux before 6.10. A killed process could leave a hidden part of a secret there. So `--write-files` and `get --out`
  refuse such a disk before they write anything. Choose a folder on the computer's own disk, or under `/dev/shm/` on Linux.
  **Inside a container,** use a mounted volume. `/dev/shm/` works too, but often holds only 64 MB there, so restore in parts
  with `--only` when that isn't enough. A restore without `--write-files` doesn't need this, and an encrypted backup can go
  to any disk, a USB drive too. **On some USB drives and network folders a backup is written under its own name at once.** If
  that is cut off, the file isn't whole. A restore refuses it. Delete it and make the backup again.
- **Some disks can't keep a file to your account,** whatever its permissions say. No key and no readable secret is written
  there, nor on a network disk. **The `.gbrain` folder has to be on this computer's own disk too:** on a network disk gbrain
  reads a store that is already there, and changes nothing. [Move it first](#a-store-on-a-network-disk). About drives, see
  [a copy on a USB drive](#a-copy-on-a-usb-drive).
- **Very many credentials at once:** when the system doesn't let gbrain have that many files open, it refuses before it
  writes anything and says how many are allowed. Restore them in parts with `--only`, each part into its own new folder.
  `recovery confirm` refuses in the same way, and gives the `ulimit` line that allows more.

**A restore that was killed shows as unfinished** in `gbrain custody status` and `doctor`, and `status --require-protected`
exits 1. Run the same restore again: it adds only what is missing, and then the notice is gone. With `--write-files`, first
delete the readable files of the earlier one, and name another new folder. **When the kill came at the very end, the restore
is complete,** and `status` names the folder with its files until it is gone.

**When the answer of a finished restore can't be written,** for example because the output goes to a full disk, gbrain ends with
an error and says on the error output where the readable files are. `status` names that folder until it is gone.

**`gbrain custody status` names everything that a killed command left, and changes nothing.** Only your own account can read
any of it. It can be the new folder of `--write-files`, the folder of a trial restore, a private folder `.gbrain-custody-…`
beside the output of `backup --out`, or a new key file. **No later command deletes any of these.**
For each, `status` gives the exact line that does. Look at it, make sure that no gbrain command is running, and run that line.

**Encrypted files of a stopped command** can stay in `.gbrain` too, when gbrain can't open the same version in the store. In a
folder that was copied while a command ran, one of them can be the only copy. Backups and `status --require-protected` exit 1
until they are gone. If you still have what that command was storing, run it again, check with `gbrain custody get` that it is
stored, and delete the old files with the line that `status` gives. If you don't, copy the whole `.gbrain` folder to another
private folder, and [restore from that copy](#from-a-copy-of-the-gbrain-folder). gbrain then deletes them itself.

**The folder of a trial restore can be opened by whoever has all of it:** it holds encrypted copies and the key that was made
for them. `gbrain custody recovery confirm` deletes it at the end. After a kill it stays until you delete it. The next trial
always makes a new one.

**gbrain never deletes a key file.** Keep the file when gbrain says that it can't be sure: the record of a store can't be
read, the key file isn't whole, or this `.gbrain` is a copy and the first one may use that key.

**When you have decided to keep something,** for example because this `.gbrain` is a copy, `gbrain custody remove
--leftover-notices` ends the notice. It deletes nothing.

**A file of another program is never deleted or replaced by accident.** Before gbrain deletes a file, it moves it to a new
random name and looks at it there. If another program had put its own file there at the last moment, that file gets its name
back. When the name is taken again by then, the file stays beside it under a name like `.gbrain-checking-…-deploy-key`, whose
end is what it was called. A kill at that moment can leave one too. `status` names it either way, with what it was called.

**A file that another program still has open stays too.** Otherwise what that program writes next would be gone with the file.
A program that only reads can cause this as well, for example one that makes backups or a search index. So **after a restore that
failed or was stopped, readable files can still be there.** gbrain then ends with an error and names each one. Close the program,
look at the file, and delete it yourself.

**An encrypted file that a stopped command left goes only when gbrain knows its contents** and can open the same version in the
store. A name alone never decides that.

- **On Linux** the system itself answers this, and it holds up every program that opens the file until gbrain is done. One
  case is left: a program is just opening the file in the instant when gbrain deletes it. **What that program then writes is
  lost, and gbrain doesn't notice.**
- **On macOS** gbrain asks which processes have the file open. The same case is left there. gbrain also can't see processes
  of other users, such as root. **When one of those has the file open, what it writes later is lost without gbrain noticing.**
- **Which files this is about:** new readable files of a restore that failed, the copies of a trial restore, and old encrypted
  files of the store. gbrain never deletes a file that you had before outside `.gbrain`. No stored credential is lost.
- **On a network disk** gbrain can't see whether another computer has a file open. So it makes no store and no readable file
  there. The same holds for a disk that a program provides, such as sshfs or a cloud drive, and for the few disks that can't
  answer at all. It is enough that one folder of the store is on such a disk. An encrypted backup can go there. The script for a computer without gbrain works there too, but when it fails
  it leaves its files and names them.

**gbrain can't see whether another program runs as you, and can't protect these files from one that means harm.** Such a
program can read every file that you can read, and could use the random name on purpose. So name a new folder that only you
can open.

## Put restored credentials to use

**Restored credentials stay inactive until you say yes at a terminal.** You can read them with the recovery key, but gbrain
gives them to no program. The saved SHA-256 and the recovery key show that the backup is the right one. They don't decide
that this machine should use what is in it.

```bash
gbrain custody accept deploy-key --bundle-sha256 <the saved SHA-256>
```

This shows what gbrain knows about it. Run it again in a terminal with `--apply --expect <hash>`. gbrain names exactly what
you're about to put to use, and you type yes. No key, hash or option replaces that yes, so an agent that runs commands without
a terminal can't give it.

**That yes is an authorization by the local operating-system user, and nothing more.** It doesn't show that a human was there. A
program that runs as you can open a terminal of its own and type yes, and gbrain can't tell. On a machine where agents run
under your own account, leave restored credentials inactive until that work is really kept apart from your account.

**Three things are decided separately:** that a backup is really yours, that its notes become your memory, and that its
credentials are put to use. None of them follows from another.

Someone who copied your machine's record and key could have made a false backup. So say how you checked it: with the saved
hash, with `--fingerprint` and an SSH key's fingerprint from the server that uses it, or with `--owner-checked` when you
checked it yourself. A key with a passphrase has no fingerprint that gbrain can check.

**Each version is accepted by itself.** The first one you accept is the one in use. Another version of the same name joins the
older ones when you accept it with `--version <version_id>`, and stays inactive until then.

**When restored backups hold different versions and gbrain can't tell which one was in use,** `gbrain custody get <name>` refuses.
It lists them with their dates. `get <name> --version <version_id>` gets the one you want.

**When a backup lacks something, gbrain says what,** restores the rest and exits 1. Look for the missing ones in another
backup.

**A restore never replaces or deletes a credential that is stored here.** Older versions that are missing here come back beside
the one in use, inactive.

When another version is in use here under the same name, the whole restore stops and nothing is written. Restore the others with
`--only name,name`. **If the one in use is broken or wrong,** and you want the one from the backup:

1. `gbrain custody backup`, so what is in use now is kept too.
2. `gbrain custody remove <name>`, then again with the options it prints. The file that its program reads stays as it is.
3. `gbrain custody restore <backup> --only <name>`, then again with the options it prints.
4. `gbrain custody accept <name>` in a terminal. If another file is where its program reads it, gbrain names that file. Move it
   to another private folder first.

### From a copy of the `.gbrain` folder

A machine backup that copied `.gbrain` works too, with the recovery key:

```bash
gbrain custody restore /path/to/copied/.gbrain --recovery-key-file /path/to/gbrain-recovery.key
```

gbrain checks every file by itself, brings back each one that opens, and names what the copy is missing. Everything stays
inactive until you accept it at a terminal.

If you already put the copy in place as `~/.gbrain`, run `gbrain custody init --start-over --use-existing` first, and not
`machine-key new`. It moves the copied store aside, unchanged, and prints its folder. Restore from that folder.

**Look at who has access before you start any program on a machine restored this way:** open `~/.gbrain/custody-policy.yaml`. The
copy brings back the rules of the day it was made, so access that you removed later works again.

### A store on a network disk

gbrain reads a store on a network disk, but changes nothing there. `gbrain custody list`, `status` and `get` with `--out` on
your own disk work. To store or change credentials, move the whole `.gbrain` folder, with your notes, to this computer's own disk:

1. Stop every program that uses gbrain, on every computer that has the disk.
2. Move the folder:

   ```bash
   mkdir -p /path/on/your/own/disk
   mv -- /network/home/.gbrain /path/on/your/own/disk/
   ```

   From some network disks `mv` says that it can't preserve permissions. The files stay private all the same.
3. Set `GBRAIN_HOME` to `/path/on/your/own/disk` for everything that starts gbrain: your shell, scheduled jobs and agents.
4. Run `gbrain custody status`. It lists the same credentials, and still names what a stopped command left.

**The machine key can stay where it is.** `status` shows its path. Don't move that file, because the store knows it by its
path. If the path is on the network disk too and you want it on your own disk, make a new one:

```bash
gbrain custody machine-key new --recovery-key-file /path/to/gbrain-recovery.key --machine-key /path/on/your/own/disk/machine.key
```

The same command helps when the old path is gone, for example because you moved your whole home folder.

### The store that `--start-over` moved aside

**Lost the recovery key, but this computer still opens your credentials? Run `gbrain custody recovery rotate`, not
`init --start-over`.** At a terminal, `init --start-over` says so too and asks for a yes. After a start-over without the old
recovery key, `gbrain custody doctor` prints the command that brings the old credentials back with the old machine key. So keep
the old folder and all machine key files until you have them.

The moved store can hold the only copy of something, so `status`, `doctor` and every backup name it, and backups exit 1,
until everything in it is stored here again or you delete it with `gbrain custody remove --old-set <name>`.

If `init --start-over` was killed while it moved the old store, `status` says so and names the new recovery key and the new
machine key. No credential is gone. `gbrain custody remove --leftover-notices`, or any other command that writes, finishes the
start-over. Then `gbrain custody doctor` prints the command that brings the old credentials back.

A gbrain folder that was copied in the middle of a start-over can lack the new store. Every command refuses such a copy, and
nothing in it changes. Go back to the original folder. If you no longer have it, run
`gbrain custody init --start-over --recovery-out <file>` in the copy: it moves everything there aside, and `doctor` says how to
bring it back.

## When something is lost or leaked

| What happened | What to do |
|---|---|
| The machine key is lost | `gbrain custody machine-key new --recovery-key-file <file>`. Everything opens again |
| The recovery key is lost, the machine still works | `gbrain custody recovery rotate --recovery-out <file>` at a terminal, then back up. **Older backups still need the old key** |
| Both are lost | Nothing opens. Make new credentials. `gbrain custody init --start-over` begins again and keeps the old files |
| Someone else may have the recovery key | Rotate it, back up, delete older backups, and **replace the credentials themselves**. The old key still opens every old backup |
| Someone else may have the machine key | `machine-key new`, then `recovery rotate`, and replace the credentials themselves. **Rotate on every machine that uses the same recovery key,** because they share what marks a backup as yours |
| A credential file is damaged | Keep this machine and every backup. Try `get --previous`. Then preview `gbrain custody restore` with a backup: it changes nothing here, and prints the four steps that bring back everything, also what is newer than the backup |
| gbrain names an encrypted file that it doesn't know (`unknown_copy`) | No backup holds it, so backups exit 1 until it is gone. Move it to another private folder, and keep it until you know what it is |
| gbrain says a file is in the way | Move that file to another private folder, keep it until you know what it is, and run the same command again |

After rotating, keep the old key until the new one is confirmed, a restore with it has succeeded, and you need no older
backup.

## Open a backup without gbrain

You need the backup, the recovery key and [one short script](open-custody-backup.py). gbrain doesn't have to be
installed. The script opens a backup, not a single file from `.gbrain/creds/`. For a copied `.gbrain` folder, use gbrain as
above.

**1. Get the two programs that it uses.**

- **Python 3.9 or later.** Check with `python3 --version`. On a Mac, `xcode-select --install` installs it. On Debian or
  Ubuntu, use `sudo apt install python3 curl`. For anything else, use [python.org](https://www.python.org/downloads/).
- **[age](https://github.com/FiloSottile/age/releases) 1.3 or later.** The version in Ubuntu 24.04 is too old. On a Mac with
  Homebrew, use `brew install age`. Otherwise download it, for example version 1.4.0:

  ```bash
  mkdir -p ~/open-backup && cd ~/open-backup
  curl -fLO https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz
  shasum -a 256 age-v1.4.0-*.tar.gz
  tar xzf age-v1.4.0-*.tar.gz && export PATH="$HOME/open-backup/age:$PATH"
  ```

  | Computer | File | SHA-256 that `shasum` has to print |
  |---|---|---|
  | Linux, Intel or AMD | `age-v1.4.0-linux-amd64.tar.gz` | `63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd` |
  | Linux, ARM | `age-v1.4.0-linux-arm64.tar.gz` | `2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436` |
  | Mac, Apple silicon | `age-v1.4.0-darwin-arm64.tar.gz` | `4df1e454ac5385da12332df159e74c1c834cd59aac80dc084d0dcac3a9ce4876` |
  | Mac, Intel | `age-v1.4.0-darwin-amd64.tar.gz` | `1e85787809b37cd1917f67029f47f47ee9c9940545beb1f60e08ee5feac3fade` |

  If `shasum` is missing, use `sha256sum`.

**2. Get the script,** from where you saved it with your key, or from here:

```bash
curl -fLO https://raw.githubusercontent.com/garrytan/gbrain/master/docs/guides/open-custody-backup.py
shasum -a 256 open-custody-backup.py
```

The script that belongs to this guide has the SHA-256
`3b7d26df530573fe25992af19d4ab9115ea5f9971be394f6aeb0b55f7823e5c8`. **Save the script and this page with
your recovery key,** so you never depend on a download.

**3. Run it.** Name the backup, a file with the recovery key, a folder that doesn't exist yet, and the SHA-256 that you saved
when you made the backup. **Choose a folder on this computer's own disk.** The script stops before it writes anything when others could
read the files there whatever their permissions say, such as on a network disk. When it can't tell, it says so and goes on.

**Run it only in a folder that nobody else can change,** such as one in your home folder, as above. The same goes for each
folder that yours is in. Otherwise another user of the computer can make the readable files land in a different folder of
yours. The script looks at each folder and link on the way and stops when it finds one. When it can't tell who is in a folder's
group, it says so and goes on, so that you still get your credentials. **At the end it says where the files really are.** If
you don't know that place, or it is kept in Git, delete them there. A new folder directly in `/tmp` or `/dev/shm` is fine.

```bash
python3 -I open-custody-backup.py gbrain-credentials.age gbrain-recovery.key opened <the saved SHA-256>
```

**The files in the new folder are your secrets, readable.** On Linux, name a folder under `/dev/shm/` to keep them in memory
only. The script lists every credential with the file that its program reads. An older version has `+previous+` and its
version id in the file name. **A copy that nobody approved has `+unverified+` in its name:** don't use it before you know where it came from.
Copy what you need, then delete the folder, and the key file if it isn't one of your saved copies.

**The script checks that the backup was made with your recovery key,** as gbrain does, and refuses one that was damaged,
cut short or made by someone else. It opens everything in memory first. If anything is wrong, it writes nothing and says
why. It never replaces an existing file. If the backup was made without something, the script names it and exits 1.

**While it writes, the folder is called `opened.unfinished`.** It gets its real name when every file is complete. If you stop
the script or it fails, it deletes only what it wrote itself, and nothing at all when something in that folder looks
different, or while another program has one of the files open, also one that only reads it. Then it says so. **If the script says that `opened.unfinished` is still there, look into it and delete it yourself:**
it can hold readable secrets. A file in it whose name starts with `.checking-` can belong to another program. The end of that
name is what the file was called.

**After a crash, a kill or a power cut, look for both folders, `opened` and `opened.unfinished`,** beside each other where you
told the script to write. Look also when the script printed nothing. When the stop came at the very end, `opened` is there with
every file complete and readable. Copy what you need from it, then delete it. Delete `opened.unfinished`, and run the script
again if `opened` isn't there. If you gave the folder another name, such as `my-keys`, look for `my-keys` and `my-keys.unfinished`.
Before you delete one, look at the time it was made, so that you don't delete the folder of an earlier run.

The script checks the owner and the permissions that this computer shows for the new folder, and refuses when it isn't yours
alone, as on many USB drives.

Without the SHA-256 the script still works, but it can't tell your backup from one made by someone who took your machine's
key and record.

Don't run `age` on a backup by itself. It doesn't check who made the file, and it can leave part of a damaged one on your disk.

## What it does not protect against

- **A program that runs as you.** It can read your machine key, your ordinary key files and this folder. Encryption helps
  when a copy of the files leaves the machine, not against software on it.
- **The original file.** Until you remove it, it is as readable as before.
- **Your names.** Credential names, sizes, dates and file paths can be read in `~/.gbrain/custody/state.json`. Don't put a
  secret in a name.
- **A copy made during a change.** A backup program that copies `.gbrain` file by file while gbrain writes can miss the
  newest version. A restore from that copy names what is missing.
- **A command that discards something.** `--accept-loss` is only a word in a command, so an agent that runs as you can add it.
- **A deleted file.** Deleting a file doesn't wipe the disk.

An agent connected over MCP can at most see that a credential [you granted it](#give-a-program-access) is ready. No MCP tool stores,
opens, restores or backs up a credential, or gives out a secret or a path.

## Checks and errors

`gbrain custody doctor` names every problem and one safe next step, and `gbrain doctor` shows a count. Every command takes
`--json`, and every error has a `code`, what `changed`, and a `fix`: see the [error codes](error-codes.md).
