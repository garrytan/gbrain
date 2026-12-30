# Exit codes

Every `gbrain` command exits with one of these statuses. An agent branches on
the exit code first, then reads the JSON document (`--json`) for the details:
`code`, `class`, `retryable` and `fix`. The protocol page is
[AGENT_OPERATOR_v1](../protocol/AGENT_OPERATOR_v1.md); error codes are listed in
[error codes](error-codes.md).

**Say to your agent:** *"The gbrain command exited 3. What does it need from me?"*

| Exit | Meaning | `--json` document | What the agent does |
|---|---|---|---|
| 0 | ok | the result | continue |
| 1 | failed | error envelope with `class` and `retryable` | follow `fix.next`; retry only when `retryable` is true |
| 2 | usage error or invalid input | error envelope (`invalid_params`, `unknown_flag`) | correct the command; `gbrain <command> --help` |
| 3 | `confirmation_required`: nothing ran | consent payload (`effects`, `user_message`, `fix`) | stop, relay `user_message` to the user, run `fix.command` only after they agree |
| 10 | the write was accepted and is still pending | write receipt | poll the receipt (`gbrain write-request -- <id>`); `--accept-pending` maps this to 0, except a receipt whose `diagnostic.owner` names a stale owner ([stale owner](troubleshooting.md#owner-host-stale)) |
| 11 | partial, resumable budget stop | result with `remaining_*` and `resume_command` | run `resume_command` (it is safe to re-run) |
| 12 | `no_results`: `gbrain recall` (an entity, text, `--grep`, `--question` or `--query` lookup) or `gbrain entity` matched nothing. Opt-in: only with `GBRAIN_FAIL_ON_EMPTY=1`; otherwise a miss exits 0 | recall's list output: `status: "no_results"`; entity: `found: false` | treat it as a miss, not a failure; a script that filters stdout can branch on it |
| 13 | `pending_verify`: `gbrain bootstrap harness --token` wired a PGLite brain while no serve answered; nothing failed, nothing verified yet | the harness result with `status: "pending_verify"` and `fix` | tell the user to start `gbrain serve --http`, then run `fix.command` with the same token; `bootstrap harness --status` stays partial until it passes ([pending verify](bootstrap.md#pending-verify)) |
| 14 | `bootstrap_cleanup_pending`: `gbrain bootstrap harness` (or `--status`) wired and verified the harness, but earlier shared-skills enrollments or carried token ids are not cleaned up yet | the harness result with `status: "cleanup_pending"`, a per-id `cleanup` list and `fix` | follow `fix.next`: `run` re-runs the same command; `tell_user_to_run` relays the owner's revoke or restore step, then re-run ([cleanup pending](bootstrap.md#cleanup-pending)) |
| 15 | `gbrain get --as-of`: no edition in force on that date | the result with `valid_time` | read `status` and `why`; quote nothing as in force ([valid time](page-history.md#valid-time)) |
| 16 | `host_upgrade_required`: the host is too old to read by date; nothing printed | error envelope | relay `gbrain upgrade` on the brain host ([details](page-history.md#host_upgrade_required)) |
| 17 | `doctor_alert_act`: `gbrain doctor --alert` found a page-class check that needs someone now (database, writes, migrations, builds, sync or maintenance stalls, corrupt rows, schema exposure, paid-loop breaker) | the doctor report; `alert.level: "act"`, `alert.items` with each check's `fix` | follow each item's `fix.next` ([doctor alert](troubleshooting.md#doctor-alert-act)) |
| 18 | `doctor_alert_unknown`: `gbrain doctor --alert` found nothing to act on, but at least one page-class check did not run fresh (budget, error, last known result, tier) | the doctor report; `alert.level: "unknown"`, `alert.unknown` naming each check, its budget and a `fix`, and `alert.consecutive_unknown` | run each `fix`; an agent cron pages only from the second unknown run in a row ([doctor alert](troubleshooting.md#doctor-alert-unknown)) |
| 19 | the command worked, and something about a purge stays unproven that running it again does not change. `gbrain forget <id> --purge` or its `--status`: the fact is deleted, its text elsewhere is not proven gone. `gbrain delete <slug> --purge`: the page is deleted; its text elsewhere is not proven gone, or its file, the last commit, staged changes or an attached file still have it, or a stored file that may be the only copy was kept, or Git could not be read, or the page was kept (`purge_held`). `gbrain backup restore` or `gbrain beliefs replay-purges --apply`: the restore worked, but a purge made after the backup could not be confirmed in it, or the record of purges is incomplete | the result; `incomplete_reason: "text_removal_not_supported"`, `"search_cut_short"`, `"last_commit_not_updated"`, `"page_file_present"`, `"page_folder_not_checked"` `"attached_file_present"` or `"stored_file_kept"`, or `purge_replay.state` `partial`, `unverified` or `incomplete` | do not retry; relay the message and what it says a person can do ([two answers](memory-boundaries.md#purge-text-elsewhere)) |
| 27 | `gbrain git commit-push` or its `--pull`: a pushed commit is on the remote, but the checkout did not move, because the incoming commits hold a file where this machine has its own that Git does not track (usually one `.gitignore` covers); that file is kept | the result with `outcome: "pushed_checkout_lagging"` (or `status: "lagging"`) and `blocked_files.local_only` | show the user the named files; once they agree, move or rename them and run `gbrain git commit-push --pull` ([details](shared-checkout-git.md#checkout_blocked)) |
| 69 | `gbrain serve` exited on its own after its persistence consumer reported `restart_required` for `GBRAIN_SERVE_RESTART_REQUIRED_EXIT_SECONDS` (`serve_unhealthy_exit`; opt-in) | `[gbrain serve] error code=serve_unhealthy_exit` line on stderr | nothing: the supervisor (the installed service restarts on failure) starts a fresh serve; if it repeats, follow [the unhealthy exit](../ENGINES.md#serve-unhealthy-exit) |
| 75 | another runner holds the migration lock, or an engine graduation owns the brain (`graduation_in_progress`) | error envelope | wait for the other runner, then retry |
| 124 | the command's own deadline elapsed | error envelope | inspect what is still running (the message names the status command) |
| 130 | interrupted (SIGINT). `gbrain sync` stops cleanly, prints its summary, then ends by SIGINT itself (a shell reports 130), so a script running it stops too | error envelope; for `gbrain sync`, its summary | ask the user whether to re-run |

`class` and `retryable` live only in the JSON document; the exit code stays
coarse so shell scripts can branch on it.

Under contract v1, `gbrain mcp expose` and `gbrain google` exit 2 when they
need the user's confirmation (documented legacy; changing it is a v2 item).

## The one-line installer

`scripts/install.sh` is a shell script, not a gbrain command, so its own failures use codes outside the table above. With `--json` each prints one document with `code`, `message`, `fix`, `child_exit` (the gbrain child's exit, or null) and `child` (for 25 and 26, the init or setup child's own JSON, which names its specific fix; else null).

| Exit | `code` | What the agent does |
|---|---|---|
| 20 | `unsupported_platform` | install with Bun instead (`bun install -g github:garrytan/gbrain#stable`) |
| 21 | `download_failed` | check the network, run it again |
| 22 | `provenance_unavailable`: the attestation API could not be read (rate limit, network) | set `GH_TOKEN` or wait an hour, run it again |
| 23 | `provenance_failed` or `version_mismatch`: the download is not the attested release | do not retry; tell the user and report it |
| 24 | `prefix_not_writable` | pass `--prefix` with a directory the user owns |
| 25 | `init_failed` | relay the message; `fix` is the init command to run |
| 26 | `setup_failed` | relay the message; `fix` is the setup command that failed, for the same harness |

A gbrain child's code from the table above (2, 3, 10, 13, 14, 75) passes through unchanged, with the child's JSON as `child`: act on it as that row says.

The per-command exit changes that came with contract v1 (v0.60.46.0) are in
the [CHANGELOG](../../CHANGELOG.md#exit-code-changes-by-command).
