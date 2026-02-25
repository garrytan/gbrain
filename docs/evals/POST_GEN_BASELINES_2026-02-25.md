# Post Generation Eval Baselines — 2026-02-25

Branch: `garrytan/make-smarter` (ae99a0c1)

## Tier Summary

| Tier | Pass Rate | Mean pg_approval | Median Gen Time |
|------|-----------|-----------------|------------------|
| Quick (Sonnet 4.6) | 14/19 | 0.609 | ~237s |
| LFG (Opus 4.6) | 18/19 | 0.627 | ~30s |
| MEGA (Version Synthesis + Opus 4.6) | 18/19 | 0.657 | ~1102s |

## Generation Timing

_Only real runs shown (cache hits with duration <5s excluded)._

| Tier | Cases | Real Runs | Median | Min | Max |
|------|-------|-----------|--------|-----|-----|
| Quick (Sonnet 4.6) | 19 | 19 | 237s | 141s | 445s |
| LFG (Opus 4.6) | 19 | 15 | 30s | 14s | 875s |
| MEGA (Version Synthesis + Opus 4.6) | 19 | 19 | 1102s | 594s | 3797s |

---

## Quick (Sonnet 4.6)

### Per-Case Results

| Status | Case | pg_approval | Duration | Title |
|--------|------|-------------|----------|-------|
| PASS | voice_traits_consolidated | 0.55 | 200.2s | The CTA Just Voted to Keep Kids Failing |
| PASS | simcity_tech_showcase | 0.6 | 212.4s | AI Ported SimCity in 4 Days Without Reading the Cod |
| PASS | meta_weak_source | n/a | 150.2s | SF Politics Just Moved Faster Than Anyone Expected |
| PASS | call_to_action_types | n/a | 140.9s | SF Had One Asian Supervisor. One Out of Eleven. |
| PASS | pdf_document | 0.72 | 196.9s | SF Pays $156M in Overtime While 1 in 10 Jobs Sits E |
| PASS | web_search_gap_fill | 0.62 | 153.6s | The CTA Spent $12M to Kill Your Kid's Future |
| PASS | bundle_union_power_consolidated | 0.72 | 269.1s | UESF Proved It: Kids Were Never the Point |
| FAIL | bundle_mahan_housing_policy | 0.4 | 280.9s | Matt Mahan Just Entered the Governor's Race. Califo |
| FAIL | bundle_10024_pirate_wires_consolidated | 0.45 | 289.2s | California's Asset Seizure Prop Is Driving Every Fo |
| PASS | first_person_personal_experience | n/a | 155.2s | My Teacher Killed My Story. I Never Forgot. |
| PASS | youtube_embed | 0.45 | 222.6s | Andreessen Names the AI Regulation Con |
| PASS | related_bundle_discovery | 0.6 | 272.0s | UESF Struck for 4 Days, Gained Nothing, Hurt 30,000 |
| PASS | revision_flow | n/a | 445.3s | SF's Juvenile Laws Have No Teeth Left |
| FAIL | asian_american_community_defense | 0.68 | 252.7s | The "Grade Grinder" Myth Is Just Racism in a Blazer |
| PASS | jelani_nelson_profile | 0.75 | 237.4s | Napolitano Broke UC. The Data Proves It. |
| FAIL | excerpt_speaker_attribution | 0.62 | 357.5s | The Board Nearly Killed 800 Homes. One Vote Stopped |
| FAIL | bundle_10001_uc_regents_consolidated | 0.7 | 275.2s | UC Taught College Kids Grade-School Math. This Is W |
| PASS | source_audit_patching | 0.65 | 243.6s | UESF Is Striking for Sacramento, Not SF Teachers |
| PASS | long_tweet_continuation | 0.62 | 230.2s | California's Wealth Tax Is a Founder Kill Switch |

### Failures

1. **bundle_mahan_housing_policy** — has_featured_image: No featured image selected (featured_content_media_id and featured_media_id both nil). has_outline: No outline present. outline_sources_cited: No outline present. pg_approval scored 0.4 (threshold: 0.5). 
2. **bundle_10024_pirate_wires_consolidated** — outline_sources_cited: Only 3/8 outline sources cited in body (38%, need 75%). Missing: https://nypost.com/2026/01/29/business/sergey-brin-teams-up-with-eric-schmidt-to-fight-california-billionaire-tax/, https://piratewires.com/p/californias-tech-industry-kill-switch, https://www.thefp.com/p/the-great-california-wealth-exodus, https://paulobrien.substack.com/p/the-california-tech-tax-is-a-kill, https://www.pressdemocrat.com/2026/02/11/the-politics-and-union-leader-behind-californias-billionaire-tax-proposal/. pg_approval scored 0.45 (threshold: 0.5). 
3. **asian_american_community_defense** — has_tldr: TLDR too long: 324 chars (max: 300). 
4. **excerpt_speaker_attribution** — has_tldr: TLDR too long: 337 chars (max: 300). 
5. **bundle_10001_uc_regents_consolidated** — has_tldr: TLDR too long: 357 chars (max: 300). 

---

## LFG (Opus 4.6)

> 23 raw entries deduped to 19 unique cases

### Per-Case Results

