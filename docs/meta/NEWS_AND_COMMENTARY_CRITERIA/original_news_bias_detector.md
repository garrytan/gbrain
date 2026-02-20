# News Bias Detector: 20 MECE Violation Categories

Grounded in the **AP Stylebook**, **AP News Values and Principles**, and the **SPJ Code of Ethics** — the canonical, moderate, Cronkite-era standards of American institutional journalism. Each category maps to a specific professional standard, is mutually exclusive from the others, and together they are collectively exhaustive of the failure modes you'd see in advocacy-masquerading-as-news outlets.

***

## 1. Editorializing in News Copy

**Standard violated:** AP News Values ("We abhor…bias or distortions"); SPJ ("Label advocacy and commentary").[^1][^2]

**What to detect:** Reporter opinion, judgment, or evaluation stated as fact in what is presented as a news article. Phrases like "the misguided policy," "the welcome decision," "unfortunately," "it remains to be seen whether officials will finally act." Any sentence where the reporter renders a verdict rather than reporting what happened.

**Signal for LLM:** Sentences containing evaluative adjectives/adverbs not inside quotes and not attributed to a named source.

***

## 2. Loaded / Emotionally Charged Language

**Standard violated:** AP principle of neutral, impartial language; SPJ ("Never deliberately distort facts or context").[^2][^1]

**What to detect:** Words chosen to amplify or diminish beyond what the facts require. "Brutal crackdown" vs. "enforcement action"; "slammed" vs. "criticized"; "sweeping" vs. "broad." Emotional intensifiers, hyperbole, or minimizers in the reporter's voice (not in quotes).[^3][^4]

**Signal for LLM:** Adjectives and adverbs in non-quoted reporter narration that carry emotional valence significantly above or below a neutral descriptor for the same fact.

***

## 3. Source Imbalance / One-Sided Sourcing

**Standard violated:** AP ("We must be fair. Whenever we portray someone in a negative light, we must make a real effort to obtain a response"); SPJ ("Diligently seek subjects of news coverage to allow them to respond to criticism or allegations").[^1][^2]

**What to detect:** Story quotes or paraphrases sources on only one side of a dispute. No effort to contact or quote the person/entity being criticized. All expert sources share the same viewpoint. Count of sources per "side" is lopsided.[^5]

**Signal for LLM:** Tally named sources and their stated positions; flag if all sources align on one side and no opposing voice or "declined to comment" / "did not respond" note is present.

***

## 4. Missing "Seek Response" Disclosure

**Standard violated:** AP ("If we don't reach the parties involved, we must explain in the story what efforts were made to do so").[^2]

**What to detect:** A person or entity is portrayed negatively but there is no quote from them, no "declined to comment," no "did not respond to requests for comment," and no explanation of outreach efforts. Distinct from #3 (which is about overall balance); this is specifically about the procedural failure to document the attempt.

**Signal for LLM:** Identify the negatively-portrayed party; search for any response or outreach-disclosure language; flag if absent.

***

## 5. Attribution Failure / Unattributed Claims

**Standard violated:** AP ("Anything…that could reasonably be disputed should be attributed"); SPJ ("Identify sources clearly").[^1][^2]

**What to detect:** Contested or disputable claims stated as bare fact with no source attribution. "The program has failed" with no "according to [source]." Characterizations of motive, intent, or outcome without sourcing. Distinct from #1 (editorializing is opinion; this is factual claims without backing).

**Signal for LLM:** Declarative sentences making disputable factual claims with no attribution phrase ("according to," "said," "[name] noted," data citation, etc.).

***

## 6. Headline / Lede Mismatch with Body

**Standard violated:** SPJ ("Take special care not to misrepresent or oversimplify in promoting, previewing or summarizing a story").[^1]

**What to detect:** Headline or opening paragraph promises or implies something the body doesn't substantiate, or frames the story with a slant the reporting doesn't fully support. Clickbait framing. Sensationalist summary that overstates what sources actually said.

**Signal for LLM:** Compare the claim/tone/framing of the headline+first paragraph against what is actually sourced and substantiated in paragraphs 2+.

***

## 7. Passive Voice Evasion of Agency

**Standard violated:** AP principle of clarity and accuracy; SPJ ("Seek Truth and Report It").[^2][^1]

**What to detect:** Use of passive constructions to obscure who did what. "Mistakes were made," "the bill was blocked," "residents were displaced" — when the actor is known and relevant. This protects or shields one party from accountability.[^5]

**Signal for LLM:** Passive-voice sentences where the agent (who did the action) is known from context but omitted from the sentence.

***

## 8. Omission of Key Context / Missing Material Facts

**Standard violated:** SPJ ("Provide context. Take special care not to…oversimplify"); AP ("accurate…honest…balanced").[^2][^1]

**What to detect:** Story covers a policy, event, or claim but omits widely-known counterarguments, relevant data, historical context, or material facts that would change the reader's understanding. This requires domain knowledge to detect — the LLM should check: are there obvious, commonly-cited counter-facts or context that a neutral reader would expect to see?

