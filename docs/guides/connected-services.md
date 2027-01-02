# Connected services (`gbrain services`)

Connect a service such as an issue tracker once, then choose which of your agents may read it. The login stays in GBrain's [credential vault](credential-vault.md). An agent gets the answers, never the key. It needs no brain and no database.

**Say to your agent:** *"Connect our issue tracker at https://tracker.example/mcp and let Codex read issues"* (it runs the commands below and asks you before each one that gives access)

> **Before the first login, choose how it is saved.** `gbrain services login` refuses until you did one of these:
>
> - **Encrypted:** [set up encryption](credential-custody.md#set-up) and confirm the recovery key. Nothing more to accept.
> - **Without encryption:** run `gbrain services allow-unencrypted` on that computer or server, in a terminal. It asks you once. There is no `--yes`, and an agent isn't asked. A page that signs you in as the owner can ask you the same (see [below](#from-a-page)); an agent's MCP access can't answer there. Anyone who can read your account's files, a disk snapshot or a backup of them can then use the services you connect. `gbrain services allow-unencrypted --off` takes it back: GBrain saves nothing new and names the logins that are still there.

## Connect a service

The service needs an MCP address (Streamable HTTP).

```bash
gbrain services add tracker --url https://tracker.example/mcp
gbrain services login tracker --account work
gbrain services tools tracker --account work
gbrain services allow tracker --account work --client codex --tools list_issues,get_issue
```

`login` opens the service's sign-in page. On a computer without a browser it prints the address, and you paste back the address you land on. Ask for less access with `--scope`. If the service doesn't register new apps by itself, create an app there and pass its ID with `--client-id`. The service has to protect the login code (PKCE); GBrain refuses the login if it doesn't.

For a service that uses a key instead:

```bash
printf '%s' "$TRACKER_KEY" | gbrain services login tracker --account work --key-stdin --yes
```

## Give it to an agent

Add this command to the agent's MCP servers. The name after `--client` must match the rule.

```bash
gbrain services serve --client codex
```

Every tool gets the service's name in front, for example `tracker__list_issues`. To switch agents, add one more rule and the same command with the other name. The login stays where it is.

## From a page

A web page that signs you in as the owner of `gbrain serve --http` can do all of this too. Its calls are under `/admin/api/v1/services`, with the same session, CSRF check and error format as `/admin/api/v1/connections`. An MCP token can't use them, not even one with admin rights.

| Call | What it does |
|---|---|
| `GET /services` | Services, saved logins, rules with `last_used_at` (counted from the first time the page asked), and whether you still have to accept saving without encryption (never where saved logins are encrypted) |
| `PUT /service-logins/unencrypted` | `{"allowed": true, "sentence": …}` with the sentence from `GET /services`, as you saw it; `{"allowed": false}` takes it back |
| `POST /services/<service>` | Approves an address: `{"url": …}`. `DELETE` removes the service and its rules |
| `POST …/accounts/<account>/login/start` | `{"redirect_uri": …, "scope": …}` returns `authorization_url` and `state`. The service sends you back to `redirect_uri`, which has to be HTTPS or on this computer. If the service refuses that address as an app, the call fails with `service_app_refused`; some services only refuse it on their own sign-in page |
| `POST …/accounts/<account>/login/finish` | `{"state", "code", "iss"}` as they arrived. Works once, in the same session, within ten minutes. Until it succeeds, the login before it stays |
| `POST …/accounts/<account>/key` | Saves `{"key": …}` instead of a login |
| `GET …/accounts/<account>/tools` | Signs in and lists the tools. It fails with `service_login_expired` (sign in again), `service_not_connected` (never signed in) or `service_unavailable` (no answer) |
| `PUT …/accounts/<account>/agents/<agent>` | `{"access": "read"}` allows the tools the service marks as reading at that moment; `{"tools": […]}` names them. `DELETE` removes the rule |
| `POST …/accounts/<account>/logout` | Deletes the login; `ended_at_service` says whether the service confirmed it |

GBrain can't see who taps on the page. The page has to make sure it's you, and keep the admin token where no agent can read it.

## Take access away

| Command | What stops |
|---|---|
| `gbrain services deny tracker --client codex` | One agent |
| `gbrain services logout tracker --account work` | Every agent that uses this login. GBrain deletes it, then asks the service to end it and tells you whether the service confirmed. A key is only deleted here; end it at the service yourself. |
| `gbrain services remove tracker` | The service and all its rules. A saved key or login stays until you log out, and never goes to another address. |

Each one works at the agent's next call. You don't have to restart anything.

## Rules

- **A rule must match exactly:** person, brain, agent, service, account and tool. There are no wildcards. If the rules file (`~/.gbrain/services.json`) is damaged, no agent may use anything.
- **Only reading.** A tool that the service doesn't mark as read-only is refused, even if a rule names it. The service decides what it marks, so name only tools you know.
- **Granola:** while `https://mcp.granola.ai/mcp` marks none of its tools as reading, the ones [its help page](https://docs.granola.ai/help-center/sharing/integrations/mcp) called read-only on January 2, 2027 count as reading. Every other tool is refused. As soon as Granola marks one, its marks count again, but a tool the page says writes stays refused even then, at every address of `mcp.granola.ai`. No other service has such a list.
- **Several brains:** name one with `--brain`, in the rule and in the agent's command. GBrain doesn't guess from the folder or the environment.
- **Several people:** `--user` keeps their rules apart. Without it, the rule belongs to `owner`.
- **Approved addresses only:** HTTPS, on a public network, and never through a redirect. A key or login goes only to the address you saved it for. A key saved with `gbrain creds set` was saved for no address, so it isn't used here. A service on this computer may use `http://127.0.0.1`. An HTTP proxy set in the environment stops the call, because a proxy could send it elsewhere.
- **Limits:** GBrain waits at most 15 seconds for a service to connect and list its tools, and takes at most 10 MB per answer.
- **Nothing is sent twice.** If an answer is lost, the agent is told that the result is unknown.
- **Renewing:** when a login is about to run out, one agent renews it and the others wait. If GBrain is stopped in the middle of that, some services require a new login.

**What it doesn't protect against:** `--client` is a label from the agent's own configuration. It stops an agent from getting another agent's access by mistake. It doesn't stop a hostile program that runs under your account, because that program can use another label, answer the questions above with `--yes`, change the rules file, or read the vault file itself. Use a separate account on the computer for that.

Only `add`, `login` and `allow` ask first, because they give access. The first login changes the vault file to a format that GBrain versions without per-account logins refuse to open.

`gbrain services list --json` shows services, logins and rules without any secret. Every refusal has a [code](error-codes.md) and the next step.
