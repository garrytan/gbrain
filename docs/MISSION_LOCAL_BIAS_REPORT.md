# Mission Local Bias Analysis Report

## Based on ~900 Analyzed Articles, Scored Against AP Stylebook, AP News Values, and SPJ Code of Ethics

---

## Executive Summary

Mission Local is a neighborhood news outlet covering San Francisco's Mission District, founded by UC Berkeley journalism professor Lydia Chavez. After analyzing 881 completed article analyses (from 2,027 crawled), a clear pattern emerges: **Mission Local is a left-of-center publication that presents advocacy-flavored journalism as straight news reporting.** Its most substantive, highest-quality journalism also carries the strongest leftward bias — the reporters doing real investigative work are the ones most consistently violating Cronkite-era neutrality standards.

**The headline number:** When filtered to articles with enough content for meaningful analysis (quality > 20), the average bias score is **-21.4** (center-left) with a median of **-25**. Zero articles — not one — score center-right or right of center. The dial only turns one direction.

---

## 1. The Numbers

### Overall Corpus
| Metric | Value |
|--------|-------|
| Articles crawled | 2,027 |
| Completed analyses | 881 |
| Unworthy (too short/no content) | 683 |
| Average bias (all) | -10.8 |
| Average quality (all) | 26.8 |

### Filtered to Substantive Articles (quality > 20)
| Metric | Value |
|--------|-------|
| Count | 439 |
| Average bias | **-21.4** |
| Median bias | **-25** |
| Average quality | 48.6 |

### Bias Distribution (quality > 20 only)
| Bucket | Count | % |
|--------|-------|---|
| Far left (-100 to -75) | 0 | 0% |
| Left (-74 to -40) | 93 | 21.2% |
| Center-left (-39 to -10) | 214 | **48.7%** |
| Center (-9 to 9) | 132 | 30.1% |
| Center-right (10 to 39) | 0 | **0%** |
| Right (40 to 74) | 0 | **0%** |
| Far right (75 to 100) | 0 | **0%** |

**The asymmetry is the signal.** A genuinely neutral outlet would show some scatter in both directions. Mission Local shows none to the right. 70% of substantive articles land left of center. Not a single article lands right of center.

---

## 2. The Two-Tier Newsroom

Mission Local's writers fall into two distinct groups that explain why the overall average looks moderate:

### Tier 1: Substantive Reporters (higher quality, stronger left bias)
These are the reporters doing real investigative and political journalism. They produce the outlet's best work — and its most biased.

| Writer | Articles | Avg Bias | Avg Quality | Range |
|--------|----------|----------|-------------|-------|
| Joe Eskenazi | 10 | **-47.0** | 69.5 | [-65, -25] |
| Julian Mark | 30 | **-33.8** | 68.2 | [-55, 5] |
| Annika Hom | 19 | **-31.1** | 69.6 | [-55, -5] |
| Clara-Sophia Daly | 8 | **-31.9** | 59.4 | — |
| Laura Wenus | 6 | **-32.5** | 55.0 | — |
| Mark Rabine | 39 | **-17.8** | 38.5 | [-55, 5] |

Joe Eskenazi never scores above -25 on any article. His floor is -65. He is the most consistently biased writer in the corpus, and also one of the highest quality. This is the core tension: Mission Local's best journalism is also its most opinionated.

### Tier 2: Community/Event Reporters (low quality, near-center)
These writers produce short community event posts, photo essays, and brief items. They score near zero on bias because there's little substance to be biased about.

| Writer | Articles | Avg Bias | Avg Quality | Notes |
|--------|----------|----------|-------------|-------|
| Mission Local Staff | 136 | -2.6 | 9.7 | Wire/aggregation |
| Helene Goupil | 90 | -3.1 | 10.2 | Community events |
| Lola M. Chavez | 49 | -0.7 | 7.3 | Brief items |
| Claudia Escobar | 21 | 0.0 | 6.9 | All scores = 0 |
| Noah Arroyo | 17 | 0.0 | 5.3 | All scores = 0 |
| Ana Aguilar | 21 | 0.0 | 16.0 | Community focus |

**The pattern:** Neutral average is an artifact of volume. The large quantity of thin community content pulls the average toward center, masking the consistent leftward lean of every substantive article.

---

## 3. Specific SPJ/AP Violations Found

### Violation #1: Editorializing in News Copy (AP News Values, SPJ "Label advocacy")

