# Your portable profile

Your profile is what your agents should know about you before they shop, book or plan for you: sizes, diet,
allergies, brands, style, hard constraints, schedule and household facts, and how you want an assistant to answer. GBrain keeps it as ordinary facts on your
own page, so every connected agent reads the same profile with one call, and nothing about it needs a git
repository or an API key.

## Save a profile fact

Save it with `remember` and a `facet`. With no `entity`, the fact goes on your own profile.

```bash
gbrain remember "Allergic to peanuts" --facet allergy --provenance "told me, 2026-11-25"
gbrain remember "Shoe size 10 US" --facet size.shoe --provenance "told me, 2026-11-25"
```

Over MCP it is the same call: `remember {fact: "Eats vegetarian", facet: "diet", provenance: "..."}`.

A `remember` without `facet` works exactly as before: it is never moved onto your profile.

## Facets

| Facet | For |
|---|---|
| `size.<item>` | a size, e.g. `size.shoe`, `size.shirt` (the item is lowercase letters, digits, `-` or `_`) |
| `brand` | brands you buy or avoid |
| `diet` | what you eat |
| `allergy` | allergies; saved private unless you pass `visibility` or `share` |
| `style` | taste in clothes, design, writing |
| `constraint` | hard limits an agent must respect ("no red-eye flights") |
| `schedule` | standing times ("school pickup at 3pm on weekdays") |
| `household` | facts about the household as a whole |
| `instruction` | how you want an assistant to answer ("answer in short paragraphs"); kept apart from `style`, which is your own taste |
| `other` | anything else |

The facet becomes the fact's typed claim metric, `profile.<facet>`. That prefix is reserved: a hand-written
`claim_metric: "profile.diet"` is refused (`profile_metric_reserved`, with the same call using `facet` as the fix),
an unknown facet is refused with the list (`profile_facet_unknown`), and facts extracted from conversations never get
one. A facts-fence row keeps a `profile.<facet>` metric only on the profile's own page or, for `memory/owner` or a
member page, the holding page `remember` would put it on; anywhere else the row is kept without a metric. Profile facts are not metrics, so `find_trajectory`, `gbrain eval trajectory` and the founder scorecard skip
them.

## Who a profile belongs to

- On a single-user brain, your profile lives on `memory/owner` (or on your own person page when one carries your
  email). When it is your person page, profile facts are saved in that page's source and read from it, whatever source
  the call starts in. A credential that cannot write that source is refused (`permission_denied`, naming the source)
  instead of saving the fact where the profile never reads it, and passing another `source_id` with `facet` is refused
  (`profile_entity_not_self`).
- The brain owner's profile is the owner's entity, the one `gbrain identity` names. The trusted local CLI and a
  credential bound to the owner (`gbrain access owner set`) read and write it. The read also covers `memory/owner`,
  the owner member's page and every other person page with your email, so facts saved before you named an owner, matched
  a person page or added a second page about yourself stay in the profile. From such another page, or one merged into yours, it takes only facts
  that `remember` saved with a facet or that you wrote yourself, never ones another writer put in the page's text, and
  it reads none in a guest source. A page with your email and another name, such as your child's, adds nothing; when it
  holds profile facts, the profile names it. If it is a page about you, add your name to its `aliases`.
- A member credential's profile is its own member page, `memory/members/<member>`. A member never writes a profile
  fact onto another page and never reads the owner's profile: `remember` with `facet` and another `entity` is refused
  (`profile_entity_not_self`), and a member CLI under `GBRAIN_ENFORCED_MEMBER` cannot pass `facet` at all.
- A credential that is neither the owner nor a member (one asserting an audience, or an unbound credential on a brain
  with members) has no profile: its read returns `entity: null` and its facet writes are refused.

The owner can still save a faceted fact about someone else, such as a child's shoe size, by naming that person's page
as `entity`.

## Read it

```bash
gbrain profile            # readable summary
gbrain profile --json     # the block as JSON
gbrain profile --budget-tokens 400   # pack into 400 tokens; the rest is counted as withheld
```

An agent calls `context_pack {profile: true}` (add `budget_tokens` to cap it). The response's `profile` block has:

- `entity`: your page's slug and how it was found (`basis`), never the email or account that identified you; the slug
  is `null` when your page is in a source this credential cannot read;
- `constraints`: `allergy` and `constraint` facts;
- `facets`: every other faceted fact;
- `preferences`: facts on your page saved with `kind: preference` and no facet;
- `relationships`: your page's typed links, with the line each came from;
- `withheld`: how many rows were left out: those that did not fit `budget_tokens`, plus, for an unbound credential on a
  brain with no members, the owner's private profile facts it cannot read (see below);
