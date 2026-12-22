---
kind: breaking
exception: data-loss
---
A purge command must now name what it was shown. gbrain delete <slug> --purge without --expected-revision deletes nothing and is refused with revision_required, also with --force: run gbrain delete <slug> --purge --dry-run, which names the page and prints the full command. gbrain forget <id> --purge --yes --request-id <uuid> without --expected-revision deletes nothing, prints the preview and exits 3: run the command gbrain forget <id> --purge --dry-run prints. If the page or fact changed since the preview, the command is refused with revision_conflict. Before, an old purge command run again after a restore could delete a newer page or fact that had the old name or number. In a brain restored from a backup, every purge is refused with purge_replay_required until the purges made after the backup are applied; the refusal prints that command.
