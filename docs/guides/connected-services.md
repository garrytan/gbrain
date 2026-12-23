# Connected services (`gbrain services`)

Connect a service such as an issue tracker once, then choose which of your agents may use it, and for what. The login stays in GBrain's [credential vault](credential-vault.md). An agent gets the answers, never the key. It needs no brain and no database.

**Say to your agent:** *"Connect our issue tracker at https://tracker.example/mcp and let Codex read issues"* (it runs the commands below and asks you before each one that gives access)

> **Not switched on yet.** In this version `gbrain services login` refuses, because GBrain can't encrypt what it saves yet. This page describes how it works once a release switches it on.
>
> You can accept that risk for your own computer or server: run `gbrain services allow-unencrypted` there, in a terminal. It asks you once. There is no `--yes`, and an agent isn't asked. A page that signs you in as the owner can ask you the same (see [below](#from-a-page)); an agent's MCP access can't answer there. Anyone who can read your account's files, a disk snapshot or a backup of them can then use the services you connect. `gbrain services allow-unencrypted --off` takes it back: GBrain saves nothing new and names the logins that are still there.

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

## Let an agent change data

A rule only allows reading until you name the tools that may change something:

```bash
gbrain services allow tracker --account work --client codex --tools list_issues,get_issue --writes create_issue
```

This replaces the agent's earlier rule for the service, so name everything it may use. The question you approve says `CHANGE DATA`. The agent's own approval still works: GBrain marks these tools as changing data, whatever the service says.

**A change is sent once.** Before GBrain sends it, it saves a note in `~/.gbrain/service-writes/`: the time, the agent and the tool, never the content. The note goes away when the agent has the answer. Until then, no agent can use that tool on that account, so changes with one tool go one at a time.

If the answer is lost, nobody knows whether the change happened. This also counts when the agent cancels, or closes the connection before the answer arrives. The tool then stays blocked, because an agent often repeats a request in other words. Reading and other tools go on. The message names the account, the tool and the time, so you know what to look for in the service.

```bash
gbrain services writes             # what has an unknown result
gbrain services clear-write <id>   # after you looked in the service itself
```

GBrain can't stop a repeat after the service answered. If the service reports an error, or an agent asks for the same change again later, the agent decides, with your approval if it asks for one.

GBrain also can't see whether an agent read an answer it was given. If the agent crashes right after the answer was handed over, the note is already gone, and the agent may ask for the same change again after a restart. If that happens, look in the service first.

## From a page

A web page that signs you in as the owner of `gbrain serve --http` can do all of this too. Its calls are under `/admin/api/v1`, with the same session, CSRF check and error format as `/admin/api/v1/connections`. An MCP token can't use them, not even one with admin rights.

| Call | What it does |
|---|---|
| `GET /services` | Services, saved logins, rules with `last_used_at` (counted from the first time the page asked), the agents GBrain knows, and whether you still have to accept saving without encryption |
| `PUT /service-logins/unencrypted` | `{"allowed": true, "sentence": …}` with the sentence from `GET /services`, as you saw it; `{"allowed": false}` takes it back |
| `POST /services/<service>` | Approves an address: `{"url": …}`. `DELETE` removes the service and its rules |
| `POST …/accounts/<account>/login/start` | `{"redirect_uri": …, "scope": …}` returns `authorization_url` and `state`. The service sends you back to `redirect_uri`, which has to be HTTPS or on this computer. If the service refuses that address as an app, the call fails with `service_app_refused`; some services only refuse it on their own sign-in page |
| `POST …/accounts/<account>/login/finish` | `{"state", "code", "iss"}` as they arrived. Works once, in the same session, within ten minutes. Until it succeeds, the login before it stays |
| `POST …/accounts/<account>/key` | Saves `{"key": …}` instead of a login |
| `GET …/accounts/<account>/tools` | Signs in and lists the tools. It fails with `service_login_expired` (sign in again), `service_not_connected` (never signed in) or `service_unavailable` (no answer) |
| `PUT …/accounts/<account>/agents/<agent>` | `{"access": "read"}` allows the tools the service marks as reading at that moment, and the answer names them; `{"tools": […]}` allows exactly the ones the page showed you. `"writes": […]` names the tools that may change data. Each call replaces the rule; `DELETE` removes it |
| `POST /service-writes/<id>/clear` | After you looked in the service: allows the tool of a change with an unknown result again. `GET /services` lists these in `unconfirmed_writes` |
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

- **A rule must match exactly:** person, brain, agent, service, account and tool. There are no wildcards. Names of agents, people and tools can't contain spaces or hidden characters, so the question you approve can't be made to look like another one. If the rules file (`~/.gbrain/services.json`) is damaged, no agent may use anything.
- **Reading unless you say otherwise.** A tool that the service doesn't mark as read-only is refused, unless you named it in `--writes`. The service decides what it marks, so name only tools you know.
- **Several brains:** name one with `--brain`, in the rule and in the agent's command. GBrain doesn't guess from the folder or the environment.
- **Several people:** `--user` keeps their rules apart. Without it, the rule belongs to `owner`.
- **Approved addresses only:** HTTPS, on a public network, and never through a redirect. A key or login goes only to the address you saved it for. A key saved with `gbrain creds set` was saved for no address, so it isn't used here. A service on this computer may use `http://127.0.0.1`. An HTTP proxy set in the environment stops the call, because a proxy could send it elsewhere.
- **Limits:** GBrain waits at most 15 seconds for a service to connect and list its tools, and takes at most 10 MB per answer.
- **A service that doesn't answer** doesn't hold up the others. The agent sees a tool such as `tracker__unavailable` instead. Calling it tries again, and once the service answers, its tools come back without a restart. An agent that ignores such updates needs a restart.
- **GBrain never repeats a call by itself.** If an answer is lost, the agent is told that the result is unknown.
- **Renewing:** when a login is about to run out, one agent renews it and the others wait. If GBrain is stopped in the middle of that, some services require a new login.

**What it doesn't protect against:** `--client` is a label from the agent's own configuration. It stops an agent from getting another agent's access by mistake. It doesn't stop a hostile program that runs under your account, because that program can use another label, answer the questions above with `--yes`, clear a note, change the rules file, or read the vault file itself. Use a separate account on the computer for that.

Only `add`, `login`, `allow`, `allow-unencrypted` and `clear-write` ask first. The first login changes the vault file to a format that GBrain versions without per-account logins refuse to open.

`gbrain services list --json` shows services, logins and rules without any secret. Every refusal has a [code](error-codes.md) and the next step.
