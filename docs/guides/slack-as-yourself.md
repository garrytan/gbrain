# Slack as yourself

GBrain can read Slack with your own sign-in: your direct messages, group
messages, and the private and public channels you are in, with their threads,
from as many workspaces as you like. It only reads. It can't write in Slack, and
only you can open the pages.

To share chosen channels with a team instead, use the
[bot source](meeting-and-slack-sources.md#slack-channels).

Works on PGLite and Postgres. On the Rust engine the command says that it isn't
there yet. If you move a brain that reads Slack to the Rust engine, nothing new comes
in from Slack there, and `gbrain doctor` says so; `gbrain engine back` goes back to
the old brain, which goes on reading it.

## Set it up, once per workspace

### 1. Create your own Slack app

Go to [api.slack.com/apps](https://api.slack.com/apps), choose **Create New
App**, then **From a manifest**, pick the workspace and paste:

```yaml
display_information:
  name: GBrain
  description: Reads my own Slack into my own brain. Read only.
oauth_config:
  scopes:
    user:
      - channels:history
      - channels:read
      - groups:history
      - groups:read
      - im:history
      - im:read
      - mpim:history
      - mpim:read
      - users:read
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

Press **Install to Workspace**, then **Allow**. In some workspaces an admin has
to approve it first. Nobody else can use this app.

### 2. Save the token

Under **OAuth & Permissions**, copy the **User OAuth Token**. It starts with
`xoxp-`; the one that starts with `xoxb-` is the app's own and reads only the
channels the app was added to. Give the sign-in a name, such as `work`, and pass
the token on stdin:

```bash
printf '%s' "$SLACK_TOKEN" | gbrain connectors auth slack --account work --token -
```

It is kept in a file only your user can read, or
[encrypted](credential-vault.md#connector-sign-ins) once encryption is on.

### 3. Add the source and sync it

```bash
gbrain sources add my-slack --kind slack --account work --timezone America/Los_Angeles
gbrain sync --source my-slack
```

The first command asks Slack whether the token works and may read what you
chose, and prints how many conversations of each kind it found. If something is
missing, it names it and adds nothing. After the first sync, autopilot reads
Slack every 15 minutes.

For another workspace, do the three steps again with another name and another
source ID.

| Flag | Default | What it does |
|---|---|---|
| `--account` | required | The name of the saved sign-in. |
| `--start` | `all` | From when: `all` is everything Slack still has, `now` is new messages only, or a day such as `2026-06-01`, from midnight in the source's time zone. |
| `--timezone` | `UTC` | Where a day begins. |
| `--conversations` | all four | Any of `dm,group_dm,private_channel,channel`. |
| `--leave-out` | none | Conversation ids to leave out, such as `C0123ABCDEF,D0456GHIJKL`. Slack shows the id at the end of a conversation's link. |
| `--skip` | `channel_join` | Also `bot_message`, or `none`. |

The same command with other values changes only those values. Four things to
know:

- **Leaving a conversation out later stops new pages.** The ones already there
  stay until you delete them.
- **Skipping app messages or join notices later does the same:** what is on your
  pages stays and follows Slack's edits and deletions, and new ones don't come in.
- **The start can only move earlier,** which loads what lies between.
- **The time zone can't change once there is a page,** because pages are made by
  day. Check it before.

If another program already puts the same Slack into your brain, begin with
`--start now`. Otherwise there are two pages for the same day.

## What you get

One page for each conversation and day, `slack/<conversation>/<day>`, with the
messages, their threads, links to files (what is in a file isn't read), and who
wrote what. A day runs from midnight to midnight in your time zone; the time
beside a message is in UTC, and the page says so. What you or an agent add to a page stays there, under "Notes added to
this page", also when every message of that day is deleted in Slack. A line you
correct moves there too, when the day is saved again.

New messages come first, then the history, the newest first. A large workspace
takes many syncs, because Slack allows about one request a second. A conversation
without a message for two weeks is looked at every three hours.

**No model is paid to take facts out of these pages.** They are saved and
searchable, also by meaning, which costs only their embeddings. Facts and ideas
aren't read out of them, neither when a page changes nor at night: a busy
workspace changes hundreds of pages a day, and each change would be another paid
read. Each page says so in its header (`facts_backstop`, `extract_atoms` and
`conversation_parseable` are `false`).

**Edits and deletions are followed** for 7 days at every sync, and for 60 days
once a day. A reply to a thread older than 60 days isn't found.

**If a day or a conversation can't be read or saved,** such as a day over 2 MB,
the sync says so, goes on with the rest and tries that one again later.

**The first load and the history leave room for your other programs.** They go at
half the speed Slack allows, because Slack counts everything that uses the same app
in a workspace together.

**Pages stay when Slack only stops showing something:** you left a conversation
or the workspace, the token was revoked, a free plan shows only the last 90 days,
or the workspace deletes old messages.

## Limits

- Slack doesn't say why a message is gone. It counts as deleted by someone when it
  is less than a day old, or while the conversation still shows an older one.
  Otherwise it aged out and stays on its page. So a message that someone deletes
  more than a day after writing it stays when Slack shows nothing older at that
  time, or when it answers a thread older than everything Slack still shows.
  Delete or edit that page yourself: what you take out doesn't come back.
- In a workspace that deletes messages in under a day, they can leave your pages
  too.
- A source that was made readable for others stops reading, because everything in
  it is meant for you alone. Make it yours again and sync.

## When it stops

| Message | What to do |
|---|---|
| no sign-in is saved under the name … | Save the token again (step 2). |
| this is an app's own token | Copy the User OAuth Token, `xoxp-…`. |
| a permission is missing | Add it to the app, install the app again and save the new token. |
| the sign-in belongs to another person or workspace | Nothing was read. Save the right token, or add a source of its own. |
| Slack asks to wait | Nothing. It goes on by itself. |

To stop, remove the app in Slack, so that the token no longer works, and run
`gbrain connectors logout slack --account work`. Your pages stay. Only if you want
them gone too: `gbrain sources archive my-slack` hides them, and after 72 hours
they are deleted for good.
