# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# Evaluates generated X threads on voice, structure, and engagement potential.
#
# Uses Sonnet as the judge (evaluating Opus-generated threads).
#
# Criteria:
#   hook_quality        - First tweet catches attention
#   thread_coherence    - Tweets flow logically, build to CTA
#   voice_fidelity      - Sounds like Garry on X (punchy, direct, no slop)
#   engagement_potential - Would get engagement (controversial, specific, shareable)
#   no_ai_tells         - No AI vocabulary, no hashtags, sounds human
class XThreadJudge
  CRITERIA = {
    hook_quality: {
      description: "First tweet catches attention, makes a claim or introduces mystery",
      weight: 1.0
    },
    thread_coherence: {
      description: "Tweets flow logically, each adds a point, builds to CTA with article link",
      weight: 1.0
    },
    voice_fidelity: {
      description: "Sounds like Garry on X — punchy, direct, no AI tells, opinionated",
      weight: 1.0
    },
    engagement_potential: {
      description: "Would get engagement — controversial, specific, shareable",
      weight: 0.8
    },
    no_ai_tells: {
      description: "No AI vocabulary, no hashtags, no corporate marketing language, sounds human",
      weight: 1.0
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    hook_quality: 0.6,
    thread_coherence: 0.7,
    voice_fidelity: 0.6,
    engagement_potential: 0.5,
    no_ai_tells: 0.7
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @adapter = AnthropicAdapter.new(model: model)
  end

  def evaluate(thread_tweets, post_context, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    prompt = build_prompt(thread_tweets, post_context)
    response = call_judge(prompt)
    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      threshold = thresholds[criterion]
      next unless threshold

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
      raw_response: response
    }
  end

  private

  def build_prompt(thread_tweets, post_context)
    tweet_text = thread_tweets.map.with_index { |t, i|
      "Tweet #{i + 1}: #{t["text"]}"
    }.join("\n")

    <<~PROMPT
      You are evaluating an X/Twitter thread designed to promote a Garry's List article.
      Score each criterion 0.0 to 1.0.

      ## Article Context
      Title: #{post_context[:title]}
      TLDR: #{post_context[:tldr]}

      ## Thread to Evaluate
      #{tweet_text}

      ## Scoring Criteria

      **1. hook_quality** (0.0-1.0):
      Does the first tweet catch attention? Does it make a bold claim, introduce mystery, or stop scrolling?
      - 1.0: Impossible to scroll past. Bold claim, shocking number, or irresistible mystery.
      - 0.7: Strong hook, would get most people to pause.
      - 0.5: Decent but could be punchier.
      - 0.3: Generic or boring opener.
      - 0.0: Reads like a press release.

      **2. thread_coherence** (0.0-1.0):
      Do the tweets flow logically? Does each add a new dimension? Does it build to a CTA?
      - 1.0: Perfect flow. Each tweet is quotable alone AND advances the argument. Clear CTA at the end.
      - 0.7: Good flow with minor weak spots.
      - 0.5: Mostly coherent but some tweets feel out of place.
      - 0.3: Jumpy or repetitive.
      - 0.0: No logical flow.

      **3. voice_fidelity** (0.0-1.0):
      Does this sound like @garrytan on X? Punchy, direct, opinionated, first-person OK.
      - 1.0: Indistinguishable from Garry's actual tweets. Short sentences, specific, hot takes.
      - 0.7: Mostly right voice with occasional formality.
      - 0.5: Generic tech/VC voice, not distinctly Garry.
      - 0.3: Sounds like a content marketer or PR team.
      - 0.0: Sounds like ChatGPT wrote it.

      **4. engagement_potential** (0.0-1.0):
      Would this thread get engagement (likes, quotes, replies)?
      - 1.0: Would go viral. Controversial + specific + shareable.
      - 0.7: Would get solid engagement in tech/policy circles.
      - 0.5: Would get some engagement but nothing special.
      - 0.3: Informative but boring — no reason to engage.
      - 0.0: Would be ignored.

      **5. no_ai_tells** (0.0-1.0):
      Does it avoid AI vocabulary and sound human?
      AI tells: leverage, landscape, tapestry, delve, navigate, in today's world, it's worth noting, crucial, foster, nuanced, comprehensive, hashtags (#anything).
      - 1.0: Zero AI tells. Reads like a human wrote it quickly and with conviction.
      - 0.7: Mostly clean, 1-2 borderline phrases.
      - 0.5: Several AI-ish phrases but still readable.
      - 0.3: Obviously AI-generated.
      - 0.0: AI slop from top to bottom.

      Respond with ONLY a JSON object (no explanation, no markdown):
      {"hook_quality": X, "thread_coherence": X, "voice_fidelity": X, "engagement_potential": X, "no_ai_tells": X}
    PROMPT
  end

  def call_judge(prompt)
    EvalLogger.llm_start("XThreadJudge") if defined?(EvalLogger) && EvalLogger.respond_to?(:llm_start)

    response = @adapter.chat(
      messages: [{ role: "user", content: prompt }],
      system: "You are a social media expert who evaluates X/Twitter threads. Return only JSON scores.",
      max_tokens: 200
    )
    if defined?(EvalCostTracker) && response[:metadata]
      EvalCostTracker.record(@model, response[:metadata][:input_tokens], response[:metadata][:output_tokens])
    end

    result = response[:content]

    if defined?(EvalLogger) && EvalLogger.respond_to?(:llm_complete)
      EvalLogger.llm_complete("XThreadJudge", duration_s: 0)
    end

    result
  end

  def parse_scores(response)
    json_match = response.match(/\{[^}]+\}/m)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
