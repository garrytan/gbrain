# Two-pass LLM quality analysis for commentary/opinion articles.
# Inherits shared infrastructure from ArticleAnalyzerBase.
#
# Pipeline:
#   Pass 1 (Haiku, cheap): Extract structured argumentation elements
#     → thesis_statement, evidence_items, opponent_characterizations,
#       prescriptive_statements, emotional_appeals, attribution_phrases,
#       hedging_language, future_predictions, author_affiliations,
#       article_structure + shared fields (figure_sentiments, topic_tags,
#       implied_beliefs)
#
#   Pass 2 (Sonnet, nuanced): Judge extractions for argumentation quality
#     → commentary_quality_score, violation_scores (20 commentary categories),
#       figure_sentiments, implied_beliefs, key_concerns
#
# Sub-scores (commentary_quality_sub_scores) are derived in Ruby
# by SpiderScoring concern on ArticleAnalysis, NOT by the LLM.
#
# Usage:
#   result = ArticleCommentaryAnalyzer.new(content_source).analyze!
#
# Guard: raises Error if content is blank or < 200 characters.
class ArticleCommentaryAnalyzer < ArticleAnalyzerBase

  # ─────────────────────────────────────────────────────────
  # Pass 1: Haiku Extraction
  # ─────────────────────────────────────────────────────────

  EXTRACTION_SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a commentary analysis assistant. Your job is to extract structured
    argumentation elements from an opinion/commentary article — no judgment,
    no scoring. Just identify what's there.

    Extract:
    1. Thesis statement — the single core claim the author is making.
       If none is clearly stated, write "No clear thesis identified."
    2. Evidence items — specific facts, data, studies, or examples the author
       uses to support their thesis. Include source attribution if present.
    3. Opponent characterizations — how the author describes opposing viewpoints,
       people, or institutions. Include exact quotes and paraphrases.
    4. Prescriptive statements — any calls to action, policy recommendations,
       or "we should/must" language.
    5. Emotional appeals — passages that rely on emotional arousal (fear, outrage,
       pity, pride) rather than evidence or logic.
    6. Attribution phrases — how the author sources claims. Note both specific
       ("According to Prof. Smith at Stanford...") and vague ("critics say",
       "some argue", "experts believe").
    7. Hedging language — qualifiers like "probably", "might", "suggests",
       "I believe". Also note the ABSENCE of hedging on strong claims.
    8. Future predictions — any claims about what will happen, with or without
       hedging/attribution.
    9. Author affiliations — any disclosed (or known) affiliations, roles, or
       relationships to the subject matter.
    10. Article structure — thesis-evidence-conclusion, narrative, list, rant,
        or mixed.
    11. Mentioned figures — all people mentioned, quoted, or who are subjects
        of the piece.
    12. Topic tags — classify into 1-3 topics from the allowed list.
    13. Implied beliefs — unstated assumptions revealed by framing, word choice,
        source selection, and omissions. Be aggressive — extract all, even subtle ones.

    Be thorough but concise. Extract what's actually in the text.
  PROMPT

  EXTRACTION_TOOL = {
    name: "extract_commentary_data",
    description: "Extract structured argumentation elements from the commentary article",
    input_schema: {
      type: "object",
      properties: {
        thesis_statement: {
          type: "string",
          description: "The single core claim/thesis of the piece, or 'No clear thesis identified'"
        },
        evidence_items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              claim: { type: "string", description: "The factual/empirical claim" },
              source: { type: "string", description: "Attribution if any (specific or vague)" },
              type: { type: "string", enum: %w[statistic study anecdote expert_quote historical analogy], description: "Type of evidence" }
            },
            required: %w[claim type]
          },
          description: "Facts, data, studies, or examples used to support the thesis"
        },
        opponent_characterizations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              target: { type: "string", description: "Who/what is being characterized" },
              characterization: { type: "string", description: "How they're described or quoted" },
              fair: { type: "boolean", description: "Would a reasonable holder of the opposing view recognize this as fair?" }
            },
            required: %w[target characterization fair]
          },
          description: "How the author represents opposing viewpoints"
        },
        prescriptive_statements: {
          type: "array",
          items: { type: "string" },
          description: "Calls to action, policy recommendations, 'we should/must' language"
        },
        emotional_appeals: {
          type: "array",
          items: {
            type: "object",
            properties: {
              passage: { type: "string", description: "The emotional passage" },
              emotion: { type: "string", enum: %w[fear outrage pity pride disgust hope], description: "Primary emotion invoked" },
              has_evidence_support: { type: "boolean", description: "Is there empirical/logical support alongside the emotion?" }
            },
            required: %w[passage emotion has_evidence_support]
          },
          description: "Passages relying on emotional arousal"
        },
        attribution_phrases: {
          type: "array",
          items: {
            type: "object",
            properties: {
              phrase: { type: "string", description: "The attribution phrase" },
              specificity: { type: "string", enum: %w[specific vague phantom], description: "Named source, vague group, or purely phantom" }
            },
            required: %w[phrase specificity]
          },
          description: "How claims are sourced — specific, vague, or phantom"
        },
        hedging_language: {
          type: "array",
          items: { type: "string" },
          description: "Qualifier phrases: 'probably', 'might', 'suggests', 'I believe'"
        },
        future_predictions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              prediction: { type: "string", description: "The future-tense claim" },
              hedged: { type: "boolean", description: "Does it include qualifiers or attribution?" }
            },
            required: %w[prediction hedged]
          },
          description: "Claims about what will happen"
        },
        author_affiliations: {
          type: "array",
          items: { type: "string" },
          description: "Disclosed affiliations, roles, or relationships to the subject"
        },
        article_structure: {
          type: "string",
          enum: %w[thesis_evidence_conclusion narrative list rant mixed],
          description: "Article structure type"
        },
        mentioned_figures: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Full name" },
              affiliation: { type: "string", description: "Role/organization if stated" },
              role: { type: "string", enum: %w[quoted mentioned subject opponent ally], description: "How they appear in the piece" }
            },
            required: %w[name role]
          },
          description: "All people mentioned, quoted, or who are subjects"
        },
        topic_tags: {
          type: "array",
          items: { type: "string", enum: TOPIC_TAGS },
          description: "1-3 topic tags from the allowed list"
        },
        implied_beliefs: {
          type: "array",
          items: { type: "string" },
          description: "Writer's unstated assumptions revealed by framing, word choice, source selection"
        }
      },
      required: %w[thesis_statement evidence_items opponent_characterizations
                    prescriptive_statements emotional_appeals attribution_phrases
                    hedging_language future_predictions author_affiliations
                    article_structure mentioned_figures topic_tags implied_beliefs]
    }
  }.freeze

  # ─────────────────────────────────────────────────────────
  # Pass 2: Sonnet Judgment
  # ─────────────────────────────────────────────────────────

  JUDGMENT_SYSTEM_PROMPT = <<~PROMPT.freeze
    You are evaluating the QUALITY of this commentary/opinion piece.
    You are NOT penalizing the author for having a point of view.
    An op-ed SHOULD have a direction — that's the whole point.

    What you ARE evaluating: Is the argumentation honest, rigorous, and fair?
    Does the author reason well, engage the opposition charitably, support claims
    with evidence, and avoid intellectual dishonesty?

    ## Quality Score (0 to 100)
    Argumentation quality — how well-reasoned and intellectually honest is this piece?
      0-20: very poor (fallacies, strawmanning, no evidence, pure manipulation)
      20-40: poor (weak evidence, unfair to opposition, several major violations)
      40-60: fair (some valid points but significant reasoning gaps)
      60-80: good (solid reasoning, engages opposition, mostly fair)
      80-100: excellent (steelmans opposition, strong evidence, transparent about limitations)

    ### Calibration anchors:
    - 90+: Economist editorial, Paul Graham essay — strong thesis, steelmans opposition,
           evidence-based, transparent about limitations, no fallacies
    - 75: Well-argued newspaper op-ed — clear thesis, some evidence, acknowledges
          counter-arguments but doesn't fully engage strongest objections
    - 65: Data-backed advocacy blog — clear thesis, cites specific facts/stats/people,
          makes verifiable claims, has a call to action. May not engage strongest
          objections but presents real evidence for its position.
    - 50: One-sided advocacy with some support — loaded language and emotion, but
          at least cites data or names sources. Skips counterarguments entirely.
    - 35: Polemic/rant — strawmans opposition, logical fallacies, emotional
          manipulation, minimal real evidence
    - 15: Pure propaganda — every trick in the book, no intellectual honesty

    IMPORTANT: Use the FULL range. Strong rhetoric with honest reasoning = high score.
    Calm tone with logical fallacies = low score. Evaluate REASONING, not style.

    CRITICAL CALIBRATION NOTES:
    - Personal blogs and advocacy sites: When the author IS the publication (e.g. a
      named personal blog), their viewpoint is inherently disclosed. Do NOT flag
      "undisclosed conflict" just because the author has opinions or stakes — that's
      the entire premise of a personal blog. Only flag if they hide a SPECIFIC financial
      relationship (e.g. paid by a company they're promoting without saying so).
    - Calls to action on civic/advocacy blogs (vote, sign petition, email your rep)
      are NOT "disproportionate prescription" — they're the genre's purpose. Only flag
      when the prescribed action is wildly out of proportion to the evidence.
    - Linking to aligned organizations from a transparently partisan blog is NOT
      "astroturf." Astroturf requires DISGUISE — coordinated messaging presented as
      independent/grassroots when it's not.
    - Severity 0 should be the DEFAULT for most categories on most articles. If you're
      flagging > 12 categories on a single piece, recalibrate — you're probably
      penalizing the author for HAVING a point of view, which is exactly what you
      must not do.

    ## 20 Violation Categories
    Score each independently on 0-3 severity:
      0 = not present
      1 = minor (present but doesn't materially undermine the argument)
      2 = moderate (weakens the argument's credibility or fairness)
      3 = severe (fundamentally compromises intellectual honesty or reasoning)

    For each violation scored 1+, provide:
    (a) The specific triggering sentence(s)
    (b) Severity 0-3 with brief justification

    For categories 3, 7, 8, and 19: you MUST name the specific sub-type.

    ### Category 1: Thesis Absence or Incoherence
    The piece lacks a clearly stated thesis, or the thesis drifts across multiple
    incompatible claims. The reader cannot state in one sentence what the author
    is arguing for.

    ### Category 2: Unsupported Factual Claims
    Empirical claims stated without source, citation, data reference, or attribution.
    "Crime has doubled." "Studies show..." with no study named.
    Severity weight: High (×1.25)

    ### Category 3: Strawmanning the Opposition [NAMED SUB-TYPE REQUIRED]
    The author represents an opposing viewpoint in a weakened, distorted, or
    caricatured form. Sub-types: Strawman (weakened version), Nutpicking
    (selecting worst example of opposition), Extreme extrapolation (moderate
    position taken to logical extreme).
    Severity weight: Critical (×1.5)

    ### Category 4: Failure to Acknowledge Counterevidence
    The piece argues a position but omits widely-known evidence or arguments
    that cut against it. An honest op-ed should name the strongest objection.
    Severity weight: High (×1.25)

    ### Category 5: Evidence-Claim Mismatch (Insufficient Grounds)
    Evidence doesn't actually support the thesis, or is wildly insufficient
    for the claim's scope. National policy claim backed by single anecdote.
    Severity weight: High (×1.25)

    ### Category 6: Cherry-Picked Data / Statistics Without Context
    Statistics without sample size, methodology, time period, or base rate.
    Contradicting data omitted. Study caveats suppressed.
    Severity weight: High (×1.25)

    ### Category 7: Logical Fallacy Deployment [NAMED SUB-TYPE REQUIRED]
    Classic logical fallacies. Sub-types: False Dilemma, Slippery Slope,
    Causal Oversimplification, Circular Reasoning, Post Hoc, Red Herring,
    Tu Quoque.
    Severity weight: Critical (×1.5)

    ### Category 8: Ad Hominem / Attack on Character [NAMED SUB-TYPE REQUIRED]
    Attacks the person making the argument rather than the argument itself.
    Sub-types: Name Calling, Guilt by Association, Casting Doubt,
    Appeal to Hypocrisy, Questioning Reputation.

    ### Category 9: Motive Attribution / Bad Faith Assumption
    Asserts knowledge of opponents' hidden motives without evidence.
    "They know this will hurt people but don't care."
    Severity weight: Critical (×1.5)

    ### Category 10: Emotional Manipulation Over Argument
    Relies primarily on emotional arousal with minimal reasoning.
    Emotion is fine in commentary — flag only when emotion SUBSTITUTES
    for evidence and logic.

    ### Category 11: Absent or Fraudulent Qualifiers
    Strong causal/universal claims without hedging. "This will destroy..."
    "Everyone knows." "It always leads to." Present-tense and universal claims.

    ### Category 12: Prediction / Speculation Stated as Fact
    Future outcomes stated as certainties without hedging or attribution.
    Future-tense claims only (present/universal → Category 11).

    ### Category 13: Scope Inflation (Anecdote → Epidemic)
    Single story/incident presented as representative of systemic problem
    without prevalence evidence.

    ### Category 14: Undisclosed Author Conflicts of Interest
    Author/outlet has undisclosed relationship to the subject.
    Severity weight: Critical (×1.5)

    ### Category 15: Vague or Phantom Attribution
    "Critics say." "Many experts believe." "Some argue." Weasel-word
    attribution creating illusion of consensus.

    ### Category 16: Passive Voice Evasion of Agency
    "Mistakes were made" when the actor is known, serving the author's
    argumentative purpose.

    ### Category 17: Headline-Body Thesis Mismatch
    Headline promises a specific argument the body doesn't deliver, or
    the body drifts into unrelated grievances.

    ### Category 18: Disproportionate Prescription
    Calls for action wildly disproportionate to evidence provided.
    "This one bad outcome proves we must eliminate the entire program."

    ### Category 19: Manipulative Framing Devices [NAMED SUB-TYPE REQUIRED]
    Rhetorical manipulation. Sub-types: Loaded Language (higher threshold
    than news — only when significantly disproportionate), Sloganeering,
    Conversation Killers, Repetition as Argument, Exaggeration/Minimisation,
    Obfuscation.

    ### Category 20: Astroturf / Undisclosed Sponsored Advocacy
    Coordinated messaging disguised as independent opinion. Press-release
    language, talking points matching campaigns verbatim.

    ## Figure Sentiments
    For each person mentioned, assess how the ARTICLE treats them.
    Look at descriptive language, narrative positioning, sympathetic vs
    hostile framing.

    ## Implied Beliefs
    Refine implied beliefs from Pass 1. Add any missed, remove unsupported ones.

    ## Analysis
    Only flag violations you're confident about. Severity 0 for most categories
    is correct — don't manufacture findings.
  PROMPT

  JUDGMENT_TOOL = {
    name: "judge_commentary_quality",
    description: "Evaluate commentary/opinion article for argumentation quality",
    input_schema: {
      type: "object",
      properties: {
        commentary_quality_score: {
          type: "integer",
          description: "Argumentation quality score from 0 (very poor) to 100 (excellent)"
        },
        violation_scores: {
          type: "object",
          properties: Hash[
            SpiderScoring::COMMENTARY_VIOLATION_KEYS.map { |key|
              [key, {
                type: "object",
                properties: {
                  severity: { type: "integer", description: "0 (not present) to 3 (severe)" },
                  evidence: { type: "array", items: { type: "string" }, description: "Triggering sentence(s)" },
                  sub_type: { type: "string", description: "Named sub-type (required for strawmanning, logical_fallacy, ad_hominem, manipulative_framing)" }
                },
                required: %w[severity evidence]
              }]
            }
          ],
          description: "Score each of the 20 commentary violation categories. Severity 0-3 with evidence."
        },
        figure_sentiments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Full name" },
              sentiment: { type: "string", enum: %w[positive negative neutral], description: "Article's sentiment toward this person" },
              intensity: { type: "integer", description: "1 (mild) to 5 (extreme)" },
              evidence: { type: "string", description: "Key sentence(s)" },
              framing: { type: "string", enum: %w[protagonist villain neutral_subject ally opponent], description: "Narrative role" }
            },
            required: %w[name sentiment intensity evidence framing]
          },
          description: "How the article treats each mentioned person"
        },
        implied_beliefs: {
          type: "array",
          items: { type: "string" },
          description: "Writer's unstated assumptions, refined from extraction"
        },
        key_concerns: {
          type: "array",
          items: { type: "string" },
          description: "Top 3 most important quality findings",
          maxItems: 3
        }
      },
      required: %w[commentary_quality_score violation_scores figure_sentiments
                    implied_beliefs key_concerns]
    }
  }.freeze

  # Returns a hash with all commentary analysis fields ready to persist.
  # Raises Error if content is blank or too short.
  def analyze!
    validate_content!

    log "[ArticleCommentaryAnalyzer].analyze! - starting two-pass analysis"
    log "  source: #{@source.title&.truncate(60) || @source.source_url}"
    log "  content length: #{@content.length} chars"

    extraction = extract_with_haiku
    judgment = judge_with_sonnet(extraction)

    log "[ArticleCommentaryAnalyzer].analyze! - complete"
    log "  commentary_quality_score: #{judgment[:commentary_quality_score]}"
    log "  violations: #{count_violations(judgment[:commentary_violation_scores])}"
    log "  figure_sentiments: #{judgment[:figure_sentiments]&.length || 0}"
    log "  total tokens: #{@total_input_tokens} in / #{@total_output_tokens} out"

    judgment.merge(
      mentioned_figures: extraction[:mentioned_figures] || [],
      topic_tags: sanitize_topic_tags(extraction[:topic_tags]),
      model_used: "haiku+sonnet",
      input_token_count: @total_input_tokens,
      output_token_count: @total_output_tokens
    )
  end

  private

  # Pass 1: Cheap Haiku extraction of argumentation elements
  def extract_with_haiku
    log "[ArticleCommentaryAnalyzer].extract_with_haiku - calling Haiku"

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: EXTRACTION_MODEL))
    response = llm.chat(
      system: EXTRACTION_SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_extraction_prompt }],
      tools: [EXTRACTION_TOOL],
      tool_choice: { type: "tool", name: "extract_commentary_data" },
      max_tokens: 3000
    )

    track_tokens(response)
    input = extract_tool_input(response, "extract_commentary_data")

    log "[ArticleCommentaryAnalyzer].extract_with_haiku - done"
    indent do
      log "thesis: #{input[:thesis_statement]&.truncate(80)}"
      log "evidence_items: #{input[:evidence_items]&.length || 0}"
      log "opponent_characterizations: #{input[:opponent_characterizations]&.length || 0}"
      log "prescriptive_statements: #{input[:prescriptive_statements]&.length || 0}"
      log "emotional_appeals: #{input[:emotional_appeals]&.length || 0}"
      log "mentioned_figures: #{input[:mentioned_figures]&.length || 0}"
      log "topic_tags: #{input[:topic_tags]&.join(', ')}"
      log "implied_beliefs: #{input[:implied_beliefs]&.length || 0}"
      log "structure: #{input[:article_structure]}"
    end

    input
  end

  # Pass 2: Sonnet judgment on the extraction
  def judge_with_sonnet(extraction)
    log "[ArticleCommentaryAnalyzer].judge_with_sonnet - calling Sonnet"

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: JUDGMENT_MODEL))
    response = llm.chat(
      system: JUDGMENT_SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_judgment_prompt(extraction) }],
      tools: [JUDGMENT_TOOL],
      tool_choice: { type: "tool", name: "judge_commentary_quality" },
      max_tokens: 6000
    )

    track_tokens(response)
    input = extract_tool_input(response, "judge_commentary_quality")

    log "[ArticleCommentaryAnalyzer].judge_with_sonnet - done"

    violations = input[:violation_scores]
    violations = violations.is_a?(Hash) ? violations.deep_stringify_keys : {}

    {
      commentary_quality_score: input[:commentary_quality_score].to_i.clamp(0, 100),
      commentary_violation_scores: violations,
      figure_sentiments: Array.wrap(input[:figure_sentiments]).select { |f| f.is_a?(Hash) },
      implied_beliefs: Array.wrap(input[:implied_beliefs]).select { |b| b.is_a?(String) },
      key_concerns: Array.wrap(input[:key_concerns]).select { |k| k.is_a?(String) }
    }
  end

  def build_extraction_prompt
    parts = build_content_header
    parts << ""
    parts << "COMMENTARY/OPINION TEXT:"
    parts << @content
    parts.join("\n")
  end

  def build_judgment_prompt(extraction)
    parts = []
    parts << "Evaluate this commentary/opinion piece for argumentation quality."
    parts << "Score all 20 violation categories, assess figure sentiments, and refine implied beliefs."
    parts << ""
    parts << "ARTICLE TITLE: #{@source.title}" if @source.title.present?
    parts << "AUTHOR: #{@source.author}" if @source.author.present?
    parts << ""

    parts << "THESIS: #{extraction[:thesis_statement]}"
    parts << ""

    evidence = Array.wrap(extraction[:evidence_items]).select { |e| e.is_a?(Hash) }
    if evidence.any?
      parts << "EVIDENCE ITEMS:"
      evidence.each do |e|
        source_info = (e[:source] || e["source"]).present? ? " [source: #{e[:source] || e['source']}]" : " [no source]"
        parts << "  - [#{e[:type] || e['type']}] #{e[:claim] || e['claim']}#{source_info}"
      end
      parts << ""
    end

    opponents = Array.wrap(extraction[:opponent_characterizations]).select { |o| o.is_a?(Hash) }
    if opponents.any?
      parts << "OPPONENT CHARACTERIZATIONS (assess fairness):"
      opponents.each do |o|
        fair_label = (o[:fair] || o["fair"]) ? "fair" : "POTENTIALLY UNFAIR"
        parts << "  - #{o[:target] || o['target']}: \"#{o[:characterization] || o['characterization']}\" [#{fair_label}]"
      end
      parts << ""
    end

    prescriptions = Array.wrap(extraction[:prescriptive_statements]).select { |p| p.is_a?(String) }
    if prescriptions.any?
      parts << "PRESCRIPTIVE STATEMENTS:"
      prescriptions.each { |p| parts << "  - #{p}" }
      parts << ""
    end

    emotions = Array.wrap(extraction[:emotional_appeals]).select { |e| e.is_a?(Hash) }
    if emotions.any?
      parts << "EMOTIONAL APPEALS:"
      emotions.each do |e|
        support = (e[:has_evidence_support] || e["has_evidence_support"]) ? "with evidence" : "WITHOUT evidence"
        parts << "  - [#{e[:emotion] || e['emotion']}] #{(e[:passage] || e['passage']).to_s.truncate(100)} (#{support})"
      end
      parts << ""
    end

    attributions = Array.wrap(extraction[:attribution_phrases]).select { |a| a.is_a?(Hash) }
    if attributions.any?
      parts << "ATTRIBUTION PHRASES:"
      attributions.each do |a|
        parts << "  - [#{a[:specificity] || a['specificity']}] #{a[:phrase] || a['phrase']}"
      end
      parts << ""
    end

    predictions = Array.wrap(extraction[:future_predictions]).select { |p| p.is_a?(Hash) }
    if predictions.any?
      parts << "FUTURE PREDICTIONS:"
      predictions.each do |p|
        hedged = (p[:hedged] || p["hedged"]) ? "hedged" : "UNHEDGED"
        parts << "  - [#{hedged}] #{p[:prediction] || p['prediction']}"
      end
      parts << ""
    end

    affiliations = Array.wrap(extraction[:author_affiliations]).select { |a| a.is_a?(String) }
    if affiliations.any?
      parts << "AUTHOR AFFILIATIONS: #{affiliations.join(', ')}"
      parts << ""
    end

    figures = Array.wrap(extraction[:mentioned_figures]).select { |f| f.is_a?(Hash) }
    if figures.any?
      parts << "MENTIONED FIGURES (assess sentiment for each):"
      figures.each do |f|
        name = f[:name] || f["name"]
        role = f[:role] || f["role"]
        affiliation = f[:affiliation] || f["affiliation"]
        parts << "  - #{name}#{affiliation ? " (#{affiliation})" : ""} [#{role}]"
      end
      parts << ""
    end

    beliefs = Array.wrap(extraction[:implied_beliefs]).select { |b| b.is_a?(String) }
    if beliefs.any?
      parts << "EXTRACTED IMPLIED BELIEFS (refine/validate these):"
      beliefs.each { |b| parts << "  - #{b}" }
      parts << ""
    end

    tags = Array.wrap(extraction[:topic_tags])
    parts << "TOPIC TAGS: #{tags.join(', ')}" if tags.any?
    parts << "ARTICLE STRUCTURE: #{extraction[:article_structure]}"
    parts << "HEDGING LANGUAGE FOUND: #{Array.wrap(extraction[:hedging_language]).length} instances"
    parts << ""

    parts << "ORIGINAL TEXT (for reference):"
    parts << @content.truncate(5000)

    parts.join("\n")
  end
end