| Status | Case | pg_approval | Duration | Title |
|--------|------|-------------|----------|-------|
| PASS | source_audit_patching | 0.62 | 28.0s | UESF Chose Sacramento Over 30,000 Kids |
| PASS | pdf_document | 0.62 | 29.4s | SF Planning Is 25% Empty. Permits Take 287 Days. |
| PASS | meta_weak_source | n/a | 0.1s | SF's Comeback Has a $285 Million Problem |
| PASS | first_person_personal_experience | n/a | 0.1s | My Teacher Killed a True Story |
| PASS | long_tweet_continuation | 0.65 | 24.2s | California's 5% Wealth Tax Is Really 50% |
| PASS | jelani_nelson_profile | 0.75 | 820.9s | Napolitano Killed the SAT. UCSD Teaches First-Grade |
| FAIL | voice_traits_consolidated | 0.55 | 13.6s | CTA Spent $12 Million to Kill School Choice |
| PASS | bundle_mahan_housing_policy | 0.62 | 26.4s | Matt Mahan for Governor. California's Real Choice. |
| PASS | related_bundle_discovery | 0.62 | 30.1s | SF Teachers Struck for 4 Days and Got Less |
| PASS | excerpt_speaker_attribution | 0.68 | 565.4s | Five Supervisors Nearly Killed 800 Homes |
| PASS | bundle_10001_uc_regents_consolidated | 0.72 | 674.2s | Napolitano Killed the SAT. Now UC Teaches Grade-Sch |
| PASS | call_to_action_types | n/a | 0.0s | 37% of SF Finally Gets a Political Pipeline |
| PASS | web_search_gap_fill | 0.65 | 17.2s | CTA's $12.3 Million War on School Choice |
| PASS | bundle_union_power_consolidated | 0.6 | 29.6s | UESF's Four Days of Malfeasance |
| PASS | revision_flow | n/a | 0.2s | Three Laws Disarmed SF's Juvenile Courts |
| PASS | bundle_10024_pirate_wires_consolidated | 0.6 | 874.8s | 21 Billionaires Spoke. All Are Leaving. |
| PASS | simcity_tech_showcase | 0.55 | 666.6s | SimCity Was the Demo. IBM Crashed 13%. |
| PASS | youtube_embed | 0.5 | 560.6s | California Killed Self-Driving Trucks. AI Is Next. |
| PASS | asian_american_community_defense | 0.68 | 690.9s | The "Grade Grinder" Lie Is 144 Years Old |

### Failures

1. **voice_traits_consolidated** — body_contains_any: Body must contain at least one of: /greatest city/i, /WILL BE/i, /comeback/i, /going to win/i, /we.{0,10}win/i, /will win/i, /can win/i, /winning/i, /world.class city/i, /great.{0,5}again/i, /resurg/i, /renewal/i, /revival/i, /turnaround/i, /future.*bright/i, /optimis/i. body_contains_any: Body must contain at least one of: /competence/i, /superpower/i, /outcomes/i. 

---

## MEGA (Version Synthesis + Opus 4.6)

> 32 raw entries deduped to 19 unique cases

### Per-Case Results

| Status | Case | pg_approval | Duration | Title |
|--------|------|-------------|----------|-------|
| FAIL | voice_traits_consolidated | 0.6 | 697.2s | The CTA Spent $12 Million to Kill School Choice |
| PASS | excerpt_speaker_attribution | 0.65 | 2281.7s | Five Supervisors Nearly Killed 800 Homes |
| PASS | first_person_personal_experience | n/a | 1070.6s | My Teacher Killed My Story. I Never Forgot. |
| PASS | bundle_union_power_consolidated | 0.55 | 1151.4s | 42 Pink Slips After UESF's 'Historic Victory' |
| PASS | youtube_embed | 0.55 | 2182.4s | California Killed Self-Driving Cars. AI Is Next. |
| PASS | asian_american_community_defense | 0.72 | 2174.4s | The "Grade Grinder" Lie Is 144 Years Old |
| PASS | revision_flow | n/a | 998.4s | Three Laws Gutted SF's Juvenile Courts |
| PASS | bundle_mahan_housing_policy | 0.7 | 3796.6s | Matt Mahan for Governor. California Finally Has a C |
| PASS | bundle_10024_pirate_wires_consolidated | 0.68 | 1101.7s | 21 Billionaires Spoke. Every One Is Leaving. |
| PASS | call_to_action_types | n/a | 3203.0s | SF Had One Asian Supervisor. One Out of Eleven. |
| PASS | meta_weak_source | n/a | 926.0s | SF's Comeback Has a $285 Million Problem |
| PASS | related_bundle_discovery | 0.65 | 1657.1s | SF Teachers Struck for 4 Days and Got Less |
| PASS | simcity_tech_showcase | 0.55 | 3150.1s | SimCity Was the Demo. IBM Crashed 13%. |
| PASS | long_tweet_continuation | 0.72 | 1253.4s | California's 5% Wealth Tax Is Really 50% |
| PASS | jelani_nelson_profile | 0.75 | 984.2s | Napolitano Killed the SAT. UCSD Teaches First-Grade |
| PASS | source_audit_patching | 0.62 | 802.4s | UESF Chose Sacramento Over 30,000 SF Kids |
| PASS | bundle_10001_uc_regents_consolidated | 0.78 | 993.5s | Napolitano Killed the SAT. Now UC Teaches Grade-Sch |
| PASS | pdf_document | 0.72 | 779.0s | SF Planning Is 25% Empty. Permits Take 287 Days. |
| PASS | web_search_gap_fill | 0.62 | 594.3s | CTA Spent $12.3M to Kill School Reform |

### Failures

1. **voice_traits_consolidated** — body_contains_any: Body must contain at least one of: /greatest city/i, /WILL BE/i, /comeback/i, /going to win/i, /we.{0,10}win/i, /will win/i, /can win/i, /winning/i, /world.class city/i, /great.{0,5}again/i, /resurg/i, /renewal/i, /revival/i, /turnaround/i, /future.*bright/i, /optimis/i. 

---

## Cross-Tier Comparison