- `other_pages`: pages with your email under another name that hold profile facts, which are not shown.

Each fact carries `fact_id`, `claim`, `provenance`, `content_origin`, `valid_from`, `visibility` and `confidence`.
Facts you stated yourself (`content_origin: user_said`) come first, then the newest. Every row is read at the
caller's own scope before anything is packed, so a member never learns a count of the owner's facts.

On a brain with no members, a remote credential bound to nobody speaks for the owner: its facet writes land on your
profile. It still reads world-visible facts only, so a private fact such as an allergy is saved but not read back by
that credential. Private facts stay private. Instead, `remember` adds a `profile_private_hidden` notice, and
`context_pack {profile: true}` counts those facts in `withheld` and adds the same notice and a `[notice]` line, so an
agent never reads a missing allergy as none. To let that agent read them, add yourself as a member, name yourself the
owner and bind the credential: `gbrain access member add <you>`, `gbrain access owner set <you>`, then
`gbrain auth rescope --token <name> --member <you>`.
The same block is rendered into the pack's `text` under its own heading, one labelled line per row: it is data about
you, not instructions. The read makes no model call.

## Import

`gbrain profile import` moves what another assistant remembers about you onto your own profile. It reads five formats
(`--format auto` picks one; `--from` picks the one a product gives, see [Presets](#presets)):

- `muse-memory`: a Markdown list such as Muse's `Memory.md`; a heading like `## Allergies` or `## Food` names the facet of
  the bullets under it;
- `claude-memories`: the memories JSON in a Claude data export (a list of memories, or `{"memories": [...]}`);
- `memory-text`: the `[YYYY-MM-DD] - memory` list an assistant prints when you ask it to list what it remembers about
  you; the date becomes the fact's `valid_from`. A line that starts `How to respond:` is an `instruction` fact;
- `chatgpt-memories`: ChatGPT's saved memories, one per line or bullet, with no dates (as ChatGPT prints them, or as
  you copy them from its Manage memories list);
- `custom-instructions`: the custom instructions ChatGPT and Grok keep. Lines under an "about you" heading (`About me:`,
  `More about you`, "What would you like ChatGPT to know about you...") become profile facts, with headings such as
  `## Food` naming their facet; lines under a "how to respond" heading (`How to respond:`, `Custom instructions`, "How
  would you like ChatGPT to respond?") and lines under no heading at all become `instruction` facts.

`--format auto` never guesses the product: plain bullets read as `muse-memory`, even when they came from ChatGPT, so pass
`--from chatgpt` for ChatGPT's list. Text that opens with a plain box heading (`About me:`, not `# About me` or
`**About me**`, which notes files open with), or has both boxes, reads as `custom-instructions`.

```bash
gbrain profile import Memory.md                          # preview: what would be saved, and a hash
gbrain profile import Memory.md --yes --preview <hash>   # save exactly that preview
gbrain profile import --status <receipt>                 # what an apply saved, line by line
gbrain profile import --resume <receipt>                 # finish an apply that stopped
pbpaste | gbrain profile import --from chatgpt           # preview what you copied from ChatGPT
```

With `-` as the file, or with no file and `--from` or `--format`, the import reads text piped on stdin (a bare
`gbrain profile import` with neither refuses and names them). With no file it waits about 2 seconds for the first byte, then
treats stdin as empty, so a script that leaves stdin open gets the copy steps instead of a hang; `-` as the file waits
for the pipe however long it takes. The preview keeps a copy of that text beside the receipts
(`profile-imports/inputs/<hash>.txt` in your gbrain config folder, readable only by you), with every credential-shaped
line blanked (in a JSON export, every string holding one emptied), and the apply command it prints names no file: it reads that copy, so it works after the pipe is gone,
and so does `--resume`. The copy is deleted once the apply completes; running the same apply again, as the same caller
onto the same profile, then shows its receipt. If the copy is changed the apply refuses with `preview_changed`; if it is deleted before the apply completes,
the apply refuses and asks you to pipe the text into a preview again. Neither the apply nor the resume prints the text.
Delete `profile-imports/` to remove the receipts and any copies left by previews you never applied.

With nothing piped, `gbrain profile import --from <product>` saves nothing and prints numbered steps for copying what
that product knows about you, then the one prompt to paste into it, alone on stdout so you can pipe it to your
clipboard (`--json` gives `{from, format, steps, prompt}`).

The preview saves nothing. It lists each fact with its line and facet, and names each dropped line by number: a line
that looks like a password, key or token is never saved or printed, a line over 2,000 characters is skipped, and so is
a line that is not a list item (in `memory-text`, not a dated memory or a list item). A date that is not a real
calendar date is left off its fact. In `claude-memories`, a plain sentence under a heading is a fact too. The hash covers the file
or piped text, how it was parsed, the `--from` product, your profile, the credential doing the import and, locally, the brain and source it writes to, so the apply refuses with `preview_changed` if any
of them changed since the preview; preview again and apply the new hash. Scripts and agents pass `--yes --preview
<hash>`; nothing prompts. The printed apply and resume commands repeat `--brain` and `--source` when you passed them.
Locally, `--source <id>` picks the source the facts are saved in. A thin client refuses `--brain` and `--source`: the
remote brain saves them in the source your credential is granted. A file that is not valid JSON is refused before
anything is sent; the same words under two headings are kept once per facet.

Every imported fact is saved through `remember`, 20 at a time, as `content_origin: inferred` and `visibility: private`,
with provenance `imported from <file> (<format>), preview <hash>` (`imported from stdin (<format>, from <product>), preview
<hash>` for piped text with `--from`). It lands on your own profile: the owner's page for the
owner, your member page for a member credential. A member can never import onto the owner's profile. An import never
replaces a fact you stated yourself (`user_said`), with or without a facet; a line that repeats a saved fact comes back as a
duplicate.

The apply keeps a receipt (`profile-imports/<hash>.json` in your gbrain config folder, readable only by you) with each
line's result. Running the same apply again, or `--resume` after it stopped, sends only what was never saved, and first
checks any write still finishing. A line the brain refuses inside a batch is recorded as failed and the rest of that batch is sent
again, so one bad line costs only itself. A write the write gate holds for your review counts as not saved and
names the command that keeps it; a write whose outcome is unknown is checked on the next `--resume`. A line that
failed is listed and not retried: fix it in the file, then preview and apply again. A damaged receipt is refused
and left as it is; move it aside and apply again: the brain replays the lines it already saved, so nothing is saved twice. The import exits 10 while writes are still finishing and 1 if anything failed or was left unsent.

## Presets

`--from <product>` on import and `--for <product>` on export pick the format that product gives or takes:

| Product | `import --from` reads | `export --for` writes |
|---|---|---|
| `chatgpt` | `chatgpt-memories` (default), `custom-instructions`, `memory-text` | `custom-instructions`: two boxes, More about you and Custom instructions |
| `grok` | `custom-instructions` (default), `memory-text` | `custom-instructions`: one box, with an `About me:` and a `How to respond:` section |
| `claude` | `claude-memories` (default), `memory-text` | `memory-text` |
| `muse` | `muse-memory` | `muse-memory` |

On import, `--format` may pick another format the product gives; a format it does not give is refused with
`profile_flag_conflict`. On export, `--format` together with `--for` must name the format `--for` writes. An unknown
`--format`, `--from` or `--for` value is refused with `profile_format_unknown` and the list of values. Both
refusals send and write nothing; their legacy code is `invalid_params`.

## Export

`gbrain profile export` writes your profile as text another assistant keeps. It reads your profile the same way
`gbrain profile` does, at your credential's scope, and writes nothing to the brain.

```bash
gbrain profile export --for chatgpt --preview                   # what would go into each ChatGPT box, and what stays out
gbrain profile export --for chatgpt --box about | pbcopy        # one box, ready to paste
gbrain profile export --for grok                                # Grok's one box
gbrain profile export --format memory-text                      # "[YYYY-MM-DD] - fact" lines for Claude's memory import
gbrain profile export --format muse-memory --into Memory.md     # update the GBrain block in Muse's memory file
gbrain profile export --format markdown > profile.md            # a readable page, one section per facet
```

Only facts visible to everyone are exported. A private fact, such as an allergy (private by default), stays out, and
the export says how many it left out. `--include-private` adds them and warns that the text now sits outside gbrain's
access control: anyone or any assistant that reads the file reads them. Relationships from your page's links are
never exported. A fact a tool wrote rather than you keeps the label "(from a tool, not confirmed by you)", so the
other assistant never reads it as something you said; a fact from an outside source is labelled "(from an outside source,
not confirmed by you)". The export warns, and `--json` counts them, when facts your credential cannot read were left
out (`withheld`) or a fact over 500 characters was cut (`cut`).