**Signal for LLM:** Given the story topic, identify 2-3 standard counter-arguments or contextualizing facts from general knowledge; flag if none appear.

***

## 9. Cherry-Picked Data / Statistics Without Context

**Standard violated:** AP Data guidelines ("Vet for integrity and validity…methodology, sample sizes…avoid percentage and percent change comparisons from a small base, including raw numbers when appropriate for perspective…distinguish carefully between correlations and causal relationships").[^3][^2]

**What to detect:** Statistics cited without sample size, methodology, time period, or base rate. Percentages from tiny bases presented to look dramatic. Correlation presented as causation. One data point selected to support a narrative while contradicting data is omitted.

**Signal for LLM:** Identify all statistics; check if source, sample size, time frame, and base rate are provided; flag if raw numbers are missing alongside percentages.

***

## 10. Failure to Label Opinion / Commentary

**Standard violated:** SPJ ("Label advocacy and commentary"); AP ("Distinguish news from advertising and shun hybrids that blur the lines").[^1][^2]

**What to detect:** Article is presented as news (no "opinion," "editorial," "analysis," or "commentary" label) but reads as argument or advocacy. No section label or byline designation distinguishing it from straight reporting.

**Signal for LLM:** Check article metadata/labels for opinion/analysis tags; if absent, assess whether the article's structure is argumentative (thesis → supporting evidence → conclusion/call to action) rather than inverted-pyramid news.

***

## 11. Advocacy Framing / Explicit Calls to Action

**Standard violated:** SPJ ("Label advocacy and commentary"); AP ("Avoid…political and other outside activities that may compromise integrity or impartiality").[^3][^2][^1]

**What to detect:** Reporter or article explicitly or implicitly urges the reader to support a policy, attend an event, contact an official, vote a certain way, or take a specific action. "We must act now" type language. Framing an issue as having only one acceptable outcome. Distinct from #10 (which is about labeling; this is about the presence of advocacy content itself).[^4]

**Signal for LLM:** Scan for imperative mood directed at reader, first-person-plural "we" constructions implying shared cause, and language framing one outcome as the only moral/rational choice.

***

## 12. Protagonist/Villain Framing (Narrative Bias)

**Standard violated:** AP ("balanced and impartial"); SPJ ("Avoid stereotyping…examine the ways their values and experiences may shape their reporting").[^3][^2][^1]

**What to detect:** Story structurally casts one party as hero and another as villain through narrative arc, sympathetic vs. unsympathetic detail selection, humanizing vs. dehumanizing language. One side gets names, faces, personal stories; the other gets institutional labels or no voice.

**Signal for LLM:** Compare descriptive richness, humanizing details, and narrative positioning of each party in the story. Flag asymmetry.

***

## 13. Unvetted / Insufficient Sourcing

**Standard violated:** AP ("Use original sources whenever possible…The source is reliable, and in a position to have direct knowledge"); SPJ ("Verify information before releasing it. Use original sources whenever possible").[^2][^1]

**What to detect:** Claims sourced to a single anonymous source, a press release treated as fact, a social media post treated as evidence, or "sources say" with no further description of reliability or position. No indication of independent verification.

**Signal for LLM:** Count and categorize sources (named on-record, named off-record with description, unnamed/vague, press releases, social media). Flag stories where key claims rest on a single unvetted source or parroted press release language.

***

## 14. Conflation of Correlation and Causation

**Standard violated:** AP Data guidelines ("distinguish carefully between correlations and causal relationships").[^2]

**What to detect:** Two facts presented in sequence or juxtaposition such that a causal relationship is implied but not established. "Since the policy was enacted, crime has risen" (implying the policy caused it without evidence). Post-hoc-ergo-propter-hoc reasoning.

**Signal for LLM:** Identify temporal or juxtapositional pairings of events/data where causation is implied but no causal mechanism, study, or expert attribution supports the link.

***

## 15. Vague or Misleading Attribution ("Critics say…")

**Standard violated:** AP ("We should be as descriptive as possible…simply quoting 'a source' is not allowed"); SPJ ("Identify sources clearly. The public is entitled to as much information as possible to judge the reliability and motivations of sources").[^1][^2]

**What to detect:** Weasel-word attribution: "critics say," "some argue," "many believe," "experts warn" — without naming a single specific person or organization. This lets the reporter launder their own opinion through an imaginary chorus. Distinct from #5 (no attribution at all); this has attribution, but it's functionally meaningless.

**Signal for LLM:** Flag attribution phrases that use collective nouns ("critics," "some," "many," "observers," "experts") without any named individual or organization in the surrounding sentences.

***

## 16. Burying the Counter-Narrative

**Standard violated:** AP ("balanced"); SPJ ("Support the open and civil exchange of views, even views they find repugnant").[^1][^2]

**What to detect:** An opposing viewpoint technically appears in the article but is placed in the final 1-2 paragraphs (below the scroll / below the fold), given minimal space, or immediately followed by a rebuttal that undercuts it. The structural placement signals it's an afterthought. Distinct from #3 (which is total absence of the other side); here the other side appears but is architecturally minimized.

