# Commentary Quality Detector: 20 MECE Evaluation Categories

## Canon Specification for Garry's List LLM Implementation

**Version:** 2.0
**Status:** Canon — implement as specified

---

### Why "Quality" and Not "Bias & Quality"

The News Bias Detector produces two independent measurements:

- **Bias** (direction, -100 to +100) — "Which way is this article leaning?"
- **Quality** (rigor, 0 to 100) — "Is this well-constructed journalism regardless of lean?"

Commentary doesn't need a bias axis. Bias is the point. An op-ed *should* have a direction. What matters is whether the argumentation is honest, rigorous, and fair — that's a **quality** measurement only.

This means:
- **News** → Bias Score + Quality Score + Bias Spider (8 axes) + Quality Spider (8 axes)
- **Commentary** → Quality Score only + Commentary Quality Spider (8 axes)

The Commentary Quality Spider measures a *different kind* of quality than the News Quality Spider. News quality asks "Did you follow AP/SPJ professional standards?" Commentary quality asks "Did you reason honestly and engage the opposition fairly?"

---

### Theoretical Grounding

- **Toulmin's Model of Argumentation** (1958) — Claim, Grounds, Warrant, Backing, Qualifier, Rebuttal
- **Wachsmuth et al. Taxonomy of Argumentation Quality** (EACL 2017) — Cogency, Effectiveness, Reasonableness
- **SemEval Persuasion Techniques Taxonomy** (2023) — 23 techniques in 6 categories
- **Epistemic Virtue Principles** — intellectual honesty, epistemic humility, principle of charity

---

### Scoring: 0–3 Severity Scale

- **0** = Not present
- **1** = Minor — present but does not materially undermine the argument
- **2** = Moderate — weakens the argument's credibility or fairness
- **3** = Severe — fundamentally compromises intellectual honesty or reasoning

### Severity Weight Tiers

| Tier | Multiplier | Categories | Rationale |
|---|---|---|---|
| **Critical** | ×1.5 | 3, 7, 9, 14 | Core intellectual dishonesty — pretends to reason while manipulating |
| **High** | ×1.25 | 2, 4, 5, 6 | Evidentiary failures — makes factual claims it cannot support |
| **Standard** | ×1.0 | 1, 8, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20 | Rhetorical/structural weaknesses |

---

### Commentary Quality Spider: 8 Axes (0–100, higher = better)

Derived from the 20 violation categories using the same `100 - max(severities) × 33` formula as the News Quality Spider.

```
COMMENTARY QUALITY SPIDER (8 axes, 0-100 — higher = better quality)

  Violation Category                      Severity → Score          Spider Axis
  ════════════════════════════════════════════════════════════════════════════════
  1.  Thesis Absence ──────────┬───────── 100 - max(1,5,17)×33 ──→ thesis_coherence
  5.  Evidence-Claim Mismatch ─┤
  17. Headline-Body Mismatch ──┘

  2.  Unsupported Factual Claims ──┬───── 100 - max(2,6,13,15)×33 → evidentiary_rigor
  6.  Cherry-Picked Data ──────────┤
  13. Scope Inflation ─────────────┤
  15. Vague/Phantom Attribution ───┘

  7.  Logical Fallacy Deployment ──┬───── 100 - max(7,11,12)×33 ──→ logical_validity
  11. Absent/Fraudulent Qualifiers┤
  12. Prediction as Fact ──────────┘

  3.  Strawmanning Opposition ─────┬───── 100 - max(3,4)×33 ──────→ opponent_engagement
  4.  Failure to Acknowledge ──────┘

  8.  Ad Hominem ──────────────────┬───── 100 - max(8,9)×33 ──────→ intellectual_integrity
  9.  Motive Attribution/Bad Faith┘

  10. Emotional Manipulation ──────┬───── 100 - max(10,19)×33 ────→ rhetorical_fairness
  19. Manipulative Framing ────────┘

  14. Undisclosed Conflicts ───────┬───── 100 - max(14,16,20)×33 ─→ transparency
  16. Passive Voice Evasion ───────┤
  20. Astroturf/Sponsored ─────────┘

  18. Disproportionate Prescription ───── 100 - sev×33 ───────────→ prescription_fit
```

