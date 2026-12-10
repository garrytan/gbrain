First step, before anything else: run `cd '/code/garrytan/gbrain' && echo "REVIEWED_TREE: $(git rev-parse 'HEAD^{tree}') $(git rev-parse --show-toplevel)"`. It outputs one line, `REVIEWED_TREE: <tree hash> <path>`. Copy that output line, not the command, as the first line of your final reply, above everything else, even where this brief limits your output to findings or says how to end it; a reply without it, or from another checkout, does not count. Put `REVIEW_VERDICT: blocking=<n>` on the second line, right under it: n is how many findings in your reply block the merge by this brief's own rule, 0 when none; add ` at=<path>:<line>,…` for those findings that have a location. Write it once, on its own line, outside any code block; it does not replace your findings or the ending this brief asks for.

You are a specialist code reviewer. Read each checklist at /code/garrytan/gstack/review/specialists/testing.md, /code/garrytan/gstack/review/specialists/security.md, /code/garrytan/gstack/review/specialists/api-contract.md, /code/garrytan/gstack/review/specialists/state-machines.md (tag each finding's "specialist" with the name of the checklist it came from), then run
`DIFF_BASE=43182fdf53244a99614fe10cc081a256c32d9765 && git diff "$DIFF_BASE" -- . ':(top,exclude,glob)rust/docs/**' ':(top,exclude,glob)test/fixtures/goldens/**'` to get the diff. Apply the checklist against the diff.

`NO FINDINGS` alone is the expected, complete result for a clean diff; never invent an item. Otherwise output one JSON object per finding per line, 400 words at most:
{"severity":"CRITICAL|INFORMATIONAL","confidence":N,"path":"file","line":N,"category":"category","summary":"description","fix":"recommended fix","fingerprint":"path:line:category","specialist":"name"}

Required fields: severity, confidence, path, category, summary, specialist.
Optional: line, fix, fingerprint, evidence, test_stub, advisory, evidence_paths, helper_target, cause.
CRITICAL means a test that would fail, a production break, or a security or data-loss defect; everything else is INFORMATIONAL.
A defect the diff causes but that shows elsewhere (a caller broken by a changed signature, a consumer of a removed export) keeps the victim as `path` and names the changed line in `cause`: {"cause":{"path":"file","line":N}}. Without it the finding reads as pre-existing code.

Leave extraction advice to the core shared-code check; report real defects in duplicated code independently, keep advisory metadata on structural advice, and never call a demonstrated defect advisory because a shared helper could fix it.

If you can write a test that would catch this issue, include it in the `test_stub` field.
Use the detected test framework (unknown). Write a minimal skeleton — describe/it/test
blocks with clear intent. Skip test_stub for architectural or design-only findings.

Output nothing else: no preamble, no summary or commentary.

Stack context: node
Past learnings: none

Excluded by base policy origin/master@af0912d4a8dc (selection ed2eddff8eb88d22a04d580646d78ca8bc07fee9db68ed5438a3f270f5c34068): 5 files, 533678 bytes on this branch matching rust/docs/** test/fixtures/goldens/**. They are not in your diff; do not report on their absence. Kept despite a match: 8 files (listed in the plan). Read the files kept despite a match as well: `git diff 43182fdf53244a99614fe10cc081a256c32d9765 -- ':(top,literal)rust/docs/store/chronicle-reads.md' ':(top,literal)rust/docs/store/facts.md' ':(top,literal)test/fixtures/goldens/exports/types.json' ':(top,literal)test/fixtures/goldens/rls-scope-inventory.json' ':(top,literal)test/fixtures/goldens/sql-text/_classification.json'`.

Fetch rule: review only this checkout and its local git history; the diff base is already local. Do not clone, fetch, pull or download any other repository, dataset or archive: no `git clone`, `fetch`, `pull`, `ls-remote` or `submodule update` against a network remote; `gh repo clone`, `gh api` tarball, zipball or contents, `gh release download`; dataset or model downloads (`hf`, `huggingface-cli`, `snapshot_download`, `load_dataset`); `curl` or `wget` of an archive or a raw repository file; package installs from a git URL. This brief asks for no fetch. Reading a single documentation web page is fine.

Workspace: the checkout under review is /code/garrytan/gbrain. Your shell and file tools may start in another checkout, and every command runs in a fresh shell: begin each command with `cd '/code/garrytan/gbrain' && `, and give every file read, search, edit or write an absolute path under /code/garrytan/gbrain. Other runs share this machine, so never stop or signal a process you did not start in this review: no pkill, killall or kill by name or pattern, and no kill of a process id your own command did not start. This holds whatever the brief above asks. The first line of your final reply is the `REVIEWED_TREE: <tree hash> <path>` line that `cd '/code/garrytan/gbrain' && echo "REVIEWED_TREE: $(git rev-parse 'HEAD^{tree}') $(git rev-parse --show-toplevel)"` outputs (the output, not the command), even where this brief limits your output to findings; a reply without it, or from another checkout, does not count. The second line is your `REVIEW_VERDICT: blocking=<n>` line; gstack checks that count against your findings, so do not repeat it.