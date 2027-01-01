# Back up a brain on the Rust engine, and get it back

For a brain on the [opt-in Rust engine](../reference/engines-internals.md#the-rust-next-engine-a-preview), also one that was [moved](move-to-rust-engine.md) or [copied](copy-to-rust-engine.md) there.
For PGLite and Postgres, `gbrain backup create` is the command.

`gbrain autopilot` backs up the whole brain once a day and keeps the last seven. If you don't have it running, `gbrain autopilot --install` starts it with the machine. To make one now:

```bash
gbrain engine backup
```

The backups are in a folder beside the brain, `<brain>-backups`. **A lost disk takes that folder along.** Put it on another disk, or have something copy it there each day:

```bash
gbrain config set backup.folder /Volumes/disk/brain-backups
```

`gbrain doctor` says how old the newest backup is and where it is. `gbrain config set backup.daily false` stops the daily one.

## What is in it

Everything in the brain: pages with their older versions, private pages, facts, takes, links, chats, who is in and who reads what, saves that Git doesn't have yet, what was purged and forgotten, and embeddings, so nothing has to be paid for again. Also the commits of each
repository that the brain follows, your settings for models and search, and the agents' keys from `gbrain auth create`, as hashes.

Not in it: the keys of your models, passwords (one in the address of a remote is left out), access to Google, changes in your repositories that nobody has committed, the old brain that a moved one can go back to, and other files on your disk.

- **Whoever can read the folder can read your private pages.** On your machine only you can. Keep a copy of it as you would keep the brain. Git ignores the folder if it's inside a repository.
- **The brain stays in use meanwhile.** Saves and searches go on.
- **Each backup is whole,** but only what is new since the last one takes room. Copy or move the folder as one piece.
- **It leaves room on the disk:** a twentieth of it, between half a gigabyte and 20. If there's too little, the oldest backup goes first, and the newest never. If there's still too little, nothing is written, and the command and `gbrain doctor` say so.
- **A repository whose commits can't be read costs only its commits,** for example on a disk that isn't attached, with a damaged object, or cloned with `--filter`, so that its older files are only at its remote. The backup has all of its pages and facts and everything else. The command names the repository, says what helps and ends with exit code 1, `gbrain doctor` warns until a backup has it, and the last backup that has its commits stays until then. If you archived that source and deleted its folder, and an earlier backup of this brain in the same folder has its commits, it's only named: no exit code 1 and no warning.
- **The commits in the backups are checked each time.** If that disk has damaged some, they are written anew from your repositories, and the command says so. Older backups keep the damaged ones beside them, and a restore takes from those what can still be read.
- **How much and how long:** a brain with a million pages and embeddings took 28 GB. Its first backup took 8 minutes and 20 GB, each later one 5 to 6 minutes and 0.1 to 0.3 GB more, and the restore 11 minutes. With 20,000 pages it's 3 seconds and 0.4 GB.
- **It has to be a folder of its own.** One with other files, or with another brain's backups, isn't touched. If the folder you chose isn't there, because its disk isn't attached, no other one is made in its place.

## Get it back

On an empty machine, install gbrain, copy the folder there, and name a new folder for the brain:

```bash
gbrain engine restore ~/brain --from /Volumes/disk/brain-backups
```

That also sets gbrain up for it if there is no `config.json`. Then set the keys of your models again, connect Google again if you used it, and run `gbrain autopilot --install`. The repositories are made again in the brain's folder, with their history and their remotes. If yours are still where they were and no brain is using them, the brain goes on in them.

If the backup lacks the commits of a repository, everything else comes back, and the command names it. You can read and search its pages and facts, and nothing can be saved there until `gbrain sources add <source> --path <folder>` says where its repository is. If only its history is damaged, it's made again with its newest files and without the history.

`gbrain engine backup --list --to <folder>` shows the backups there are, and `--at <name>` takes another than the newest. To look at a backup beside the brain you use, restore it into another folder: `config.json` stays as it is.

**In the place of a brain that is there,** for example after a mistake: stop `gbrain serve` and `gbrain autopilot`, then

```bash
gbrain engine restore ~/brain --from ~/brain-backups --replace
```

- Chats and Google go on as they are set now, and what the brain lacks since the backup is read again.
- What was purged, forgotten or made private since the backup stays so, as long as the brain that is there can still be read. If it can't, the command says so. A forgotten fact is taken out of its page's text again. The command names what those facts were about, what wasn't possible, and facts whose words you had asked to forget when it can't tell whether you meant these.
- Your repositories stay at their newest commits, and so do the pages in them. A page whose file was deleted in Git since then stays deleted.
- A private page that isn't in a repository and that you deleted since, but didn't purge, is there again.
- What was saved since and is in no repository, such as a new private page, is only in the old folder. That stays beside the new one, and the command names it. Delete it once you don't need it.
- `config.json` and the agents' keys stay as they are, so a key that was taken away stays away.

**Rights are as they were when the backup was made.** Somebody whom you took out of the brain since is in again: take him out before anybody connects. The command reminds you.

A program of an older version doesn't open backups of a newer one. A newer one opens those of older versions.
