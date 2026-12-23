# Privacy: one mark, and you decide

GBrain has one privacy mark: **private**. Only the owner can get a private page through GBrain. Anyone the owner has
added to the brain can read the rest. You or your agent set the mark and remove it. GBrain never sets it and never
guesses.

If you're the only one using your brain, nobody else is reading along, and you can ignore the mark until you add
someone.

## What we do

- **We keep a private page from everyone but the owner.** It doesn't appear for them in search, page reads, lists,
  links, timelines, facts or answers. They get the same "not found" as for a page that doesn't exist.
- **What GBrain makes from a page goes with it.** That's its search excerpts, facts, timeline lines, links, open loops
  and the event pages and short notes GBrain wrote from it. It doesn't matter when you set the mark. If you remove it,
  all that was open before is readable again. What GBrain wrote while the page was private can stay private.
- **We tell the owner's agent when something it read is private.** The result ends with a notice that names the private
  pages and facts, so the agent knows it before it writes or answers.
- **We tell your agent how to use the mark.** This is the whole text. It's in the instructions that `gbrain setup`
  writes, in the MCP server's instructions and in the tools that save:

<!-- BEGIN GENERATED private-mark (copied from src/core/private-mark.ts by bun run regen:all) -->
GBrain has one privacy mark: private. Only the owner can get a private page through GBrain. Anyone the owner has added to this brain can read the rest. GBrain never decides what is private. You do, from what the user has told you.

- Mark a page private only when the user would not want anyone else to read it, such as net worth, passwords, or the details of a serious medical, legal or family matter. Leave everything else open. Work, plans, people and opinions are ordinary notes, and so is everyday life: a cold, a sprained ankle, a school evening.
- To mark: `visibility: private` in the page's frontmatter, or `visibility: "private"` on `remember`. `visibility: world` removes the mark; do that only when the user asks.
- When one detail in an ordinary note is private, save that detail on its own private page and keep the note open.
- GBrain tells you when something you read is private. If you write something new that repeats private details, mark that private too. If it leaves them out, leave it open.
- On a brain shared with others, mark a page private only for the brain's owner. If someone else wants to keep something to themselves, tell them this brain can't do that yet, and don't save it here.
- When someone other than the user asks, judge what to share from who they are to the owner.
<!-- END GENERATED private-mark -->

**Not finished yet:** a sentence copied from a private page onto another page stays readable there. That can be a dated
line on a person's page that names a meeting as its source, or a fact from that meeting saved on the person's page. If
you mark a page private later, look at the pages of the people in it too.

## How to use it

Tell your agent, in your own words: "keep this private", or "anything about my health is private". It will remember, and
mark the pages.

To do it yourself, put this at the top of the page:

```yaml
---
visibility: private
---
```

For a fact: `gbrain remember "<fact>" --visibility private --provenance "<where it comes from>"`. To open a page again,
change the line to `visibility: world`.

**Your agent reads as you only if its connection belongs to you.** A connection that belongs to nobody can save a
private page and then not find it again. Name yourself as the owner and tie the connection to you:

```bash
gbrain access member add <your-id>
gbrain access owner set <your-id>
gbrain setup claude-code --stdio-member <your-id>   # or: gbrain setup codex --stdio-member <your-id>
```

Don't tie an agent that other people talk to, such as one in a group chat. It would read your private pages for
whoever asks. The `gbrain` command on your own computer always reads everything.

## What we don't do

- **We don't decide what is private.** GBrain won't mark a page because of its words, its type or the pages it was
  written from.
- **We don't stop your agent from talking.** Once your agent has read a private page, what it says and writes is up to
  the agent and to what you told it. That's why GBrain tells it which pages are private.
- **We don't hide your files.** The mark works on what people get *through GBrain*. It isn't encryption. Whoever can
  open the folder with your Markdown files, a copy of its Git repository or a backup can read private pages there.
  Whoever runs the machine can open the files and the database.
- **We don't keep pages from the models you set up.** If you gave GBrain a key for a model, private pages are sent to it
  like the others ([where text goes](memory-boundaries.md#where-text-goes)).

Is there something that no one you've added may ever come near, not even by mistake? Keep it in a separate brain, or in
a source you haven't given them.

## Why it works this way

We tried the other way first. GBrain used to work out privacy by itself: it read several labels as "private", passed
them on to pages written from private ones, and treated some kinds of page as private unless told otherwise. Every
rule needed exceptions, and every exception needed another rule. Pages people needed disappeared from their own agents.
Other pages stayed open that shouldn't have. Fixing one case broke the next, and there was no end in sight.

The reason is simple. Whether something is private depends on what you've told your agent, who is asking, and what that
person is to you. None of that is written on the page. Your agent knows it, or can ask you. A rule in a database
can't.

So we split the work. GBrain does the part a database can do well: keep a marked page from everyone but its owner,
every time. You and your agent do the part that takes judgment.

## Brains you share

A page marked private belongs to whoever owns the source it's in: the member in their own source, the brain's owner
everywhere else.

**Not finished yet:** today a member can't read back a page they marked private. Until that's fixed, only the owner
should use the mark on a shared brain.

## Settings from before

Some older settings still work, such as `readable_by` lists, folder rules, and pages GBrain treats as private because of
where they came from. You don't need them for anything described here. If you have a brain that uses them,
[access designations](access-designations.md) explains each one.