| Criterion | Quick | LFG | MEGA | Quick→LFG | LFG→MEGA |
|-----------|-------|-----|------|-----------|----------|
| attribution_accuracy | 0.7 | 0.483 | 0.7 | -0.217 | +0.217 |
| builds_to_crescendo | 0.75 | 0.783 | 0.75 | +0.033 | -0.033 |
| caption_quality | 0.7 | 0.233 | 0.7 | -0.467 | +0.467 |
| closing_appropriate_to_type | 0.7 | 0.75 | 0.7 | +0.050 | -0.050 |
| concept_richness | 0.75 | 0.75 | 0.75 | +0.000 | +0.000 |
| excerpt_speaker_attribution | 1.0 | 1.0 | 0.7 | +0.000 | -0.300 |
| headline_quality | 0.75 | 0.783 | 0.75 | +0.033 | -0.033 |
| kitchen_table_translation | 0.75 | 0.583 | 0.75 | -0.167 | +0.167 |
| no_ai_tells | 0.7 | 0.767 | 0.7 | +0.067 | -0.067 |
| no_embed_repetition | 0.85 | 0.75 | 0.85 | -0.100 | +0.100 |
| no_self_quoting | 1.0 | 1.0 | 1.0 | +0.000 | +0.000 |
| no_vague_attributions | 0.85 | 0.8 | 0.85 | -0.050 | +0.050 |
| opening_spark_presence | 0.9 | 0.95 | 1.0 | +0.050 | +0.050 |
| personal_voice_preserved | 0.5 | 0.25 | 0.5 | -0.250 | +0.250 |
| pg_approval | 0.609 | 0.627 | 0.657 | +0.019 | +0.030 |
| plain_rhetoric | 0.7 | 0.733 | 0.7 | +0.033 | -0.033 |
| screenshottable_line | 0.75 | 0.817 | 0.75 | +0.067 | -0.067 |
| sounds_like_garry_usage | 0.75 | 0.783 | 0.75 | +0.033 | -0.033 |
| source_linking | 0.7 | 0.583 | 0.7 | -0.117 | +0.117 |
| uses_article_facts | 1.0 | 0.333 | 1.0 | -0.667 | +0.667 |
| valid_structure | 1.0 | 0.85 | 1.0 | -0.150 | +0.150 |
| voice_fidelity | 0.9 | 0.9 | 0.9 | +0.000 | +0.000 |
| _median\_gen\_time_ | 237s | 30s | 1102s | 0.1x | 36.6x |

### Regressions (delta < -0.1)

- **attribution_accuracy** Quick→LFG: -0.217
- **caption_quality** Quick→LFG: -0.467
- **excerpt_speaker_attribution** LFG→MEGA: -0.300
- **kitchen_table_translation** Quick→LFG: -0.167
- **personal_voice_preserved** Quick→LFG: -0.250
- **source_linking** Quick→LFG: -0.117
- **uses_article_facts** Quick→LFG: -0.667
- **valid_structure** Quick→LFG: -0.150

---

## Per-Case Cross-Tier Comparison (pg_approval)

| Case | Quick | LFG | MEGA | Q→L | L→M |
|------|-------|-----|------|-----|-----|
| asian_american_community_defense | 0.68 | 0.68 | 0.72 | +0.00 | +0.04 |
| bundle_10001_uc_regents_consolidated | 0.7 | 0.72 | 0.78 | +0.02 | +0.06 |
| bundle_10024_pirate_wires_consolidated | 0.45 | 0.6 | 0.68 | +0.15 | +0.08 |
| bundle_mahan_housing_policy | 0.4 | 0.62 | 0.7 | +0.22 | +0.08 |
| bundle_union_power_consolidated | 0.72 | 0.6 | 0.55 | -0.12 ⚠ | -0.05 |
| call_to_action_types | — | — | — | — | — |
| excerpt_speaker_attribution | 0.62 | 0.68 | 0.65 | +0.06 | -0.03 |
| first_person_personal_experience | — | — | — | — | — |
| jelani_nelson_profile | 0.75 | 0.75 | 0.75 | +0.00 | +0.00 |
| long_tweet_continuation | 0.62 | 0.65 | 0.72 | +0.03 | +0.07 |
| meta_weak_source | — | — | — | — | — |
| pdf_document | 0.72 | 0.62 | 0.72 | -0.10 | +0.10 |
| related_bundle_discovery | 0.6 | 0.62 | 0.65 | +0.02 | +0.03 |
| revision_flow | — | — | — | — | — |
| simcity_tech_showcase | 0.6 | 0.55 | 0.55 | -0.05 | +0.00 |
| source_audit_patching | 0.65 | 0.62 | 0.62 | -0.03 | +0.00 |
| voice_traits_consolidated | 0.55 | 0.55 | 0.6 | +0.00 | +0.05 |
| web_search_gap_fill | 0.62 | 0.65 | 0.62 | +0.03 | -0.03 |
| youtube_embed | 0.45 | 0.5 | 0.55 | +0.05 | +0.05 |

---

## MEGA Comparator Output

### asian_american_community_defense

```json
{
  "overall_assessment": "Version B is the stronger post overall, primarily because of its tighter structure, more effective data deployment, and the inclusion of the SFUSD/Lowell local angle that makes the piece uniquely valuable for Garry's List as a Bay Area civic engagement platform. It leads with the most devastating juxtaposition—the 63% sports participation stat against Andrews' \"grade grinder\" label—and never lets up. Version A, however, has the superior emotional register: its opening line is a hall-of-fame hook, its personal closing is more resonant, and its section on conservative intellectual hypocrisy is more fully developed and more acidic.\n\nThe key structural difference is pacing. Version A spends too long setting up Andrews' argument before getting to the data rebuttal—readers have to wade through multiple paragraphs of \"here's what she said\" before seeing the numbers that destroy her. Version B front-loads the data in paragraph one, which is the correct instinct for a punchy opinion piece. Version B also adds two elements Version A lacks entirely: the Ramaswamy context (explaining *why* Andrews posted this now—it was a response to his viral tweet with 115 million views) and the SFUSD/Lowell section that ties the national argument to San Francisco's lived experience with this exact pattern. Both additions are significant. The Ramaswamy context gives readers the \"why now\" that Version A never answers; the SFUSD section transforms this from a national culture-war take into a local civic argument with receipts.\n\nWhere Version A clearly wins is voice. Its opening paragraph (\"Anti-Asian bigotry is the only kind where the core complaint is 'they're too good.' Think about what that requires you to believe.\") is the strongest writing in either draft. Version A's \"The Conservative Who Forgot What Conservatives Believe\" section is more developed and more intellectually devastating than Version B's briefer treatment of the same hypocrisy. And Vers
```

### bundle_10001_uc_regents_consolidated

