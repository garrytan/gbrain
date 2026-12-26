# Who knows about a topic

`gbrain whoknows "<topic>"` and the MCP tool `find_experts` list the people and
companies whose pages support a topic. Search always finds a nearest page, also
for a topic nobody in the brain knows, so both check each page before they name
it.

**Say to your agent:** *"Who in my brain knows about battery recycling?"* or
*"Who should I talk to about drug pricing?"* Your agent calls `find_experts`, or
runs `gbrain whoknows "battery recycling"`.

## What you get back

| Result | What it means |
|---|---|
| Rows with `match: "strong"` | These pages clearly support the topic. A notice says how many weaker matches were left out. |
| Up to 3 rows with `match: "weak"` and the notice "Nobody clearly matches." | Nobody is a clear match. These are the closest pages: a possibility, not an answer. |
| An empty list | The search found no person or company page at all. |

`match_by` says what made a match strong: `words`, `reranker` or `similarity`.
The notice arrives over MCP as `[gbrain notice expert_matches kind=info]`. The
local command prints it above the list, or on stderr with `--json`, where the
output stays a plain array. Names and counts come only from pages the caller may
read.

## What makes a match strong

One of these is enough:

1. The page holds all the topic's words. A page with only some of them doesn't
   count.
2. The reranker scores the page 0.45 or higher.
3. The reranker gave the page no score, and its similarity to the topic is at or
   above the line for the brain's embedding model.

A page without a reranker score is never treated as a low-scoring one: with no
reranker key, or when the reranker is down, rule 3 decides.

| Embedding model | Vector width | Similarity line |
|---|---|---|
| `openai:text-embedding-3-large` | 1536 | 0.40 |
| `openai:text-embedding-3-small` | 1536 | 0.37 |
| `voyage:voyage-4-large` | 1024 | 0.38 |
| `voyage:voyage-4` | 1024 | 0.50 |
| `voyage:voyage-4-lite` | 1024 | 0.51 |
| `voyage:voyage-3.5` | 1024 | 0.53 |
| `google:gemini-embedding-001` | 768 | 0.60 |
| `google:gemini-embedding-2` | 768 | 0.70 |

Any other model or width has no line, so without a reranker such a brain counts
by words only.

### How far to trust these numbers

They come from 40 made-up people and company pages, 94 topics that one of them
supports and 48 that nobody supports. Each similarity line was set just above
the highest score of an unrelated topic in that same set. With lines set on half
of the topics and tried on the other half, 1 to 4 of the 48 unrelated topics
still named someone. The reranker line was measured with `voyage:rerank-3-lite`
only. With no key at all, 41 of the 94 right people were strong matches, which is
why weak ones are listed instead of an empty answer. Weak matches are ordered by
how close they are to the topic alone, not by recency, so their `score` can be
out of order. Long pages score lower on
similarity than short ones, so more right people show up as weak there.

## Which pages are searched

The local command searches your source and every federated one, like
`gbrain search`. Set `GBRAIN_SOURCE` to search one source only. A remote caller
reads the sources its access allows. Which page types count as experts comes from
the schema pack ([schema packs](../architecture/schema-packs.md)).

## Checking it on your own brain

`gbrain eval whoknows <fixture.jsonl>` runs your own topics. A row with
`"expect_no_match": true` passes when no strong match comes back.
