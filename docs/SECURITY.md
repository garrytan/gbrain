# What GBrain protects, and what it doesn't

GBrain is a memory for you and your AI agents. It keeps your notes, meetings,
messages and facts in one place, finds them again and says where each came from.

You own it. It runs on your computer or server, and you decide what goes in, who
else may read it and which AI models it uses. GBrain's job is to keep what you
saved, answer the people and agents you let in, and turn everyone else away. It
works like a database: it guards the door and the data, and doesn't judge what
you store.

**Say to your agent:** *"Before you report a GBrain security problem, check it
against docs/SECURITY.md."*

## Who is trusted with what

| Who | What they can do |
|---|---|
| **The owner** | Everything. The `gbrain` command on the brain's machine reads and changes all of it. So can anyone else who can use that account, its files or the database password. |
| **Your agents on your machine** | An agent that can run commands as you can do what you can. One connected only over MCP sees private pages only when it's [tied to you](guides/setup.md#own-agent), as setup does on a new brain only you use. |
| **People you add** | They read the pages in the sources you gave them, except private pages and pages limited to other people. You can open private pages to a connection on purpose. |
| **Guests** in a shared chat | They have no key and speak through your agent. When your agent says a guest is asking, GBrain leaves private pages out. What the agent then says in the room is up to the agent. |
| **Callers from outside** | Over HTTP, memory needs a valid key. The server listens only on its own machine, and strangers can't register themselves, unless you change that. |
| **Other people's text** (mail, web pages, chats) | It's information, never an order. Connectors mark it "external, untrusted", and agents see that label. Anyone who can push to a repository you sync is writing in your notes. |

## What counts as a real problem

- A private page, or something GBrain made from it, reaches someone who may not see it.
- A private mark that a person or their agent set gets lost in a save, sync or rename.
- Someone gets in without being let in, stays in after being removed, or raises their own access.
- GBrain's own keys, or the keys you gave it for other services, leak.
- Saved text is lost or damaged.
- You pay twice for the same work, or paid work runs while its switch is off.
- Something is written to the wrong brain or source.
- Text you excluded is sent to a model, or text goes to a provider you didn't set up.
- Someone else's code runs on your machine through GBrain.

A report should say who is harmed and how to reproduce it.

## What is never a finding

- **What the owner stores, passwords included.** It's the owner's memory, and a database doesn't refuse its owner's data.
- **What the owner spends.** The owner chose the paid features and pays the bill; paying twice is a bug, a big bill isn't.
- **Text going to a model the owner set up.** The owner picked that provider for this work, so it isn't a stranger.
- **Missing labels or classifications.** An ordinary page with no mark and no list of readers is open to everyone who was given its source; that's the design.
- **GBrain not guessing that something is private.** People and their agents know what is private, and a wrong guess hides notes or gives false comfort. GBrain doesn't judge the text. It goes by the mark and by where a page came from, such as a private page or a private Slack channel.
- **Which folders an agent trusts.** The program that runs the agent opens the folder, so it has to ask.
- **Git conflicts.** Only the people or agents who wrote both versions know which is right. `gbrain git commit-push` stops, changes nothing and names the file.

## What GBrain doesn't promise

- **`forget` doesn't erase.** It stops a fact from being recalled. The text stays in the page's file and history, in Git and in backups. A [purge](guides/memory-boundaries.md#purge) on the brain's machine removes it from the live brain, but not from commits already pushed or from backups.
- **Private is about readers, not models.** A private page is still sent to the embedding provider you set up. [Where text goes](guides/memory-boundaries.md#where-text-goes) lists the rest.
- **Sources don't separate people who share a machine** or a database password.
- **Labels don't stop every trick.** An agent can still be fooled by text it reads. The label tells it where the text came from.
- **It won't find every password.** GBrain recognizes common shapes of keys, not all of them.
- **What someone has already read can't be called back.** Removing them stops the next read.
- **A Markdown export isn't a full backup.** [Make a real one](guides/memory-boundaries.md#full-backup).

## Where to report

If someone can read, change or run what they shouldn't, or a key leaks, report it
privately and never in a public issue. The root
[SECURITY.md](../SECURITY.md#reporting-vulnerabilities) has the link, and the
setup and hardening steps. Lost text, double charges and other bugs go in
[an ordinary bug report](guides/reporting-bugs-with-an-agent.md).