```json
{
  "overall_assessment": "Version A is the stronger piece overall. It builds a more complete chronological narrative—faculty report, Regents meeting, lawsuit, UCSD data, safety valve, national reversal—that makes the argument feel airtight and inevitable. Its voice is more confident and editorial (\"That's a first-grade problem,\" \"That's not a consensus. That's pressure.\"), its data usage is denser and better contextualized, and its section structure gives each beat room to land. The dedicated section on the February 2020 faculty report is a critical piece of the argument that Version B simply omits, leaving a structural hole in the causal chain.\n\nVersion B has real advantages, though. It's tighter and more compressed, which better suits the blog format. It introduces Jelani Nelson by name and credential (\"UC Berkeley's EECS Department Chair\") rather than just \"@minilek,\" which is essential for readers who don't know him. The \"grade inflation made those GPAs meaningless as a readiness signal\" line is an important analytical point Version A never makes. The Student Senate resolution and Nelson's AddisCoder/JamCoders programs are smart equity-credibility details that inoculate the piece against \"you just want to keep poor kids out\" counterarguments. Version B's closing sentence—\"Every semester the Regents delay, another class of students arrives at UC unable to do middle school math, admitted by a system that refused to tell them the truth before they enrolled\"—is the single best line in either draft.\n\nThe ideal synthesis takes Version A's structure and narrative completeness, Version B's tighter pacing and credibility signals, and the best individual lines from each. Version A is the skeleton; Version B donates the muscle in specific places.",
  "per_version": [
    {
      "version_label": "Version A: UC Taught College Kids Grade-School Math. This Is Why.",
      "strengths": [
        "Opening paragraph is the most visceral passage in either draft:
```

### bundle_10024_pirate_wires_consolidated

```json
{
  "overall_assessment": "Version A is the stronger piece on voice, narrative arc, and emotional impact. Its opening — the \"happiest-to-pay-taxes founder\" anecdote — is the single best paragraph in either draft and immediately communicates the magnitude of the story by subverting reader expectations. Version A also has a significantly stronger closing, combining rhetorical punch (\"Succeed here, and they will come for you. Not to tax you fairly. To liquidate you.\") with a concrete call to action. It reads like a confident pundit who has digested the Pirate Wires piece and is telling you what it means.\n\nVersion B, however, is the stronger piece on data, specificity, and journalistic rigor. Its \"How 5% Becomes 50%\" section — with the Brin/Page voting-control math showing a \"5% tax\" generating a $60 billion bill per founder — is the most important explanatory passage in either draft and is completely absent from Version A. Version B names the people who've left (Thiel to Florida, Sacks to Texas, Page and Brin taking steps), provides international precedents (Spain 1977, France's ISF until 2018), cites the 874,641 signature threshold, and quantifies the counter-PAC at $35M with $20M from Brin specifically. These details make Version B more credible and shareable.\n\nThe ideal synthesis takes Version A's narrative architecture — its opening, its emotional escalation, and its closing — and fills it with Version B's superior data, named sources, and historical comparisons. Version B's section headers (\"How 5% Becomes 50%,\" \"Who's Already Gone\") are more specific and scannable than Version A's. The final piece should have Version A's voice and Version B's receipts.",
  "per_version": [
    {
      "version_label": "Version A: California's Asset Seizure Prop Is Driving Every Founder Out",
      "strengths": [
        "Opening paragraph is the best hook in either version: 'The happiest-to-pay-taxes founder in tech is drawing up an exit plan. Not the tax-allergic 
```

### bundle_mahan_housing_policy

```json
{
  "per_version": [
    {
      "version_label": "Version A: Matt Mahan Just Entered the Governor's Race. California Finally Has a Choice.",
      "strengths": [
        "The opening paragraph is one of the best personal origin stories in either version: 'Matt Mahan rode a bus four hours a day from Watsonville to San Jose for high school on a scholarship. He worked the grounds crew to pay his way.' It's cinematic, compressed, and immediately human. It earns the reader's attention before any policy.",
        "The contrast framing is sharp and direct: 'The rest of the 2026 field, former Rep. Katie Porter and former HHS Secretary Xavier Becerra, are Sacramento and DC creatures.' This is confident pundit voice—names the opponents, dismisses them in a clause, moves on.",
        "The 'build the beds first' framing is the single cleanest articulation of Mahan's homelessness approach: 'Other cities clear camps and push people somewhere else. Matt built the beds first.' Two sentences. Instantly memorable. This should be preserved verbatim.",
        "The five-pillar platform section is efficiently summarized with no bloat: 'Cut fees and regulations to build more affordable housing. Build shelter first, then require use. Mandate treatment for drug and mental health conditions that trap people on the streets. No new taxes until government proves it can spend existing revenue effectively. Bring back the SAT and the science of reading in public schools.' Crisp bullet-style prose that reads like a manifesto.",
        "The startup metaphor lands: 'Matt runs city government like a world-class startup: KPIs, data, accountability, focus.' For this audience (Garry's List readers, tech-adjacent), this is resonant shorthand.",
        "The headline is punchier. 'California Finally Has a Choice' is a stronger emotional close than 'California's Real Choice.' The word 'finally' carries frustration and relief."
      ],
      "weaknesses": [
        "The piece is too thin on data in seve
```

### bundle_union_power_consolidated

```json
{
  "per_version": [
    {
      "version_label": "Version A: UESF Proved It: Kids Were Never the Point",
      "strengths": [
        "The GrowSF prediction framing is powerful and well-deployed upfront: 'GrowSF's sources inside the union told them before the first picket sign went up: UESF would strike for a few days, then take the existing offer. That's exactly what happened.' This gives the piece a prophetic credibility — the story was called in advance, lending authority to the analysis.",
        "The CTA 'We Can't Wait' campaign section is the strongest contextual explanation in either version: '77,000 educators across 32 California districts, 1 million students, all with aligned contract expiration dates so they could bargain simultaneously.' This makes the statewide coordination concrete and undeniable.",
        "The PERB legal analysis is more thorough and legally precise, citing 'California Nurses Association v. Regents of the University of California (Decision 2094-H)' with specifics: 'unions can only strike after bargaining to impasse and completing the full impasse procedure. Strike before that, for economic pressure or solidarity reasons, and PERB treats it as an unlawful pre-impasse economic strike. The employer can even recover direct strike damages.' This reads like someone who actually consulted the caselaw.",
        "The closing paragraph is structurally sound with specific, concrete demands: 'Demand SFUSD and the SF school board hold a public accounting of the full cost of this strike, including lost instructional days, emergency childcare costs absorbed by families, and any PERB exposure.' This gives readers a specific action, not just an emotion.",
        "Frank Lara's quote is devastating and Version A deploys it well: 'UESF VP Frank Lara said after the settlement that the money \"was money that we knew they had.\" If they knew, and the deal was always available, then the strike was theater.' The one-two punch of quote + analysis is clean."
```