**Signal for LLM:** Identify the counter-narrative paragraph(s); measure their position (% into article), word count relative to the dominant narrative, and whether they are immediately followed by rebuttal language.

***

## 17. Undisclosed Conflicts of Interest

**Standard violated:** SPJ ("Avoid conflicts of interest, real or perceived. Disclose unavoidable conflicts"); AP ("avoid behavior or activities that create a conflict of interest").[^2][^1]

**What to detect:** The outlet, reporter, or a quoted source has a financial, organizational, or political relationship to the subject of the story that is not disclosed. A nonprofit funder is praised without noting they fund the outlet. A quoted "expert" works for an organization with a stake in the outcome but is presented as neutral.

**Signal for LLM:** Cross-reference quoted sources and their organizations against the outlet's known funders, partners, or board members. Flag if a source has an undisclosed interest.

***

## 18. Framing by Omission of Scope / Scale

**Standard violated:** SPJ ("Provide context"); AP ("accurate…balanced").[^1][^2]

**What to detect:** An anecdote, incident, or individual case is presented without any indication of whether it is representative or an outlier. A single complaint is framed as a systemic crisis. A policy is described by one affected person's experience without noting the broader population impact. No base rates, no "how common is this."

**Signal for LLM:** Identify anecdotal evidence; check if the article provides any base rate, prevalence data, or "N of X" context. Flag if a single case is used to characterize a systemic issue without scope data.

***

## 19. Prediction / Speculation Stated as Fact

**Standard violated:** AP Graphics ("We do not project, surmise or estimate"); AP ("We will not knowingly introduce rumor…nor will we distort").[^2]

**What to detect:** Future outcomes, hypothetical consequences, or speculative scenarios presented as certainties rather than possibilities. "This will devastate the community" vs. "[Name] warned it could harm residents." Predictive language without hedging or attribution.[^3]

**Signal for LLM:** Flag future-tense declarative statements about outcomes that are not attributed to a named source and lack hedging language ("could," "might," "if," "according to projections by").

***

## 20. News/Advertising/PR Blurring

**Standard violated:** SPJ ("Distinguish news from advertising and shun hybrids that blur the lines between the two. Prominently label sponsored content"); AP ("Clearly identify advertising…keep commercial activities separate from newsroom").[^1][^2]

**What to detect:** Sponsored content, press-release-derived copy, or promotional material presented without labeling. Advertorial language ("this exciting new program") in what reads as news. Event promotion disguised as coverage. Quotes exclusively from the entity being promoted with no critical or independent voice.

**Signal for LLM:** Check for promotional language patterns (superlatives, marketing speak, no critical sources), presence of "sponsored" or "paid" labels, and whether the article structurally reads as a press release (announcement → quotes from the announcer → no independent evaluation).

***

## Implementation Notes for Claude Code

Each of these 20 categories can be scored independently per article on a 0–3 severity scale (0 = not present, 1 = minor, 2 = moderate, 3 = severe). For your 1,400 Mission Local articles:

- **Categories 1–2, 5, 7, 11, 15, 19** are primarily detectable via **linguistic analysis** of the article text alone.
- **Categories 3–4, 6, 13, 16** require **structural analysis** of the article (source counts, paragraph positions, headline vs. body comparison).
- **Categories 8–9, 14, 18** require **domain knowledge / external fact-checking** (the LLM needs to know what context is missing).
- **Categories 10, 17, 20** require **metadata and cross-referencing** (article labels, outlet funding data, source-org relationships).
- **Category 12** requires **narrative analysis** (comparative treatment of parties across the full article).

For each flagged violation, the system should output: (a) the specific sentence(s) triggering the flag, (b) the category number and name, (c) the specific AP/SPJ standard being violated, and (d) a severity score with brief justification.

---

## References

1. [The SPJ Code of Ethics is a statement of abiding principles supported by additional explanations and position papers (at spj.org) that address changing journalistic practices.](https://www.spj.org/pdf/spj-code-of-ethics.pdf)

2. [[PDF] The Associated Press Statement of News Values and Principles](https://www.ap.org/wp-content/uploads/2024/02/ap-news-values-and-principles-1.pdf) - AP's reputation for objectivity. Official scorers. Employees may not serve as official scorers at sp...

3. [How we categorize bias](https://ballotpedia.org/Ballotpedia:How_we_categorize_bias) - Ballotpedia: The Encyclopedia of American Politics

4. [How to Identify Loaded Language in News Articles - Media Moogle](https://www.mediamoogle.com/media-bias/how-to-identify-loaded-language-in-news-articles/) - Spot the emotional buzzwords that color news stories!

5. [Media Literacy Guide: How to Detect Bias in News Media - FAIR](https://fair.org/take-action-now/media-activism-kit/how-to-detect-bias-in-news-media/) - Does this story include loaded language? When media adopt loaded terminology or buzzwords, they shap...

