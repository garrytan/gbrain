# Say who someone is

**Say to your agent:** *"Tell my brain that Carol is our outside accountant and works on budget and invoices."*

When you share a brain, agents answer other people from the same pages you use.
An agent can judge what to share only if it knows who is asking. So you write
one line about each person, in your own words, and gbrain hands it to the agent
with every read made for that person.

```bash
gbrain access member add carol-example --about "Our outside accountant. Works on budget, invoices and payroll."
gbrain access member set carol-example --about "…"      # change it; it counts from the next call
gbrain access member set carol-example --about none     # clear it
gbrain access member list                               # who has a line
```

From another machine, use `gbrain mcp admin member-add ID --about TEXT` or
`member-set ID --about TEXT|none` with your admin login. A line has at most 200
characters. Nothing changes for a person until you write one.

## What the agent sees

The line comes right after the result of `search`, `query`, `get_page`, `recall` and
every other read, as its own block of text:

```text
[gbrain person]
Who this answer is for, in the brain owner's words: "Our outside accountant. Works on budget, invoices and payroll."
Who first saved these pages: Alice (alice-example): "ops/dock-schedule". No writer is recorded for the other pages.
Use your judgment on what someone in this role should see. Do the work with everything here. …
```

- **It costs about 150 tokens per call,** plus the page names.
- **Who first saved a page** is named for `search`, `query`, `get_page`, `fetch`
  and `recall`. A later edit or a new tag doesn't change it. Pages you imported
  from files, and pages saved by a connection that belongs to nobody, have no
  writer on record. gbrain knows a writer by their key: if you give someone's key
  to another person, its earlier pages count as that person's.
- **Some agents read results through a script** and print only a part (Codex does).
  They would miss the block, so the server's instructions carry the line too, when
  the connection always answers the same reader. The block in a result is the
  current one: a line you change mid-session shows there first.
- **On the command line,** the block goes to stderr, so a script that reads
  stdout sees no difference.
- **Not covered:** the `memory_recall` tool, whose output has a fixed format, and
  results so big that they fill the connection's limit.

## Whose line it is

| The read is for | The line |
|---|---|
| one person, through their own connection or a shared agent that names them | that person's |
| a group chat: several people, a group, a guest, or an answer going into a [room](rooms.md) | one line about the group, never a person's |
| a connection that belongs to nobody | the line on that connection |
| you, the owner | none |

For a group chat, write a line about the chat. It may name the people in it:

```bash
gbrain access member add warehouse-chat --kind audience --about "The warehouse group chat. Alice, Wes and four drivers read it."
gbrain auth rescope --token family-bot --about "Our family chat. The kids read along."   # a key that belongs to nobody
gbrain serve --about "Our family chat. The kids read along."                             # a local server an agent starts
```

A key keeps its own line only while it belongs to nobody or to a group chat. When
you give the key to someone else, or turn a person into a group, the old line is
removed. For one person, write the line on the person.

## What it can't do

- **It closes nothing.** The agent still gets every page that person may read,
  and a person can tell their own agent to ignore the line.
- **Assume the person can read it.** It reaches their own agent, and every agent
  you let act for them (`--may-act-for`). Write only what you would say to their
  face.
- **Agents judge differently.** One leaves out too much, another too little.

To really close something, put it in a [source](multi-source-brains.md) that
person isn't added to.

Only you can write a line, on the brain's own computer or with the admin login.
No agent tool reads or changes it. A page can't replace it: gbrain adds the block
outside the results.
