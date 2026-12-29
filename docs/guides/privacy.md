# Privacy: one mark, and you decide

GBrain has one privacy mark: **private**. Only you, the brain's owner, can read a private page through GBrain. Everyone
you've added to the brain can read the rest. If nobody else uses your brain, you can ignore the mark until you add someone.

## How to use it

Tell your agent, in your own words: "keep this private", or "anything about my health is private". To mark a page
yourself, put this at its top:

```yaml
---
visibility: private
---
```

For a fact: `gbrain remember "<fact>" --visibility private --provenance "<where it comes from>"`. To open a page again,
write `visibility: world`.

**Your agent reads private pages only when its connection is tied to you.** `gbrain setup claude-code` and
`gbrain setup codex` do that on a new brain only you use. On a brain you already have, add `--as-owner`
([when setup does it](setup.md#own-agent)). Don't tie an agent that other people talk to, such as one in a group chat: it
would read your private pages for whoever asks. The `gbrain` command on your own computer reads everything.

## What GBrain does

- **It keeps a private page from everyone but the owner,** in search, page reads, lists, links, timelines, facts and
  answers. They get the same "not found" as for a page that doesn't exist.
- **What it writes itself from a private page is saved private.**
- **It never guesses.** It doesn't mark a page because of its words. Some imports arrive marked because of where they
  come from, such as iMessage, Apple Contacts and private Slack channels.
- **It tells your agent how to use the mark,** in the MCP server's instructions and in the
  [skill convention](../../skills/conventions/page-privacy.md) its skills follow.

## What it doesn't do

- **It doesn't call back what is already out.** A copy your agent wrote on another page before you marked this one stays
  open. Your agent can mark it or delete it.
- **It doesn't stop your agent from talking.** What your agent says after it has read a private page is up to the agent
  and to what you told it.
- **It doesn't hide your files.** The mark isn't encryption. Whoever can open the folder, a copy of its Git repository, a
  backup or the database can read private pages there.
- **It doesn't keep pages from the models you set up.** They get private pages like the others
  ([where text goes](memory-boundaries.md#where-text-goes)).

Is there something nobody you've added may ever come near, not even by mistake? Keep it in a separate brain.

## Why it works this way

Whether something is private depends on what you told your agent, who is asking, and what that person is to you. None of
that is written on the page. Your agent knows it or can ask you; a rule in a database can't. So GBrain does the part a
database does well, keeping a marked page from everyone but its owner, and you and your agent do the part that takes
judgment.

Older settings, such as `readable_by` lists and folder rules, still work for brains that use them:
[access designations](access-designations.md).
