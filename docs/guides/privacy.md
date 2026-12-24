# Privacy: one mark, and you decide

GBrain has one privacy mark: **private**. Only the owner can get a private page through GBrain. Anyone the owner has
added to the brain can read the rest. You or your agent set the mark and remove it. GBrain never
guesses, but some [imports arrive marked](#what-arrives-marked), such as iMessage and private Slack channels.

If you're the only one using your brain, nobody else is reading along, and you can ignore the mark until you add
someone.

## What we do

- **We keep a private page from everyone but the owner.** It doesn't appear for them in search, page reads, lists,
  links, timelines, facts or answers. They get the same "not found" as for a page that doesn't exist. You can set
  or remove the mark at any time.
- **We tell the owner's agent when something it read is private.** The result ends with a notice that names the private
  pages and facts, so the agent knows it before it writes or answers.
- **We tell your agent how to use the mark.** This is the whole text. It's in the instructions that `gbrain setup`
  writes and in the MCP server's instructions:

<!-- BEGIN GENERATED private-mark (copied from src/core/private-mark.ts by bun run regen:all) -->
GBrain has one privacy mark: private. Only the owner can get a private page through GBrain. Anyone the owner has added to this brain can read the rest. Some imports arrive marked, like iMessage and private Slack channels. Everything else you decide, from what the user told you. GBrain never guesses.

- Mark a page private only when the user would not want anyone else to read it, such as net worth, passwords, or the details of a serious medical, legal or family matter. Leave everything else open. Work, plans, people and opinions are ordinary notes, and so is everyday life: a cold, a sprained ankle, a school evening.
- To mark: `visibility: private` in the page's frontmatter, or `visibility: "private"` on `remember`. `visibility: world` removes the mark; do that only when the user asks.
- When one detail in an ordinary note is private, save that detail on its own private page and keep the note open.
- GBrain tells you when something you read is private. If you write something new that repeats private details, mark that private too. If it leaves them out, leave it open.
- On a brain shared with others, mark a page private only for the brain's owner. If someone else wants to keep something to themselves, tell them this brain can't do that yet, and don't save it here.
- When someone other than the user asks, judge what to share from who they are to the owner.
<!-- END GENERATED private-mark -->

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

**Your agent reads as you only if its connection belongs to you.** On a brain only you use, `gbrain setup claude-code`
and `gbrain setup codex` see to that. If the brain already has private pages, setup asks first, because you may have
kept them from your agent on purpose. It also asks when the brain's owner isn't your login name, or when other
connections can use the brain:

```bash
gbrain setup claude-code --as-owner          # yes, my agent may read what is private
gbrain setup claude-code --no-stdio-member   # no; setup won't ask again
```

A connection that belongs to nobody can save a private page and then not find it again. That is still the case for a
gbrain plugin's connection, and for brains set up by an earlier version. For those, quit the sessions that use gbrain
and run setup again in a terminal. On a brain with other members, name the owner and tie your own connection yourself:

```bash
gbrain access member add <your-id>
gbrain access owner set <your-id>
gbrain setup claude-code --stdio-member <your-id>
```

Don't tie an agent that other people talk to, such as one in a group chat. It would read your private pages for
whoever asks. If you add a chat channel to Claude Code later, run `gbrain setup claude-code --no-stdio-member`. The
`gbrain` command on your own computer always reads everything.

## What arrives marked

GBrain marks these when they come in. It goes by where something comes from or what kind of record it is, not by reading
the text:

- **iMessage:** every page.
- **Apple Contacts:** every contact.
- **Slack:** pages from private channels.
- **Google Calendar:** events that are marked private there.
- **Gmail:** mail with people you put on your [private-senders list](google-connect.md).
- **Meeting notes:** meetings you didn't attend, or all of them if the account shows no email address.
- **Facts:** the ones you import from another assistant's memory, allergies, and promises found in your mail.
- **GBrain's own records:** the log of what your agents did, and person pages made from private chats.

What GBrain itself writes from something private is saved private too, such as a saved answer or a drift report.

You or your agent can remove the mark here too, with `visibility: world`. Know two things first. A later sync can set it
again. And iMessage pages stay closed to everyone but the owner even without the mark. If you want to share something
from one of these, have your agent write it on a page of its own.

## What we don't do

- **We don't guess what is private.** GBrain won't mark a page because of its words. Apart from
  [what arrives marked](#what-arrives-marked), you and your agent decide.
- **We don't follow copies you or your agent make.** If you or your agent write something from a private page, or copy
  from it to another page, the new text is open unless you mark it too. What was made from a page before you marked it
  also stays as it is. Your agent can mark or delete it. What GBrain itself writes from a page that is already private
  is saved private.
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
them on from page to page, and treated some kinds of page as private unless told otherwise. Every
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
