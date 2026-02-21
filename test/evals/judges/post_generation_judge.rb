# frozen_string_literal: true

# PostGenerationJudge uses LLM-as-judge to evaluate generated blog posts
# Evaluates subjective quality dimensions like voice fidelity, embed usage, and attribution
class PostGenerationJudge
  MODEL = AnthropicAdapter::MODEL_SONNET
  PG_MODEL = AnthropicAdapter::MODEL_OPUS

  CRITERIA = {
    no_embed_repetition: {
      description: "Text around {{tweet:URL}} embeds does NOT repeat the tweet content. The embed shows the full tweet, so surrounding text should add context/analysis, not echo it.",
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
      description: "Writing flows with plain, rhythmic prose. Simple words in cadenced structures. Ideas leap into your head and you barely notice the words. No halting air-quote fragments, no straining for cleverness, no stilted constructions.",
      weight: 0.10
    },
    pg_approval: {
      description: "Would Paul Graham say this, write it, or approve of it? Evaluates clarity, insight density, and whether the prose disappears behind the thinking.",
      weight: 0.15
    },
    no_self_quoting: {
      description: "The author (Garry Tan / @garrytan) is NEVER quoted in blockquotes or excerpt pullquotes. Blockquotes and excerpt cutouts are for external voices only — never the byline author.",
      weight: 0.10
    },
    concept_richness: {
      description: "Article explores multiple distinct concepts, connections, or examples rather than just restating a single idea. A rich article has 2-3+ distinct ideas the reader wouldn't get from reading the source alone.",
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
    no_self_quoting: 0.9,
    concept_richness: 0.5
  }.freeze

  def initialize(model: MODEL)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate a generated post against quality criteria
  # @param post [Post] The generated post object
  # @param source_context [String, Hash] The source content — either a prompt string (legacy)
  #   or a hash with { prompt:, linked_articles:, tweet_texts: }
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(post, source_context, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    # Duck-type: accept string (legacy) or hash (new)
    prompt_text = source_context.is_a?(Hash) ? source_context[:prompt] : source_context
    tweet_texts = source_context.is_a?(Hash) ? (source_context[:tweet_texts] || {}) : {}

    # Detect which criteria are applicable based on content
    applicable_criteria = determine_applicable_criteria(prompt_text)

    # Sonnet judges the 12 structural/voice criteria
    prompt = build_evaluation_prompt(post, prompt_text, tweet_texts: tweet_texts)
    response = call_judge(prompt)
    scores = parse_scores(response)

    # Opus judges pg_approval separately (higher quality critique)
    pg_critique = nil
    if applicable_criteria.include?(:pg_approval)
      pg_prompt = build_pg_prompt(post)
      pg_response = call_judge(pg_prompt, model: PG_MODEL, max_tokens: 1500)
      pg_scores = parse_scores(pg_response)
      scores[:pg_approval] = pg_scores[:pg_approval] if pg_scores[:pg_approval]
      pg_critique = extract_pg_critique(pg_response)
    end

    failures = []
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
      pg_critique: pg_critique
    }
  end

  private

  def determine_applicable_criteria(source_context, post = nil)
    applicable = CRITERIA.keys.dup

    # Skip uses_article_facts and attribution_accuracy if no linked article content is present
    # Check for the "## Linked Article Content" section and see if it has real content
    article_section = source_context[/## Linked Article Content\s+(.*?)(?=## Available)/m, 1] || ""

    # If article section just says "No linked articles found." or is very short, skip article-related criteria
    if article_section.strip == "No linked articles found." || article_section.strip.length < 100
      applicable.delete(:uses_article_facts)
      applicable.delete(:attribution_accuracy)
    end

    # Skip caption_quality if no image content is available
    # Check for "## Available Images" section in source context
    images_section = source_context[/## Available Images\s+(.*?)(?=##|\z)/m, 1] || ""
    if images_section.strip == "No images available." || images_section.strip.length < 50
      applicable.delete(:caption_quality)
    end

    # Skip sounds_like_garry_usage if post has no sounds_like_garry elements in outline
    if post
      outline = post.outline || {}
      sounds_like_garry = outline["sounds_like_garry"]
      if sounds_like_garry.blank? || (sounds_like_garry.is_a?(Array) && sounds_like_garry.empty?)
        applicable.delete(:sounds_like_garry_usage)
      end
    end

    applicable
  end

  def build_evaluation_prompt(post, source_context, tweet_texts: {})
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
    slg_summary = sounds_like_garry.map do |elem|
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
      For each {{tweet:URL}} embed, look up the URL in TWEET CONTENT to see the tweet text.
      Then check what the SURROUNDING TEXT (paragraph before/after) does with that content.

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

      **11. excerpt_speaker_attribution** (0.0-1.0):
      - Find each {{excerpt:ID|text}} or {{excerpt:ID|text|speaker}} in the body
      - If the excerpt is a direct quote from a NAMED PERSON in the article (not the article writer), the speaker field MUST be present
      - Score 1.0 if: All person-quotes have speaker fields, article-writer passages don't
      - Score 0.7 if: Most but not all person-quotes have speaker fields
      - Score 0.3 if: Speaker field is never used even when quoting named people
      - Score 0.0 if: Speaker field misattributes quotes
      - If no excerpts exist, score 1.0

      **12. plain_rhetoric** (0.0-1.0):
      Evaluate whether the prose uses ordinary words and simple sentences arranged with rhythm,
      or halts and strains with complicated constructions.

      The test: do the ideas leap into your head, barely noticing the words? Or do the words
      call attention to themselves?

      Look for these GOOD signs (score higher):
      - Ordinary words and simple sentences — nothing fancy, nothing clever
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

      Respond with ONLY a JSON object:
      {"no_embed_repetition": X, "uses_article_facts": X, "attribution_accuracy": X, "voice_fidelity": X, "valid_structure": X, "caption_quality": X, "no_ai_tells": X, "sounds_like_garry_usage": X, "builds_to_crescendo": X, "no_vague_attributions": X, "excerpt_speaker_attribution": X, "plain_rhetoric": X, "no_self_quoting": X, "concept_richness": X}
    PROMPT
  end

  def call_judge(prompt, model: @model, max_tokens: 500)
    response = @client.messages.create(
      model: model,
      max_tokens: max_tokens,
      messages: [{ role: "user", content: prompt }]
    )

    response.content.first.text
  rescue => e
    Rails.logger.error("PostGenerationJudge API error (#{model}): #{e.message}")
    "{}"
  end

  def build_pg_prompt(post)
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

  def extract_pg_critique(response)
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

  def parse_scores(response)
    # Extract JSON from response
    json_match = response.match(/\{[^}]+\}/)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
