# Two-pass LLM bias analysis for news articles.
#
# Pipeline:
#   Pass 1 (Haiku, cheap): Extract structured facts from article text
#     → article_type, quoted_sources, factual_claims, loaded_phrases, framing_cues,
#       mentioned_figures, mentioned_entities
#
#   Pass 2 (Sonnet, nuanced): Judge extractions for bias and quality
#     → bias_score, quality_score, bias_reasoning, logical_fallacies,
#       sourcing_analysis, unsubstantiated_claims, framing_analysis, key_concerns
#
# Usage:
#   result = ArticleBiasAnalyzer.new(content_source).analyze!
#   # => { article_type:, bias_score:, quality_score:, bias_reasoning:, ... }
#
# Guard: raises Error if content is blank or < 200 characters.
class ArticleBiasAnalyzer
  include VerboseLogging

  class Error < StandardError; end

  MIN_CONTENT_LENGTH = 200
  MAX_CONTENT_LENGTH = 15_000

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

    Be thorough but concise. Extract what's actually in the text — don't
    infer or add things that aren't explicitly stated.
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
        }
      },
      required: %w[article_type quoted_sources factual_claims loaded_phrases framing_cues mentioned_figures mentioned_entities]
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
      required: %w[bias_score quality_score bias_reasoning logical_fallacies loaded_language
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

    log "[ArticleBiasAnalyzer].analyze! - starting two-pass analysis"
    log "  source: #{@source.title&.truncate(60) || @source.source_url}"
    log "  content length: #{@content.length} chars"

    extraction = extract_with_haiku
    judgment = judge_with_sonnet(extraction)

    log "[ArticleBiasAnalyzer].analyze! - complete"
    log "  bias_score: #{judgment[:bias_score]}, quality_score: #{judgment[:quality_score]}"
    log "  total tokens: #{@total_input_tokens} in / #{@total_output_tokens} out"

    judgment.merge(
      article_type: extraction[:article_type],
      mentioned_figures: extraction[:mentioned_figures] || [],
      mentioned_entities: extraction[:mentioned_entities] || [],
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
      max_tokens: 2000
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
      max_tokens: 3000
    )

    track_tokens(response)
    input = extract_tool_input(response, "judge_article_bias")

    log "[ArticleBiasAnalyzer].judge_with_sonnet - done"

    {
      bias_score: input[:bias_score].to_i.clamp(-100, 100),
      quality_score: input[:quality_score].to_i.clamp(0, 100),
      bias_reasoning: input[:bias_reasoning],
      logical_fallacies: input[:logical_fallacies] || [],
      loaded_language: input[:loaded_language] || [],
      sourcing_analysis: (input[:sourcing_analysis] || {}).deep_stringify_keys,
      unsubstantiated_claims: input[:unsubstantiated_claims] || [],
      framing_analysis: (input[:framing_analysis] || {}).deep_stringify_keys,
      key_concerns: input[:key_concerns] || []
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
    parts << ""
    parts << "ARTICLE TITLE: #{@source.title}" if @source.title.present?
    parts << "ARTICLE TYPE: #{extraction[:article_type]}"
    parts << ""

    if extraction[:quoted_sources].present?
      parts << "QUOTED SOURCES:"
      extraction[:quoted_sources].each do |s|
        parts << "  - #{s[:name] || s['name']}#{s[:affiliation] || s['affiliation'] ? " (#{s[:affiliation] || s['affiliation']})" : ""}"
      end
      parts << ""
    end

    if extraction[:factual_claims].present?
      parts << "FACTUAL CLAIMS:"
      extraction[:factual_claims].each do |c|
        substantiated = (c[:substantiated] || c["substantiated"]) ? "substantiated" : "unsubstantiated"
        parts << "  - [#{substantiated}] #{c[:claim] || c['claim']}"
      end
      parts << ""
    end

    if extraction[:loaded_phrases].present?
      parts << "LOADED LANGUAGE:"
      extraction[:loaded_phrases].each do |p|
        parts << "  - \"#{p[:phrase] || p['phrase']}\" → neutral: \"#{p[:neutral_alternative] || p['neutral_alternative']}\""
      end
      parts << ""
    end

    if extraction[:framing_cues].present?
      cues = extraction[:framing_cues]
      parts << "FRAMING:"
      parts << "  Headline frame: #{cues[:headline_frame] || cues['headline_frame']}" if (cues[:headline_frame] || cues["headline_frame"]).present?
      parts << "  Emphasis: #{cues[:emphasis] || cues['emphasis']}" if (cues[:emphasis] || cues["emphasis"]).present?
      parts << "  Omissions: #{cues[:omissions] || cues['omissions']}" if (cues[:omissions] || cues["omissions"]).present?
      parts << "  Tone: #{cues[:tone] || cues['tone']}" if (cues[:tone] || cues["tone"]).present?
      parts << ""
    end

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
end