### call_to_action_types

```json
{
  "overall_assessment": "Version A is the stronger piece overall because it commits to a narrative and never flinches. It opens with a gut-punch framing (\"one supervisor out of eleven\"), builds to the 190-vote story as a climactic proof point, and sustains an authoritative, emotionally grounded voice throughout. It reads like Garry Tan wrote it at his desk after a conversation that made him angry. Version B is more comprehensive—it covers Alan Wong's appointment, Connie Chan's congressional bid, and the YC pipeline analogy—but that breadth dilutes its emotional force. Version B reads more like a well-researched newsletter than a personal call to action.\n\nThe key structural difference is that Version A tells a story of *decline and rebuilding* (five supervisors → one → two → now fix the pipeline), while Version B frames the problem as a *persistent structural gap* (37% vs. 27%) and tries to cover every recent political development. Version A's arc is dramatically superior—it gives the reader a reason to care before asking them to act. Version B's inclusion of Alan Wong, Connie Chan's congressional bid, and the voter eligibility stat adds real substance, but these data points are scattered across sections rather than woven into a single compelling narrative. The YC analogy in Version B is natural for Garry's voice but is deployed too early and too abstractly—it should be a brief aside, not a section-opening frame.\n\nVersion A's headline (\"SF Had One Asian Supervisor. One Out of Eleven.\") is dramatically better than Version B's (\"37% of SF Finally Gets a Political Pipeline\"). Version A's headline is concrete, startling, and specific; it creates an information gap the reader must close. Version B's headline is explanatory and institutional—it tells you what the post is about rather than making you feel something. However, Version B's TL;DR is more accurate to the current political moment (we're at three supervisors now, not one), and its closing section skillf
```

### excerpt_speaker_attribution

```json
{
  "per_version": [
    {
      "version_label": "Version A: The Board Nearly Killed 800 Homes. One Vote Stopped It.",
      "strengths": [
        "The headline is sharper and more dramatic — 'One Vote Stopped It' creates genuine narrative tension and centers the story on the razor-thin margin, which is the real news hook.",
        "The opening paragraph is exceptional prose: '800 homes. 250 of them affordable. Eight years of planning. One parking lot near City College that could have stayed a parking lot forever, because three supervisors wanted a number that the city's own economist says guarantees nothing gets built.' The staccato fragments build momentum and land the argument in a single sentence.",
        "The restaurant analogy is original and clarifying: 'Preston's 50% mandate is structurally identical to requiring a restaurant give away half its meals for free before it can open. The restaurant never opens. You don't get more free meals. You get a closed storefront.' This makes the economics accessible to a general reader in a way raw numbers cannot.",
        "The TL;DR is more substantive and informative — it names the 50% demand, names the city economist, and previews the citywide legislation threat. It actually summarizes the argument rather than just the vote count.",
        "The section 'The 28,000 Families Preston Doesn't Mention' is emotionally devastating. The framing makes Preston's vote personal: 'Preston nearly made all of those numbers worse, by one vote, in a single hearing, in the name of the very families he claims to be protecting.'",
        "The closing is a genuine call to action with teeth: 'that mandate doesn't produce more affordable housing. It produces parking lots. SF has enough of those.' The parking lot callback is punchy and memorable.",
        "The subtitle is more specific and damning: 'SF came within a single supervisor's conscience of throwing away 250 affordable units, a parking lot, and eight years of planning.' The wo
```

### first_person_personal_experience

```json
{
  "overall_assessment": "Version A is the stronger piece overall. It has a more confident, personal voice — the voice of someone who has earned the authority to name names and connect dots between a teenage experience and a decades-long civic posture. Its structure builds from personal narrative to systemic analysis to a muscular closing that links the killed story to Garry's present-day activism. The key rhetorical move — \"This isn't a racial story. It's a class story\" — is Version A's alone, and it's the most important analytical insight in either draft. The closing line, \"The story never ran. Everything since has been the follow-up,\" is a near-perfect button that Version B cannot match.\n\nVersion B, however, has several structural and analytical advantages worth preserving. Its opening hook (\"My journalism teacher didn't dispute the facts. The story was accurate. It just made the wrong people uncomfortable.\") is tighter and more immediate than Version A's slower biographical ramp. Its treatment of the Lowell case is deeper and more legally precise, including the Hazelwood v. Kuhlmeier context and the Journalism Teacher Protection Act by name. Its analytical middle section (\"The Instinct\") contains the best single paragraph on institutional censorship dynamics in either draft: \"We train kids, starting in high school, that the reward for finding the truth is punishment. And then we're baffled when adults don't trust institutions.\" That's a Garry-voice line that punches harder than anything in Version A's corresponding section.\n\nThe ideal final post takes Version A's structure, voice, and class-not-race framing as the chassis, grafts on Version B's opening hook and its best analytical lines, deepens the Lowell section with Version B's legal specificity, and preserves Version A's closing nearly verbatim. Version B is more polished but safer; Version A is rougher but bolder. The final draft should be bold.",
  "per_version": [
    {
      "version_label"
```

### jelani_nelson_profile

