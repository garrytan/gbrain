# Administer a running GBrain MCP server

Use this guide to open the owner dashboard, register a client, deliver setup
instructions, change permissions, or end access. Run commands from the brain
host or a separately authorized administrator harness. They use the running
server's HTTP API and database connection, including when PGLite is already open.

Connecting a harness is a separate task: see
[hosted setup](../guides/hosted-harness-access.md). To start or expose the server,
see [deployment](DEPLOY.md).

## Identify your authority

| Caller or credential | Can do | Cannot do |
| --- | --- | --- |
| Server-hosting harness with the configured owner credential | Open the owner dashboard and manage clients through HTTP | Assume another server uses the same credential |
| Remote administrator given that owner credential through a protected mechanism | The same owner actions on the selected server | Gain host shell or filesystem access from that credential |
| Owner browser with its `gbrain_admin` session cookie | Dashboard administration and OAuth consent | Treat the cookie as an MCP access token |
| OAuth client with `read`, `write`, or `admin` scope | Its granted MCP operations, subject to source and operation restrictions | Open an owner session or administer other clients |
| Native public PKCE client | Start authorization and exchange its code using its own verifier | Use a client secret; public clients have none |
| Endpoint URL or public discovery metadata | Find the server and setup guidance | Prove ownership or grant access |

The OAuth `operator` profile and `admin` scope refer to eligible **brain
operations**, not owner administration. `gbrain://capabilities` describes the
current MCP connection; it does not upgrade that connection's authority.

If you are only the connecting client, give the owner this next action:

> In the harness that administers the running server, follow
> https://raw.githubusercontent.com/garrytan/gbrain/master/docs/mcp/ADMIN.md.
> Use the server's configured URL and protected owner credential to register my
> client or issue a login link. My MCP access token is not an owner credential.

## Select the running server and credential

Every command below accepts `--url` with the server URL or its `/mcp` endpoint.
Examples use the fictional `https://brain.example.com/mcp`. Substitute the
configured endpoint of the intended brain, not an old tunnel URL or the client
machine's localhost.

Supply `--admin-token-file /absolute/private/admin-token`. Its file must contain
the running server's owner bootstrap credential and have private permissions.
The file takes precedence over `GBRAIN_ADMIN_BOOTSTRAP_TOKEN`; without the flag,
that environment variable is used. Configure secrets through your existing
protected service/harness mechanism. Do not put their values in chat, command
arguments, screenshots, commits, or diagnostic receipts.

`--json` returns machine-readable output. For `mcp admin`, `--timeout-ms` applies
separately to each HTTP request (default 30000; accepted range 100–300000).
Authentication and subsequent requests can make the total command take longer.
Ordinary inspection and setup output are redacted. The explicitly requested
login link is sensitive and short-lived; credential exports require an explicit
private destination.

**For a running PGLite server, use this HTTP path.** Do not launch another
server, open the database from another CLI process, or remove a live lock to
perform administration. `mcp grant` also accepts the same owner file/environment
credential for machine-client creation and permission changes.

### Set up or recover the owner credential

For a headless service, provision a stable `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` in the
service's protected environment before starting the existing server. Use at
least 32 characters from `A–Z`, `a–z`, `0–9`, `_`, and `-`; a random 32-byte
hexadecimal secret is suitable. Keep the
same value available to the authorized administrator harness.

Without a configured value, the server generates a credential for that process.
Interactive startup prints it; captured/non-TTY startup hides it. Starting
`gbrain serve --http --print-admin-token` separately does **not** reveal the
credential of the already running process. If that process's generated value is
unavailable, use the host's normal maintenance procedure to restart the existing
service with a protected configured credential. Login links and pending OAuth
approvals do not survive a restart; restart the connection from the native
client afterward.

Signing in to the dashboard lasts 24 hours and survives a restart. **Log out**
ends it in this browser, and **Sign out everywhere** ends it in all of them. A
new `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` also ends every sign-in made with the old
one. The server keeps only a hash of each sign-in, in
`~/.gbrain/serve/admin-sessions-<port>.json`.

## Open the owner dashboard

```bash
gbrain mcp admin login-link --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
```

Deliver the returned `url` privately to the requesting owner. The link is
single-use and expires after five minutes. **Do not fetch, preview, or open it
to test it.** Doing so can consume it before the owner arrives. A plain `/admin/`
URL opens the login page; it does not authenticate the browser.

During native OAuth connection, the browser may already show a URL containing
`oauth_request`. Preserve that opaque request ID:

```bash
gbrain mcp admin login-link --oauth-request REQUEST_ID \
  --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
```

This lets the owner open the new link in a fresh browser/tab and still reach the
pending consent page. Review the client, redirect URI, permissions, and sources
before approving. Only then does the native client receive an authorization
code. The native client keeps its PKCE verifier and performs the exchange;
the administering harness should not construct a replacement authorization URL.

If the request expired, was completed, or the server restarted, restart the
connection from the native client to obtain a new request. Reissuing a login
link cannot recreate a lost OAuth request or verifier.

### Approve a connector from your own browser

A connector that registers itself (dynamic client registration, as grok.com's
custom connector does) opens the brain's owner login page in a popup. The
brain's owner approves it privately, without an agent in the middle:

1. Keep that popup or tab: its address is the brain's `/admin/` page with an
   `oauth_request` that identifies the waiting connector.
2. Sign in as the owner in that same browser. A browser that already has an
   owner session goes straight to the approval page. Otherwise, run the command
   the page shows in your own terminal on the computer that runs the brain
   (`gbrain mcp admin login-link --url https://brain.example.com/mcp
   --oauth-request REQUEST_ID --admin-token-file ~/.gbrain/serve/admin-token`)
   and open the link it prints in that browser, or use the owner bootstrap
   credential under the page's fold.
3. Review the client, redirect URI, permissions and source, then approve. The
   connector finishes its own token exchange.
4. If the request expired, was completed, or the server restarted, start again
   from the connector's Add step.

Whoever opens the login link is signed in as the owner, so it never goes
through an assistant's chat: run the command yourself rather than asking an
agent to. When someone else runs the brain host, the page's folded prompt asks
them for the link, and they deliver it to you privately as described above.

## Register and connect a client

First choose how the **intended harness** connects:

| Connection | Registration | Delivered setup |
| --- | --- | --- |
| Native OAuth, public PKCE | `mcp admin register`, auth method `none` | Endpoint, client ID, redirect URIs, scopes; no secret |
| Native OAuth, confidential PKCE | `mcp admin register`, auth method `client_secret_post` or `client_secret_basic` | Same metadata plus an explicitly exported private secret |
| Machine credentials or managed bearer configuration | `mcp grant --harness …` | Existing private machine handoff for `gbrain connect` |

### Native OAuth with PKCE

Get the exact redirect URI from the intended client's connection settings or
current documentation. Do not invent it. Repeat `--redirect-uri` when the client
requires multiple callbacks. Select the authentication method the client uses.

Preview a public registration:

```bash
gbrain mcp admin register agent-example \
  --redirect-uri https://client.example.com/oauth/callback \
  --token-endpoint-auth-method none --profile memory-writer --source default \
  --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --dry-run --json
```

Review the result, then repeat without `--dry-run`. Native registration grants
`authorization_code` and `refresh_token`; it does not mint a machine token.
Without explicit permissions, the CLI defaults to `read` on source `default`.
Use `--profile` for a preset or `--scopes` for explicit scopes. If both are
supplied, explicit scopes override the profile's scope list; review the resulting
operation and source restrictions as well.

For confidential PKCE, change the method to `client_secret_post` or
`client_secret_basic` and add `--credentials-out /absolute/private/oauth-setup.json`
when creating the client. Do not distribute that file to a public client.

Generate instructions for the registered client:

```bash
gbrain mcp admin setup CLIENT_ID --harness generic --flow authorization-code \
  --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
```

