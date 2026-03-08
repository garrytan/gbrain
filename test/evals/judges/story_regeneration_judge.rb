# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# StoryRegenerationJudge uses LLM-as-judge to evaluate story regeneration output
# Focuses on commentary quality: narrative threading, specificity, and voice
class StoryRegenerationJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    narrative_thread: {
      description: "Each post's commentary references what came before/after, creating a sense of SEQUENCE and progression. The reader feels events building, not a list of disconnected summaries. Commentaries use temporal connectors ('two weeks later', 'this was before', 'the fallout was immediate').",
      weight: 0.30
    },
    specificity: {
      description: "Commentaries name specific people, votes, dollar amounts, dates, and actions. 'The Board voted 7-4 to block the project' not 'the project faced opposition'. No vague corporate language.",
      weight: 0.25
    },
    arc_positioning: {
      description: "Each commentary signals where it sits in the story arc — inciting incident, escalation, turning point, or fallout. A reader should feel the SHAPE of the story just from reading the commentaries in sequence.",
      weight: 0.20
    },
    vox_voice: {
      description: "Fact-first, no clever openers. PENALIZE commentaries that start with meta-framing like 'The data confirms the thesis', 'Here's where it gets interesting', 'Enter the lawsuit', 'The opening salvo', 'This is where it all began'. Commentaries should start with the actual fact. Written pointed and accessible. Uses bold for emphasis. 200-500 chars each.",
      weight: 0.15
    },
    title_quality: {
      description: "Story title represents the developing TREND across all posts, NOT restated from any single article's headline. The title should pose a tension, name a pattern, or frame a question. Penalize titles that match or closely paraphrase any individual article's headline.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    narrative_thread: 0.6,
    specificity: 0.6,
    arc_positioning: 0.5,
    vox_voice: 0.5,
    title_quality: 0.6
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate regeneration output against quality criteria
  # @param story_output [Hash] { title:, tldr:, post_commentaries: [{post_id:, title:, commentary:}] }
  # @param post_context [String] The posts that were in the story
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, critique:, raw_response: }
  def evaluate(story_output, post_context, criteria: {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    prompt = build_evaluation_prompt(story_output, post_context)

    EvalLogger.llm_start("StoryRegenerationJudge") if defined?(EvalLogger) && EvalLogger.enabled?
    EvalLogger.llm_input(system: "Story regeneration judge", messages: [{ role: :user, content: prompt }]) if defined?(EvalLogger) && EvalLogger.enabled?

    response = call_judge(prompt)

    EvalLogger.llm_output({ content: response }) if defined?(EvalLogger) && EvalLogger.enabled?
    EvalLogger.llm_complete("StoryRegenerationJudge") if defined?(EvalLogger) && EvalLogger.enabled?

    scores, critique = parse_response(response)

    failures = []
    scores.each do |criterion, score|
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
      critique: critique,
      raw_response: response
    }
  end

  private

  def build_evaluation_prompt(story_output, post_context)
    commentaries_text = (story_output[:post_commentaries] || []).map do |pc|
      "- Post: \"#{pc[:title]}\"\n  Commentary: #{pc[:commentary]}"
    end.join("\n\n")

    <<~PROMPT
      You are evaluating the quality of AI-generated story commentary for a civic news platform.

      The commentary appears on a "story page" — a collection of related articles about a developing narrative (like Vox's "card stacks"). Each article has a card, and next to each card is commentary explaining how that article fits the overall narrative. The page displays posts NEWEST FIRST (most recent at top).

      ## Story

      Title: "#{story_output[:title]}"
      TLDR: #{story_output[:tldr]}

      ## Posts (chronological order, oldest first)

      #{post_context}

      ## Generated Commentaries (this is what you're judging)

      #{commentaries_text}

      ## Evaluation

      Score each criterion from 0.0 to 1.0. Before scoring, write a 2-4 sentence CRITIQUE explaining what works and what doesn't, like an editor giving feedback.

      Criteria:

      1. **narrative_thread** (weight: 30%): #{CRITERIA[:narrative_thread][:description]}
         Score 0.0 if commentaries are isolated summaries. Score 0.5 if some threading exists. Score 0.8+ if a reader could reconstruct the timeline just from the commentaries.

      2. **specificity** (weight: 25%): #{CRITERIA[:specificity][:description]}
         Score 0.0 if vague corporate language. Score 0.5 if some specifics. Score 0.8+ if every commentary has concrete facts.

      3. **arc_positioning** (weight: 20%): #{CRITERIA[:arc_positioning][:description]}
         Score 0.0 if no sense of where each post fits. Score 0.5 if some posts are positioned. Score 0.8+ if the full story arc is clear.

      4. **vox_voice** (weight: 15%): #{CRITERIA[:vox_voice][:description]}
         Score 0.0 if commentaries use clever meta-openers ("The data confirms the thesis", "Enter the lawsuit", "Here's where it gets interesting"). Score 0.5 if mostly fact-first but occasional framing devices. Score 0.8+ if every commentary leads with the actual fact, no throat-clearing.

      5. **title_quality** (weight: 10%): #{CRITERIA[:title_quality][:description]}
         Score 0.0 if the title restates one article's headline. Score 0.5 if it's somewhat original but generic. Score 0.8+ if it captures the developing trend across all posts.

      Respond in this exact format:
      CRITIQUE: [your 2-4 sentence editorial critique]
      SCORES: {"narrative_thread": 0.X, "specificity": 0.X, "arc_positioning": 0.X, "vox_voice": 0.X, "title_quality": 0.X}
    PROMPT
  end

  def call_judge(prompt, model: @model, max_tokens: 1000)
    response = @client.messages.create(
      model: model,
      max_tokens: max_tokens,
      messages: [{ role: "user", content: prompt }]
    )
    EvalCostTracker.record(model, response.usage.input_tokens, response.usage.output_tokens) if defined?(EvalCostTracker)

    response.content&.first&.text || ""
  end

  def parse_response(response)
    # Extract critique
    critique_match = response.match(/CRITIQUE:\s*(.+?)(?=\nSCORES:)/m)
    critique = critique_match ? critique_match[1].strip : nil

    # Extract JSON scores
    json_match = response.match(/\{[^}]+\}/)
    scores = if json_match
      parsed = JSON.parse(json_match[0])
      parsed.transform_keys(&:to_sym).transform_values(&:to_f)
    else
      {}
    end

    [scores, critique]
  rescue JSON::ParserError
    [{}, nil]
  end
end