**46.2% of articles labeled "news" with quality > 40 have a bias score worse than -25.** These are articles presented as straight reporting that contain reporter opinion, judgment, or evaluation stated as fact.

Examples from the corpus:
- **Dean Preston exit interview** — Labeled "news" but functions as a platform for Preston's political messaging. Bias: -65. No opposing viewpoints. His critics are characterized as "toxic conservative interests" with "disinformation."
- **"How to Vote Green"** — Explicit advocacy article, no opinion label. Bias: -60.
- **"Affordable Housing Advocates Take Direct Action"** — Headline uses activist-friendly framing ("direct action") in what's presented as news.

### Violation #3: Source Imbalance / One-Sided Sourcing (AP "make a real effort to obtain a response"; SPJ "Diligently seek subjects")

**29% of all analyzed articles were flagged for one-sided sourcing.** When covering conflicts between progressive advocates and institutions (police, developers, city government), Mission Local consistently sources from one side.

Pattern: In articles about policing, ICE, housing, and education — the most consequential local topics — the sourcing overwhelmingly favors:
- Community organizers and nonprofit leaders
- Progressive supervisors (Hillary Ronen, Dean Preston)
- Public health advocates
- Anti-displacement activists

Missing from these articles:
- Police union representatives
- Federal law enforcement officials
- Developers and property owners
- Business owners
- Taxpayer advocacy groups
- Conservative or moderate elected officials

**Specific examples:**
- ICE protest coverage: "complete omission of federal law enforcement perspectives" — 5 sources, all protesters
- Police Commission coverage: 8 sources quoted, all on one side; missing "POA supporters, public safety advocates"
- Chesa Boudin coverage: 5 sources, all supporters; missing "crime victims/families, law enforcement officers"
- Teacher pay coverage: 8 sources, all sympathetic; missing "SFUSD admin, budget experts, taxpayer groups"

### Violation #2: Loaded / Emotionally Charged Language (AP neutral language; SPJ "Never deliberately distort")

The most frequently flagged loaded phrases in Mission Local's news reporting (not opinion):

**Anti-police/law enforcement:**
- "fascist administration," "private Gestapo," "deranged orange Mollah"
- "reactionary police union," "bellicose police union"
- "hard-wired into the department's DNA" (about racism)
- "frictionless arrests," "ICE Barbie"
- "boot the sheriff's deputies"

**Anti-development/anti-tech:**
- "crypto billionaire" (characterizing a donor)
- "well-heeled and tech-backed candidates"
- "dismantling the eviction machine"

