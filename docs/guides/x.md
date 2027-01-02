# X (Twitter)

GBrain can keep an X account's own posts and its mentions in the brain, with their public numbers, and your agent can
search X live. It only reads: nothing here can post, like or send.

**Say to your agent:** *"Keep my X posts and mentions in my brain."*
**Say to your agent:** *"What did I post about batteries last spring, and how did it do?"*
**Say to your agent:** *"What are people on X saying about acme-example today?"*

Bookmarks and direct messages aren't read.

**X needs a brain on PGLite or Postgres.** On the Rust engine neither keeping posts and mentions nor the search is there yet: the
commands say so and change nothing. If you move a brain that already keeps posts to the Rust engine, its pages come along,
nothing new is saved, and `gbrain doctor` says so until you go back or archive the source.

## Connect

You need an app at [console.x.com](https://console.x.com). Copy its **Bearer Token** (under *Keys and tokens*) and save it
on the brain's computer:

```bash
printf '%s' "$KEY" | gbrain connectors auth x --token -
```

The key is checked at X before it is saved, and that costs nothing. One key reads every account you add. It stays on this
computer, and is [encrypted](credential-vault.md#connector-sign-ins) there once encryption is on. Instead of saving it,
you can set `GBRAIN_CONNECTOR_X_TOKEN`.

Then add the account and read it for the first time:

```bash
gbrain sources add x --kind x --account alice_example
gbrain sync --source x
```

| Flag | Default | What it does |
|---|---|---|
| `--account` | required | The account's name at X. It is looked up once; renaming the account later changes nothing here. |
| `--timezone` | this computer's | Where midnight is, so which day a post belongs to. Another one holds from the next day on; the pages that are there keep their days. |
| `--start` | what X lists | Read posts back to this day (`2020-01-31`), or `all`. |
| `--mentions-start` | what X lists | The same for mentions. |
| `--streams` | `posts,mentions` | `posts` leaves mentions out. |
| `--limit-usd` | none | Most dollars a month; `none` takes the limit away. See [Cost](#cost). |

Run the same command again to change a setting. An account that is protected can't be read with an app's key.

## What you get

One page for each day with posts and one for each day with mentions:

- `x/<account-id>/posts/2026-06-14`
- `x/<account-id>/mentions/2026-06-14`

Each post has its time, its text in full, its link and its public numbers (replies, reposts, quotes, likes, bookmarks,
views). What it answers stands before it, and what it quotes after it, with the name of whoever wrote it. The pages are
private: only the brain's owner gets them, and what GBrain writes from them stays private too. So on a brain you already had,
your agent finds them once it is connected as yours: `gbrain setup codex --as-owner` (or `claude-code`).

After the first sync autopilot reads the account every 30 minutes.

- **Edits** arrive with the next run.
- **Deleted posts and new numbers:** once a day GBrain looks at the last 7 days of posts and 2 days of mentions again. A
  post X says is gone leaves its page, also one that only stands beside another as its answer or quote. One that is only
  missing from a list stays. What is deleted later is noticed only when everything is read again.
  New numbers alone are no reason for a model to look for facts or opinions on the page again, and what it found there stays.
  A day whose posts are all gone loses its page, unless somebody wrote on it: then the page stays with that alone.
- **History:** X lists the newest 3,200 posts and 800 mentions of an account. Everything older, and a long time without a
  run, comes from X's archive search, which needs pay-per-use or Enterprise access. Without that access GBrain reads the last
  7 days and what X lists, notes what may be missing, and tries again later. `gbrain sync` then says that something is waiting, and
  `gbrain sources status x` names it.
- **Starting over:** `gbrain sync --source x --full` reads everything X gives again. Nothing leaves a page only because X no
  longer lists it, and what X says is gone goes, however old it is, as far back as X's lists or its archive search reach.

## Search X live

`x_search` (on the command line `gbrain x-search "<words>"`) asks X at that moment and **saves nothing**. Your agent sees
the tool once a key is saved, unless its connection may only read. An agent that was connected with a short list of tools
doesn't: connect it again with `gbrain setup codex --surface full` (or `claude-code`). To keep the key for your own posts and
stop agents from searching, run `gbrain config set mcp.publish_x false`.

```bash
gbrain x-search 'acme-example -is:retweet lang:en' --limit 20
gbrain x-search 'from:alice_example batteries' --since 2024-01-01 --until 2024-12-31
```

Without `--since` it covers the last 7 days. Anything older needs archive access. The words you search for go to X.

## Cost

X charges the app's owner for what it hands out: on January 1, 2027, $0.005 a post and $0.01 a person, and the same
one only once a day. The posts that yours answer or quote count as well, and the daily look reads the last days again.
GBrain counts all that per month and shows it with every search. What collecting has read that day isn't counted
again; the same search twice is, so the count can be higher than the bill, which is at console.x.com.

With `--limit-usd 50`, searching stops at $45 and collecting at $50, until the next month. So a month with many searches
still collects your posts. The limit is for everything on this computer that reads with the key, whichever brain it is for.

Both `sources add` and the first sync say beforehand what that run will read, what X charges, and where your limit is.

Without a limit GBrain never stops for money. Only a fault that reads on and on is stopped: after 50,000 new posts in a day
collecting waits for the next day, and so does searching. When a limit ends a sync, the sync and
`gbrain sources status x` say so, and a later one goes on from there.

## When something is wrong

| What you see | What to do |
|---|---|
| `connector_auth_required` | No key is saved, or X refused it. Copy the Bearer Token again and save it. If the message says the saved sign-ins don't open here, the key is fine: run `gbrain custody doctor`. |
| `connector_access_denied` | The app may not read this, mostly the archive search. Change its access at console.x.com, or leave out `--since`. |
| `x_limit_reached` | The message says which. Your limit in dollars: raise it with `gbrain sources add x --kind x --account <name> --limit-usd <dollars>`. The day's brake: it goes on tomorrow. |
| "the credit for X's API is used up" | Add credit at console.x.com. The next run goes on where this one stopped. |
