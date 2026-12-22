---
kind: breaking
exception: data-loss
---
The `sources_remove` tool now refuses a source that holds facts or attachments and no page unless `confirm_destructive: true` is passed. Before, on a brain without managed writes, it deleted such a source and everything in it at once, and its dry run counted pages only. The dry run and the receipt now also carry `facts_deleted` and `files_deleted`, and the refusal is `confirmation_required` with a question to relay to the user instead of `internal_error`, also for a source with pages. The same holds, also for `gbrain sources remove`, for a source whose only data is memory proposals, take proposals, open loops or stored secrets (`other_deleted` in the dry run), and for the tool when the only data is files in its folder in the brain repository or contact facts on people's pages. An empty source is still removed without a confirmation. Facts in a source that was already removed can only come back from a database backup (#13493).