Use the actual harness ID from `gbrain mcp adapters`; `generic` gives the native
protocol/settings path without pretending to install a vendor configuration.
Setup reads the registration's real authentication method and redirect URIs.
Add `--credentials-out /absolute/private/oauth-setup.json` only when a private
credential delivery is required. This `OAuthClientSetup` document is distinct
from a machine handoff: do not pass it to `gbrain connect --credentials-file`.

Enter the supplied fields in the native client's MCP settings and initiate its
OAuth connection. Sign in as owner and approve the pending request as described
above. **Registered** and **setup delivered** do not mean **connected**: observe
a successful authenticated MCP call inside the actual harness.

### Machine credentials

```bash
gbrain mcp grant agent-example --harness codex --profile memory-writer \
  --source default --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token \
  --credentials-out /absolute/private/machine-handoff.json --json
```

Use `--dry-run` first for a preview. Deliver the private handoff to the target
harness, then follow [installation and verification](../guides/hosted-harness-access.md#2-install-inside-the-intended-harness)
there. For an existing client, `mcp admin setup CLIENT_ID --harness ID --flow
client-credentials` produces its matching instructions; credential recovery is
explicit via `--credentials-out`.

### Self-service dynamic registration

Manual owner registration works without dynamic client registration (DCR).
Enable `--enable-dcr` on the existing service only when the owner chooses
self-registration for native clients. DCR does not grant owner administration
or bypass consent. Its scope ceiling and redirect validation remain enforced;
see [DCR](DEPLOY.md#dynamic-client-registration-dcr). If DCR is disabled, manually
register the client and enter its metadata where that harness supports it.

A self-registered client lands on the `default` source and is marked
`registered_via = 'dcr'` in `oauth_clients`. At its first consent the owner
picks the source it reads and writes; the choice is recorded in the grant audit
(`action: consent`, revision 1). After that the consent screen shows the source
read-only, and the source changes only through the Agents page or
`gbrain auth rescope --client`. Clients registered before this marker existed,
operator-registered clients and `client_credentials` clients never get the
choice.

## Inspect clients and edit access

```bash
gbrain mcp admin clients --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
gbrain mcp admin client CLIENT_ID --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
```

The list includes active and revoked registrations. Inspect the client ID,
connection method, sources, effective grant, and revision before acting.
Inspection never reveals the secret or reads a credential delivery for display.
Dashboard filters may hide revoked clients; clear that filter to see all rows.

Preview a permission change against the inspected revision:

```bash
gbrain mcp grant agent-example --client CLIENT_ID --if-version REVISION \
  --harness generic --profile memory-reader \
  --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --dry-run --json
```

The example omits source and path flags to preserve the client's existing
restrictions. Review before/after and repeat without `--dry-run`. Omit `--profile` to preserve
the existing profile, scopes, operation snapshot, and restrictions while editing
specific flags. An explicit profile regrants its eligible operations. A stale
revision refuses the edit; inspect and preview again.

Removed scopes and source/path/operation restrictions apply to subsequent
requests. Added scopes require a fresh token; refresh cannot widen the original
token's scope ceiling. Native OAuth clients must reconnect and obtain fresh
owner approval; a self-registered connector that asks for its old scope again
is granted its whole widened scope. TTL changes affect future tokens only.

For one bot acting for several members of a shared brain, give each member a
separate client or token restricted to that member's sources. The grant is the
security boundary; a request's `source_ids` can only narrow inside it. See
[a bot acting for many members](../guides/multi-source-brains.md#a-bot-acting-for-many-members).
Grants are per source, so lay sources out by who may read them
([guide](../guides/multi-source-brains.md#lay-out-sources-by-who-may-read-them)).
Inside one source, bind each member's credential with `gbrain auth rescope
--token <name> --member <id>` (or `--client`) and put `readable_by` on the pages
only some members may read, or keep a whole folder to them with `gbrain access
rule add --prefix <folder>/ --readers <members> --source <id>`.
A member-bound credential whose write source is `default` (no `--sources`, or an
OAuth client at its registration default) or a federated source keeps a page it creates to that
member until the member names more readers
([details](../tutorials/company-brain.md#two-scoping-models-pick-the-one-that-matches-your-shape)).
One agent serving several people in a shared channel holds `--may-act-for
<members>` instead, and its harness names each request's audience
(`X-Gbrain-On-Behalf-Of` or request-level `_meta.on_behalf_of`); it reads only
what every named person may read.
A trusted system that already knows who each person is (QM) instead holds the
attest right: register a client-credentials client, grant it with `gbrain auth
rescope --client <id> --attest-actor qm [--attest-ops <op,...>]` (default
`get_write_request,memory_recall,memory_write`; `--attest-sources <scope sources>` lets `memory_write` save to a shared scope's
`memory/scope` page, see the [QM guide](../guides/qm.md#shared-scopes-projects-channels-teams)), and link each person's canonical id with `gbrain
access member link <member> --qm <id>` (`unlink`, `links`). Its `x-qm-actor`
header then runs each attested operation as that member, never reading private
pages; see [attested-actor refusals](../guides/write-refusals.md#attested-actor-refusals).
`remember` saves to the person's own page `memory/members/<member>` (private,
read back only by that member, written remotely by no one else); an attested call's
`share: true` or `visibility: "world"` is refused (`attested_share_refused`), while a credential
bound to a member may pass `share: true` to save on the subject's page for everyone who reads
the source (refused with `share_target_restricted` on a page whose facts are kept private;
a share about another member is held private until the brain owner confirms it with
`gbrain trust confirm tp<N>`; only the brain host, or the member a shared fact is about,
withdraws a shared fact); the reply names the `page` and `visibility`. `delta` cursors, write receipts
(`get_write_request`, `list_write_requests`, `cancel_write_request`) and agent
jobs (`submit_agent`, `get_agent_job`) belong to the person they were made for.
QM's memory pair, `memory_recall` and `memory_write`, reads and saves that
person's facts ([QM guide](../guides/qm.md)); the personal tools of its contract v3
(`query`, `get_page`, `whois`, `context_pack` and the rest) stay out of the default
list, so add each to `--attest-ops` only for the client serving the person's own DM; `forget` and `forget_fact` withdraw
only a fact on the person's own page (also for a credential bound to a member).
A request carrying `x-qm-audience` is refused (`audience_not_supported`). Not attestable yet, because what they
read or write is not yet kept to the person: `list_write_conflicts`, `capture`,
`extract_facts`, `takes_add|update|resolve|supersede`, and every page write (`add_timeline_entry`,
`add_link`, `put_page`, `edit_page`, tags, deletes, uploads and the rest: the contract's `deferred_ops`); an attested timeline entry or link goes
through `memory_propose` and waits for your `gbrain memory-proposals approve` ([QM guide](../guides/qm.md#proposed-writes)). An `--attest-ops` list that already names one of these is refused for it
(`actor_not_attested`, reason `op_not_attested`), and a queued attested write of one fails when it publishes.
An attested read sees what that person sees, private facts included, and gbrain
cannot tell who else reads the answer. Use the attest client only for QM's
personal-scope memory route: never register it as a model-callable MCP connector
or route it to shared scopes ([QM guide](../guides/qm.md#set-up-on-the-brain-host)).
An attested read that names `source_id` or `source_ids` (`get_page`, `entity`, `whois`, `get_backlinks`,
`get_timeline`, `find_experts`, `volunteer_context`, `query`, `memory_recall`) reads those sources as their
audience, never as the person; `--attest-read person` makes such reads run as the person, and `--attest-read scope`
also refuses every call that names no person (`actor_required`) ([QM guide](../guides/qm.md#reads-that-name-sources)).
A source bound to a member (`gbrain access member source add <member> <source>`, trusted local CLI only) is personal:
an attested call reads its grant minus personal sources bound to anyone else, a read that names sources as their
audience reads none, and a hidden source is refused like one outside the grant. A key bound to a member other than
the owner that has no source list, and a stdio server bound to such a member, read their floor minus personal sources
bound to anyone else too; `gbrain <read> --as <member>` previews that view. Binding never widens a grant
([QM guide](../guides/qm.md#each-persons-own-sources)).
`gbrain access check --token <name>` shows the
result ([Model C](../tutorials/company-brain.md#two-scoping-models-pick-the-one-that-matches-your-shape)).

From another machine, the owner manages the attest right, members, links and
QM's memory proposals over the running server:

```bash
gbrain mcp admin attest CLIENT_ID --attest-actor qm [--attest-ops <op,...>] --dry-run \
  --url https://brain.example.com/mcp --admin-token-file /absolute/private/admin-token
gbrain mcp admin member-add alice-example --email alice@example.com --url … --admin-token-file …
gbrain mcp admin link alice-example --qm U0ALICE --dry-run --url … --admin-token-file …
gbrain mcp admin link --email alice@example.com --qm U0ALICE --dry-run --url … --admin-token-file …
gbrain mcp admin memory-proposals approve <request_id> --dry-run --url … --admin-token-file …
```

The other commands are `--attest-actor none` (clear the right),
`attest CLIENT_ID --attest-read person|scope|none` (how a call that names sources reads them,
as `gbrain auth rescope --attest-read` sets it),
`member-set ID --email ADDR|none`, `member-disable|member-enable ID`, `members [--all]`,
`unlink --qm ID` and `links [--member ID]`. A member's email is optional,
stored lower-case and unique per brain; `link --email` finds the one member that
declares it and makes the same link `link ID` makes, and an unknown email is
`not_found` and creates nothing. `memory-proposals list [--source ID] [--cursor C]`, `show ID`,
`approve ID` and `deny ID --reason TEXT` review proposals as `gbrain memory-proposals` does
(text fenced, one request id per decision, `decided_by: admin-api`; an approve whose write did
not commit reports `outcome: failed` and exits 1). They call `/admin/api/access/attest`,
`/admin/api/access/members`, `/admin/api/access/member-links` and
`/admin/api/memory-proposals`. A leaver's handover runs over
`/admin/api/access/handover` (preview, apply, undo) and
`/admin/api/access/handover/<id>` (status); see
[member handover](../guides/member-handover.md#from-the-admin-page-no-shell-on-the-server). These routes accept only the owner session:
no OAuth token and no MCP tool reaches them. They refuse exactly what the
local commands refuse, and each applied change is logged as `access_admin` in
the request log. Removing a member stays a brain-host command
(`gbrain access member rm`).

New `memory-reader`, `memory-writer` and `coding-agent` grants are callable on
the full surface and list the seven memory verbs, `get_page`, `correct` (when the grant
can write) and `request_tools`, which
returns any other tool's schema (`gbrain auth clients` shows the surface as
`full (set by install)`); `gbrain agent register` daily-driver and coding-agent
clients without `--surface` do the same. Their operation snapshot is still the
ceiling, so a reader still has no write operation. To list every tool, pin the
surface: `gbrain auth rescope-client <client_id> --surface full`.
`delegating-agent` grants keep the starter surface. Clients granted before this
keep their stored surface and listing: no migration or repair changes it, and
re-applying a profile to an operator-pinned client keeps its full listing.

### Grants that cannot reach new operations

A grant can be unable to call operations its scopes allow for three proven
reasons: its operation snapshot excludes them, its stored client surface (the
pin, for example `starter` on an older profile client) hides them, or the
server's surface is narrower. The connection itself sees counts, never names,
in `whoami` (`grant_diagnosis`) and `gbrain://capabilities`; operations outside
the grant's scopes are never counted. On the host, `gbrain doctor` reports
`grant_new_ops_available` with each grant's blockers and the operation names.
A grant missing only the membership operations the owner approves by name
(`join_brain`, `sync_brain_skills`, `leave_brain`) leaves the check `ok`: it
lists them with the command that adds them, because adding them is the owner's
choice, not a repair. Likewise, an OAuth client with a deliberately narrowed
operation snapshot (catalog provenance recorded, zero excluded operations
postdating the snapshot, and no client surface pin blocking) leaves the check
`ok` with no widening fix, listed in the message and `details.grants`.

The connection is also told in band, without asking: the
`grant_blocked_operations` notice arrives once per session (once per
(principal, transport session); for a stateless HTTP call with no session id,
once per (principal, grant revision), so three stateless calls get one notice
and a rescope is diagnosed afresh). It names the same blockers with counts,
keeps grant age apart, and its `fix` (`next: tell_user_to_run`) is the preview
command, then the apply command in `then`, for the owner to run on the host;
`fix.verify` is this doctor check or `whoami` on the same connection. A
missing scope is named only on a refused call. When the server surface alone
blocks, the fix is the read-only doctor check, because no grant change lifts
it. A result that left out takes a hidden tool serves carries
`hidden_tool_content`, whose `fix` is the step that connection can take:
calling `takes_list`, one `request_tools {surface}` widen (within the server
ceiling, never past an operator pin), or this grant repair
([connection notices](../guides/repair.md#connection-notices)).

Grant age is reported apart from those blockers. A snapshot written before
this release carries no record of the operation catalog it was written
against, so an old profile snapshot and a deliberate restriction look the
same: such a grant reports "this grant's snapshot excludes N currently eligible
operations; original intent unknown". Only a snapshot written with catalog
provenance (new grants, and any later write that sets a new snapshot) is said
to predate operations. Identically shaped grants get identical output, and
nothing is widened automatically: ask the user first.

The commands differ by credential type:

```bash
# Legacy token: list the operations added since the snapshot, preview adding them, then add them
gbrain auth rescope --token NAME --refresh-operations
gbrain auth rescope --token NAME --refresh-operations --add OP1,OP2,... --dry-run
gbrain auth rescope --token NAME --refresh-operations --add OP1,OP2,...

# OAuth client: no refresh; pass the whole new snapshot, plus --surface full when the pin blocks too
gbrain auth rescope --client CLIENT_ID --operations OP1,OP2,... --surface full --dry-run
gbrain auth rescope --client CLIENT_ID --operations OP1,OP2,... --surface full
```

`gbrain doctor` fills the list with every operation it counted for that
grant except the membership operations below (for a client, the current
snapshot plus those), and each `--dry-run` prints the operation list before
and after without changing the grant. Counted membership operations are listed
apart with a second command that adds them by name; it is never the doctor
fix, because only the owner approves them.

`--refresh-operations` is token-only (a client gets
`client_refresh_operations_unsupported`). Removing the snapshot instead is a
separate, disclosed choice, never the default repair: `--operations all` for a
client (`--reset-default operations` for a token) stores no snapshot, so the
scopes and surface allow every operation, including ones later upgrades add.

Two exceptions no snapshot change alone covers (the grant diagnosis lists them
in `prerequisites[]` as `{operation, prerequisite, fix}`):

- Membership operations (`join_brain`, `sync_brain_skills`, `leave_brain`)
  need explicit approval by name. A grant with no snapshot never reaches them,
  so the diagnosis counts them as unreachable. On a token with no snapshot,
  `--refresh-operations` previews them, and `--refresh-operations --add
  join_brain` writes a snapshot of every operation the scopes allow today plus
  exactly the added one. Operations later upgrades add then need their own
  refresh. `--all-new` is refused there; name each membership operation.
- `confirm_memory` promotes trust only with the `memory_confirm` scope, which
  the brain owner grants from the local CLI. Admitting it to a snapshot lets
  its dry-run and no-op paths run, not promotion.

### Access-token lifetime

An access token lives at most 90 days (7,776,000 seconds), whatever a
client's stored lifetime or the server's `serve --http --token-ttl` says.
`--token-ttl` and every grant editor accept 60 to 7,776,000 seconds; `serve`
refuses anything else at startup.

Upgrading to this release brings older settings inside that range once:

- A stored client lifetime above 90 days becomes 90 days. One below 60 seconds
  becomes 60 seconds, and a zero or negative one becomes the server default.
  Each change bumps the client's grant revision and writes an audit row.
- Access tokens already issued expire no later than 90 days after they were
  issued. A token older than that stops working. No expiry is extended.
  Refresh tokens and legacy bearer tokens are unchanged.

`gbrain auth clients` marks each affected client (`token_lifetime_clamped` in
`--json`). A client with a refresh token or machine credentials gets a new
access token on its next refresh. A native OAuth client whose token has
expired and whose refresh token is gone must reconnect and get owner approval
again. Restart every running `gbrain serve --http` process after upgrading so
it issues tokens under the new limit.

When `whoami` reports `token_ttl_invalid`, the stored lifetime is outside the
range and every grant change is refused until it is fixed. Add the
`--token-ttl <APPROVED_TTL_SECONDS>` choice from its repair template, for
example `gbrain auth rescope-client CLIENT_ID --token-ttl 7776000 --dry-run --json`,
then apply the same flags without `--dry-run`.

## One token, several people

A credential reads the same pages whoever talks to its agent: an unbound one
everything its grant reaches, one bound to a member what that member may read.
An agent that several people talk to (a Slack, Telegram or Discord bot, a
shared OpenClaw or Hermes, Claude Code with a chat-channel plugin) through
such a credential can answer one person with pages only another person may
read. In a measured multi-user pilot with
one unscoped bot token, telling the agent that gbrain was live lowered pass
rates by 9 to 21 points, and every added cross-scope failure cited a channel
page the bot grant returned.

gbrain warns with `unscoped_multi_user_token` (a safety notice) when an
install route sets up such access on a brain that serves several people
(`gbrain access serves`: config `access.serves`, else two or more enabled
members). On a brain that serves one person every credential reads that
person's own pages, so no route warns and the doctor check is not applicable.
When whom the brain serves cannot be read (no local brain, a remote host), the
warning stays on.

| Route | Warns when |
|---|---|
| `gbrain setup openclaw`, `setup hermes`, `setup grok-bot`, `setup muse` | a bot harness |
| `gbrain setup claude-code` | a chat-channel plugin (telegram, discord, slack, imessage, whatsapp, signal) is enabled |
| `gbrain mcp grant`, `gbrain connect` | the harness is a bot harness, or the grant reads chat from 2+ channels |
| `gbrain skillpack scaffold` | the target is OpenClaw's or Hermes's own workspace |
| `gbrain auth create`, `gbrain auth register-client` | the new credential reads chat from 2+ channels |

Chat pages are the slack, DM, iMessage, Discord, Telegram, WhatsApp, Signal,
SMS, chat and channel page types that a remote caller can see. A channel is
the page's `channel`, `chat` or `conversation` frontmatter, a leading
`#name` in its title, or else its source; every DM page counts as its own
channel. The warning goes to stderr (an `[AGENT]` block when stdout is not a
terminal) and into the `notices` or `warnings` list of a `--json` result.
It never changes a grant or an exit code. A credential holding
`--may-act-for` is not flagged. Its reads follow the audience its harness
names, and a call that names no audience reads the credential's full grant, so
the harness must name one on every call.

The owner's own turn in a group chat is different: the owner should get the
whole answer, so the harness declares a room (`X-Gbrain-Room` or
`_meta.room`) instead of an audience. The read is unchanged and each item is
marked with what the room could read. The owner's credential needs no
`--may-act-for` for this; any other member's credential needs it to cover the
room. See [rooms](../guides/rooms.md).

`gbrain doctor --only unscoped_multi_user_token` runs the same detection over
every active token and OAuth client, and over the local agents setup wired: it
warns when one of them reads chat from 2+ channels, and reports a wired bot
harness with no such chat as information. A remote `run_doctor` caller gets a
count, never credential names.

Fix it by binding first:

- Bind the credential to the person who uses the agent:
  `gbrain auth rescope --token <name> --member <id>` (or `--client <id>`). For
  one agent several people share, bind it to their audience instead:
  `gbrain auth rescope --token <name> --may-act-for <members>`, and have its
  harness name each request's audience. For a local stdio agent, label each
  person and bind its server with
  `gbrain setup claude-code --members <id,...>` or `gbrain setup codex --members <id,...>`
  (`--stdio-member <member>` when one person alone uses it); for another harness, preview
  `gbrain access serves several --members <id,...>`, then apply it with `--yes`. For a
  bot harness (OpenClaw, Hermes, Grok Bot, Muse), which setup cannot bind, set
  `gbrain config set mcp.stdio_may_act_for <members>`; once it holds a valid list (not
  `none`), doctor stops flagging those harnesses. A Claude Code channel plugin keeps its finding.
- Narrowing only, which leaves the credential unbound: when the channels sit
  in different sources, grant one audience's source with
  `gbrain auth rescope --token <name> --sources <source>` (or for a new harness
  grant `gbrain mcp grant <name> --source <source> --federated-read <source>`),
  or pin a stdio agent with `GBRAIN_SOURCE=<source>` and
  `gbrain sources unfederate <source>`. Keep a channel's source out of unscoped
  reads with `gbrain sources unfederate <id>`.
- When the chat sits in one source, a source grant cannot separate it: mark
  the pages nobody else may see `visibility: private`. That hides them from
  the agent only while its access may not read private pages.
- Don't rely on `source_ids`: it narrows only the call that sends it, so
  recall, list_pages or any read without it reads the token's full grant.
  The fix is per-person access.
- Per-person access: give each person's agent its own credential bound to
  them (`gbrain access member add <id>`, then
  `gbrain auth create <name> --member <id>`, which mints read and write only
  unless you pass `--scopes`) and put `readable_by` on pages
  only some people may read. One agent in a shared channel instead uses a
  credential made with `gbrain auth create <name> --may-act-for <members>`,
  and its harness names each request's audience on every call (see
  [above](#inspect-clients-and-edit-access)); a call that names none reads the
  credential's full grant. Never bind a shared agent's credential to one
  person: it then reads as that person for everyone who talks to it.

## Credentials on the dashboard

**Say to your agent:** *"I want to give you my Exa key without pasting it here."* The agent sends you a link such as
`https://brain.example.com/admin/#credentials?add=exa`. You sign in as the owner, type the key into the form and save it. A sign-in link from `gbrain mcp admin login-link` opens the dashboard, so open the key link again after it.

The **Credentials** page lists the API keys and website logins in the [credential vault](../guides/credential-vault.md). There the signed-in owner can:

- **Add** a key or a website login under any name, with a website or host, a username and a note. A second one with the same name is saved beside the first, so nothing is replaced by accident.
- **Edit** the name, website, username or note without typing the key or password again.
- **Replace** or **remove** one. The old value is gone for good.
- **Switch** a key GBrain uses itself on or off. Those are the ones named OpenAI, Anthropic, Gemini, Voyage, Exa and GitHub; adding one asks whether GBrain may use it. A GitHub source reads with the saved key only after you [allow that source](../guides/github-source.md). If the server has its own key for that provider, the one you type is checked with the provider and then [used first](../guides/credential-vault.md#keys-gbrain-itself-uses).
- **Show** one. It hides again after 30 seconds. Google and chat sign-ins are never shown.

Below them, the page lists the logins your agents use to reach this GBrain: name, created, last used, sign-in type and scope. A login's own key can't be shown, because GBrain keeps only a fingerprint of it. Add, change or revoke logins on the **Agents** page.

<a id="set-up-encryption-on-the-dashboard"></a>
### Set up encryption

Until you set up [encryption](../guides/credential-vault.md#encryption), what you save is kept as plain text on the computer that runs GBrain, and the page says so.

1. Choose **Set up encryption**, then **Show my recovery key**.
2. Save that line in two places away from the computer that runs GBrain, such as a password manager and a printed page.
3. Paste it back from one of them and choose **Turn on encryption**.

Nothing is set up before step 3, so you can stop and start again with a new key. GBrain keeps the recovery key nowhere: not in a file, a log, the page's address or the browser's storage. **In a container, open "Where this computer keeps its own key" in step 3** and name a file that outlives an update, outside `.gbrain`. Best is [a secret file of your host](../guides/credential-vault.md#machine-key-from-the-host), which is on another disk than your data.

**If that key is lost,** the page says that the saved sign-ins can't be opened and where the key file should be. Nothing is deleted. Put the file back, or choose **Use my recovery key** and paste it.

For a program that calls these routes: `POST /admin/api/v1/encryption/confirm` takes `machine_key_path`, and `machine_key_exists: true` when the host has made that file. Then a missing file is refused and never made up. `new-recovery-key` takes the same two fields, so this can be checked before a key is shown.

The sign-ins you already had for Slack, ChatGPT, Claude, Fireflies and iMessage are encrypted at the same moment. The page names each one that is still readable somewhere and says why; **Try again now** tries those again. It can't encrypt [what another program keeps for itself](../guides/credential-vault.md#connector-sign-ins).

If the set-up was started with `gbrain custody init`, the page asks only for that recovery key, and names the copy that is still on the computer. The key is shown only on a private address. On a public one you can paste a recovery key you already have.

### Private key files

Once encryption is on, **Private key files** keeps SSH keys and other files of up to 1 MB in the same encrypted store as [`gbrain custody`](../guides/credential-custody.md). Look at one for 30 seconds, copy it, save it to your device, replace it or remove it. Replacing keeps the version before (`gbrain custody get <name> --previous --out <file>`) and deletes any older one for good. The page doesn't ask for a backup first, and says which files have none.

### Who can see them

Only the dashboard's sign-in opens this page. An MCP login can't use it, not even one with the `admin` scope.

**Keys and files are shown only on a private address:** this computer, the local network, or a tailnet. On a public address, and through Tailscale Funnel, the page still saves keys and refuses to show them. To allow it anyway, start the server with `GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY=1`; whoever gets hold of an owner session can then read every saved key from the internet. The server's own address, the address in the browser, the computer the request comes from and everything a proxy reports about them all have to be private. A proxy that hides all of that makes the internet look like this computer, so give the server its real address with `--public-url`. A proxy that sends the `Forwarded` header always counts as public.

**Every look is in the request log** as `saved_key`, with the name of the key or file, the action, the web sign-in and the time, never the key. If GBrain can't write that row, it doesn't show the key. Saving, editing, replacing, switching and removing are logged too; if that row can't be written, the change stays and the server's own log says so. These rows are never pruned. Changes made with `gbrain creds` on the computer itself aren't in this log.

## Dashboard API keys

**Say to your agent:** *"Make a read-only API key for my notes app."* The
agent mints it from the dashboard's **+ API Key** form or runs
`gbrain auth create notes-app --scopes read` on the brain host.

The dashboard form and `POST /admin/api/api-keys` mint a legacy bearer token
with the same grant shape as `gbrain auth create`. The request body takes:

| Field | Default when omitted | Accepted values |
| --- | --- | --- |
| `name` | required | 1-128 printable characters; names need not be unique |
| `scopes` | `read,write` | a non-empty list of registered scopes; `admin` only when listed |
| `sources` | no source grant (the `auth create` default) | active source ids; the first is the write source |
| `takes_holders` | `world` | `world`, `brain`, `people/<slug>`, `companies/<slug>` or a bare slug |

The response carries the token once, the key `id`, the effective grant
(`scopes_applied`, `sources_applied`, `takes_holders_applied`) and
`defaults_applied`, the fields that took their defaults. An unknown scope,
source or holder, or a bad name, refuses with `invalid_params` and mints
nothing; the message lists the valid values. The plaintext token is never
written to request logs or the live activity feed.

```bash
curl -s -X POST "$BRAIN/admin/api/api-keys" -H 'content-type: application/json' \
  --cookie "$ADMIN_COOKIE" -d '{"name":"notes-app","scopes":["read"]}'
# the gbrain auth create equivalent on the brain host:
gbrain auth create notes-app --scopes read --takes-holders world
```

`GET /admin/api/api-keys` lists every key with its `id`, `status`, `scopes`,
`sources` and `takes_holders`. `POST /admin/api/api-keys/revoke` takes
`{"id": "<key id>"}` and revokes exactly that key; a same-name sibling keeps
working. The CLI equivalent is `gbrain auth revoke --id <id>`.

### Tokens without scopes

A token minted without scopes (every dashboard key before scopes were
required, and `gbrain auth create` without `--scopes`) holds full read, write
and admin access. `gbrain doctor` warns `legacy_token_null_scope` with the
count and, per token, the command that narrows it
(`details.tokens: [{id, name, argv}]`). Narrowing removes admin operations from
that key, so ask the user first:

```bash
gbrain auth rescope --id TOKEN_ID --scopes read,write
```

## Legacy token grants

**Say to your agent:** *"Let the hosted token read the workspace source too."*
or *"Lock that old token out of every source."* The agent runs
`gbrain auth rescope --token <name>` on the brain host.

`gbrain auth rescope` is one grant editor for legacy bearer tokens
(`gbrain auth create`, `gbrain bootstrap harness`) and OAuth clients. Only the
flags you pass change; the secret is unchanged and grants apply on the next
request. With no grant flag it prints the stored grants. A bare name works
when it names exactly one token or client; a name that matches both refuses
(`rescope_target_ambiguous`), so pass `--token` or `--client`. `--json`
prints the result, and any refusal, as JSON on stdout.

```bash
gbrain auth rescope --token agent-example                     # print the stored grants
gbrain auth rescope --token agent-example --sources workspace,default
gbrain auth rescope --token agent-example --takes-holders world,brain
gbrain auth rescope --token agent-example --operations get_page,search,query
gbrain auth rescope --token agent-example --sources none        # deny-all
gbrain auth rescope --token agent-example --reset-default sources,takes-holders
gbrain auth rescope --id TOKEN_ID --sources default --if-version 3 --dry-run --json
gbrain auth rescope --client CLIENT_ID                       # print the stored grants, no change
gbrain auth rescope --client CLIENT_ID --sources workspace,default --operations get_page,search
gbrain auth rescope --client CLIENT_ID --takes-holders world,brain
gbrain auth rescope --client CLIENT_ID --sources none          # deny-all, secret unchanged
gbrain auth rescope --token agent-example --private-pages granted-sources  # private pages in its granted sources
gbrain auth rescope --client CLIENT_ID --private-pages none    # hide them again
gbrain auth rescope --token agent-example --read-shared on       # also read every shared source, now and later
gbrain auth rescope --token agent-example --sources none --read-shared off  # narrow a switched key to no source
gbrain auth rescope --token agent-example --private-facts granted-sources  # private facts in its granted sources
gbrain auth rescope --client CLIENT_ID --private-facts none    # world-only facts again
```

| Flag | Value | Effect |
| --- | --- | --- |
| `--sources` | `a,b` or `none` | Source grant; the first id is the write source, the list is the read set. `default` is the source named `default`; to restore the no-grant floor use `--reset-default sources`. `none` grants no source, so reads and writes to every source are refused (`permission_denied`, `fence=no_source_grant`), including writes accepted before the change; the token or client keeps its scopes and secret. A client with `none` takes no `--read-sources`, and a delegating agent client cannot hold it. |
| `--read-sources` | `a,b` | Client only: a read set that differs from `--sources`. |
| `--takes-holders` | `a,b` or `none` | Takes-holder allow-list for a token or client (default `world`); `none` hides every take. A client with no list that is bound to the brain owner reads every holder in its own direct calls with no room declared; its agent jobs and group-chat calls read world takes until GST-3066. |
| `--operations` | `op,...`, `none` or `all` | Operation snapshot; `none` refuses every operation. Client only: `all` stores no snapshot and clears the profile, so the scopes and the surface alone decide, including operations later upgrades add (tokens: `--reset-default operations`). |
| `--scopes` | `read,write,...` | Replaces the scopes. |
| `--private-pages` | `granted-sources` or `none` | Whether remote reads see `visibility: private` pages. `none` (the default for every token and client) hides them, as before. `granted-sources` shows them only in the sources this grant names: a token's `--sources` list, or a client's write source plus its read sources. The no-grant floor, federated sources the grant does not name, a client's bound source and a request's `source_id` / `source_ids` never add a source. The grant applies to `search`, `query`, `recall`, `entity`, `get_page`, `list_pages`, `get_chunks`, `get_versions`, `get_timeline`, `get_links`, `get_backlinks`, `traverse_graph` and `resolve_slugs`. `context_pack`, `delta`, `think`, recorded-time reads (`get_page` and `get_versions` with `known_as_of`) and every write keep hiding private pages even in a granted source, so a page `get_page` returns can read as missing there. In a named source it also opens privacy-alias pages (`access`, `confidentiality`), atoms, concepts and events derived from private or unknown origins, and pages with private declared lineage; pinned questions stay owner-only. Stored in its own column, not in the legacy permissions JSON, so a harness token rotation does not carry it; the rotation prints the rescope that grants it again. |
| `--private-facts` | `granted-sources` or `none` | Whether remote reads see facts saved with `visibility = 'private'` (facts saved before `facts.default_visibility world`, for example). `none` (the default for every token and client, and what an upgrade leaves every existing one at) keeps remote fact reads world-only, as before. `granted-sources` makes the key read every private fact in the sources its grant lists, including facts saved private on purpose. A source opens only when the grant lists it by id (a token's `--sources` list, or a client's write source plus its read sources); a source the key merely reaches never opens: not the no-grant floor, not a source federated before or after the grant was written, not a client's bound source, not a request's `source_id` / `source_ids`, and not a source the key reads through `--read-shared on`. No fact is rewritten, so `none` takes effect on the next request. It never opens a fact held on, provenanced from or about a private, privacy-alias, `readable_by`, folder-ruled, quarantined, missing or member page (the pages `gbrain repair open-facts` refuses to open), nor a fact with no page to check: one with no holding page, or from a transcript lane (conversation extraction, the conversation archive, capture hooks, transcripts, connectors). Every other fact rule (provenance and entity page gates, trust floor, withdrawals) still applies. It applies to a credential's own non-mutating reads (`recall`, `search`, `query`, `entity` and the other fact reads); `context_pack`, `delta`, writes, an asserted audience, an attested actor and a scope read stay world-only. A credential that lists `--attest-sources` cannot hold it. Only the local CLI on the brain host sets it: no MCP operation and no admin HTTP route does. Stored in its own column; a harness token rotation does not carry it. |
| `--read-shared` | `on` or `off` | Also read every shared source, now and later: `default` plus every federated source, never a guest source or, for a key bound to a member other than the brain owner, another member's own source. A source federated later is read on the next request with no re-grant. Writes stay in the write source. `off` (the default for every token and client, and what an upgrade leaves every existing one at) reads only the grant's sources. A token needs a source list: a token with no `--sources` already reads every shared source. A switched token or client cannot also hold `--sources none`, so narrow it with `--sources none --read-shared off` in one command (`read_shared_needs_source`). It never opens private pages or private facts in a source the key reaches only through it. `gbrain auth create` and `gbrain auth register-client` take it too; the admin grant API takes `read_shared: true\|false`. Stored in its own column, apart from the source list; a grant edit by an older build turns it off rather than widening the key. |
| `--reset-default` | `sources,takes-holders,operations` | Token only: restores the `auth create` default for those axes: no source grant (the historical `default` floor), holders `world`, no operation snapshot. |
| `--refresh-operations` | with optional `--add op,...` or `--all-new` | Token only: previews operations added since the snapshot. Without `--add` or `--all-new` nothing is widened. |
| `--if-version` | `N` | Refuses unless the stored grant revision is `N`; the refusal names the current revision. |
| `--adopt-permissions` / `--adopt-columns` | | Token only: resolves grant drift (below). |

Names are not unique; when several active tokens share a name, pass `--id`
from `gbrain auth list`. The older commands stay as aliases:
`gbrain auth rescope-token <name> ...` is `auth rescope --token <name> ...`,
`gbrain auth rescope-client <client_id> ...` is `auth rescope --client
<client_id>` with its own flags (`--source`, `--federated-read`,
`--allowed-operations`, `--surface`, `--profile`, ...), which also pass through
`auth rescope --client`, and `gbrain auth permissions <name>
set-takes-holders <list>` is `auth rescope --token <name> --takes-holders <list>`.
For a client, `--allowed-operations all` and `--operations all` are aliases:
both store no operation snapshot and clear the profile.

`gbrain auth clients` (text and `--json`) reports each client's operation
snapshot in one of four states: `operations: "all"` with
`includes_future_operations: true` when no snapshot is stored (scopes, surface
and source limits still apply), `[]` (deny-all), an explicit list, or
`"unavailable"` on a brain whose schema predates operation snapshots. A live
client with no snapshot carries a `fix` that re-pins it:
`gbrain auth rescope --client <client_id> --operations <op,...>` or
`--profile <profile>`. A revoked client is marked `revoked` with its
`revoked_at` time and gets no fix.

### One grant shape

Tokens store their grant in the same columns as OAuth clients
(`access_tokens.source_grant`, `source_id`, `federated_read`,
`allowed_operations`, `takes_holders`, `grant_revision`). `source_grant` is
`default`, `scalar`, `federated` or `none`. Authorization reads these columns.
Every grant write also rewrites `permissions` as a mirror (other keys
preserved) so older gbrain binaries enforce the same grant; the mirror is kept
until the end date `gbrain doctor` reports (`details.mirror_window_ends`).

The schema migration that ships with this release converts every active
token still on the older `permissions`-only shape (`source_grant` NULL) in one
pass without changing any grant, and prints how many it converted. A token
an older binary creates afterwards converts on its first request (on a
read-only database role it is authorized with the identical grant and
converts later). To convert any remaining tokens now:

```bash
gbrain auth rescope --migrate-legacy --dry-run    # list
gbrain auth rescope --migrate-legacy
```

A token whose `permissions` value is not a JSON object has no faithful
grant, so it is never converted and every request it makes is refused.
`gbrain doctor` warns `legacy_token_grant_shape` with the count
(`details.legacy_shape_count`, `details.convertible_count`) and, per malformed
token, the command that gives it the `auth create` default grant
(`details.malformed: [{name, id, argv}]`). Ask the user which grant it should
hold first, then run that command or `gbrain auth rescope --id <id>` with
explicit `--sources`, `--takes-holders` and `--operations`.

### Grant drift

If an older gbrain binary edits a migrated token's `permissions` JSON (for
example its `auth rescope-token`), the JSON and the columns disagree. While
the mirror is kept, each axis that disagrees (`sources`, `takes-holders`,
`operations`) denies every request until resolved, and grant edits on that
token refuse; the columns are never widened from the JSON. `gbrain doctor`
warns `legacy_token_grant_drift` (`details.drift: [{name, id, axes}]`). Ask the
user which grant is intended, then run one of:

```bash
gbrain auth rescope --token agent-example --adopt-permissions   # keep the JSON edit
gbrain auth rescope --token agent-example --adopt-columns       # restore the columns
```

A harness rotation of a drifted token carries the JSON edit, the same
resolution as `--adopt-permissions`, and the replaced token is revoked.

### Harness rotation

A `gbrain bootstrap harness` re-run rotates its token and carries the
replaced token's grants: takes holders and sources as stored (explicit empty
lists included; an explicit `--source` on the re-run wins), and the operation
snapshot narrowed to the run's own snapshot plus only the operations a
skills-policy change adds. Newer operations are withheld and the run names
the preview command:

```bash
gbrain auth rescope --token bootstrap-harness --refresh-operations
gbrain auth rescope --token bootstrap-harness --refresh-operations --add assemble_evidence
```

## Write attribution

**Say to your agent:** *"Who wrote this page, and which agent changed it last?"*
or *"Which client saved fact 42?"* The agent runs `gbrain attribution` (or the
`get_write_attribution` tool with an `admin` grant).

Journaled and coordinated writes record, on pages, page versions, facts, takes
and timeline entries, which request and which principal (OAuth client, legacy
token, local CLI or stdio writer, or the application) created each row and last
changed it. This is creation attribution, not a full audit of every write:
legacy direct writers record nothing and read as `unrecorded`. Only that (request,
principal) pair is stored; the operation, time and the principal's current name
are joined when you read it, so renaming a client renames it in every answer.

```bash
gbrain attribution notes/example-page              # created, last and live revision of the page
gbrain attribution notes/example-page --versions   # plus who wrote and who archived each version
gbrain attribution people/alice-example --fact 42  # one fact (about or fenced on the page)
gbrain attribution people/alice-example --take 3   # the take at row 3 of the page's takes table
gbrain attribution people/alice-example --timeline 17
```

Each attribution is `{ request_id, operation, principal: { kind, id, name }, at,
agent_label?, origin }`. Branch on `origin`:

| `origin` | Meaning |
| --- | --- |
| `request` | Written by the named journaled request; `operation` and `at` come from it. |
| `maintenance` | Written by a maintenance pass (cycle extraction, repair) as the named principal, with no request. |
| `unrecorded` | Written before attribution existed, or by a legacy writer that records none. Not an error. |

**Which AI made the write.** One credential often serves several AIs (a hosted
app calling for Claude Code and Codex, say). An HTTP MCP caller can name the AI
on each request with the `X-Gbrain-Agent-Label` header, for example
`X-Gbrain-Agent-Label: Claude Code`. Writes from that request show it as
`agent_label`; jobs the request queues run under their own authority and record
no label. Browser callers on an origin in `GBRAIN_HTTP_CORS_ORIGIN` may send it,
since both transports' CORS preflight allows it. It is a label the caller declares and gbrain does not verify:
the principal is still who was authorized, and no grant, access rule or trust
tier reads the label. Any token may send it, and it lands only on that token's
own write requests. A value that is not 1 to 120 printable ASCII characters is
dropped, not refused. Stdio MCP and the local CLI have no request headers and
record no label; their principal already names the lane. Without the header a
write is recorded exactly as before.

Who can read it:

- `get_write_attribution` needs `admin` scope (the local CLI always has it).
  Remote admins stay inside their source grant, see only `world` facts and only
  the take holders their grant allows. A page outside the grant reads as
  `page_not_found`.
- `get_versions` (`gbrain history`) adds `written_by` and `archived_by` to each
  version only for the local CLI and `admin` holders. A `read` or `write` grant
  gets the same version rows without any attribution field.

Rows written before v0.60.37.0 read `unrecorded`. Fill the ones the write
journal proves exactly, after you agree; it is free and changes no content:

```bash
gbrain repair attribution-backfill           # preview: batches per table and the unrecorded_* counts left alone
gbrain repair attribution-backfill --apply   # fill them; rerun to resume after an interruption
```

The backfill fills a page revision or version only from the page write whose
recorded result is that exact revision, and a fact only from the `remember`
that inserted it. Everything else stays `unrecorded`; nothing is inferred.
`gbrain repair --all` and the doctor remediation plan include it.

## Read-only stdio serve

**Say to your agent:** *"Connect this agent to my brain read-only."* The agent
registers `gbrain serve --access read-only` as its stdio MCP command, through
gbrain's launcher (any `gbrain setup` run writes it), so the session
directory's `bunfig.toml` and `.env` never load.

```bash
claude mcp add gbrain-ro -- "${GBRAIN_HOME:-$HOME}/.gbrain/hook-launcher/gbrain-hook" "$(command -v gbrain)" serve --access read-only
gbrain serve --access read-only   # bare serve: the full surface, read-only
```

`--access read-only` intersects the selected `--surface` with operations that
are read-scoped, non-mutating and need no capability scope. The same set
drives `tools/list`, the `gbrain://capabilities` resource (`access:
"read-only"`), skill resources and dispatch, so a guessed `put_page`,
`delete_page`, `remember`, `capture` or `request_tools` call answers
`unknown_tool` before any handler runs. It denies agent-requested
mutations and wraps MCP dispatch in a read-only engine guard. On Postgres and
Rust it also connects probe-only (skipping startup migrations), while on PGLite
the single-process resident owner still runs startup migrations and hook IPC
banking separately. The default is `--access full`.
`--access=read-only` is the same flag; a repeated `--access` never widens a
read-only value. `--surface=verbs` is likewise the same as `--surface verbs`, and a
repeated `--surface` takes the narrowest value. An invalid value of either flag,
in either form, refuses to start.

On Postgres a read-only serve is also not a resident owner, because harnesses
start one per session. It holds no session-lane (direct pool) connection, starts no
persistence consumer, takes no on-commit notifier lease, runs no startup or idle
sweep, facts drain or sync-movement watch (the one-time notice when a managed
source's sync data stops moving), and refuses delegated sync and sweep requests;
resolve, turn_context and context_pack still answer. A read-write `gbrain serve`,
`gbrain jobs work` or the autopilot owns those duties. `gbrain doctor` reports
when no process on the host holds the on-commit notifier (`commit_notifier`) or a
persistence consumer (`two_consumers_on_host`), and `managed_sync_not_moving`
still reports a source whose sync data stops moving. On PGLite a read-only serve keeps those duties: it is
the process that owns the database file, so the CLI's reads and writes go
through it.
`gbrain serve --http --access read-only` refuses in either form, so an HTTP
service started with `--access=read-only` (which earlier releases ignored on
HTTP) no longer starts: remove the flag and narrow HTTP access per token
with `gbrain auth rescope-token <name> --operations <op,...>` or
`gbrain auth rescope-client <client_id> --allowed-operations <op,...>`
(`all` removes a client's snapshot again).

## Invalidate tokens, revoke, or delete

| Action | Result | How the client reconnects |
| --- | --- | --- |
| `invalidate-tokens` | Deletes current access tokens, refresh tokens and codes; invalidates pending approval policy | Active machine credentials can obtain new tokens; native OAuth restarts authorization |
| `revoke` | Disables issuance and access; retains the registration and audit | Provision a new client when access is wanted again |
| `delete` | Removes the registration and its tokens/codes; retains audit history | Register a new client; deletion cannot restore the old ID or credentials |

Each command previews by default. For example:

```bash
gbrain mcp admin invalidate-tokens CLIENT_ID \
  --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
```

After reviewing consequences, apply with the displayed revision:

```bash
gbrain mcp admin invalidate-tokens CLIENT_ID --yes --if-version REVISION \
  --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token --json
```

Substitute `revoke` or `delete` for the other actions. A revision conflict
requires a new preview. Deleting a registration does not delete brain memory or
promise erasure of historical logs/backups. Revoking a client cannot undo an
external operation already running. Removing a client configuration alone does
not revoke server access.

Jobs accepted before token invalidation continue under their existing grant
checks. Revocation or deletion denies those jobs at their next
authority check; external work already admitted may complete. All three actions
retain request history within the request-log retention window, audit records,
spending reservations, and settlement.

## Who uses a key, from where

`gbrain serve --http` writes down for every call it lets in which address it came from and what
the client calls itself (its `User-Agent`, where anybody can write anything). The
Request Log page shows both when you open a call. Two calls return them, with the
admin sign-in only:

- `GET /admin/api/requests?agent=<token_name>&page=1`: the calls, newest first. Each has
  `client_address`, `client_address_kind` (`public`, `tailscale`, `private`,
  `this_computer` or `not_recorded`), `client_app` and `token_id`. `&address=<address>`,
  `&address=not_recorded` and `&token_id=<id>` keep only those calls.
- `GET /admin/api/requests/addresses?agent=<token_name>`: one entry for each address that
  used the key, newest first, at most 200 (`total_addresses` says how many there are), with
  `first_seen`, `last_seen`, `calls`, `failed_calls` and the last five `client_apps`.
  `token_ids` lists the keys that made these calls, the one used last first;
  `&token_id=<id>` keeps only the calls of one.

`<token_name>` is the name of a key made with `gbrain auth create`. For a registered client it is the
client ID: its name gives an empty list.

Two keys can have one name, also one you made again after you revoked the first. They share a list,
and `token_ids` then has more than one entry. A `token_id` is the `id` of `GET /admin/api/agents` and
`gbrain auth list`, never the key itself. It is `null` for a registered client, which has an ID of its own
already, and for calls from before GBrain wrote it down.

The Rust engine has no dashboard yet and answers the same two calls, from a log of its own
([how](../reference/engines-internals.md#the-rust-next-engine-a-preview)).

If somebody still tries a key after you revoked it, or a key calls more often than its rate limit
allows, the log has an entry with the operation `refused` and the status `auth_failed` or
`rate_limited`: at most one a minute for each key and address, so `calls` is lower than the number of
tries. Three kinds of refused calls leave no entry: with a key that never existed, with a token
of a registered client you revoked (its tokens are deleted), and over the rate limit for one address.

The start of a session (`initialize`), `resources/list` and `resources/read` are calls as well.
`ping` isn't. Calls from before this existed say `not_recorded`. Addresses are deleted with the rest of
the log (below); with retention off they stay.

Behind a proxy, the address is the one the proxy passes on in `X-Forwarded-For`. A proxy on
the same computer counts by itself; name any other one in `GBRAIN_HTTP_TRUST_PROXY`
([reverse-proxy trust](../../SECURITY.md#reverse-proxy-trust)). If every call says
`this_computer`, the proxy does not pass the address on.

## Which sources sync

`GET /admin/api/sources`, with the admin sign-in, lists every source that isn't archived: `id`,
`name`, `federated`, and how its sync is doing. It reads what the syncs stored and tries nothing
itself, so it doesn't say that a sign-in would pass a test now.

- `kind`: `google`, `slack`, `x`, `imessage`, `whatsapp`, `signal`, `git`, `folder`, `database` or
  `other`. For Google, `services` has any of `mail`, `calendar` and `contacts`. `account` is the
  account it reads, or null if GBrain doesn't know it.
- `state`: `working`; `failing` (an error came after the last good sync); `late` (more than three
  times `expected_every_seconds` have passed since the last good sync); `never_synced`; `off`
  (sync is switched off for it); `unknown` (nothing syncs it).
- `last_good_sync_at`: the last sync that ended well, also when it brought nothing new.
  `newest_content_at`: the newest content in it, if GBrain knows that.
- `older_items`, for a source that also reads an account's history back in time: `loading` while
  there is more to read, `done` once it's all here, and null for every other source or while
  GBrain can't say. A sync that saved everything new and only left history for later counts as good.
- `last_error`: `at`, `code`, `message` and `what_helps`, only if it came after the last good
  sync. The message is one of a few fixed sentences. What was recorded isn't shown, because it
  can name a path or an address; `gbrain sources status` has the details.

If another program fills a folder, `last_good_sync_at` only says that GBrain read the folder.

## Request log retention

`gbrain serve --http` writes one `mcp_request_log` row per call, `tools/list`
included. Retention defaults to 90 days (configurable from 30 to 3650 days):

```bash
gbrain config set cycle.purge.mcp_request_log_retention_days 90
```

Values from 1 to 29 are refused because built-in usage readers look back 30 days.
Set `0` or `off` to disable retention; `gbrain config unset` restores 90 days.

With retention on, the cycle `purge` phase (autopilot or `gbrain dream`)
deletes rows older than the window. On a PGLite brain held by a live
`gbrain serve` or `gbrain serve --http`, the serve prunes once an hour instead,
in short batches between requests. Each run deletes at most 400,000 rows; the
next run continues.

The prune keeps these:

- `surface_change`, `memory_setting_change`, `access_admin` and `saved_key` audit rows,
  which are never pruned. Past the window they lose the caller's address and app.
- Per-client lifetime totals. Pruned rows are counted per token in
  `mcp_request_log_rollup`, so the dashboard's total requests and last-used
  times stay exact.

Deleted request detail (operation, status, parameters, errors) cannot be
restored, and raising the window later does not bring it back. A usage report
whose window reaches past pruned history says so: `gbrain auth clients --usage`
prints `window truncated` with the `--days` value that is complete (its `--json`
carries `window_truncated`, `covered_days`, `pruned_before` and `window_note`),
and `scripts/derive-starter-ops.ts` refuses with exit 1. Retention caps growth;
it does not shrink a PGLite file that already grew.

`gbrain doctor --only mcp_request_log_retention` reports the log's size and,
with retention on, when the last prune ran and what it removed. It warns when
the log passes about 1M rows or 1 GiB with retention off, and when overdue rows
wait without a prune for 48 hours. Its fix that turns retention on asks the user first and
is never part of `gbrain doctor --remediate`.

## Recover a failed step

<a id="admin-symptoms"></a>

| Symptom | What to do | Who acts | Consent | Verify |
| --- | --- | --- | --- | --- |
| Owner credential missing or refused | Use the server's protected credential mechanism; an MCP token cannot substitute. See owner credential recovery above. | brain host | `credentials` | a fresh login link opens the panel |
| Service unreachable or wrong URL | Verify the configured endpoint and existing service health; do not start a second brain. | brain host | none | the server's `/health` |
| Admin command unsupported by this server | Upgrade/restart the intended running server through its normal maintenance process. No local database fallback. | brain host | none | the server's reported version |
| Rate limited | Respect the retry timing; do not repeatedly mint login links or retry failed credentials. | provider | none | retry after the stated delay |
| Login link consumed/expired | Ask the authorized administrator for a new one; preserve the pending request ID when still valid. | brain host | `credentials` | the new link opens the panel |
| Consent expired/restarted/permissions changed | Restart authorization in the native client, then review its new request. | user (re-authorizes in the native client) | `credentials` | the client's tool list |
| Redirect or PKCE/authentication-method mismatch | Compare setup metadata with the native client's actual callback and method. The native client owns its verifier. | brain host | none | setup metadata matches the client's callback |
| Duplicate client name | Inspect the reported existing client ID; recover its setup instead of creating another client. | brain host | none | the client list |
| Mutation response lost or timed out | Outcome may be unknown. Inspect the client/list before retrying; a transport error does not prove nothing changed. | brain host | none | the client list |
| `grant_conflict` | Inspect the current revision and preview the intended action again. | brain host | none | the preview of the intended action |
| `permission_denied` with `fence=no_source_grant` | The legacy token's source grant is an explicit empty list. Grant sources with `gbrain auth rescope --token <name> --sources <id,...>` ([legacy token grants](#legacy-token-grants)); the refusal's `fix` names the token by `--id`. | brain host | none | the token's grant in the client list |
| Client/source list failed | Retry the failed request; an error is not an empty registration list or a missing source. | agent | none | the same list request |
| Public OAuth setup has no secret | Expected for authentication method `none`. Connect using native PKCE. | user | none | a native PKCE connection |
| Confidential secret delivery interrupted | Use `mcp admin setup … --credentials-out PRIVATE_FILE` to recover the retained delivery; never expose it in ordinary output. | brain host | `credentials` | the private credentials file exists |
| Recovery journal unavailable or secret no longer matches | Use an existing private handoff if available. Otherwise choose an explicit maintenance/reprovisioning action; do not silently rotate or duplicate. | brain host | `credentials` | the client list |
| Server probe passes but harness does not connect | Check the actual native configuration, reload/authorization state, and observed tool call. Report native verification as incomplete. | user (reloads the harness) | none | an observed tool call in the harness |

The host journal is private material under `.gbrain/credential-deliveries` and
is excluded from default backups. Recovery validates the live registration;
it does not undo a permission edit or revive a revoked/deleted client.

**Legacy secret rotation exists, with limits.** `gbrain agent register --reissue`
is a local operator maintenance path for confidential clients that have the
`client_credentials` grant; inspect its `--help` for the full invocation. It
rotates the secret and mints replacement access, while outstanding access
tokens survive until expiry unless separately invalidated/revoked. It is not a
native-PKCE recovery command or a remote admin rotation API, and it does not
refresh the modern credential delivery journal. Keep the private output from
rotation; the old journal will fail live-secret validation. With a running
PGLite server, schedule host maintenance instead of opening a second database
connection. Prefer journal recovery when the original secret is still valid.

For support, share the redacted command result, failing stage, endpoint, client
ID/revision when known, and whether the result was failed or unknown. Exclude
owner secrets, cookies, login links, client secrets, and OAuth codes/verifiers.
