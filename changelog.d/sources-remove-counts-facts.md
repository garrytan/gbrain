---
important: data-loss
---
**`sources_remove` asks before it deletes a source that holds only facts or attachments.**

### Fixed
- The `sources_remove` tool counted pages only. On a brain without managed writes, a source with saved facts or attachments and no page was deleted at once with everything in it, and the dry run said that nothing would be lost. It now refuses without `confirm_destructive: true` and changes nothing (#13493).
- The dry run shows `facts_deleted` and `files_deleted` when there are any, and so does the receipt on a brain without managed writes.
- Files a source keeps in its own folder in the brain repository, and contact facts it wrote on people's pages, need the confirmation too. `keep_storage: true` still leaves the files.
- Memory proposals, take proposals, open loops and stored secrets count too, for the tool and for `gbrain sources remove`. Before, a source that held only those was called empty and deleted without a question.
- On a brain with managed writes the dry run now counts pages; it always said 0.
- The refusal is now `confirmation_required` with a question for the user, instead of `internal_error`, also for a source with pages. An agent can see that it has to ask first.

Thanks to @DaCal90 for the report.

<!-- behavior-change: sources_remove_counts_facts_13493 -->
