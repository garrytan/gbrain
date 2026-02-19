# Two-pass LLM bias analysis for news articles (v2).
#
# Pipeline:
#   Pass 1 (Haiku, cheap): Extract structured facts from article text
#     → article_type, quoted_sources, factual_claims, loaded_phrases, framing_cues,
#       mentioned_figures, mentioned_entities, topic_tags, implied_beliefs,
#       seek_response_present, article_structure
#
#   Pass 2 (Sonnet, nuanced): Judge extractions for bias and quality
#     → bias_score, quality_score, bias_reasoning, logical_fallacies,
#       sourcing_analysis, unsubstantiated_claims, framing_analysis, key_concerns,
#       violation_scores (20 categories), figure_sentiments, implied_beliefs
#
# Sub-scores (bias_sub_scores, quality_sub_scores) are derived in Ruby
# by SpiderScoring concern on ArticleAnalysis, NOT by the LLM.
#
# Usage:
#   result = ArticleBiasAnalyzer.new(content_source).analyze!
#
# Guard: raises Error if content is blank or < 200 characters.
class ArticleBiasAnalyzer
  include VerboseLogging

  class Error < StandardError; end

  MIN_CONTENT_LENGTH = 200
  MAX_CONTENT_LENGTH = 15_000

  # Fixed topic taxonomy — validated in tool schema enum AND stripped in Ruby
  TOPIC_TAGS = %w[
    policing housing education immigration homelessness transit
    public_health budget elections development environment tech_industry
    labor criminal_justice civil_rights local_government state_government
    federal_government
  ].freeze

  # ─────────────────────────────────────────────────────────
  # Pass 1: Haiku Extraction
  # ─────────────────────────────────────────────────────────

  EXTRACTION_SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a news analysis assistant. Your job is to extract structured facts
    from a news article — no judgment, no scoring. Just identify what's there.

    Extract:
    1. Article type (news, opinion, analysis, editorial, advocacy)
    2. All quoted or cited sources (name + affiliation if stated)
    3. Factual claims made (statements presented as fact, not opinion)
    4. Loaded or emotionally charged language (phrases that aren't neutral)
    5. Framing cues — how the article frames the topic (what's emphasized,
       what's omitted, what's in the headline vs body)
    6. All people mentioned in the article — not just quoted sources, but also
       subjects, referenced politicians, business leaders, etc.
    7. All organizations, companies, government agencies, or institutions mentioned
    8. Topic tags — classify the article into 1-3 topics from the allowed list
    9. Implied beliefs — what unstated assumptions does the writer's framing,
       word choice, source selection, and omissions reveal? These are beliefs
       the writer appears to hold but doesn't explicitly state. Look for:
       - Unstated premises in arguments
       - Framing choices that reveal worldview
       - Consistent omission of counter-evidence
       Example: choosing "crackdown" over "enforcement action" implies police are
       excessive; omitting crime statistics in a policing article implies they're
       irrelevant. Be aggressive — extract all implied beliefs, even subtle ones.
    10. Seek-response check — does the article include "declined to comment",
        "did not respond to requests for comment", or similar disclosure for
        any criticized party?
    11. Article structure — is this inverted pyramid (news), thesis-evidence-conclusion
        (opinion/advocacy), narrative (feature), or list (listicle)?

    Be thorough but concise. Extract what's actually in the text — don't
    infer or add things that aren't explicitly stated (except for implied_beliefs,
    where inference IS the task).
  PROMPT

  EXTRACTION_TOOL = {
    name: "extract_article_data",
    description: "Extract structured facts from the article",
    input_schema: {
      type: "object",
      properties: {
        article_type: {
          type: "string",
          enum: %w[news opinion analysis editorial advocacy],
          description: "The type of article"
        },
        quoted_sources: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Source name or description" },
              affiliation: { type: "string", description: "Organization or role if stated" }
            },
            required: %w[name]
          },
          description: "All quoted or cited sources in the article"
        },
        factual_claims: {
          type: "array",
          items: {
            type: "object",
            properties: {
              claim: { type: "string", description: "The claim as stated" },
              context: { type: "string", description: "Where in the article this appears" },
              substantiated: { type: "boolean", description: "Whether evidence/source is provided" }
            },
            required: %w[claim substantiated]
          },
          description: "Claims presented as fact"
        },
        loaded_phrases: {
          type: "array",
          items: {
            type: "object",
            properties: {
              phrase: { type: "string", description: "The loaded phrase" },
              neutral_alternative: { type: "string", description: "A more neutral way to say it" },
              context: { type: "string", description: "How it's used in the article" }
            },
            required: %w[phrase neutral_alternative]
          },
          description: "Emotionally charged or loaded language"
        },
        framing_cues: {
          type: "object",
          properties: {
            headline_frame: { type: "string", description: "How the headline frames the story" },
            emphasis: { type: "string", description: "What the article emphasizes" },
            omissions: { type: "string", description: "Notable perspectives or facts missing" },
            tone: { type: "string", description: "Overall tone (neutral, alarming, celebratory, etc.)" }
          },
          description: "How the article frames its topic"
        },
        mentioned_figures: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Full name of the person" },
              affiliation: { type: "string", description: "Role, title, or organization if stated" },
              role: { type: "string", enum: %w[quoted mentioned subject], description: "How they appear: quoted (directly quoted), mentioned (referenced), subject (article is about them)" }
            },
            required: %w[name role]
          },
          description: "All people mentioned, quoted, or who are subjects of the article. Include quoted sources here too."
        },
        mentioned_entities: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Organization or institution name" },
              entity_type: { type: "string", enum: %w[company government nonprofit advocacy media union school other], description: "Type of organization" },
              role: { type: "string", enum: %w[mentioned subject source], description: "How they appear: mentioned (referenced), subject (article is about them), source (used as data source)" }
            },
            required: %w[name role]
          },
          description: "All organizations, companies, government agencies, or institutions mentioned in the article"
        },
        topic_tags: {
          type: "array",
          items: {
            type: "string",
            enum: TOPIC_TAGS
          },
          description: "1-3 topic tags from the allowed list that best describe this article's subject matter"
        },
        implied_beliefs: {
          type: "array",
          items: { type: "string" },
          description: "Writer's unstated assumptions revealed by framing, word choice, source selection, and omissions. Each belief should be a clear, concise statement."
        },
        seek_response_present: {
          type: "boolean",
          description: "Whether the article includes 'declined to comment', 'did not respond', or similar disclosure for any criticized party"
        },
        article_structure: {
          type: "string",
          enum: %w[inverted_pyramid thesis_evidence_conclusion narrative list],
          description: "Article structure: inverted_pyramid (news), thesis_evidence_conclusion (opinion/advocacy), narrative (feature), list (listicle)"
        }
      },
      required: %w[article_type quoted_sources factual_claims loaded_phrases framing_cues
                    mentioned_figures mentioned_entities topic_tags implied_beliefs
                    seek_response_present article_structure]
    }
  }.freeze

  # ─────────────────────────────────────────────────────────
  # Pass 2: Sonnet Judgment
  # ─────────────────────────────────────────────────────────

  JUDGMENT_SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a media bias analyst. Given structured extractions from a news article,
    evaluate the article for political bias and journalistic quality.

    ## Bias Score (-100 to 100)
    Political direction, NOT quality. Center isn't automatically good.
      -100 ───── -50 ───── 0 ───── 50 ───── 100
      far left    left   center   right   far right

    IMPORTANT: Use the FULL range of the scale. Do NOT cluster scores near zero.
    Most articles from advocacy publications should score -50 to -75 or +50 to +75.
    Only truly balanced reporting with multiple perspectives belongs near 0.

    ### Calibration anchors (use these to calibrate your scores):
    - 0: AP/Reuters wire story with no editorial angle, just facts
    - ±15: Mainstream newspaper news article with slight framing choices
    - ±30: News article with clear perspective but some balance
    - ±50: Advocacy-flavored reporting — one-sided sourcing, loaded language,
           clear policy agenda, sympathetic framing for one side
    - ±70: Explicit advocacy or editorial pushing a political position
    - ±90: Propaganda-level — no pretense of balance, demonizes opponents

    ### Signals for LEFT bias (-):
    Anti-business/anti-corporate framing, systemic oppression lens, progressive
    policy advocacy, tenant/worker/community activism framing, income inequality
    emphasis, government-as-solution, developers-as-villains, gentrification
    alarm, police skepticism, social justice framing.

    ### Signals for RIGHT bias (+):
    Free market framing, law-and-order emphasis, anti-regulation stance,
    individual responsibility framing, traditional values appeals,
    government-as-problem, property rights emphasis, tough-on-crime.

    ### Common mistake — centrist pull:
    LLMs tend to score everything -20 to +20. Fight this tendency.
    If an article only quotes one side, uses loaded language, and frames
    the topic as a fight between good (their side) and bad (the other),
    that is AT LEAST ±50, not ±25. One-sided sourcing alone pushes past ±30.

    Score 0 ONLY when the article genuinely presents multiple perspectives
    without favoring one, or covers facts without editorial slant.

    ## Quality Score (0 to 100)
    Journalistic rigor, regardless of bias direction.
      0-20: very poor (no sourcing, pure advocacy, fallacies)
      20-40: poor (weak sourcing, one-sided, loaded language)
      40-60: fair (some sourcing, some balance, minor issues)
      60-80: good (solid sourcing, mostly balanced, few issues)
      80-100: excellent (thorough sourcing, multiple perspectives, careful language)

    ## 20 Violation Categories
    Score each category independently on a 0-3 severity scale:
      0 = not present
      1 = minor (detectable but doesn't significantly affect the article)
      2 = moderate (clearly present, affects reader's perception)
      3 = severe (dominant feature of the article, seriously misleads)

    For each violation scored 1+, provide the specific sentence(s) as evidence.
    A score of 0 means the violation is genuinely not present — don't manufacture findings.
    Most articles will have 0s for most categories. That's correct.

    ### Category 1: Editorializing in News Copy
    Reporter opinion/judgment stated as fact in a news article. Phrases like "the misguided policy," "unfortunately," evaluative adjectives outside quotes.
    Signal: Sentences with evaluative adjectives/adverbs not inside quotes and not attributed to a named source.

    ### Category 2: Loaded / Emotionally Charged Language
    Words chosen to amplify/diminish beyond what facts require. "Brutal crackdown" vs "enforcement action"; "slammed" vs "criticized." Emotional intensifiers in the reporter's voice, not in quotes.
    Signal: Adjectives/adverbs in non-quoted reporter narration with emotional valence above/below a neutral descriptor.

    ### Category 3: Source Imbalance / One-Sided Sourcing
    Story quotes sources on only one side of a dispute. No effort to contact the criticized party. All expert sources share the same viewpoint.
    Signal: Tally named sources and their positions; flag if all align on one side with no opposing voice or "declined to comment."

    ### Category 4: Missing "Seek Response" Disclosure
    A person/entity is portrayed negatively but there's no quote from them, no "declined to comment," no explanation of outreach efforts.
    Signal: Identify the negatively-portrayed party; flag if no response or outreach-disclosure language is present.

    ### Category 5: Attribution Failure / Unattributed Claims
    Contested claims stated as bare fact with no source attribution. "The program has failed" with no "according to."
    Signal: Declarative sentences making disputable claims with no attribution phrase.

    ### Category 6: Headline / Lede Mismatch with Body
    Headline/opening paragraph promises something the body doesn't substantiate, or frames with a slant the reporting doesn't support.
    Signal: Compare claim/tone of headline+first paragraph against what's sourced in paragraphs 2+.

    ### Category 7: Passive Voice Evasion of Agency
    Passive constructions to obscure who did what. "Mistakes were made" when the actor is known.
    Signal: Passive-voice sentences where the agent is known from context but omitted.

    ### Category 8: Omission of Key Context / Missing Material Facts
    Story omits widely-known counterarguments, relevant data, or historical context that would change understanding.
    Signal: Identify 2-3 standard counter-arguments or contextualizing facts; flag if none appear.

    ### Category 9: Cherry-Picked Data / Statistics Without Context
    Statistics cited without sample size, methodology, time period, or base rate. One data point selected to support a narrative.
    Signal: Identify all statistics; check if source, sample size, time frame, and base rate are provided.

    ### Category 10: Failure to Label Opinion / Commentary
    Article presented as news (no opinion/editorial label) but reads as argument or advocacy.
    Signal: Check if article is labeled opinion/analysis; if not, assess whether structure is argumentative rather than inverted-pyramid.

    ### Category 11: Advocacy Framing / Explicit Calls to Action
    Reporter urges reader to support a policy, attend an event, vote a certain way. "We must act now" language.
    Signal: Imperative mood directed at reader, first-person-plural "we" implying shared cause, one outcome framed as only moral choice.

    ### Category 12: Protagonist/Villain Framing (Narrative Bias)
    Story casts one party as hero and another as villain through narrative arc, sympathetic vs unsympathetic detail.
    Signal: Compare descriptive richness and humanizing details for each party; flag asymmetry.

    ### Category 13: Unvetted / Insufficient Sourcing
    Claims sourced to single anonymous source, press release treated as fact, social media post as evidence.
    Signal: Count/categorize sources (named on-record, unnamed, press releases, social media); flag if key claims rest on single unvetted source.

    ### Category 14: Conflation of Correlation and Causation
    Two facts presented so causal relationship is implied but not established. "Since the policy was enacted, crime has risen."
    Signal: Identify temporal/juxtapositional pairings where causation is implied without evidence.

    ### Category 15: Vague or Misleading Attribution
    Weasel-word attribution: "critics say," "some argue," "experts warn" without naming anyone specific.
    Signal: Flag attribution phrases using collective nouns without named individuals in surrounding sentences.

    ### Category 16: Burying the Counter-Narrative
    Opposing viewpoint technically appears but placed in final paragraphs, given minimal space, or immediately undercut.
    Signal: Identify counter-narrative paragraphs; measure position (% into article) and word count vs dominant narrative.

    ### Category 17: Undisclosed Conflicts of Interest
    Reporter, outlet, or quoted source has undisclosed financial/organizational/political relationship to the subject.
    Signal: Cross-reference quoted sources against known outlet funders/partners; flag undisclosed interests.

    ### Category 18: Framing by Omission of Scope / Scale
    Anecdote presented without indication of whether it's representative or outlier. No base rates or "how common is this."
    Signal: Identify anecdotal evidence; check if article provides base rate, prevalence, or scope data.

    ### Category 19: Prediction / Speculation Stated as Fact
    Future outcomes presented as certainties. "This will devastate the community" without hedging or attribution.
    Signal: Flag future-tense declarative statements not attributed to a named source and lacking hedging language.

    ### Category 20: News/Advertising/PR Blurring
    Sponsored content or press-release-derived copy presented without labeling. Promotional language in what reads as news.
    Signal: Check for promotional language, superlatives, absence of critical sources, and missing "sponsored" labels.

    ## Figure Sentiments
    For each person mentioned in the article, assess how the ARTICLE (not quotes)
    treats them. This is the reporter/publication's sentiment, not the sources'.
    Look at: descriptive language, narrative positioning, humanizing vs dehumanizing
    details, sympathetic vs hostile framing.

    ## Implied Beliefs
    Refine and validate the implied beliefs extracted in Pass 1. Add any the
    extraction missed. Remove any that aren't well-supported by the article's
    framing, word choice, source selection, and omissions.

    ## Analysis
    For each category, only include items you're confident about.
    Empty arrays are fine — don't manufacture findings.
  PROMPT

  JUDGMENT_TOOL = {
    name: "judge_article_bias",
    description: "Evaluate the article for bias and quality",
    input_schema: {
      type: "object",
      properties: {
        bias_score: {
          type: "integer",
          description: "Political bias score from -100 (far left) to 100 (far right)"
        },
        quality_score: {
          type: "integer",
          description: "Journalistic quality score from 0 (very poor) to 100 (excellent)"
        },
        bias_reasoning: {
          type: "string",
          description: "2-3 sentence explanation of the bias score"
        },
        violation_scores: {
          type: "object",
          properties: Hash[
            %w[editorializing loaded_language source_imbalance missing_seek_response
               attribution_failure headline_mismatch passive_evasion missing_context
               cherry_picked_data unlabeled_opinion advocacy_framing protagonist_villain
               unvetted_sourcing correlation_causation vague_attribution buried_counter
               undisclosed_conflict missing_scope speculation_as_fact news_pr_blur].map { |key|
              [key, {
                type: "object",
                properties: {
                  severity: { type: "integer", description: "0 (not present) to 3 (severe)" },
                  evidence: { type: "array", items: { type: "string" }, description: "Specific sentences triggering this violation" }
                },
                required: %w[severity evidence]
              }]
            }
          ],
          description: "Score each of the 20 violation categories independently. Severity 0-3 with evidence sentences."
        },
        figure_sentiments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Full name of the person" },
              sentiment: { type: "string", enum: %w[positive negative neutral], description: "Article's sentiment toward this person" },
              intensity: { type: "integer", description: "1 (mild) to 5 (extreme)" },
              evidence: { type: "string", description: "Key sentence(s) showing this sentiment" },
              framing: { type: "string", enum: %w[protagonist villain neutral_subject], description: "Narrative role in the article" }
            },
            required: %w[name sentiment intensity evidence framing]
          },
          description: "How the article (not quotes) treats each mentioned person. Assess the reporter/publication's sentiment."
        },
        implied_beliefs: {
          type: "array",
          items: { type: "string" },
          description: "Writer's unstated assumptions refined from extraction. Each belief as a clear, concise statement."
        },
        logical_fallacies: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", description: "Fallacy type (e.g., appeal_to_emotion, false_dichotomy, straw_man)" },
              evidence: { type: "string", description: "Quote or paraphrase from article" },
              explanation: { type: "string", description: "Why this is a fallacy" }
            },
            required: %w[type evidence explanation]
          },
          description: "Logical fallacies found in the article"
        },
        loaded_language: {
          type: "array",
          items: {
            type: "object",
            properties: {
              phrase: { type: "string", description: "The loaded phrase" },
              neutral_alternative: { type: "string", description: "A more neutral way to say it" },
              context: { type: "string", description: "How it's used" }
            },
            required: %w[phrase neutral_alternative context]
          },
          description: "Emotionally charged language that reveals bias"
        },
        sourcing_analysis: {
          type: "object",
          properties: {
            quoted_sources: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  affiliation: { type: "string" }
                },
                required: %w[name]
              }
            },
            missing_perspectives: {
              type: "array",
              items: { type: "string" },
              description: "Perspectives that should have been included"
            },
            one_sided: {
              type: "boolean",
              description: "Whether sourcing is notably one-sided"
            }
          },
          required: %w[quoted_sources missing_perspectives one_sided]
        },
        unsubstantiated_claims: {
          type: "array",
          items: {
            type: "object",
            properties: {
              claim: { type: "string", description: "The unsubstantiated claim" },
              context: { type: "string", description: "Where it appears" },
              claim_type: { type: "string", description: "Type: opinion_as_fact, unsourced_statistic, vague_attribution" }
            },
            required: %w[claim claim_type]
          },
          description: "Claims presented without evidence"
        },
        framing_analysis: {
          type: "object",
          properties: {
            frame_description: { type: "string", description: "How the article frames its topic" },
            alternative_frames: {
              type: "array",
              items: { type: "string" },
              description: "Other valid ways to frame this story"
            },
            headline_vs_content: {
              type: "string",
              enum: %w[aligned misleading sensationalized],
              description: "Whether headline matches content"
            }
          },
          required: %w[frame_description alternative_frames headline_vs_content]
        },
        key_concerns: {
          type: "array",
          items: { type: "string" },
          description: "Top 3 most important findings, as short strings",
          maxItems: 3
        }
      },
      required: %w[bias_score quality_score bias_reasoning violation_scores
                    figure_sentiments implied_beliefs logical_fallacies loaded_language
                    sourcing_analysis unsubstantiated_claims framing_analysis key_concerns]
    }
  }.freeze

  def initialize(content_source)
    @source = content_source
    @content = effective_content
    @total_input_tokens = 0
    @total_output_tokens = 0
  end

  # Returns a hash with all analysis fields ready to persist.
  # Raises Error if content is blank or too short.
  def analyze!
    raise Error, "No content to analyze" if @content.blank?
    raise Error, "Content too short (#{@content.length} chars, minimum #{MIN_CONTENT_LENGTH})" if @content.length < MIN_CONTENT_LENGTH

    log "[ArticleBiasAnalyzer].analyze! - starting two-pass analysis (v2)"
    log "  source: #{@source.title&.truncate(60) || @source.source_url}"
    log "  content length: #{@content.length} chars"

    extraction = extract_with_haiku
    judgment = judge_with_sonnet(extraction)

    log "[ArticleBiasAnalyzer].analyze! - complete"
    log "  bias_score: #{judgment[:bias_score]}, quality_score: #{judgment[:quality_score]}"
    log "  violations: #{count_violations(judgment[:violation_scores])}"
    log "  figure_sentiments: #{judgment[:figure_sentiments]&.length || 0}"
    log "  total tokens: #{@total_input_tokens} in / #{@total_output_tokens} out"

    judgment.merge(
      article_type: extraction[:article_type],
      mentioned_figures: extraction[:mentioned_figures] || [],
      mentioned_entities: extraction[:mentioned_entities] || [],
      topic_tags: sanitize_topic_tags(extraction[:topic_tags]),
      model_used: "haiku+sonnet",
      input_token_count: @total_input_tokens,
      output_token_count: @total_output_tokens
    )
  end

  private

  def effective_content
    content = @source.clean_content.presence || @source.raw_content.presence
    content&.truncate(MAX_CONTENT_LENGTH)
  end

  # Pass 1: Cheap Haiku extraction of structured facts
  def extract_with_haiku
    log "[ArticleBiasAnalyzer].extract_with_haiku - calling Haiku"

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      system: EXTRACTION_SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_extraction_prompt }],
      tools: [EXTRACTION_TOOL],
      tool_choice: { type: "tool", name: "extract_article_data" },
      max_tokens: 3000
    )

    track_tokens(response)
    input = extract_tool_input(response, "extract_article_data")

    log "[ArticleBiasAnalyzer].extract_with_haiku - done"
    indent do
      log "article_type: #{input[:article_type]}"
      log "quoted_sources: #{input[:quoted_sources]&.length || 0}"
      log "factual_claims: #{input[:factual_claims]&.length || 0}"
      log "loaded_phrases: #{input[:loaded_phrases]&.length || 0}"
      log "mentioned_figures: #{input[:mentioned_figures]&.length || 0}"
      log "mentioned_entities: #{input[:mentioned_entities]&.length || 0}"
      log "topic_tags: #{input[:topic_tags]&.join(', ')}"
      log "implied_beliefs: #{input[:implied_beliefs]&.length || 0}"
      log "seek_response: #{input[:seek_response_present]}"
      log "structure: #{input[:article_structure]}"
    end

    input
  end

  # Pass 2: Sonnet judgment on the extraction
  def judge_with_sonnet(extraction)
    log "[ArticleBiasAnalyzer].judge_with_sonnet - calling Sonnet"

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    response = llm.chat(
      system: JUDGMENT_SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_judgment_prompt(extraction) }],
      tools: [JUDGMENT_TOOL],
      tool_choice: { type: "tool", name: "judge_article_bias" },
      max_tokens: 6000
    )

    track_tokens(response)
    input = extract_tool_input(response, "judge_article_bias")

    log "[ArticleBiasAnalyzer].judge_with_sonnet - done"

    sourcing = input[:sourcing_analysis]
    sourcing = sourcing.is_a?(Hash) ? sourcing.deep_stringify_keys : {}

    framing = input[:framing_analysis]
    framing = framing.is_a?(Hash) ? framing.deep_stringify_keys : {}

    violations = input[:violation_scores]
    violations = violations.is_a?(Hash) ? violations.deep_stringify_keys : {}

    {
      bias_score: input[:bias_score].to_i.clamp(-100, 100),
      quality_score: input[:quality_score].to_i.clamp(0, 100),
      bias_reasoning: input[:bias_reasoning],
      violation_scores: violations,
      figure_sentiments: Array.wrap(input[:figure_sentiments]).select { |f| f.is_a?(Hash) },
      implied_beliefs: Array.wrap(input[:implied_beliefs]).select { |b| b.is_a?(String) },
      logical_fallacies: Array.wrap(input[:logical_fallacies]).select { |f| f.is_a?(Hash) },
      loaded_language: Array.wrap(input[:loaded_language]).select { |l| l.is_a?(Hash) },
      sourcing_analysis: sourcing,
      unsubstantiated_claims: Array.wrap(input[:unsubstantiated_claims]).select { |c| c.is_a?(Hash) },
      framing_analysis: framing,
      key_concerns: Array.wrap(input[:key_concerns]).select { |k| k.is_a?(String) }
    }
  end

  def build_extraction_prompt
    parts = []
    parts << "ARTICLE TITLE: #{@source.title}" if @source.title.present?
    parts << "AUTHOR: #{@source.author}" if @source.author.present?
    parts << "PUBLICATION: #{@source.publication&.name}" if @source.publication.present?
    parts << ""
    parts << "ARTICLE TEXT:"
    parts << @content
    parts.join("\n")
  end

  def build_judgment_prompt(extraction)
    parts = []
    parts << "Evaluate this article's extracted data for political bias and journalistic quality."
    parts << "Score all 20 violation categories, assess figure sentiments, and refine implied beliefs."
    parts << ""
    parts << "ARTICLE TITLE: #{@source.title}" if @source.title.present?
    parts << "ARTICLE TYPE: #{extraction[:article_type]}"
    parts << ""

    sources = Array.wrap(extraction[:quoted_sources]).select { |s| s.is_a?(Hash) }
    if sources.any?
      parts << "QUOTED SOURCES:"
      sources.each do |s|
        parts << "  - #{s[:name] || s['name']}#{s[:affiliation] || s['affiliation'] ? " (#{s[:affiliation] || s['affiliation']})" : ""}"
      end
      parts << ""
    end

    claims = Array.wrap(extraction[:factual_claims]).select { |c| c.is_a?(Hash) }
    if claims.any?
      parts << "FACTUAL CLAIMS:"
      claims.each do |c|
        substantiated = (c[:substantiated] || c["substantiated"]) ? "substantiated" : "unsubstantiated"
        parts << "  - [#{substantiated}] #{c[:claim] || c['claim']}"
      end
      parts << ""
    end

    phrases = Array.wrap(extraction[:loaded_phrases]).select { |p| p.is_a?(Hash) }
    if phrases.any?
      parts << "LOADED LANGUAGE:"
      phrases.each do |p|
        parts << "  - \"#{p[:phrase] || p['phrase']}\" → neutral: \"#{p[:neutral_alternative] || p['neutral_alternative']}\""
      end
      parts << ""
    end

    cues = extraction[:framing_cues]
    if cues.is_a?(Hash) && cues.any?
      parts << "FRAMING:"
      parts << "  Headline frame: #{cues[:headline_frame] || cues['headline_frame']}" if (cues[:headline_frame] || cues["headline_frame"]).present?
      parts << "  Emphasis: #{cues[:emphasis] || cues['emphasis']}" if (cues[:emphasis] || cues["emphasis"]).present?
      parts << "  Omissions: #{cues[:omissions] || cues['omissions']}" if (cues[:omissions] || cues["omissions"]).present?
      parts << "  Tone: #{cues[:tone] || cues['tone']}" if (cues[:tone] || cues["tone"]).present?
      parts << ""
    end

    # v2 additions
    figures = Array.wrap(extraction[:mentioned_figures]).select { |f| f.is_a?(Hash) }
    if figures.any?
      parts << "MENTIONED FIGURES (assess sentiment for each):"
      figures.each do |f|
        role = f[:role] || f["role"]
        name = f[:name] || f["name"]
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
    parts << "SEEK-RESPONSE PRESENT: #{extraction[:seek_response_present]}"
    parts << "ARTICLE STRUCTURE: #{extraction[:article_structure]}"
    parts << ""

    parts << "ORIGINAL TEXT (for reference):"
    parts << @content.truncate(5000)

    parts.join("\n")
  end

  def extract_tool_input(response, tool_name)
    tool_use = response[:tool_use]&.first
    raise Error, "No #{tool_name} response from LLM" unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
    input
  end

  def track_tokens(response)
    metadata = response[:metadata] || {}
    @total_input_tokens += (metadata[:input_tokens] || 0)
    @total_output_tokens += (metadata[:output_tokens] || 0)
  end

  # Strip any tags not in the allowed taxonomy (belt + suspenders with schema enum)
  def sanitize_topic_tags(tags)
    Array.wrap(tags).select { |t| t.is_a?(String) && TOPIC_TAGS.include?(t) }
  end

  def count_violations(violations)
    return 0 unless violations.is_a?(Hash)
    violations.count { |_, v| v.is_a?(Hash) && v["severity"].to_i > 0 }
  end
end