### Coverage Matrix

```
                          COMMENTARY QUALITY SPIDER
  Violation             thesis evid  logic oppon integ rhetor trans prescrip
  ─────────────────────  ───── ────  ───── ───── ───── ────── ───── ────────
  1.  Thesis Absence      ●
  2.  Unsupported Claims        ●
  3.  Strawmanning                          ●
  4.  No Counterevidence                    ●
  5.  Evidence-Claim       ●
  6.  Cherry-Picked              ●
  7.  Logical Fallacy                 ●
  8.  Ad Hominem                                  ●
  9.  Bad Faith Motive                            ●
  10. Emotional Manip                                    ●
  11. Absent Qualifiers               ●
  12. Prediction as Fact              ●
  13. Scope Inflation            ●
  14. Undisclosed Conflict                                       ●
  15. Vague Attribution          ●
  16. Passive Voice                                              ●
  17. Headline Mismatch    ●
  18. Disprop Prescription                                              ●
  19. Manipulative Framing                               ●
  20. Astroturf                                                  ●
```

All 20 categories mapped. No gaps.

---

## The 20 Categories

---

### 1. Thesis Absence or Incoherence

**Standard:** Toulmin — every argument requires an explicit Claim; Wachsmuth — Clarity dimension.

**What to detect:** The piece lacks a clearly stated thesis, or the thesis drifts across multiple incompatible claims without acknowledging the shift. The reader cannot state in one sentence what the author is arguing for. Distinct from weak *evidence* (that's #5); this is about whether the opinion itself is identifiable.

**Signal for LLM:** Attempt to extract a single thesis statement from the headline + first three paragraphs. If the extracted thesis contradicts or is unrelated to the argument made in the body's final third, or if no thesis can be extracted, flag.

**Detection method:** Structural analysis
**Spider axis:** thesis_coherence

---

### 2. Unsupported Factual Claims

**Standard:** Epistemic honesty — facts must be sourced; Wachsmuth — Local acceptability.

**What to detect:** Empirical or factual claims stated without any source, citation, data reference, or attribution. "Crime has doubled." "The program costs taxpayers $2 billion." "Studies show…" with no study named. In commentary, the author *is* the voice, so unsourced factual claims are *more* damaging than in news — readers may assume the author verified them.

**Signal for LLM:** Identify all declarative sentences making empirical or quantitative claims. Check for any attribution, citation, link, or named source. Flag claims with none.

**Detection method:** Linguistic analysis
**Severity weight:** High (×1.25)
**Spider axis:** evidentiary_rigor

---

### 3. Strawmanning the Opposition

**Standard:** Toulmin — Rebuttal must engage the *actual* opposing argument; Principle of Charity (Quine/Davidson); Wachsmuth — Global sufficiency.

**What to detect:** The author represents an opposing viewpoint in a weakened, distorted, or caricatured form, then refutes the caricature rather than the real argument. "They want open borders." "They think poor people deserve to suffer." Hyperbolic restatement, attribution of extreme motives, or refusal to engage with the strongest version of the counterargument.

**Signal for LLM:** Identify sentences characterizing what opponents believe or argue. Apply the paraphrase test: would a reasonable holder of that opposing view recognize this as a fair representation of their position? Flag distortions, exaggerations, and omissions of the strongest counter-case.

**Named sub-types required:** Strawman (weakened version), Nutpicking (selecting worst example of opposition), Extreme extrapolation (taking moderate position to logical extreme).

**Detection method:** Domain knowledge / external fact-checking
**Severity weight:** Critical (×1.5)
**Spider axis:** opponent_engagement

---

### 4. Failure to Acknowledge Counterevidence

**Standard:** Toulmin — Rebuttal component; Epistemic humility; Wachsmuth — Global sufficiency.

**What to detect:** The piece argues for a position but omits widely-known evidence, data, or arguments that cut against it. Distinct from #3 (which is *distorting* the opposition); this is *ignoring* it entirely. An intellectually honest op-ed should at minimum name the strongest objection and explain why the author's position survives it.

**Signal for LLM:** Given the topic, identify 2–3 major, commonly-cited counter-arguments or counter-facts. If none appear anywhere in the piece, flag. Weight severity by how prominent/obvious the omitted counterevidence is.

**Detection method:** Domain knowledge / external fact-checking
**Severity weight:** High (×1.25)
**Spider axis:** opponent_engagement

---

### 5. Evidence-Claim Mismatch (Insufficient Grounds)

**Standard:** Toulmin — Grounds must support Claim; Wachsmuth — Local relevance and Local sufficiency.

**What to detect:** The evidence does not actually support the thesis, or is wildly insufficient for the claim's scope. National policy claim backed by single anecdote. Causation claim backed by correlation. Trend claim backed by one data point. Also covers the "missing warrant" — Claim and Grounds present but no explanation of *why* the evidence supports the claim.

**Signal for LLM:** Extract the thesis and each piece of supporting evidence. For each: (a) is the evidence relevant to this specific claim? (b) is the scope proportionate? (c) is there an explicit or implied warrant connecting them? Flag mismatches.

**Detection method:** Structural analysis
**Severity weight:** High (×1.25)
**Spider axis:** thesis_coherence

---

### 6. Cherry-Picked Data / Statistics Without Context

**Standard:** Wachsmuth — Local acceptability and Local sufficiency; AP Data principles still apply to factual claims in commentary.

**What to detect:** Statistics without sample size, methodology, time period, or base rate. Percentages from tiny bases. One data point selected while contradicting data omitted. A study cited for one finding while its caveats are suppressed.

**Signal for LLM:** Identify all statistics and data citations. For each: is the source named? Sample size / methodology / time frame provided? Raw numbers alongside percentages? Flag contextless statistics or missing contradicting data.

**Detection method:** Domain knowledge / external fact-checking
**Severity weight:** High (×1.25)
**Spider axis:** evidentiary_rigor

---

### 7. Logical Fallacy Deployment

**Standard:** SemEval — Simplification and Distraction categories; Wachsmuth — Cogency requires valid inference.

**What to detect:** Classic logical fallacies used as argument structure. Each detected fallacy must be **named specifically**:

- **False Dilemma / Black-and-White** — only two options presented when more exist
- **Slippery Slope** — improbable chain of dire consequences without establishing each link
- **Causal Oversimplification** — complex outcome attributed to single cause
- **Circular Reasoning** — conclusion assumes the premise
- **Post Hoc Ergo Propter Hoc** — temporal sequence treated as causation
- **Red Herring** — irrelevant topic introduced to divert
- **Tu Quoque / Whataboutism** — deflecting criticism by pointing to opponent's flaws

**Signal for LLM:** For each inferential step, check if the conclusion follows from the premises. Flag specific named fallacy types with triggering sentence(s).

**Detection method:** Linguistic analysis
**Severity weight:** Critical (×1.5)
**Spider axis:** logical_validity

---

### 8. Ad Hominem / Attack on Character

**Standard:** SemEval — Attack on Reputation category; Wachsmuth — attacks undermine Cogency.

**What to detect:** The author attacks the person/institution making an opposing argument rather than engaging with the substance. Name-calling, labeling ("radical," "extremist," "hack"), guilt by association, motive-questioning that substitutes for substantive rebuttal. Distinct from #3 (distorts the *argument*); this ignores the argument in favor of attacking the *arguer*.

**Named sub-types required:** Name Calling, Guilt by Association, Casting Doubt, Appeal to Hypocrisy, Questioning Reputation.

**Signal for LLM:** Identify sentences where opponents are characterized. Flag those where characterization is of person/group's character, motives, or associations *without* substantive engagement with their actual argument in the surrounding paragraph.

**Detection method:** Linguistic analysis
**Spider axis:** intellectual_integrity

---

### 9. Motive Attribution / Bad Faith Assumption

**Standard:** Epistemic honesty; Principle of Charity; Wachsmuth — Credibility and Global acceptability.

**What to detect:** The author asserts knowledge of opponents' hidden motives, assumes bad faith without evidence, or attributes malice where incompetence, disagreement, or different values could explain the behavior. "They know this will hurt people but don't care." "This is really about enriching their donors." Distinct from #8 (attacks character); this imputes *secret internal states* and *hidden agendas* as established fact.

**Signal for LLM:** Flag sentences attributing motive, intent, or knowledge to opponents — "they know," "they want," "the real goal is," "this is really about" — without sourcing to the opponent's own statements or documented evidence.

**Detection method:** Narrative and rhetorical analysis
**Severity weight:** Critical (×1.5)
**Spider axis:** intellectual_integrity

---

### 10. Emotional Manipulation Over Argument

**Standard:** Wachsmuth — Emotional appeal must be proportionate; SemEval — Appeal to Fear/Prejudice, Flag-Waving become manipulative when they *substitute for* reasoning; Ji et al. (2025) Rhetorical Strategy Typology.

**What to detect:** The piece relies primarily on emotional arousal — fear, outrage, pity, disgust, patriotic fervor — with minimal empirical or causal reasoning. Emotional language is fine in commentary. The flag is when emotion is *doing the work that evidence should be doing*.

**Signal for LLM:** Classify each paragraph's dominant persuasion mode (Ji et al.: Causal, Empirical, Emotional, Moral). Flag pieces where the substantial majority of paragraphs are Emotional or Moral with near-zero Causal or Empirical support. Threshold is flexible — 60% emotional with strong empirical grounding in the remaining 40% may not flag; 90% emotional with one throwaway stat does.

**Detection method:** Narrative and rhetorical analysis
**Spider axis:** rhetorical_fairness

---

### 11. Absent or Fraudulent Qualifiers

**Standard:** Toulmin — Qualifier component; Wachsmuth — Local acceptability requires proportionate confidence.

**What to detect:** Strong causal, predictive, or universal claims without hedging. "This will destroy the economy." "Everyone knows." "It always leads to." "There is no question that." Absence of qualifiers ("probably," "might," "the evidence suggests") in sentences making disputable empirical claims.

**Boundary with #12:** This covers *present-tense and universal* claims without qualifiers ("Everyone knows X," "X always causes Y"). Category 12 covers *future-tense predictions*. Present/universal → here. Future → #12.

**Signal for LLM:** Identify declarative sentences making causal or universal claims. Check for hedging/qualifying language. Flag claims stated with certainty that are empirically disputable.

**Detection method:** Linguistic analysis
**Spider axis:** logical_validity

---

### 12. Prediction / Speculation Stated as Fact

**Standard:** Carries over from News Detector. Future outcomes stated as certainties without attribution or hedging.

**What to detect:** "This policy will devastate the community." "If we pass this law, businesses will flee." Future-tense declarative statements about outcomes presented as known facts rather than projections.

**Boundary with #11:** Future predictions → here. Universal/causal present-tense → #11.

**Signal for LLM:** Flag future-tense declarative statements about outcomes that lack hedging ("could," "might," "risks," "I believe will") and are not attributed to a named forecaster, model, or data source.

**Detection method:** Linguistic analysis
**Spider axis:** logical_validity

---

### 13. Scope Inflation (Anecdote → Epidemic)

**Standard:** Wachsmuth — Local sufficiency and Global relevance; Epistemic honesty.

**What to detect:** A single story/incident presented as representative of a systemic problem without prevalence evidence. One person's experience becomes "what's happening across America." Three tweets become "the internet erupted." Distinct from #5 (evidence-claim mismatch is *relevance*); this is specifically about *scale* — treating N=1 as N=many.

**Signal for LLM:** Identify anecdotal evidence. Check whether the piece provides base rate, prevalence data, or "N of X" context when generalizing. Flag if a single case characterizes a systemic issue without scope data.

**Detection method:** Structural analysis
**Spider axis:** evidentiary_rigor

---

### 14. Undisclosed Author Conflicts of Interest

**Standard:** Intellectual honesty; SPJ (still applicable to opinion) — disclose unavoidable conflicts.

**What to detect:** The author, outlet, or organization has a financial, organizational, or political relationship to the subject that is not disclosed. Think-tank fellow argues for policy benefiting their funder. Columnist advocates for company they invest in. Political operative writes op-ed without disclosing campaign role.

**Signal for LLM:** Cross-reference author's stated affiliations, outlet's known funders, and organizations mentioned favorably. Flag undisclosed material interests.

**Detection method:** Metadata and cross-referencing
**Severity weight:** Critical (×1.5)
**Spider axis:** transparency

---

### 15. Vague or Phantom Attribution

**Standard:** Wachsmuth — Local acceptability; Epistemic honesty requires specific sourcing.

**What to detect:** Weasel-word attribution creating the illusion of consensus without naming anyone. "Critics say." "Many experts believe." "Some argue." "People are saying." "Studies show" (which studies?). In commentary, the author *is* the critic — laundering opinion through an unnamed chorus is a credibility trick. Distinct from #2 (no attribution at all); this has attribution that's functionally meaningless.

**Signal for LLM:** Flag attribution phrases using collective nouns ("critics," "some," "many," "experts," "people") without any named individual, organization, or specific study in surrounding sentences.

**Detection method:** Linguistic analysis
**Spider axis:** evidentiary_rigor

---

### 16. Passive Voice Evasion of Agency

**Standard:** Carries over from News Detector. Passive constructions obscuring who did what.

**What to detect:** "Mistakes were made." "Communities were devastated." "The policy was enacted" — when the author knows the actor. In commentary, this can shield allies from blame or strip opponents of credit.

**Signal for LLM:** Identify passive-voice sentences where the agent is known from context but omitted. Flag when omission serves the author's argumentative purpose.

**Detection method:** Linguistic analysis
**Spider axis:** transparency

---

### 17. Headline-Body Thesis Mismatch

**Standard:** Wachsmuth — Arrangement; Clarity dimension.

**What to detect:** Headline or opening paragraphs promise a specific argument the body doesn't deliver, or the body drifts into unrelated grievances. Clickbait opinion framing. "Why X Will Fail" followed by a piece that mostly complains about Y.

**Signal for LLM:** Extract thesis from headline + first paragraph. Extract thesis supported by body's evidence. Compare. Flag if they diverge.

**Detection method:** Structural analysis
**Spider axis:** thesis_coherence

---

### 18. Disproportionate Prescription

**Standard:** Wachsmuth — Local sufficiency; Intellectual honesty — solutions proportionate to evidence.

**What to detect:** The piece calls for action — abolish an institution, pass sweeping legislation, fire someone — that is wildly disproportionate to the evidence provided. "This one bad outcome proves we must eliminate the entire program." Distinct from #5 (evidence-claim gap for *descriptive* claims); this is about *prescriptive* claims.

**Signal for LLM:** Identify prescriptive statements ("we must," "should," "needs to be," calls to action). Assess whether evidence supports the scope of the proposed action. Flag if prescription far exceeds evidence.

**Detection method:** Structural analysis
**Spider axis:** prescription_fit

---

### 19. Manipulative Framing Devices

**Standard:** SemEval — Manipulative Wording and Call categories.

**What to detect:** Rhetorical devices used to manipulate rather than persuade through reason. Each must be **named specifically**:

- **Loaded Language** — emotionally charged words disproportionate to facts. *Higher threshold than News Detector* — flag only when significantly disproportionate and doing argumentative work.
- **Sloganeering** — substituting a catchphrase for an argument
- **Conversation Killers / Thought-Terminating Clichés** — "It is what it is," "End of story"
- **Repetition as Argument** — repeating a claim as if repetition proves it
- **Exaggeration / Minimisation** — representing things as significantly larger or smaller than reality
- **Obfuscation / Intentional Vagueness** — deliberately unclear language to avoid falsifiable claims

**Signal for LLM:** For Loaded Language, flag only when emotional valence is *significantly* disproportionate to the underlying fact (higher threshold than news detector). For other devices, scan for the specific patterns above.

**Detection method:** Linguistic analysis
**Spider axis:** rhetorical_fairness

---

### 20. Astroturf / Undisclosed Sponsored Advocacy

**Standard:** Intellectual honesty — transparency about funding and direction; SemEval — techniques that mask paid advocacy.

**What to detect:** Commentary that is coordinated messaging from a political operation, think tank, industry group, or PR firm disguised as independent opinion. Signs: press-release language, talking points matching a coordinated campaign verbatim, exclusive quoting of a single organization, framing mirroring a known advocacy campaign.

**Signal for LLM:** Check for promotional patterns (superlatives, no critical voices), structural similarity to known PR campaigns, cross-reference author affiliations with organizations having material interest in conclusions.

**Detection method:** Metadata and cross-referencing
**Spider axis:** transparency

---

## Detection Method Classification

| Method | Categories |
|---|---|
| **Linguistic analysis** (text alone) | 2, 7, 8, 11, 12, 15, 16, 19 |
| **Structural analysis** (thesis extraction, evidence mapping, scope) | 1, 5, 13, 17, 18 |
| **Domain knowledge / external fact-checking** | 3, 4, 6 |
| **Narrative and rhetorical analysis** | 9, 10 |
| **Metadata and cross-referencing** | 14, 20 |

---

## Output Format

For each flagged violation, the system outputs:

**(a)** The specific sentence(s) triggering the flag
**(b)** The category number and name
**(c)** The specific argumentation/epistemic standard violated
**(d)** A severity score (0–3) with brief justification
**(e)** For categories 3, 7, 8, and 19: the specific *named sub-type* (e.g., "Strawman," "False Dilemma," "Ad Hominem — Name Calling," "Loaded Language")

---

## Mapping to News Bias Detector

| News Bias Detector | Commentary Quality Detector | Relationship |
|---|---|---|
| 1. Editorializing | 1. Thesis Absence/Incoherence | **Reframed** — opinion expected; evaluate clarity |
| 2. Loaded Language | 19. Manipulative Framing Devices | **Threshold raised** — flag only when manipulative |
| 3. Source Imbalance | 3. Strawmanning the Opposition | **Reframed** — balance isn't the goal; steelmanning is |
| 4. Missing Seek Response | 4. Failure to Acknowledge Counterevidence | **Reframed** — intellectual honesty, not procedural |
| 5. Attribution Failure | 2. Unsupported Factual Claims | **Carried over, elevated** |
| 6. Headline/Lede Mismatch | 17. Headline-Body Thesis Mismatch | **Adapted** — thesis alignment |
| 7. Passive Voice Evasion | 16. Passive Voice Evasion | **Direct carry-over** |
| 8. Omission of Key Context | 4 + 5 | **Split** — counterevidence vs. warrant gaps |
| 9. Cherry-Picked Data | 6. Cherry-Picked Data | **Direct carry-over** |
| 10. Failure to Label Opinion | *Dropped* | Not applicable |
| 11. Advocacy/Calls to Action | 18. Disproportionate Prescription | **Reframed** — advocacy OK; disproportionate prescription is failure |
| 12. Protagonist/Villain | 9. Motive Attribution/Bad Faith | **Reframed** — epistemic dishonesty |
| 13. Unvetted Sourcing | 15. Vague/Phantom Attribution | **Adapted** |
| 14. Correlation ≠ Causation | 7. Logical Fallacy (sub-type) | **Absorbed** into broader fallacy detection |
| 15. Vague Attribution | 15. Vague/Phantom Attribution | **Carried over** |
| 16. Burying Counter-Narrative | 3 + 4 | **Split** — distortion vs. omission |
| 17. Undisclosed Conflicts | 14. Undisclosed Author Conflicts | **Carried over, elevated** |
| 18. Framing by Omission of Scale | 13. Scope Inflation | **Reframed** |
| 19. Prediction as Fact | 12. Prediction/Speculation as Fact | **Direct carry-over** |
| 20. News/PR Blurring | 20. Astroturf/Sponsored Advocacy | **Adapted** for op-ed context |
| *New* | 7. Logical Fallacy Deployment | **New** — critical for commentary |
| *New* | 8. Ad Hominem/Attack on Character | **New** — SemEval |
| *New* | 10. Emotional Manipulation Over Argument | **New** — Ji et al. |
| *New* | 11. Absent/Fraudulent Qualifiers | **New** — Toulmin Qualifier |