```json
{
  "overall_assessment": "Version B is the stronger piece overall, but it has a critical omission that Version A handles well: the 51-0 faculty vote. Version B's superiority comes from three things: (1) it front-loads the most devastating data rather than burying it mid-piece, (2) it includes the Harvard/Yale reversal and DOJ investigation context that makes the UC's position look increasingly untenable, and (3) its voice is that of a confident pundit who leads with the punch — \"The grades said A+. The math said first grade\" — rather than a policy researcher methodically building a case. Version B's headline is also significantly stronger: \"UCSD Teaches First-Grade Math\" is concrete, shareable, and viscerally shocking in a way \"The Data Proves It\" simply isn't.\n\nVersion A's strengths, however, are real and should not be lost. The 51-0 faculty vote is one of the most damning data points in the entire story — near-unanimity from the people who actually study this — and Version B never mentions it. Version A's lawsuit timeline is more detailed and better structured, with the key framing that the suit was filed *before* the Regents even voted. Version A also carries the Student Senate for California Community Colleges resolution calling for AB 1705 reform, which adds institutional credibility to the community college critique. And Version A's structural analogy — \"A company removes its hiring bar, watches quality collapse, then bans remediation programs\" — is a useful reframing for a tech/business audience, though Version B's closing line on the AB 1705 section (\"The advocates who called the SAT a 'racist test' built a system that lands students of color in a college classroom learning to add single digits\") is the more devastating version of the same point.\n\nThe ideal final post uses Version B's structure, headline, opening hook, Harvard/DOJ section, and emotional voice — but grafts in Version A's 51-0 vote, lawsuit chronology, Student Senate resolution, 
```

### long_tweet_continuation

```json
{
  "overall_assessment": "Version B is the stronger draft overall, primarily because of its superior structure, more specific sourcing, and the brilliant \"Why Huang Can Shrug\" section that crystallizes the dual-class trap through contrast rather than abstraction. Its headline — \"California's 5% Wealth Tax Is Really 50%\" — is more immediately communicative; a reader grasps the core argument before clicking. Version A's \"Founder Kill Switch\" is punchy but vague to anyone outside VC Twitter.\n\nHowever, Version A has the stronger *voice*. Lines like \"The mechanism isn't a bug in the draft. It's the draft\" and \"That's the new standard of California governance — losing money before the law is signed\" land with real force. Version A also contains two sections absent from Version B that add substantive value: the \"Who Actually Wrote This\" section naming Suzanne Jimenez and SEIU-UHW (important accountability journalism), and the Texas Proposition 2 contrast (a concrete policy foil that makes California's position look uniquely reckless). Version A's explanation of *why* dual-class structures exist is also more thorough and more persuasive.\n\nThe ideal post takes Version B's architecture and headline, grafts in Version A's sharpest rhetorical lines and its two unique substantive sections, and resolves a critical factual discrepancy: Version A says the signature deadline is June 2026 while Version B says April 17. This must be verified. Version B's France parallel is superior to Version A's dated Rolling Stones/UK analogy. Version B's CTA is more actionable (links to nowealthtaxca.com, names the counter-measures), but Version A's closing line — \"The mechanism isn't a bug in the draft. It's the draft\" — should be the final sentence of the piece.",
  "per_version": [
    {
      "version_label": "Version A: California's Wealth Tax Is a Founder Kill Switch",
      "strengths": [
        "Voice is confident and pundit-grade throughout. Sentences like 'That's the ne
```

### meta_weak_source

```json
{
  "per_version": [
    {
      "version_label": "Version A: SF Politics Just Moved Faster Than Anyone Expected",
      "strengths": [
        "Provides critical political context about the Board of Supervisors supermajority that Version B entirely omits. The section 'The Board Has Changed, and It Matters' — with the DSA SF voting breakdown, the 9-2 RV ban vote, and Preston losing housing arguments — gives readers a structural understanding of *why* policy is moving. This is indispensable context for a civic engagement audience.",
        "The comparative framing with Denver and Austin is valuable: 'Denver and Austin both broke progressive logjams when new moderate mayors came in with strong mandates and aligned councils. The pattern held in both places for roughly two years before the structural fiscal constraints forced hard choices.' This gives the SF story historical grounding and a predictive framework.",
        "More honest and balanced on Lurie's vulnerabilities: 'His family invested in a tech firm that subsequently won a city contract, and he used an opposition research firm post-election.' Version B mentions the Beya Alcaraz appointment but skips the conflict-of-interest angle entirely.",
        "The opening paragraph efficiently compresses 14 months of change into a single inventory: 'the city got its first genuine City Hall outsider as mayor in decades, a moderate supermajority flipped the Board of Supervisors, 500 new housing units cleared approval in a single month, and the first teachers strike in nearly 50 years shut down 111 schools.' This is strong scene-setting.",
        "Correctly frames the SFPD staffing crisis as a *structural underfunding* problem rather than just a hiring pipeline issue, which is the more honest framing: 'SFPD's staffing crisis is a slower-moving version of the same problem, structural underfunding compounding across years.'"
      ],
      "weaknesses": [
        "The headline 'SF Politics Just Moved Faster Than Anyone Exp
```

### pdf_document

```json
{
  "overall_assessment": "Version B is the stronger post overall, but Version A contains critical structural analysis—particularly the \"compensation treadmill\" doom loop—that Version B rushes past. The key difference is voice and economy: Version B opens with a devastating household-income comparison, personalizes the overtime problem with a named employee making $785K, and closes with a specific call to action. Version A reads like a think-tank analyst methodically walking through a report; Version B reads like a confident civic leader who's angry and wants you to do something about it. Version B also brings substantially more external context—the $936M deficit, federal funding cuts, PermitSF portal, Mahmood's legislation, impact fee comparisons, and the SFPD hiring-surge proof point—that makes the piece feel less like a report summary and more like original analysis embedded in a policy moment.\n\nThat said, Version A's section on the compensation treadmill (\"This is the slow doom loop. Compensation costs compound faster than the budget grows...\") is the single best analytical passage in either version. It explains *why* vacancies persist even as the budget balloons, which is the core paradox of the piece. Version B alludes to this with raw numbers but never crystallizes the mechanism. Version A also does more with the permit-volume data (2,000 permits issued vs. 10,000 mandated) and explicitly names the GrowSF documentation of what understaffing looks like on the street. The ideal post takes Version B's voice, structure, and richer external sourcing, then grafts in Version A's doom-loop explanation and permit-volume context as the analytical spine.",
  "per_version": [
    {
      "version_label": "Version A: SF Pays $156M in Overtime While 1 in 10 Jobs Sits Empty",
      "strengths": [
        "The compensation treadmill section is the best analytical passage in either version. It names the exact growth rates (salary 4.2%, pension 6.8%, healthcare 8.1%) and 
```