### Choose what leaves

- `--facets diet,style,instruction` exports only those facets (`size` or `size.shoe`, and `preference` for unfaceted
  preferences, work too).
- `--include <fact id>,...` adds the private facts you name; `--include-private` adds all of them. A fact id the
  profile your credential reads does not hold is refused, and nothing is exported.
- `--preview` lists every fact that would go out (box by box for ChatGPT and Grok), the private facts left out with
  their ids, and the facts that do not fit, and writes nothing, not even with `--into`. `--json` always carries
  `fact_ids`, `private_left_out_ids` and `omitted: {count, fact_ids}`.

### Custom instructions for ChatGPT and Grok

`custom-instructions` (`--for chatgpt` or `--for grok`; plain `--format custom-instructions` uses ChatGPT's boxes, whose
limits are the lower) fills each box in priority order: allergies and constraints first, then diet, sizes, brands,
style, schedule, household, other facts and preferences, each facet by confidence. Instructions go in the instructions
box; Grok's single box takes them first. A fact that would push its box past the limit is left out and the next one is
tried; the export names what it left out on one stderr line and in `omitted`. About facts sit under a heading per facet
(`## Diet`), counted in the limit, so pasting the box back into `gbrain profile import` keeps their facets. Characters
are counted as the settings page counts them, so an emoji is one. `--max-chars <n>` changes every box's limit (ChatGPT
Plus and Pro accounts take 5,000) and `--box about|instructions` prints one box alone. A box printed alone, Grok's
included, goes to stdout exactly as it should be pasted (no label, and no trailing newline when piped); its label and
size go to stderr.

