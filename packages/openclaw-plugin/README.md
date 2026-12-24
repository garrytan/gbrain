# GBrain for OpenClaw

Long-term memory for your OpenClaw agent: your notes, people, companies and decisions, kept on your computer. It needs
no API key and no Bun.

It needs OpenClaw 2026.12.18 or newer, on a Mac with Apple silicon or on x86-64 Linux with glibc. On other machines,
install GBrain with Bun first (`bun install -g github:garrytan/gbrain#stable`); the plugin then uses that one.

After you install it, ask your agent things like:

- "Remember that Alice Example's boat is moored at pier 14."
- "What do I know about Acme Example?"
- "Why did we drop the starter tier?"

## What it does on your computer

- **It uses the GBrain you already have**, or downloads the stable release (about 90 MB) to `~/.local/bin/gbrain` and
  checks that it was built by GBrain's own release workflow before running it. A `gbrain` that is already there is never
  replaced, also when it's too old or doesn't start.
- **It creates a brain in `~/.gbrain`** if there is none. An existing brain is never changed or replaced.
- **It starts GBrain while your agent uses it** and closes it after a minute without calls. There is no server, port or
  login.
- **Without an API key of its own, GBrain sends nothing to a model.** What your agent reads goes to the model you chose
  in OpenClaw.

Removing the plugin leaves GBrain and your brain where they are.

## Other programs on the same brain

A local brain is open in one program at a time. While Claude Code or `gbrain serve --http` has it open, the plugin asks
that program instead, but only in a chat you have with your agent alone. In a group chat your agent says that the brain
is in use. A few tools can't run through the other program (`whoami`, `delta`, `resolve_slugs`, `get_recent_salience`,
`context_pack`, `synthesize`, `correct`, `memory_conversation_mode`); your agent then says so.

If OpenClaw already has an MCP server named `gbrain`, the plugin leaves the job to it. To use the plugin instead, run
`openclaw mcp unset gbrain` and restart OpenClaw.

## Private pages

In a group chat, or when someone else is talking to your agent, a page marked `visibility: private` is never returned.
People you let read your own chat in OpenClaw can read the answers in it.

Private pages are normally hidden in your own chat too, as they are from every program connected to GBrain: your agent
can save one but then not find it. To let it read them, run `gbrain config set search.remote_private_pages visible`.
That opens them to every program on this computer that uses GBrain, and from then on the plugin answers only in your own
chat. While another program has the brain open, your own chat reaches private pages without that setting.

## Settings

`binaryPath` is the full path of a gbrain program to use instead of the one the plugin finds or installs.

GBrain's own settings (`GBRAIN_*`) are read from OpenClaw's environment and `~/.openclaw/.env`, not from a `.env` in the
folder OpenClaw was started in, unless that is your home folder or OpenClaw's own.

More: [GBrain and OpenClaw](https://github.com/garrytan/gbrain/blob/master/docs/mcp/OPENCLAW.md)
