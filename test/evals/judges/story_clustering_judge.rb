# frozen_string_literal: true

# StoryClusteringJudge uses LLM-as-judge to evaluate story clustering output
# Evaluates title specificity, TLDR sharpness, clustering coherence, and admin-edit respect
class StoryClusteringJudge
  MODEL = "claude-sonnet-4-20250514"

  CRITERIA = {
    title_specificity: {
      description: "Story titles are specific developing narratives, not broad topics. 'SFUSD Is Failing 30,000 Kids' not 'Education Issues'. 'Matt Mahan's Governor Campaign' not 'California Politics'.",
      weight: 0.25
    },
    tldr_sharpness: {
      description: "TLDRs are sharp, direct, name specific harms/failures/people. No both-sides-ism, no hedging. 2-3 sentences max.",
      weight: 0.25
    },
    clustering_coherence: {
      description: "Posts within each story actually belong together as part of the same developing narrative. Not just loosely related by topic.",
      weight: 0.25
    },
    admin_edit_respect: {
      description: "Admin-edited stories (marked with [ADMIN EDITED]) are preserved with their exact title and TLDR unchanged in the output.",
      weight: 0.25
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    title_specificity: 0.7,
    tldr_sharpness: 0.6,
    clustering_coherence: 0.7,
    admin_edit_respect: 0.9
  }.freeze

  def initialize(model: MODEL)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate clustering output against quality criteria
  # @param clustering_result [Array<Hash>] The stories returned by clustering
  # @param post_context [String] The posts that were clustered
  # @param admin_stories [Array<Hash>] Admin-edited stories with original title/tldr
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(clustering_result, post_context, admin_stories: [], criteria: {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    prompt = build_evaluation_prompt(clustering_result, post_context, admin_stories)

    EvalLogger.llm_start("StoryClusteringJudge") if defined?(EvalLogger) && EvalLogger.enabled?
    EvalLogger.llm_input(system: "Story clustering judge", messages: [{ role: :user, content: prompt }]) if defined?(EvalLogger) && EvalLogger.enabled?

    response = call_judge(prompt)

    EvalLogger.llm_output(response) if defined?(EvalLogger) && EvalLogger.enabled?
    EvalLogger.llm_complete("StoryClusteringJudge") if defined?(EvalLogger) && EvalLogger.enabled?

    scores = parse_scores(response)

    # Skip admin_edit_respect if no admin stories
    applicable = CRITERIA.keys.dup
    applicable.delete(:admin_edit_respect) if admin_stories.empty?

    failures = []
    scores.each do |criterion, score|
      next unless applicable.include?(criterion)

      threshold = thresholds[criterion] || 0.5
      if score < threshold
        failures << {
          type: :quality_check,
          criterion: criterion,
          score: score,
          threshold: threshold,
          description: CRITERIA[criterion][:description]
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

  def build_evaluation_prompt(clustering_result, post_context, admin_stories)
    stories_text = clustering_result.map do |story|
      "- Story: \"#{story[:title] || story['title']}\"\n  TLDR: #{story[:tldr] || story['tldr']}\n  Post IDs: #{(story[:post_ids] || story['post_ids'])&.join(', ')}"
    end.join("\n")

    admin_text = if admin_stories.any?
      "\n\n## Admin-Edited Stories (should be preserved exactly)\n\n" +
      admin_stories.map { |s| "- \"#{s[:title]}\" — TLDR: #{s[:tldr]}" }.join("\n")
    else
      ""
    end

    <<~PROMPT
      You are evaluating the quality of an AI story clustering system's output.

      ## Posts That Were Clustered

      #{post_context}

      ## Clustering Output

      #{stories_text}
      #{admin_text}

      ## Evaluation Criteria

      Score each criterion from 0.0 to 1.0:

      1. **title_specificity** (#{CRITERIA[:title_specificity][:description]})
      2. **tldr_sharpness** (#{CRITERIA[:tldr_sharpness][:description]})
      3. **clustering_coherence** (#{CRITERIA[:clustering_coherence][:description]})
      #{admin_stories.any? ? "4. **admin_edit_respect** (#{CRITERIA[:admin_edit_respect][:description]})" : ""}

      Respond with ONLY a JSON object like:
      {"title_specificity": 0.8, "tldr_sharpness": 0.7, "clustering_coherence": 0.9#{admin_stories.any? ? ', "admin_edit_respect": 1.0' : ''}}
    PROMPT
  end

  def call_judge(prompt, model: @model, max_tokens: 1000)
    response = @client.messages(
      model: model,
      max_tokens: max_tokens,
      messages: [{ role: "user", content: prompt }]
    )

    response.dig("content", 0, "text") || ""
  end

  def parse_scores(response)
    # Extract JSON from response (may have surrounding text)
    json_match = response.match(/\{[^}]+\}/)
    return {} unless json_match

    parsed = JSON.parse(json_match[0])
    parsed.transform_keys(&:to_sym).transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
