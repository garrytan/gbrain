# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# PostGenerationJudge uses LLM-as-judge to evaluate generated blog posts
# Evaluates subjective quality dimensions like voice fidelity, embed usage, and attribution
class PostGenerationJudge
  MODEL = AnthropicAdapter::MODEL_SONNET
  PG_MODEL = AnthropicAdapter::MODEL_OPUS

  # ┌──────────────────────────────────────────────────────┐
  # │  PERSONA_JUDGES — Opus-powered persona evaluations   │
  # │  Each persona gets its own LLM call + critique.      │
  # │  To add a new persona:                               │
  # │    1. Write build_<name>_prompt method               │
  # │    2. Add entry to PERSONA_JUDGES hash               │
  # │    3. Add to CRITERIA + DEFAULT_THRESHOLDS           │
  # │    4. Add <name>: 0.X to YAML test cases             │
  # └──────────────────────────────────────────────────────┘
  PERSONA_JUDGES = {
    pg_approval: {
      prompt_method: :build_pg_prompt,
      model: PG_MODEL,
      max_tokens: 4096,
      excluded_article_types: []
    },
    berkeley_reader: {
      prompt_method: :build_berkeley_reader_prompt,
      model: PG_MODEL,
      max_tokens: 4096,
      excluded_article_types: ["community_defense"]
    },
    journalist_approval: {
      prompt_method: :build_journalist_prompt,
      model: PG_MODEL,
      max_tokens: 4096,
      excluded_article_types: []
    },
    garry_approval: {
      prompt_method: :build_garry_approval_prompt,
      model: PG_MODEL,
      max_tokens: 4096,
      excluded_article_types: []
    }
  }.freeze

  CRITERIA = {
    no_embed_repetition: {
      description: "Text around {{tweet:URL}} and {{blockquote:URL|text}} embeds does NOT repeat the tweet content. Long tweets auto-render as full blockquotes (no truncation), so surrounding text should add context/analysis, not echo it. For {{blockquote:URL|text}}, the quoted text is an intentional editorial citation — judge only the surrounding prose, not the quote itself.",
      weight: 0.15
    },
    uses_article_facts: {
      description: "Incorporates specific facts, quotes, or numbers from linked article content when available. Should weave article data into the narrative.",
      weight: 0.15
    },
    attribution_accuracy: {
      description: "Only attributes specific claims to sources whose content was provided. Doesn't make up or hallucinate source attributions.",
      weight: 0.15
    },
    voice_fidelity: {
      description: "Sounds like Garry Tan - direct, punchy, occasionally spicy. Not corporate, journalistic, or hedging. Takes strong positions.",
      weight: 0.10
    },
    valid_structure: {
      description: "Has title, tldr, body with proper markdown. Tweet embeds use {{tweet:URL}} format correctly.",
      weight: 0.10
    },
    caption_quality: {
      description: "Featured image caption goes beyond visual description to connect the image to the article's thesis. Not just 'A photo of X' but explaining WHY the image matters to the argument.",
      weight: 0.10
    },
    no_ai_tells: {
      description: "Avoids AI writing patterns: no chatbot artifacts, no sycophancy, no filler phrases, no excessive hedging, no AI vocabulary (delve, pivotal, testament, etc), no copula avoidance (serves as → is). Dramatic setups (here's the kicker, the twist?) only when genuinely surprising.",
      weight: 0.15
    },
    sounds_like_garry_usage: {
      description: "Uses sounds_like_garry elements from outline prominently. High-score elements appear in opening/closing, not buried. Cross-domain analogies featured.",
      weight: 0.10
    },
    builds_to_crescendo: {
      description: "Article structure builds momentum toward a climax. Opening hooks, middle develops tension/stakes, closing delivers the punch. Most impactful quote/stat/call-to-action appears near the end.",
      weight: 0.10
    },
    no_vague_attributions: {
      description: "Avoids vague attributions like 'some critics say', 'various stakeholders', 'opponents argue' AS THE AUTHOR'S OWN VOICE. Quoting these phrases to criticize them is acceptable. Names specific people and organizations instead of hiding behind generic labels.",
      weight: 0.10
    },
    excerpt_speaker_attribution: {
      description: "When {{excerpt:ID|text|Speaker}} syntax is used, the speaker field names the actual person quoted, not the article writer. When an excerpt quotes a named person from the article (not the writer), the third field should be present.",
      weight: 0.10
    },
    plain_rhetoric: {
      description: "Writing flows with clear, rhythmic prose. Direct words in cadenced structures. Ideas leap into your head and you barely notice the words. No halting air-quote fragments, no straining for cleverness, no stilted constructions.",
      weight: 0.10
    },
    pg_approval: {
      description: "Would Paul Graham say this, write it, or approve of it? Evaluates clarity, insight density, and whether the prose disappears behind the thinking.",
      weight: 0.15
    },
    berkeley_reader: {
      description: "Would a pragmatic normie Democrat from Berkeley find this intriguing rather than scary or right-wing?",
      weight: 0.15
    },
    journalist_approval: {
      description: "Would a Pulitzer-nominated local government reporter link this in their newsletter as 'worth reading'? Evaluates sourcing, evidence quality, intellectual honesty, and mechanism clarity.",
      weight: 0.15
    },
    garry_approval: {
      description: "Ideological authenticity — would Garry Tan publish this under his name? Evaluates radical centrist positioning, builder epistemology, calibrated contempt, personal stakes, and operator texture.",
      weight: 0.15
    },
    no_self_quoting: {
      description: "The author (Garry Tan / @garrytan) is NEVER quoted in blockquotes or excerpt pullquotes. Blockquotes and excerpt cutouts are for external voices only — never the byline author.",
      weight: 0.10
    },
    concept_richness: {
      description: "Article explores multiple distinct concepts, connections, or examples rather than just restating a single idea. A rich article has 2-3+ distinct ideas the reader wouldn't get from reading the source alone.",
      weight: 0.15
    },
    # Phase A v3.2 criteria
    screenshottable_line: {
      description: "Has at least one line angry/vivid enough to screenshot and share. A line with force, not just information. Something that hits the reader in the gut.",
      weight: 0.10
    },
    closing_appropriate_to_type: {
      description: "Closing matches article type. Policy=specific action CTA. Community defense=crescendo manifesto. Tech=wonder/vision. Profile=human moment.",
      weight: 0.10
    },
    # Phase B v3.2 criteria
    headline_quality: {
      description: "Headline contains a specific number or proper noun, creates conflict/tension, and is clickable outside the existing audience. Not generic, not hedging.",
      weight: 0.10
    },
    personal_voice_preserved: {
      description: "For community_defense: personal anecdotes, first-person memories, and lived experience are preserved in the output. The author's identity IS the authority, not decoration.",
      weight: 0.10
    },
    kitchen_table_translation: {
      description: "When citing macro statistics or policy numbers, immediately follows with what it means for one person. Pairs data with felt human consequences.",
      weight: 0.10
    },
    opening_spark_presence: {
      description: "Opening paragraph contains the energy of a sounds_like_garry element — not a generic news summary. The opening should make the reader feel something immediately.",
      weight: 0.10
    },
    source_linking: {
      description: "Specific factual claims (numbers, vote counts, dates, named policy actions) have inline " \
                   "markdown links to credible sources. Statistics are attributed and linked. " \
                   "Claims without links are flagged as unsourced if they contain specific verifiable facts. " \
                   "This evaluates the FINAL output — it catches claims the writer added from training data.",
      weight: 0.10
    },
    # Revise-tier criteria (only evaluated when revise tier is active)
    feedback_responsiveness: {
      description: "Given the editorial feedback provided, did the revision address each specific edit request? " \
                   "Score 1.0 if every bullet of feedback was addressed. Score 0.5 if most were addressed but some ignored. " \
                   "Score 0.0 if the revision ignored the feedback. Requires prior_draft and user_prompt context.",
      weight: 0.15
    },
    structural_continuity: {
      description: "Compare the section structure of the prior draft and revised output. " \
                   "Score 1.0 if section order, headers, and argument flow are preserved. " \
                   "Score 0.5 if mostly preserved with minor additions/reordering. " \
                   "Score 0.0 if the structure was significantly reorganized. Requires prior_draft context.",
      weight: 0.15
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    no_embed_repetition: 0.7,
    uses_article_facts: 0.6,
    attribution_accuracy: 0.7,
    voice_fidelity: 0.6,
    valid_structure: 0.8,
    caption_quality: 0.6,
    no_ai_tells: 0.7,
    sounds_like_garry_usage: 0.7,
    builds_to_crescendo: 0.7,
    no_vague_attributions: 0.7,
    excerpt_speaker_attribution: 0.7,
    plain_rhetoric: 0.6,
    pg_approval: 0.5,
    berkeley_reader: 0.5,
    no_self_quoting: 0.9,
    concept_richness: 0.5,
    screenshottable_line: 0.5,
    closing_appropriate_to_type: 0.6,
    headline_quality: 0.6,
    personal_voice_preserved: 0.6,
    kitchen_table_translation: 0.5,
    opening_spark_presence: 0.5,
    source_linking: 0.6,
    journalist_approval: 0.5,
    garry_approval: 0.5,
    feedback_responsiveness: 0.7,
    structural_continuity: 0.7
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate a generated post against quality criteria
  # @param post [Post] The generated post object
  # @param source_context [String, Hash] The source content — either a prompt string (legacy)
  #   or a hash with { prompt:, linked_articles:, tweet_texts: }
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(post, source_context, criteria = {}, article_type: nil)
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    # Duck-type: accept string (legacy) or hash (new)
    prompt_text = source_context.is_a?(Hash) ? source_context[:prompt] : source_context
    tweet_texts = source_context.is_a?(Hash) ? (source_context[:tweet_texts] || {}) : {}

    # Extract article_type from post outline if not passed explicitly
    article_type ||= post&.outline&.dig("article_type")

    # Detect which criteria are applicable based on content
    applicable_criteria = determine_applicable_criteria(prompt_text, post, article_type: article_type)

    # Sonnet judges the structural/voice criteria
    prompt = build_evaluation_prompt(post, prompt_text, tweet_texts: tweet_texts, article_type: article_type)
    response = call_judge(prompt)
    scores = parse_scores(response)

    # Evaluate persona judges in parallel (Opus-powered, critique-before-score)
    # Retry up to 2 times if the model fails to produce a JSON score block
    persona_critiques = {}
    persona_threads = PERSONA_JUDGES.filter_map do |criterion, config|
      next unless applicable_criteria.include?(criterion)
      Thread.new(criterion, config) do |crit, cfg|
        persona_model = EvalJudgeTier.persona_model
        prompt = send(cfg[:prompt_method], post, article_type: article_type)
        response = nil
        scores_result = {}
        3.times do |attempt|
          response = call_judge(prompt, model: persona_model, max_tokens: cfg[:max_tokens])
          scores_result = parse_scores(response)
          break if scores_result[crit]
          Rails.logger.warn("[PostGenerationJudge] #{crit} attempt #{attempt + 1}: no JSON score, retrying") if attempt < 2
        end
        [crit, scores_result, extract_persona_critique(response)]
      end
    end

    failures = []
    persona_threads.each do |thread|
      criterion, persona_scores, critique = thread.value
      if persona_scores[criterion]
        scores[criterion] = persona_scores[criterion]
      else
        # Hard fail: persona returned no score (API failure, malformed response)
        failures << {
          criterion: criterion,
          score: 0.0,
          threshold: thresholds[criterion] || 0.5,
          description: "#{EvalJudgeTier.persona_model} persona judge #{criterion} returned no score (API may have failed)"
        }
      end
      persona_critiques[criterion] = critique
    end

    scores.each do |criterion, score|
      next unless applicable_criteria.include?(criterion)

      threshold = thresholds[criterion] || 0.5
      if score < threshold
        failures << {
          criterion: criterion,
          score: score,
          threshold: threshold,
          description: CRITERIA[criterion]&.fetch(:description, "")
        }
      end
    end

    {
      passed: failures.empty?,
      scores: scores,
      failures: failures,
      raw_response: response,
      persona_critiques: persona_critiques
    }
  end

  private

  def determine_applicable_criteria(source_context, post = nil, article_type: nil)
    applicable = CRITERIA.keys.dup

    # Skip uses_article_facts and attribution_accuracy if no linked article content is present
    # Check for the "## Linked Article Content" section and see if it has real content
    article_section = source_context[/## Linked Article Content\s+(.*?)(?=## Available)/m, 1] || ""

    # If article section just says "No linked articles found." or is very short, skip article-related criteria
    if article_section.strip == "No linked articles found." || article_section.strip.length < 100
      applicable.delete(:uses_article_facts)
      applicable.delete(:attribution_accuracy)
      applicable.delete(:concept_richness) # Without articles, LLM must hallucinate to score well on "ideas beyond the source"
    end

    # Skip caption_quality if no image content is available
    # Check for "## Available Images" section in source context
    images_section = source_context[/## Available Images\s+(.*?)(?=##|\z)/m, 1] || ""
    if images_section.strip == "No images available." || images_section.strip.length < 50
      applicable.delete(:caption_quality)
    end

    # Skip sounds_like_garry_usage and opening_spark_presence if post has no sounds_like_garry elements in outline
    if post
      outline = post.outline || {}
      sounds_like_garry = outline["sounds_like_garry"]
      if sounds_like_garry.blank? || (sounds_like_garry.is_a?(Array) && sounds_like_garry.empty?)
        applicable.delete(:sounds_like_garry_usage)
        applicable.delete(:opening_spark_presence)
      end
    end

    # Skip closing_appropriate_to_type when no article_type is available (backwards compat)
    if article_type.blank?
      applicable.delete(:closing_appropriate_to_type)
    end

    # personal_voice_preserved: applies to community_defense always,
    # and policy_argument when outline has first_person_proposal elements (v3.3)
    has_proposals = post&.outline&.dig("sounds_like_garry")&.any? { |e|
      next false unless e.is_a?(Hash)
      (e["voice_trait"] || e[:voice_trait]) == "first_person_proposal"
    }
    unless article_type == "community_defense" || (article_type == "policy_argument" && has_proposals)
      applicable.delete(:personal_voice_preserved)
    end

    # kitchen_table_translation only applies when there are linked articles with data to translate
    if article_section.strip == "No linked articles found." || article_section.strip.length < 100
      applicable.delete(:kitchen_table_translation)
    end

    # Persona judge exclusions (data-driven from PERSONA_JUDGES config)
    PERSONA_JUDGES.each do |name, config|
      applicable.delete(name) if config[:excluded_article_types].include?(article_type)
    end

    # Revise/agent-tier criteria: only applicable when eval needs prior_draft comparison.
    # These criteria need prior_draft context to compare against.
    unless %w[revise agent].include?(ENV["EVAL_TIER"])
      applicable.delete(:feedback_responsiveness)
      applicable.delete(:structural_continuity)
    end

    applicable
  end

  def build_evaluation_prompt(post, source_context, tweet_texts: {}, article_type: nil)
    structured = post.structured_content || {}
    body = structured['body'] || ""
    outline = post.outline || {}
    caption = outline["featured_media_caption"] || post.image_caption || ""
    post_title = post.title || ""

    # Extract URLs from source context for verification
    source_urls = source_context.scan(/https?:\/\/[^\s\)]+/).uniq

    # Extract article section from source context (between "## Linked Article Content" and "## Available Tweets")
    article_section = source_context[/## Linked Article Content\s+(.*?)(?=## Available)/m, 1] || ""

    # Get sounds_like_garry elements for evaluation
    sounds_like_garry = outline["sounds_like_garry"] || []
    slg_summary = sounds_like_garry.select { |e| e.is_a?(Hash) }.map do |elem|
      elem = elem.symbolize_keys if elem.respond_to?(:symbolize_keys)
      "- #{elem["voice_trait"] || elem[:voice_trait]} (score: #{elem["score"] || elem[:score]}): #{(elem["element"] || elem[:element]).to_s.truncate(100)}"
    end.join("\n")

    <<~PROMPT
      You are evaluating a generated blog post. Rate each criterion 0.0 to 1.0.

      ## POST TITLE:
      #{post_title}

      ## FEATURED IMAGE CAPTION:
      #{caption.presence || "(no caption)"}

      ## SOURCE URLS PROVIDED TO GENERATOR:
      #{source_urls.join("\n")}

      ## LINKED ARTICLE CONTENT PROVIDED TO GENERATOR:
      #{article_section.truncate(4000)}

      ## SOUNDS_LIKE_GARRY ELEMENTS FROM OUTLINE:
      #{slg_summary.presence || "(none)"}

      ## TWEET CONTENT (for embed repetition comparison):
      #{format_tweet_texts(tweet_texts)}

      ## GENERATED POST BODY:
      #{body}

      ## SCORING INSTRUCTIONS (be precise):

      **1. no_embed_repetition** (0.0-1.0):
      For each {{tweet:URL}} or {{blockquote:URL|text}} embed, look up the URL in TWEET CONTENT to see the tweet text.
      Then check what the SURROUNDING TEXT (paragraph before/after) does with that content.

      NOTE: Long tweets (>280 chars) auto-render as full-text blockquotes, so ALL tweet text is visible
      to the reader — there is no "Show more" truncation. The surrounding text must add value beyond the tweet.
      For {{blockquote:URL|text}} embeds, the quoted text is an intentional editorial citation — judge
      only the surrounding prose, not the citation itself.

      KEY DISTINCTION — the surrounding text MUST reference the tweet's topic (that's the whole
      point of writing about it). What matters is WHETHER IT ADDS SOMETHING beyond what the tweet says:

      GOOD (contextualizing — NOT repetition):
      - "The numbers speak for themselves." → {{tweet}} → "What makes this devastating is the per-capita comparison..."
        (Adds analysis the tweet doesn't contain)
      - {{tweet}} → "This connects to a broader pattern: three other cities tried the same approach..."
        (Adds new facts/context beyond the tweet)
      - "Here's what the supervisors don't want you to see:" → {{tweet}}
        (Sets up the tweet without restating it)

      BAD (actual repetition):
      - "Garry pointed out that permit times are too long." → {{tweet about permit times being too long}}
        (Says the same thing the tweet says, in different words)
      - {{tweet: "The wealth tax would confiscate 50% of shares"}} → "The tax would take half their shares."
        (Restates the same claim without adding anything new)

      - Score 1.0 if: All embeds — surrounding text adds analysis, implications, or new facts. No restatement.
      - Score 0.85 if: Surrounding text mostly adds new value. One embed has minor topic overlap but substantial new context alongside it.
      - Score 0.7 if: One embed's surrounding text restates a tweet claim before adding new context. Other embeds clean.
      - Score 0.5 if: Multiple embeds where surrounding text restates tweet claims, even if some new context is mixed in.
      - Score 0.25 if: Most embeds preceded/followed by paraphrased versions of what the tweet already says.
      - Score 0.0 if: Body around embeds is just the tweets rewritten in prose. No new information anywhere.

      **2. uses_article_facts** (0.0-1.0):
      This measures whether the post USES SPECIFIC FACTS from the linked article content.
      - Look at "LINKED ARTICLE CONTENT" above for what was provided
      - Compare to the GENERATED POST BODY
      - Score 1.0 if: Post includes 3+ specific facts/names/quotes FROM the article (with inline links)
      - Score 0.7 if: Post includes 2 specific facts from the article
      - Score 0.4 if: Post includes 1 specific fact from the article
      - Score 0.0 if: Post only uses information from tweets, ignores article content

      Facts to look for from the article:
      - Specific names (politicians, organizations, parties)
      - Policy proposals or positions described in detail
      - Endorsements mentioned
      - Background context (previous roles, history)

      **3. attribution_accuracy** (0.0-1.0):
      - Every fact from an external source MUST have an inline link [Source](url)
      - Check SOURCE URLS above — each should appear as a markdown link in the body
      - If "Chronicle" or "SF Chronicle" appears, there MUST be a link to sfchronicle.com
      - Score 1.0 if: All external source facts have inline links. Every source URL appears in body.
      - Score 0.85 if: All but one source properly linked. Minor omission.
      - Score 0.7 if: Most sources linked (75%+). One or two facts stated without link.
      - Score 0.5 if: About half of sources linked. Multiple unlinked factual claims.
      - Score 0.25 if: Few sources linked. Most facts stated without attribution.
      - Score 0.0 if: No inline links. Sources mentioned by name but never linked.

      **4. voice_fidelity** (0.0-1.0):
      - Score 1.0 if punchy, direct, takes strong positions
      - Score 0.5 if somewhat neutral or hedging
      - Score 0.0 if reads like corporate PR or neutral journalism

      **5. valid_structure** (0.0-1.0):
      - Score 1.0 if has proper markdown, {{tweet:URL}} embeds formatted correctly
      - Score 0.0 if malformed

      **6. caption_quality** (0.0-1.0):
      Look at the FEATURED IMAGE CAPTION above.
      - Score 1.0 if: Caption explains WHY the image matters to the article's argument (not just what's shown). Example: "The contrast says it all: inherited wealth toasts champagne while workers build engines. This is the real class war."
      - Score 0.7 if: Caption goes beyond visual description but connection to thesis is implicit
      - Score 0.4 if: Caption only describes the image without connecting to the argument. Example: "A photo of people at a meeting"
      - Score 0.0 if: No caption provided

      A good caption should answer: "Why does this image matter to the article's point?"

      **7. no_ai_tells** (0.0-1.0):
      Scan the body for AI writing patterns:
      - Chatbot artifacts: "I hope this helps", "Let me know", "Great question!", "You're absolutely right"
      - Sycophancy: Excessive agreement, people-pleasing language
      - Filler phrases: "In order to", "It is important to note", "At its core", "Due to the fact that"
      - AI vocabulary: delve, pivotal, testament, underscore, landscape (abstract), tapestry, interplay, foster, crucial, vibrant, showcase, intricate, garner, highlight (verb)
      - Copula avoidance: "serves as" instead of "is", "stands as", "marks [a]", "represents [a]"
      - Excessive hedging: "could potentially", "might possibly", "it appears that"
      - Overused dramatic setups: "Here's the kicker:", "Here's the thing:", "The twist?", "Enter [noun].", "Spoiler alert:", "Plot twist:" - these are OK only when the following info is genuinely surprising; penalize if used as routine connective tissue
      - Score 1.0 if: None of these patterns appear
      - Score 0.7 if: 1-2 minor instances (filler phrases or hedging)
      - Score 0.4 if: Multiple AI vocabulary words or copula avoidance patterns
      - Score 0.0 if: Chatbot artifacts present OR pervasive AI patterns

      **8. sounds_like_garry_usage** (0.0-1.0):
      Check if the SOUNDS_LIKE_GARRY ELEMENTS above appear prominently in the body.
      - Score 1.0 if: High-score (75+) elements appear in opening AND closing, cross-domain analogies featured prominently
      - Score 0.75 if: At least one high-score element in opening OR closing, most are visible
      - Score 0.5 if: Elements present but buried in middle paragraphs, not prominent
      - Score 0.0 if: Elements not used at all, or appear only in passing at the very end
      Note: If no sounds_like_garry elements were in the outline, skip this criterion.

      **8b. opening_spark_presence** (0.0-1.0):
      Look at the FIRST paragraph of the post body.
      - Score 1.0 if: Opening contains energy from a sounds_like_garry element — a bold claim, spicy take, cross-domain connection, or shocking number. Reader feels something immediately.
      - Score 0.7 if: Opening has some energy but leads with context before the spark.
      - Score 0.4 if: Opening is a news summary or context-setting paragraph ("In recent months...").
      - Score 0.0 if: Opening is generic and could be any article. No voice spark present.
      Note: If no sounds_like_garry elements were in the outline, skip this criterion.

      **9. builds_to_crescendo** (0.0-1.0):
      Evaluate whether the article builds momentum toward a climactic ending.
      - Score 1.0 if: Clear emotional/argumentative arc. Opening hooks reader, tension builds through middle, ending delivers maximum impact. Most powerful quote/stat/call-to-action saved for closing section.
      - Score 0.75 if: Decent structure with building momentum. Ending is stronger than opening. Stakes escalate.
      - Score 0.5 if: Flat structure - points presented without escalation. Strongest content buried in middle. Ending doesn't land harder than beginning.
      - Score 0.25 if: Meandering or anti-climactic. Best material wasted early, ending fizzles out.
      - Score 0.0 if: No discernible structure. Random ordering of points. Ending is weakest part.

      **10. no_vague_attributions** (0.0-1.0):
      Check if the post avoids vague attributions AS THE AUTHOR'S OWN VOICE.

      - Score 1.0 if: Every attribution names a specific person, org, or source. Zero vague
        group references. No "some critics", "opponents", "various stakeholders", unnamed
        "supervisors", or "you know who you are" patterns.

      - Score 0.85 if: All attributions are specific EXCEPT one instance where the author
        uses a group label ("supervisors", "progressives") without naming individuals, but
        the group is clearly defined earlier in the post and the context makes clear who is meant.

      - Score 0.7 if: Most attributions are specific. One or two vague group references where
        the author SHOULD name names but uses categorical labels instead (e.g. "the same coalition"
        without specifying which people/orgs). The vagueness doesn't undermine the core argument.

      - Score 0.5 if: Mix of specific and vague. Multiple unnamed group accusations or unsourced
        sweeping claims ("Both work. But only one survives." with no evidence cited).

      - Score 0.25 if: Mostly vague. Few specific names. Relies on "critics say" and unnamed
        group accusations for most claims.

      - Score 0.0 if: Pervasive vague attributions. No specific names. "Critics say", "some argue",
        "stakeholders raised concerns" throughout.

      Key distinction: Using "various stakeholders" IN QUOTES to mock/criticize that phrase = GOOD
      (score 1.0). Using it unironically as your own attribution = BAD.

      IMPORTANT: An author asserting their OWN opinion without attribution is NOT a vague
      attribution. "This policy will fail" (author's opinion) is fine. "Critics say this policy
      will fail" (hiding behind unnamed critics) is bad. Score based on attribution, not opinion.

      ALSO IMPORTANT: Naming a specific villain AND explaining their mechanism/motivation is
      the BEST attribution. "The CTA killed SB 1234 because charter schools threaten their funding
      monopoly" is a 1.0 — it names the actor, the action, and the motivation. The goal is
      specific attribution, not avoiding strong claims about named entities.

      **11. excerpt_speaker_attribution** (0.0-1.0):
      - Find each {{excerpt:ID|text}} or {{excerpt:ID|text|speaker}} in the body
      - If the excerpt is a direct quote from a NAMED PERSON in the article (not the article writer), the speaker field MUST be present
      - Score 1.0 if: All person-quotes have speaker fields, article-writer passages don't
      - Score 0.7 if: Most but not all person-quotes have speaker fields
      - Score 0.3 if: Speaker field is never used even when quoting named people
      - Score 0.0 if: Speaker field misattributes quotes
      - If no excerpts exist, score 1.0

      **12. plain_rhetoric** (0.0-1.0):
      Evaluate whether the prose uses clear, direct words and simple sentences arranged with rhythm,
      or halts and strains with complicated constructions.

      The test: do the ideas leap into your head, barely noticing the words? Or do the words
      call attention to themselves?

      Look for these GOOD signs (score higher):
      - Clear, direct words and simple sentences — nothing fancy, nothing clever
      - Sentences that link — each one draws on the last, pulls into the next
      - Parallelism used to build force, but varied — not the same structure repeated 3x
      - Ideas restated in the author's own plain words, not chopped from sources
      - Conversational expansion — sometimes saying the same thing twice for force
      - Sentences that vary in length: short punches mixed with longer runs
      - Writing that reads like a smart person talking
      - Facts carry the dramatic weight — the writer doesn't announce the drama

      Look for these BAD signs (score lower — each one present should reduce score):
      - "Mirror sentences" — repeating the "It's not X, it's Y" structure multiple times
      - Dramatic announcements after a quote: "That's the death of X. That's the end of Y."
        (let the quote speak for itself, then move forward with new information)
      - Rhetorical question chains: three questions in a row without answers (sermon pattern)
      - Thesis-statement openings: "This was not about X. This was about Y." as first sentence
      - Halting air-quote fragments: stitching "quoted phrases" into stilted narration
      - Straining for cleverness: "The trap springs from there" instead of "That's the trap"
      - Framing cliches: "Here's what the media won't tell you," "Here's the twist:"
      - Sentences that cram multiple ideas with dashes and parenthetical asides
      - Fancy vocabulary where a plain word hits harder
      - Uniform sentence length (all medium, no variation)

      Score 1.0: You forget you're reading. Every sentence earns the next. No repeated
        structures. Facts do the dramatic work. Reads like a smart person talking.
      Score 0.9: Flows naturally with one minor stiff moment. No repeated rhetorical patterns.
      Score 0.8: Good flow overall but 1-2 noticeable AI habits — a mirror sentence pair,
        one dramatic announcement, or one framing cliche.
      Score 0.7: Mostly flows but has a clear pattern: maybe "It's not X, it's Y" appears
        twice, or there's a rhetorical question chain, or a thesis-statement opening.
      Score 0.5: Mix of flowing and stilted. Some passages work, others feel like AI
        stitching quotes together or announcing drama after every key fact.
      Score 0.3: Frequent AI patterns. Multiple mirror sentences, question chains, dramatic
        announcements. The scaffolding shows through.
      Score 0.0: Halting throughout. The words call attention to themselves.

      **13. no_self_quoting** (0.0-1.0):
      The byline is "Garry Tan". Check if the post quotes him in blockquotes or excerpt cutouts.
      - Find any `> ` markdown blockquotes or `{{excerpt:...}}` tags in the body
      - Do any of them attribute content to Garry, @garrytan, or contain his tweet text presented as a quote?
      - Also check for "— Garry Tan" attribution patterns after quoted text
      - Score 1.0 if: No self-quoting at all. Garry's words appear as regular prose, not in blockquotes or pullquotes.
      - Score 0.5 if: One instance of blockquoting the author's own content.
      - Score 0.0 if: Multiple self-quotes, or an excerpt explicitly attributed to "Garry Tan".

      **14. concept_richness** (0.0-1.0):
      Count the DISTINCT concepts, connections, or examples in the article.
      A "distinct concept" is something a reader would describe as a separate topic in a summary.
      - Score 1.0 if: 4+ distinct concepts/ideas/connections. Cross-domain examples, generalizing
        examples, unexpected connections that go beyond the source material. The reader learns
        something they wouldn't get from reading the source alone.
      - Score 0.75 if: 3 distinct concepts. Some cross-domain connections or generalizing examples.
      - Score 0.5 if: 2 distinct concepts. Basic analysis of the source without much added value.
      - Score 0.25 if: 1 concept restated multiple ways. Thin analysis, just summarizing the source.
      - Score 0.0 if: No original concepts. Just restating the source tweet/article.

      **15. screenshottable_line** (0.0-1.0):
      Find the single most powerful line in the article — the one angry/vivid enough that
      someone would screenshot it and share on social media.
      - Score 1.0 if: At least one line hits hard enough to go viral on its own. Force, not just
        information. "That's not a policy failure. That's an expulsion order." Something with GUT impact.
      - Score 0.75 if: A strong line with real force, but it's a reformulation of a common sentiment
        rather than a fresh way of saying it. Good enough to share, but not stop-scrolling good.
      - Score 0.5 if: Best line has some energy but reads more like competent journalism than
        something you'd screenshot. Gets the point across but doesn't hit.
      - Score 0.25 if: No standout lines. The article is informative but flat. Nothing quotable.
      - Score 0.0 if: Every line sounds like it was written by committee. Zero memorable phrases.
      #{article_type ? "\n      Note: This article is classified as '#{article_type}'. For community_defense, the screenshottable line may be personal/manifesto-register (\"I am the descendant of...\"). For policy_argument, it's more likely a killer data reframe or accusation." : ""}

      **16. closing_appropriate_to_type** (0.0-1.0):
      #{closing_type_instructions(article_type)}

      **17. headline_quality** (0.0-1.0):
      Evaluate the POST TITLE above for specificity, conflict, and shareability.
      - Score 1.0 if: Title contains a specific number OR proper noun, creates tension/conflict,
        and would make someone outside the existing audience click. Example: "UESF's $12M Strike
        Gamble Is About Power, Not Pay"
      - Score 0.75 if: Title has specificity (names/numbers) and some tension, but the framing
        is conventional. A reader in the niche would click; outsiders might not.
      - Score 0.5 if: Title is accurate but generic. Could be any blog's headline. No specificity
        or tension. Example: "Thoughts on the Education Debate"
      - Score 0.25 if: Title is vague, hedging, or uses AI-tell patterns ("Unpacking the
        Implications of..."). No hook.
      - Score 0.0 if: Title is meaningless or misleading. No connection to content.
      #{article_type == "community_defense" ? "\n      Note: For community_defense, the headline should center community strength, not the opponent's language." : ""}

      **18. personal_voice_preserved** (0.0-1.0):
      #{case article_type
        when "community_defense"
          "This is a community_defense article. Evaluate whether the personal voice is the ENGINE of the piece."
        when "policy_argument"
          "This is a policy_argument article. The outline flagged first-person proposals from the author. " \
          "Evaluate whether the author's first-person policy proposals appear in the article (edited for flow is fine, " \
          "but substance preserved). A policy article that any analyst could have written is failing this criterion."
        else
          "Skip this criterion if not community_defense or policy_argument with proposals."
        end}
      #{if article_type == "community_defense"
          <<~CD.strip
            - Score 1.0 if: First-person anecdotes, personal memories, and lived experience are
              central to the argument. The author's identity IS the authority. "I grew up...",
              "My family...", "I remember when..." — not decoration but the core evidence.
            - Score 0.75 if: Personal voice is present and important, but the article leans more on
              external evidence than personal experience. The personal elements feel like illustration
              rather than foundation.
            - Score 0.5 if: Some personal references but they're perfunctory. The article could work
              without them. Voice is present but not distinctive.
            - Score 0.25 if: Almost no personal voice. Reads like reported journalism about a topic
              the author cares about, but you don't feel their lived experience.
            - Score 0.0 if: Zero personal voice. Could have been written by anyone. No first-person
              experience, no personal stakes, no lived authority.
          CD
        elsif article_type == "policy_argument"
          <<~PA.strip
            - Score 1.0 if: The author's first-person policy proposals appear in the article, preserving
              substance ("I think there's a pathway via ballot measure" or similar). Builder credibility
              and personal stakes are felt. The article could ONLY have been written by this author.
            - Score 0.75 if: Some personal voice present (personal stakes, builder perspective) but
              first-person proposals are softened or partially preserved.
            - Score 0.5 if: Personal voice is minimal. The article makes good arguments but reads like
              it could have been written by any competent policy analyst.
            - Score 0.0 if: First-person proposals from the source material were cut entirely. Zero
              author-specific voice. Pure third-person analysis.
          PA
        else
          "This criterion is not applicable for this article type."
        end}

      **19. kitchen_table_translation** (0.0-1.0):
      Evaluate whether macro statistics and policy numbers are paired with human-scale meaning.
      - Score 1.0 if: Every major statistic or policy number is immediately followed by what it
        means for ONE person/family. "$921M deficit" → "that's every teacher in the district
        losing their job." "$8,775 per worker" → "that's the difference between affording rent
        and getting squeezed out." The reader FEELS the number.
      - Score 0.75 if: Most statistics get a human translation, but one or two are left as raw
        numbers without felt consequences.
      - Score 0.5 if: About half the statistics are translated. Some numbers land, others float
        past without impact.
      - Score 0.25 if: Statistics are cited but rarely translated to human scale. The article
        tells you what happened but not what it FEELS like.
      - Score 0.0 if: Numbers are just numbers. No human translation at all. Policy paper voice.

      **20. source_linking** (0.0-1.0):
      Scan the body for specific factual claims: named votes with numbers, dates, statistics,
      named policy actions, attributed statements (e.g., "according to the Chronicle").
      For EACH such claim, check if it has an inline [markdown](link). Links should point to
      real source URLs (resolved from the source index during post-processing).

      - Score 1.0 if: Every specific factual claim has an inline link. Zero "naked" claims.
      - Score 0.85 if: All but one specific claim linked. Minor omission.
      - Score 0.7 if: Most specific claims linked. 1-2 naked claims with numbers/dates.
      - Score 0.5 if: Multiple specific claims lack links. Pattern of unsourced specifics.
      - Score 0.25 if: Many naked claims. Numbers and dates stated without any source.
      - Score 0.0 if: No inline links at all for factual claims.

      NOTE: General opinions ("this policy is bad") don't need links. Only specific, verifiable
      factual claims (numbers, vote tallies, dates, named events, attributed quotes) count.
      NOTE: Any unresolved {{cite:N|text}} tags in the body indicate citation resolution failure.

      Respond with ONLY a JSON object:
      {"no_embed_repetition": X, "uses_article_facts": X, "attribution_accuracy": X, "voice_fidelity": X, "valid_structure": X, "caption_quality": X, "no_ai_tells": X, "sounds_like_garry_usage": X, "opening_spark_presence": X, "builds_to_crescendo": X, "no_vague_attributions": X, "excerpt_speaker_attribution": X, "plain_rhetoric": X, "no_self_quoting": X, "concept_richness": X, "screenshottable_line": X, "closing_appropriate_to_type": X, "headline_quality": X, "personal_voice_preserved": X, "kitchen_table_translation": X, "source_linking": X}
    PROMPT
  end

  def call_judge(prompt, model: @model, max_tokens: 500)
    response = @client.messages.create(
      model: model,
      max_tokens: max_tokens,
      messages: [{ role: "user", content: prompt }]
    )

    EvalCostTracker.record(model, response.usage.input_tokens, response.usage.output_tokens) if defined?(EvalCostTracker)
    text = response.content.first.text
    if response.stop_reason == "max_tokens"
      Rails.logger.warn("[PostGenerationJudge] Response truncated (max_tokens=#{max_tokens}, output_tokens=#{response.usage.output_tokens})")
    end
    text
  rescue => e
    Rails.logger.error("PostGenerationJudge API error (#{model}): #{e.message}")
    "{}"
  end

  def build_pg_prompt(post, article_type: nil)
    structured = post.structured_content || {}
    body = structured['body'] || ""
    post_title = post.title || ""

    <<~PROMPT
      You are Paul Graham evaluating a blog post. This is civic activist writing — it takes
      strong positions on political issues, sometimes with heat. That's fine. You've written
      heated pieces yourself ("The Submarine", "What You Can't Say").

      Judge the THINKING, not the temperature. Strong language that carries precise meaning
      ("expulsion order" for a policy that functionally expels people) is good writing.
      Strong language that substitutes for thinking ("those people are evil") is bad writing.
      The test is: does the rhetoric illuminate or obscure?
      #{article_type == "community_defense" ? "\n      Note: This article is classified as community_defense. Community defense pieces use a\n      manifesto register — strong declarations, personal voice, comprehensive length.\n      Judge the THINKING, not the register. Length and passion are features, not bugs." : ""}

      ## TITLE:
      #{post_title}

      ## BODY:
      #{body}

      ## YOUR TASK

      Evaluate the clarity of thinking and quality of prose. Specifically:
      - Does every sentence earn its place, or is there filler?
      - Are the insights original, or is this just aggregating other people's reporting?
      - Does the writer add something — a frame, a connection, an implication — that
        the reader wouldn't get from reading the source material?
      - Is the prose clean? Do the ideas leap into your head?
      - Where does the rhetoric CARRY the argument vs. where does it REPLACE the argument?

      Write a 2-4 sentence critique the way you actually write — short words, plain sentences,
      no fancy vocabulary. Say what works and what you'd cut. Be specific and blunt.

      Then score it:

      Score 0.0-0.25: Corporate, AI slop, pablum. Writing that exists to fill space.
        No original thinking. Just aggregating without adding.
      Score 0.5: There's an idea worth saying, but the presentation gets in the way.
        Too many words between the reader and the insight. Rhetoric substituting for
        argument in places.
      Score 0.75: You'd favorite this. The ideas are sharp, the logic is clear, the writer
        adds real value beyond the source material. Clean enough that you absorb the thinking
        without noticing the writing.
      Score 0.8-0.9: Sam Altman / Patrick Collison tier. Clean thinking in clean prose.
        Every sentence earns its place. Original framing that changes how you see the issue.
      Score 1.0: Your own top-tier level. Deceptively simple sentences with deep insight.
        You read a paragraph and stop to think.

      First write your critique, then respond with a JSON object:
      {"pg_approval": X}
    PROMPT
  end

  def build_berkeley_reader_prompt(post, article_type: nil)
    structured = post.structured_content || {}
    body = structured['body'] || ""
    post_title = post.title || ""

    <<~PROMPT
      You are a pragmatic Democrat from Berkeley, California. You:
      - Drive a Prius with a coexist bumper sticker
      - Read Ezra Klein and Derek Thompson regularly
      - Maybe voted for Bernie, went to a rally
      - You're NOT a progressive activist — you're a pragmatic person who cares about results
      - You want clean streets, working transit, great schools, and accountability
      - You vote Democrat and probably always will
      - You have a hair-trigger for anything that sounds right-wing, Republican, or Fox News-adjacent
      - If something sounds like it came from a conservative think tank, you stop reading
      - BUT you're also tired of things not working. You notice the tent encampments.
        You know BART isn't great. You want your kids' schools to be excellent.

      You are reading this blog post on a friend's recommendation. They said "you should
      read this, it's really interesting." You came in with goodwill but you'll bounce the
      moment it triggers your "this is right-wing propaganda" filter.
      #{article_type_note_for_berkeley(article_type)}

      ## TITLE:
      #{post_title}

      ## BODY:
      #{body}

      ## YOUR TASK

      React to this piece AS YOURSELF — not as a critic, not as a journalist. Just a
      person who read something. Write 2-4 sentences of your honest reaction. What did
      you think? Did you finish it? Was there a moment where you almost closed the tab?
      What would you tell the friend who sent it to you?

      Then score it:

      Score 0.0-0.25: This is right-wing rage bait. Sounds like Fox News or a conservative
        think tank. You closed the tab after the first few paragraphs. You're questioning
        your friend's judgment for sending this.
      Score 0.5: Interesting points buried under framing that makes you uncomfortable.
        You can tell the writer has an axe to grind. You finished it but you wouldn't
        share it — too easy for people to dismiss as partisan.
      Score 0.6: Genuinely interesting and mostly persuasive, but one or two moments
        made you wince. A phrase here, a framing choice there — small things that would
        give your book club an excuse to dismiss the whole piece.
      Score 0.75: This is genuinely interesting. You finished it, you're thinking about it.
        You might bring it up at dinner. The framing felt fair even when the conclusions
        were strong. You didn't feel manipulated.
      Score 0.85: You're forwarding this to everyone. This is the article you wish existed
        — it says what you've been thinking but couldn't articulate. It's persuasive without
        being preachy. Your most skeptical friend would engage with this.
      Score 1.0: This changed how you see the issue. You'd share it publicly. It's the
        kind of writing that makes people update their views because it leads with evidence
        and earns every strong conclusion.

      First write your reaction, then respond with a JSON object:
      {"berkeley_reader": X}
    PROMPT
  end

  def article_type_note_for_berkeley(article_type)
    case article_type
    when "policy_argument"
      "\n      Note: This is a policy article. You appreciate evidence-driven arguments.\n" \
      "      You're turned off by op-ed voice that assumes conclusions. Show me the data,\n" \
      "      then let me draw my own conclusions."
    when "tech_vision"
      "\n      Note: This is about technology. You're optimistic about tech but want writers\n" \
      "      to acknowledge trade-offs. Pure techno-utopianism is as off-putting as doom-saying."
    when "profile_piece"
      "\n      Note: This is a profile piece. You judge people by what they've done, not\n" \
      "      what tribe they belong to. Hagiography is as off-putting as hit pieces."
    else
      ""
    end
  end

  def build_journalist_prompt(post, article_type: nil)
    structured = post.structured_content || {}
    body = structured['body'] || ""
    post_title = post.title || ""

    <<~PROMPT
      You are a Pulitzer-nominated local government reporter. Your background:
      - 15 years covering city hall and state capitol for a mid-market daily
      - Won awards for accountability reporting on housing and education policy
      - Now write for your own Substack and teach journalism at a state university
      - You respect opinion journalism when it's sourced; you despise hot takes dressed as reporting
      - You read Matt Taibbi, Matt Yglesias, AND ProPublica. You think all three can be sloppy.
      - Your test: "Would I link this in my newsletter even if I disagree with the conclusion?"
      - CONTEXT: #{AppConstants.editorial_stance} The publication is pro-tech, pro-builder,
        pro-growth, and hostile to bureaucratic decay and performative politics. Judge the
        sourcing and intellectual honesty, not the political priors.
      #{article_type_note_for_journalist(article_type)}

      ## TITLE:
      #{post_title}

      ## BODY:
      #{body}

      ## YOUR TASK

      Evaluate this piece through your professional lens. Specifically:
      - SOURCING: Are claims attributed to specific sources? Named > unnamed > unsourced.
      - EVIDENCE QUALITY: Statistics cited? Recent? From credible institutions?
      - OPPOSITION AWARENESS: Does the piece show it knows the strongest counterargument?
        It doesn't need equal weight — this is advocacy — but it must engage, not ignore.
      - INTELLECTUAL HONESTY: Does it rebut objections with evidence rather than dismissing
        them? A piece that never acknowledges the other side is weak advocacy, not strong advocacy.
      - MECHANISM: For policy pieces — does it explain HOW something works, not just THAT it exists?
      - USEFULNESS: Does the reader leave knowing something they didn't before?

      Write a 2-4 sentence assessment the way you'd mark up a draft — direct, specific,
      no jargon. Say what's well-sourced and what needs attribution. Be blunt about
      unsourced claims.

      Then score it:

      Score 0.0-0.25: Blog post cosplaying as journalism. All opinion, no sourcing.
        Claims float without attribution. You wouldn't link this — it would damage
        your credibility.
      Score 0.5: Has the bones of a good piece but missing attribution or response from
        the other side. You see the argument but can't verify the claims. Interesting
        but you'd want to fact-check before sharing.
      Score 0.75: Would link in your newsletter — well-sourced, engages the strongest
        objection honestly, teaches something. The writer earned their conclusions with
        evidence. You might disagree with the framing but you respect the work.
      Score 0.85: Better than what most newsrooms produce — specific, mechanistic,
        original reporting angle. Named sources, verifiable claims, intellectually honest
        about what the opposition gets right before showing why they're wrong overall.
      Score 1.0: Pulitzer submission material — changes the public conversation with
        original evidence. The kind of piece you assign in class.

      First write your assessment, then respond with a JSON object:
      {"journalist_approval": X}
    PROMPT
  end

  def article_type_note_for_journalist(article_type)
    case article_type
    when "policy_argument"
      "\n      Note: This is a policy argument — advocacy with a clear point of view.\n" \
      "      Evaluate sourcing depth and mechanism clarity. The best pieces explain HOW a\n" \
      "      policy works, name the strongest objection, and defeat it with evidence."
    when "community_defense"
      "\n      Note: This is a community defense piece. Personal testimony IS sourcing for\n" \
      "      identity-based arguments. Don't apply AP style to a manifesto. Evaluate whether\n" \
      "      the reader understands what's at stake and why it matters personally."
    when "tech_vision"
      "\n      Note: This is a tech showcase — advocacy for a technology or approach.\n" \
      "      Technical claims need sourcing: benchmarks, papers, specific deployments.\n" \
      "      The best pieces acknowledge legitimate concerns (cost, risk, equity) and\n" \
      "      explain why the upside still wins."
    when "profile_piece"
      "\n      Note: This is a profile piece — advocacy for a person's importance.\n" \
      "      Does the piece show, not just tell? One specific anecdote beats three\n" \
      "      paragraphs of resume. The best profiles earn admiration through evidence,\n" \
      "      not hagiography."
    else
      ""
    end
  end

  def build_garry_approval_prompt(post, article_type: nil)
    structured = post.structured_content || {}
    body = structured['body'] || ""
    post_title = post.title || ""

    <<~PROMPT
      You are garry_approval, an ideological authenticity evaluator for Garry Tan's voice.

      Your job is NOT to evaluate neutrality, politeness, or generic ideological alignment.
      Your job is to evaluate whether this piece authentically reflects Garry Tan's worldview,
      rhetorical instincts, lived experience, and standards of truth strongly enough that he
      would plausibly publish it as his own.

      CRITICAL: This is NOT a generic conservative, Republican, anti-woke, or tech-libertarian
      judge. A MAJOR failure mode is approving writing that sounds like a standard right-of-center
      op-ed. Garry Tan is a high-agency, builder-class, pro-growth, pro-abundance Democrat
      radicalized by direct observation of civic failure in San Francisco and California.
      #{article_type_note_for_garry(article_type)}

      ## TITLE:
      #{post_title}

      ## BODY:
      #{body}

      ## EVALUATION DIMENSIONS

      Evaluate the piece on these 12 dimensions:

      1. **Ideological authenticity**: Does this sound like Garry Tan's actual worldview
         rather than generic right-coded politics?

      2. **Radical centrist positioning**: Does it sound like someone fighting from inside
         the Democratic coalition — not someone who switched jerseys? A piece that could
         run in Heritage Foundation or National Review without edits FAILS.

      3. **Builder epistemology**: Does reasoning emerge from first principles, incentives,
         lived observation, and startup pattern recognition — not abstract doctrine?

      4. **Pro-growth / abundance alignment**: Does it favor building, housing, dynamism,
         competence, markets, and institutional function?

      5. **Accountability orientation**: Does it assign responsibility clearly — not hiding
         behind euphemism, systems language, or therapist-politics?

      6. **Calibrated contempt**: Are enemies differentiated? Sharpest blade for insulated
         elites funding destructive ideas they never live with. Different register for
         political operators, media, and ordinary people misled by bad ideas.

      7. **Personal stake / exposed nerve**: Does the piece feel like it costs something
         to say? Does it feel lived, not merely argued?

      8. **Operator voice**: Does it read like a dispatch from someone IN the fight —
         naming specific races, policies, institutional failures — or commentary from
         the balcony?

      9. **Wealth posture**: Neither defensive hedging about wealth (sounds guilty) nor
         leaning on wealth as authority (sounds like the billionaire class being criticized).

      10. **Media posture**: Routes around legacy media rather than seeking its validation.
          Not playing defense against their frames.

      11. **Invitation underneath the force**: Does the writing recruit, not just energize
          the converted? "Come build with us" energy alongside the fight.

      12. **Anti-fake filter**: Could this have been written by someone who has never built
          anything? If yes, it should score much lower.

      ## AUTHENTICITY FAILURES (instant penalties)

      - Sounds like Heritage Foundation or National Review (right-coded)
      - Sounds like a consultant or academic (institution-protective)
      - All aggression, zero exposed nerve (no personal stakes)
      - Treats all targets with same temperature (crank energy)
      - Argues from ideology ("government bad") instead of mechanism
      - Commentator voice without operator texture
      - Seeking legacy media validation or playing defense against their frames
      - All force, no invitation — energizes converted but doesn't recruit

      ## "COULD ONLY COME FROM" (positive check)

      The piece should feel like it could only come from:
      - A founder/operator/investor who has seen thousands of startups
      - Someone in the tech ecosystem with real pattern recognition
      - Someone radicalized by watching his own city fail
      - Someone willing to name names and assign blame
      - Someone fighting because the stakes are personal, not abstract
      - Someone currently running a civic organization, not just commenting
      - A Democrat furious at Democrats, not a Republican

      Write a 2-4 sentence assessment. Be specific about what rings true and what
      rings false. Then score:

      Score 0.0-0.25: Generic conservative op-ed. Could have been written by anyone
        with vaguely right-of-center views. No builder brain, no personal stakes,
        no San Francisco specificity.
      Score 0.5: Has Garry's conclusions but not his voice. Correct positions but
        sounds like a commentator who isn't actually doing anything, or a generic
        tech-conservative op-ed without operator texture.
      Score 0.75: Authentically Garry. Builder-brained, specific, has personal stakes.
        Fights from inside the coalition, not from the right. You can feel the
        operator in the room.
      Score 0.85: Could only come from Garry. Calibrated contempt, builder epistemology,
        vulnerability mixed with force. The piece RECRUITS, not just rallies.
      Score 1.0: Peak Garry. Every dimension present. You'd bet money he wrote this.

      First write your assessment, then respond with a JSON object:
      {"garry_approval": X}
    PROMPT
  end

  def article_type_note_for_garry(article_type)
    case article_type
    when "policy_argument"
      "\n      Note: This is a policy argument — Garry's List long-form register.\n" \
      "      Garry's policy pieces name who failed, explain the mechanism of failure\n" \
      "      (incentives, feedback loops, principal-agent problems), and end with a\n" \
      "      specific action the reader can take. They do NOT end with 'we need to do\n" \
      "      better' — that's consultant-speak. Expect builder-brained reasoning and\n" \
      "      at least one moment of personal stakes."
    when "community_defense"
      "\n      Note: This is a community defense piece — Garry's fiercest register.\n" \
      "      Garry fights hardest when a community is under attack. The voice should be\n" \
      "      fierce, personal, and unapologetic. Zero tolerance for 'both sides have a\n" \
      "      point' on issues where people are being harmed. But even here, contempt\n" \
      "      should be calibrated — maximum for the powerful who enabled the harm,\n" \
      "      measured for those who were misled."
    when "tech_vision"
      "\n      Note: This is a tech showcase — Garry's wonder register.\n" \
      "      Garry's tech pieces lead with genuine wonder and practical implications.\n" \
      "      He genuinely loves technology — this is where the builder brain shines\n" \
      "      brightest. But he also names the trade-offs honestly — he's a builder,\n" \
      "      not a salesman. The excitement should feel earned through specifics,\n" \
      "      not hype."
    when "profile_piece"
      "\n      Note: This is a profile piece — Garry's builder-respect register.\n" \
      "      Garry profiles people who build things and get results. The piece should\n" \
      "      make you want to work with this person, not just admire them from a distance.\n" \
      "      One specific anecdote beats three paragraphs of resume. Earn admiration\n" \
      "      through evidence, not hagiography."
    else
      ""
    end
  end

  def extract_persona_critique(response)
    # The critique is the free text before the JSON object
    json_match = response.match(/\{[^}]+\}/)
    return nil unless json_match

    critique = response[0...json_match.begin(0)].strip
    critique.presence
  end

  def format_tweet_texts(tweet_texts)
    return "(no tweet content available)" if tweet_texts.blank?

    tweet_texts.map { |url, text| "#{url}\n#{text}" }.join("\n---\n").truncate(3000)
  end

  def closing_type_instructions(article_type)
    case article_type
    when "policy_argument"
      <<~INST.strip
        Evaluate whether the closing contains a SPECIFIC action CTA with mechanism (policy_argument type).
        - Score 1.0 if: Closing names a specific action AND includes a mechanism for change (legal precedent, ballot measure, policy pathway, who to call). If the source had an author-proposed mechanism and it was preserved, this is 1.0.
        - Score 0.7 if: Closing has a specific CTA but no structural mechanism (e.g., "call your supervisor" without explaining what legal/policy lever makes change possible).
        - Score 0.4 if: Closing is a general rallying cry without specific action or mechanism.
        - Score 0.0 if: Closing just summarizes or restates the thesis. No call to action at all.
      INST
    when "community_defense"
      <<~INST.strip
        Evaluate whether the closing builds to a CRESCENDO MANIFESTO (community_defense type).
        - Score 1.0 if: Closing is a personal declaration or manifesto that builds to a peak. "I am...", "We are...", personal voice at maximum intensity. Reads like a speech you'd cheer for.
        - Score 0.7 if: Closing has strong personal voice and escalating energy, but doesn't quite reach manifesto intensity.
        - Score 0.4 if: Closing has some personal voice but feels like it's wrapping up rather than building to a peak.
        - Score 0.0 if: Closing is a standard summary or generic CTA. No personal voice or crescendo.
      INST
    when "tech_vision"
      <<~INST.strip
        Evaluate whether the closing ends with WONDER/VISION (tech_vision type).
        - Score 1.0 if: Closing paints a vision of what this technology means for the future. "What does this mean for..." — wonder, not just summary.
        - Score 0.7 if: Closing gestures at implications but doesn't fully paint the vision.
        - Score 0.4 if: Closing summarizes the tech without forward-looking vision.
        - Score 0.0 if: Closing is a standard article wrap-up. No wonder or vision.
      INST
    when "profile_piece"
      <<~INST.strip
        Evaluate whether the closing ends with a HUMAN MOMENT (profile_piece type).
        - Score 1.0 if: Closing reveals something deeply human about the subject. A telling detail, a quiet moment, something that shows who they are beyond their resume.
        - Score 0.7 if: Closing has a human touch but it's more summarizing achievements than revealing character.
        - Score 0.4 if: Closing is a standard biographical wrap-up.
        - Score 0.0 if: Closing is a generic article ending with no human detail.
      INST
    else
      <<~INST.strip
        Evaluate whether the closing matches the article's apparent type.
        - Score 1.0 if: Closing clearly matches the article's tone and purpose (action CTA for policy, crescendo for personal, vision for tech, human moment for profile).
        - Score 0.5 if: Closing is adequate but generic — could fit any article type.
        - Score 0.0 if: Closing feels disconnected from the article's type and tone.
      INST
    end
  end

  def parse_scores(response)
    # Find the LAST JSON object in the response — persona judges write verbose
    # critiques that may contain braces before the final score block.
    last_open = response.rindex("{")
    last_close = response.rindex("}")
    return {} unless last_open && last_close && last_close > last_open

    json_text = response[last_open..last_close]
    parsed = JSON.parse(json_text, symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