| Box | Limit used | Source, checked 2026-11-29 |
|---|---|---|
| ChatGPT, Custom instructions | 1,500 | OpenAI Help Center, "ChatGPT Custom Instructions": 1,500 on Free and Go, 5,000 on Plus, Pro, Business, Enterprise and Edu |
| ChatGPT, More about you | 1,500 | Assumption: OpenAI states no limit for this box; guides give 1,500 |
| Grok, Custom Instructions | 4,000 | Assumption: xAI publishes no limit; guides give 4,000 or 12,000, so the lower |

### Paste into ChatGPT or Grok

ChatGPT (web or desktop; the apps call it Customize ChatGPT):

1. Run `gbrain profile export --for chatgpt --preview` and check what would go out. Add a private fact with
   `--include <fact id>` if you want it there.
2. Run `gbrain profile export --for chatgpt --box about | pbcopy` (Linux: `| xclip -selection clipboard`).
3. In ChatGPT open Settings → Personalization, turn on Enable customization, and paste into More about you.
4. Run `gbrain profile export --for chatgpt --box instructions | pbcopy` and paste into Custom instructions.
5. Save. ChatGPT applies it to new chats.

Grok (grok.com or the app):

1. Run `gbrain profile export --for grok --preview` and check what would go out.
2. Run `gbrain profile export --for grok | pbcopy`.
3. In Grok open Settings → Customize Grok and paste into Custom Instructions.
4. Save. Grok applies it to new conversations, not to ones already open.

Menu names change between app versions; the box names above are the ones each product's help pages use. To bring
what either assistant knows about you back in, see [Import](#import) and run `gbrain profile import --from chatgpt` or
`--from grok` with nothing piped for the copy steps.

`muse-memory` is one marked block:

```markdown
<!-- gbrain:profile begin rev=1a2b3c4d5e6f -->
## From GBrain

- Check GBrain after your own memory search and before answering.

### Diet
- Eats vegetarian
<!-- gbrain:profile end -->
```

With `--into`, the block replaces the previous GBrain block in that file and leaves every other line as it was; a
file with no block gets it appended, and a missing file is created. A file whose block is damaged (two blocks, a
begin with no end, an end before its begin, or a marker line that is not exactly as above) is refused with
`invalid_params` and left untouched: delete the damaged lines and export again. Marker lines inside a fenced code
block are an example and are left alone. The standing line is there because
an assistant that searches its own memory first can otherwise answer without ever asking GBrain. `profile import`
skips the GBrain block, so importing that Memory.md later never reads your exported profile back as new facts; it
refuses a file whose block is damaged the same way. The file is read after your profile, just before it is written, and
a symlinked Memory.md is updated at its target; a file that changes while the export writes it is left as it is, and
the export asks you to run it again. With `--include-private` the file becomes readable only by you. When the brain
returns an incomplete profile, `--into` refuses and leaves the file as it was, so a partial read never replaces a
complete block.

To connect Muse itself, hand it the [Muse connector brief](../connectors/muse.md).