### related_bundle_discovery

```json
{
  "overall_assessment": "Version B is the stronger post overall, and it's not close. It has a punchier headline, better data deployment, tighter structure, and — critically — a more devastating central claim: that teachers struck and got a *lower* salary raise than what was already on the table. Version A hedges this into \"close to what was already on the table,\" which buries the lede. Version B's \"They Struck and Got Less\" framing is the rhetorical kill shot of this piece, and it deploys it in the headline, TL;DR, and its own dedicated section. Version B also correctly uses the 50,000-student figure for SFUSD enrollment, while Version A repeatedly cites 30,000, which appears to undercount by 20,000 students — a significant factual problem.\n\nStructurally, Version B's section headers are far more effective: \"$13.4 Million for 186 People\" tells a story in six words; \"It Was Never About San Francisco\" is more provocative than Version A's \"This Was Never a Local Fight.\" Version B reads like a confident pundit who's done the research; Version A reads like a thorough policy staffer who's slightly afraid to land the punch. That said, Version A has a few strengths worth salvaging — its legal analysis is more detailed, its closing call-to-action is more structurally specific about what oversight should look like, and its \"death spiral\" enrollment framing adds context that Version B touches on but doesn't develop. The best final version would use Version B's skeleton and voice while incorporating Version A's strongest contextual and legal paragraphs.",
  "per_version": [
    {
      "version_label": "Version A: UESF Struck for 4 Days, Gained Nothing, Hurt 30,000 Kids",
      "strengths": [
        "Stronger legal analysis paragraph: 'Under PERB doctrine established in California Nurses Association v. Regents of UC, unions can only strike after completing impasse procedures. Striking early for economic or solidarity pressure risks being classified as an unlawful
```

### revision_flow

```json
{
  "overall_assessment": "Version B is the stronger piece overall. It has superior structure—breaking the Pearsall case and the DA's reversal into their own sections gives each narrative beat room to land—while Version A buries these same developments in a long, less-organized second half. Version B also carries more unique, high-value content: the Pearsall case specifics, Jenkins's testimony that every SF Secure track graduate reoffended, the Valley Fair Mall shooting as a statewide parallel, the African American Parent Advisory Committee detail, and the devastating private school exodus statistic. Its subtitle (\"Guns at Washington High. A shooting at Burton. A beating at Fisherman's Wharf. Three state laws tied the courts' hands.\") is the best line of copy in either draft—concrete, rhythmic, and structurally informative.\n\nHowever, Version A has a stronger opening scene, a more honest engagement with counterarguments, and several sharp analytical lines that Version B lacks. Version A's Fisherman's Wharf lede includes specific details (Beach Street, 2:50 p.m., \"Mayor Lurie had just said crime is down\") that Version B strips away in favor of compression. Version A also includes the Galileo open-campus lunch ban detail, which perfectly illustrates institutional dysfunction, and a genuine engagement with the Center on Juvenile and Criminal Justice's declining-arrest data—an intellectual honesty that strengthens the overall argument. Version B occasionally crosses into rhetorical overreach (\"the bar does not exist\"), which, while memorable, slightly undermines the \"measured tone\" called for in the revision instructions. The ideal synthesis should use Version B's architecture and exclusive content but restore Version A's scene-setting specificity, counterargument, and best analytical lines.",
  "per_version": [
    {
      "version_label": "Version A: SF's Juvenile Laws Have No Teeth Left",
      "strengths": [
        "The opening scene has granular detail tha
```

### simcity_tech_showcase

```json
{
  "overall_assessment": "These two versions are fundamentally different posts with different editorial strategies. Version A is a deep-dive technical explainer about the SimCity port itself — how it was done, what model powered it, and what it implies. Version B is a market-impact narrative that uses the SimCity port as a cold open, then pivots hard to IBM's 13.2% crash and the COBOL modernization thesis. They share DNA but serve different purposes.\n\nVersion A is the stronger standalone post. It has better voice, richer technical detail, more confident pacing, and a killer closing section that earns its emotional weight. It sounds like Garry Tan — a builder and investor who understands both the code and the stakes. Version B has a genuinely powerful news hook (the IBM crash) and better macro-economic framing, but it reads more like a rushed follow-up than a flagship piece. Its structure is thinner, it leans on bullet-point stats without earning them narratively, and the closing is abrupt. The headline \"SimCity Was the Demo. IBM Crashed 13%.\" is arguably punchier and more shareable, but it promises a story Version B doesn't fully deliver — the IBM section is only one short block before pivoting to agent endurance benchmarks.\n\nThe ideal post takes Version A's technical depth, voice, and structure as the spine, then grafts Version B's IBM/COBOL market data as a new section that makes the \"implication nobody is saying out loud\" concrete rather than speculative. Version A speculates about the COBOL problem; Version B proves it's already happening. That combination is devastating.",
  "per_version": [
    {
      "version_label": "Version A: AI Ported SimCity in 4 Days Without Reading the Code",
      "strengths": [
        "Voice is confident, punchy, and builder-native. 'Feeling the AGI. That's all I needed to say when I saw this.' — this is Garry's voice, not a staffer's. It earns authority without hedging.",
        "The technical explanation of the harness i
```

### source_audit_patching