**Pro-progressive framing:**
- "outspoken progressive focused on police reform" (characterizing a sympathetic figure)
- "transcending disinformation" (characterizing Preston's opponents as purveyors of disinformation)
- "the violence inflicted on our own neighbors" (editorial "our")

### Violation #12: Protagonist/Villain Framing (AP "balanced and impartial"; SPJ "Avoid stereotyping")

Mission Local consistently casts progressive figures as protagonists and institutional/conservative figures as antagonists:

- **Dean Preston**: Gets a sympathetic, uncritical exit interview. His legacy is framed positively; opposition is "disinformation."
- **Police union (POA)**: Described as "reactionary," "bellicose," attempting to "execute an end-run" — villain framing.
- **Chesa Boudin**: Sworn-in coverage quotes 5 supporters, no crime victims or skeptics.
- **Police Commissioner Carter-Oberstone**: His removal framed as politically motivated; advocates "rally" for him.
- **ICE/federal law enforcement**: Consistently framed through protesters' language — never humanized or given voice.

### Violation #5: Attribution Failure / Unsubstantiated Claims (AP "Anything that could reasonably be disputed should be attributed")

**49.4% of articles contain at least one unsubstantiated claim.** Of 1,034 total flagged claims:
- 70.2% are **unsourced statistics** — numbers cited without attribution
- 14.9% are **vague attribution** ("critics say," "some argue")
- 14.9% are **opinion stated as fact**

### Violation #6: Headline/Lede Mismatch (SPJ "Take special care not to misrepresent or oversimplify")

**33.3% of articles** had headline/content framing flagged as misleading, overstated, or sensational.

### Logical Fallacies Detected

| Fallacy | Count |
|---------|-------|
| Appeal to emotion | **60** |
| False dichotomy | 15 |
| Hasty generalization | 13 |
| Appeal to authority | 9 |
| Post hoc | 7 |
| False cause | 7 |
| Loaded question | 7 |

Appeal to emotion dominates at 4x the frequency of any other fallacy — consistent with a publication that leans on emotional storytelling over neutral reporting.

---

## 4. Political Figure Coverage: Everyone Gets the Same Treatment — From the Left

Every political figure in the corpus gets negative (leftward) bias in their coverage:

| Figure | Articles | Avg Bias | Avg Quality |
|--------|----------|----------|-------------|
| Matt Dorsey | 1 | **-55.0** | 65.0 |
| London Breed | 11 | **-43.2** | 62.0 |
| Aaron Peskin | 5 | -40.0 | 65.0 |
| Dean Preston | 6 | -40.0 | 58.3 |
| Connie Chan | 2 | -40.0 | 65.0 |
| Hillary Ronen | 10 | -39.5 | 64.0 |
| Mark Farrell | 4 | -35.0 | 65.0 |

The bias score measures political direction, not sentiment. So Preston (-40.0) and Breed (-43.2) both score left — but the *nature* of the coverage is different. Preston gets sympathetic, platform-style coverage (the exit interview). Breed and Dorsey get hostile, critical coverage through a progressive lens. Both register as "left bias" because both frame issues from a left perspective.

**The most-quoted figures** tell the same story:

| Figure | Affiliation | Quoted | Avg Article Bias |
|--------|-------------|--------|------------------|
| David Rizk | SF Bar Assoc Criminal Justice Task Force | 2x | -60.0 |
| Bob Hirsch | Police Commission President | 2x | -50.0 |
| Damali Taylor | VP Police Commission | 3x | -50.0 |
| Matt Alexander | School Board Commissioner | 3x | -48.3 |
| Aaron Peskin | Former BoS President | 2x | -47.5 |
| Bill Scott | SFPD Chief | 5x | -43.0 |
| Oscar Grande | PODER organizer | 2x | -42.5 |
| Hillary Ronen | D9 Supervisor | 4x | -40.0 |
| Jon Jacobo | Former TODCO exec | **13x** | -33.8 |
| Dr. Grant Colfax | Director of Public Health | **13x** | -30.4 |

Jon Jacobo (TODCO, progressive housing advocate) and Dr. Grant Colfax are the outlet's go-to sources — each quoted in 13 articles. The source bench is deep on the progressive side, thin to nonexistent on the moderate or conservative side.

---

## 5. Entity Coverage Patterns

Articles mentioning key institutions carry measurably different bias loads:

| Entity | Articles | Avg Bias | Avg Quality |
|--------|----------|----------|-------------|
| Coalition on Homelessness | 1 | **-55.0** | 45.0 |
| SFUSD | 4 | -35.0 | 65.0 |
| SFPD | 11 | -31.4 | 68.1 |
| Board of Supervisors | 7 | -31.4 | 63.6 |
| MEDA | 1 | -35.0 | 68.0 |
| YIMBY | 1 | -25.0 | 75.0 |
| BART | 18 | -15.8 | 27.2 |
| Mission District | 6 | -15.0 | 35.0 |

Articles touching SFPD, the Board of Supervisors, and SFUSD carry the heaviest bias loads. BART articles trend lighter because they're often service disruption/transit news rather than political coverage.

---

## 6. Temporal Trend: Getting More Biased Over Time

| Period | Avg Bias | Avg Quality | Notes |
|--------|----------|-------------|-------|
| 2010-2013 | -2 to -8 | 8-20 | Community event coverage, thin content |
| 2016-2017 | -15 to -42 | 55-70 | Trump era, more political coverage |
| 2018-2019 | -20 to -50 | 55-75 | Peak investigative period |
| 2020 (COVID) | -25 to -48 | 56-75 | Public health + BLM coverage |
| 2025-2026 | -32 to -48 | 45-75 | ICE/immigration, Lurie era |

The early years (2010-2013) show near-center scores, but this reflects the type of content (community events, photo posts) more than editorial restraint. As Mission Local invested in substantive political reporting post-2016, the bias deepened significantly and has not returned to center.

---

## 7. Article Type vs. Labeling

| Type | Count | Avg Bias | Avg Quality |
|------|-------|----------|-------------|
| Advocacy | 4 | -40.0 | 18.8 |
| Analysis | 13 | -26.5 | 52.8 |
| News | 816 | -10.6 | 27.2 |
| Opinion | 53 | -10.2 | 20.2 |
| Editorial | 2 | -7.5 | 25.0 |

**The labeling problem:** Advocacy and analysis pieces carry the strongest bias, as expected. But "news" articles — 92% of the corpus — average -10.6 bias. When filtered to quality > 40 (substantive news), **46.2% score worse than -25 bias.** These are articles Mission Local presents as straight reporting but that contain measurable advocacy framing by AP/SPJ standards.

---

## 8. What This Means for Detection

### What We CAN Reliably Spot

1. **Source imbalance** — Countable. Who's quoted, who's missing. 29% one-sided rate is measurable and defensible.

2. **Loaded language in reporter's voice** — Specific phrases outside quotes that carry emotional valence. "Reactionary," "bellicose," "fascist administration" — these are in the reporter's narration, not quotes.

3. **Article type mislabeling** — When an article structured as advocacy (thesis → supporting evidence → call to action) is presented as news. The Dean Preston exit interview is a textbook case.

4. **Missing seek-response disclosure** — When someone is criticized and there's no "declined to comment" or outreach noted. Binary, checkable.

5. **Protagonist/villain framing asymmetry** — Comparative descriptive richness, humanizing details, narrative positioning. One side gets names and stories; the other gets institutional labels.

6. **Headline/lede mismatch** — Structural comparison between what the headline promises and what the body delivers. 33% flagged rate.

### What We Should Be Cautious About

1. **Bias scores for thin content** — Articles with quality < 20 default to bias = 0, dragging averages toward center. Always filter to quality > 20 for meaningful analysis.

2. **Author bios conflated with content** — The figure/entity extraction picks up byline information as "subject" mentions and page footer boilerplate as entity mentions. The 80 "American Journalism Project" mentions are likely template text, not editorial decisions.

3. **Missing context detection** — Requires domain knowledge. The LLM can flag what *might* be missing, but confirming omission requires external fact-checking.

4. **Correlation ≠ causation in coverage patterns** — We can measure that articles about SFPD average -31.4 bias, but we can't say whether this reflects bias *about* SFPD or simply that policing stories tend to attract biased coverage everywhere.

---

## 9. The Cronkite Test

By the standards Walter Cronkite, the AP Stylebook, and the SPJ Code of Ethics set:

**Tell the truth fully and clearly, don't sensationalize, present multiple perspectives on contested issues.**
- Mission Local fails this consistently on contested issues. One-sided sourcing at 29%. Appeals to emotion at 4x any other fallacy. Loaded language throughout reporter narration on political stories.

**Keep your personal politics out of straight news.**
- Mission Local's best reporters (Eskenazi, Mark, Hom) produce high-quality work that is also consistently and measurably left-leaning. 46% of quality "news" articles score worse than -25 bias. Zero articles score right of center.

**Treat sources and subjects as human beings; balance the public's need to know against gratuitous harm.**
- Coverage of police, ICE agents, developers, and moderate politicians frequently uses dehumanizing language ("reactionary," "bellicose," "fascist"). Progressive sources get humanizing detail and sympathetic narrative positioning.

**Avoid entanglements that would make a reasonable viewer question your independence.**
- American Journalism Project (funder) appears across the site, though likely boilerplate. More concerning: the quoted-source bench is almost entirely progressive nonprofits and advocates. Jon Jacobo (TODCO) is the single most-quoted figure at 13 appearances.

**When you screw up, admit it and correct it prominently.**
- Not measurable from article content alone.

---

## 10. Bottom Line

Mission Local is not a neutral news outlet by AP/SPJ standards. It is a **left-of-center publication** that:

1. **Labels advocacy as news** — 46% of its substantive "news" articles carry measurable left bias
2. **Sources from one side** — 29% one-sided sourcing, with progressive advocates as the dominant voice
3. **Uses loaded language in reporter narration** — Not just in quotes, but in the reporter's own voice
4. **Frames stories as protagonist vs. villain** — Progressive figures get sympathetic treatment; institutional/conservative figures get hostile framing
5. **Has gotten more biased over time** — Early community coverage was near-center; political coverage from 2016 onward runs consistently -25 to -50

This doesn't make Mission Local useless — its investigative work on policing, housing, and public health is often well-sourced and substantive (quality scores of 65-75). But by Cronkite-era standards, it is an advocacy publication that doesn't label itself as such.

---

*Analysis based on 881 completed article analyses using the 20-category MECE violation framework grounded in AP Stylebook, AP News Values and Principles, and SPJ Code of Ethics. Bias scored on -100 (far left) to +100 (far right) scale. Quality scored 0-100 on journalistic rigor. Two-pass pipeline: Haiku extraction + Sonnet judgment.*