```json
{
  "overall_assessment": "Version B is the stronger piece overall. It has better section headers (\"A $356M Machine Called the Shot\" vs. \"This Is CTA's War, Not SF's\"), more granular data ($37M lifetime retiree healthcare, AFSCME's 87% authorization vote, $921M total public sector union revenue), and sharper rhetorical turns. Its best line — \"A $356-million-a-year political machine told a local union to hurt 30,000 kids for statewide messaging. And UESF said yes.\" — is the single most devastating sentence in either version. Version B also properly separates the legal argument and enrollment-impact argument into their own sections, giving each room to breathe, while Version A compresses both into a muddier closing.\n\nVersion A, however, has a few structural advantages. Its opening paragraph is tighter and gets to the bombshell faster without excess framing. The line \"UESF walked out of the fact-finding session without making a counteroffer\" is a killer fact that Version B buries. Version A's closing includes a specific phone number (415-621-4545) for reader action, which is more immediately actionable than Version B's vaguer \"parents should demand.\" And Version A avoids over-embedding tweets — it uses one where Version B uses four, which risks making the post feel like a tweet thread with commentary rather than an original argument. The ideal version takes Version B's structure, data depth, and rhetorical sharpness, merges in Version A's tighter opening and actionable closing, and trims the tweet count.",
  "per_version": [
    {
      "version_label": "Version A: UESF Is Striking for Sacramento, Not SF Teachers",
      "strengths": [
        "Tighter opening paragraph that gets to the bombshell immediately: 'the union plans to accept the same 6% deal they could have taken today, after a few days of keeping 30,000 kids out of school. No better outcome for teachers. No material gain. Just disruption, for optics, for Sacramento.' The staccato rhythm ('No bett
```

### voice_traits_consolidated

```json
{
  "overall_assessment": "Version B is the stronger post overall, primarily because it leads with money and names names. The $12 million figure in the headline is more credible and shareable than Version A's more emotional \"Keep Kids Failing\" framing — it invites the reader to verify rather than dismiss. Version B also does the harder journalistic work: it identifies the five Democrats by name, sources the CTA spending through the Freedom Foundation's Cal-Access analysis, explains the $8,000/$16,000 per-student account structure, and delivers the devastating comparison (\"CTA spent $12 million on politics in 10 months. At $8,000 per student, that money could have funded school choice accounts for 1,500 kids\"). These specifics make the argument airtight where Version A sometimes relies on rhetorical volume.\n\nHowever, Version A contains two sections that are genuinely superior to anything in Version B: the taxi lobby analogy and the \"Why We Win Anyway\" closing. The taxi analogy (\"The taxi lobby didn't fight self-driving cars because they were dangerous. They fought them because they were safe and cheap and killed the monopoly\") is the single most memorable passage in either draft — it reframes the entire CTA opposition in a way that is instantly legible to a tech-savvy audience. And the optimistic close about compounding outcomes gives the piece forward momentum rather than ending on pure outrage. Version B's closing is more actionable (it names senators), but Version A's is more inspiring. The ideal post needs both.\n\nThe key structural difference: Version A opens with the kill and builds outward to systemic critique; Version B opens with the money trail and builds to accountability. Version B's structure is tighter for a policy-focused audience. Version A reads more like a manifesto. The final version should use Version B's data-forward structure as the skeleton but transplant Version A's best rhetorical moments into it.",
  "per_version": [
    {
      "v
```

### web_search_gap_fill

```json
{
  "overall_assessment": "Version A is the stronger piece overall, driven by superior emotional architecture and a more confident, pundit-grade voice. Its subtitle (\"68% of parents wanted SB 1234. Only 34% of legislators signed on. The California Teachers Association's checkbook explains every missing vote.\") is the single most effective piece of copy in either version — it compresses the entire argument into three sentences that are impossible to scroll past. Version A also has better section headers (\"The Kids Don't Have a PAC\" is genuinely memorable) and sharper rhetorical turns (\"That's not a talking point. That's a primary.\"). Its call to action is more specific and directive, giving readers concrete steps rather than just pointing them toward public records.\n\nHowever, Version B has the better opening paragraph and several lines that are simply too good to lose. Leading with \"78% of Black and Latino parents in California want more charter school options. The California Teachers Association spent $12.3 million on lobbying in 2025 to make sure they can't have them\" is the right move — it puts the most politically uncomfortable number first and creates an immediate moral tension. Version B also adds a crucial policy detail (reduced union bargaining requirements), deploys the Big Oil/Big Pharma reframe to excellent effect, and lands a killer line Version A lacks entirely: \"That's enough money to put books in classrooms. Instead it bought votes to make sure those classrooms never face competition.\" Version B's closing sentence (\"It costs nothing to find out which legislators cashed those checks\") is tighter than Version A's closing paragraph, even though Version A's call to action is more substantive.\n\nThe ideal post takes Version A's structural skeleton and emotional conviction, grafts on Version B's opening hook and several of its sharpest lines, and preserves the best rhetorical turns from both. The main risk to manage is Version A's headline, whi
```

### youtube_embed

```json
{
  "overall_assessment": "Version A (\"Andreessen Names the AI Regulation Con\") is the stronger piece overall — it reads like a confident, opinionated essay from someone who understands both policy mechanics and startup economics. It has denser evidence, more original framing, and a structural logic that builds from diagnosis (regulatory capture) to evidence (GDPR, AVs) to geopolitical stakes (China) to prescription (use-case regulation). Version B (\"California Killed Self-Driving Trucks. AI Is Next.\") has a punchier headline, a stronger opening hook, better local-politics color, and a genuinely superior closing with a specific call to action. But it's thinner on evidence in several sections, leans harder on the AV analogy than it can support, and its middle sections feel more like bullet-pointed talking points than a cohesive argument.\n\nThe key voice difference: Version A sounds like Garry Tan writing a thesis — layered, a little dense, building toward a conclusion. Version B sounds like Garry Tan firing off a thread — punchy, concrete, but occasionally shallow. The ideal version should marry A's analytical depth and evidence density with B's narrative opening, local-politics instincts, and actionable close. Version B's headline is more attention-grabbing, but Version A's subtitle is more precise about the actual argument. The final piece should lead with a concrete story (Version B's AV hook), then pivot to A's structural argument about regulatory capture, incorporate B's local SF housing analogy as a bridge for the Garry's List audience, use A's GDPR section nearly verbatim, blend both China sections, and close with B's call to action almost word-for-word.",
  "per_version": [
    {
      "version_label": "Version A: Andreessen Names the AI Regulation Con",
      "strengths": [
        "The opening paragraph is the single best framing of the regulatory capture argument in either version: 'The people most worried about AI's existential risk are, suspiciously,
```

