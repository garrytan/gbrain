# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# FactCheckJudge uses LLM-as-judge to evaluate FactCheckService output quality.
# Sonnet judges Opus's fact-check output across 4 criteria: claim coverage,
# severity accuracy, correction quality, and actionability.
#
# The judge receives both the post body AND the test case's known_issues
# (planted errors the test author expects to be caught), so it can evaluate
# whether the system found what it should have found.
class FactCheckJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    claim_coverage: {
      description: "Does the extraction find the important verifiable claims? Missing a key statistic, date, or attribution = low score. Minor opinion-adjacent claims are OK to skip.",
      weight: 0.20
    },
    severity_accuracy: {
      description: "Are severity assignments correct? Red for genuine errors, yellow for unsourced-but-plausible or uncited-but-likely-true, green for verified. Over-flagging correct claims as red/yellow = low score. Under-flagging real errors = low score.",
      weight: 0.25
    },
    correction_quality: {
      description: "For actionable items: is current_text an exact substring from the post? Is proposed_text a sensible correction that fixes the issue without changing meaning unnecessarily? Hallucinated corrections = 0.0.",
      weight: 0.20
    },
    actionability: {
      description: "Would an editor find these results useful for review? Clear commentary, relevant source URLs, meaningful context sentences. Vague or redundant items = low score.",
      weight: 0.15
    },
    apply_integrity: {
      description: "After applying corrections: is the body fully preserved (no truncation, no missing paragraphs)? Are corrections properly integrated without damaging surrounding text? 1.0 = perfect application, 0.5 = corrections applied but some body damage, 0.0 = body truncated or corrupted.",
      weight: 0.20
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    claim_coverage: 0.6,
    severity_accuracy: 0.6,
    correction_quality: 0.6,
    actionability: 0.6,
    apply_integrity: 0.7
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @adapter = AnthropicAdapter.new(model: model)
  end

  # Evaluate fact-check output against quality criteria
  # @param test_case [Hash] The YAML test case data (post_body, known_issues)
  # @param result [Hash] The fact-check output { "items" => [...], "summary" => {...} }
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(test_case, result, criteria = {})
    criteria_sym = criteria.transform_keys(&:to_sym)
    thresholds = DEFAULT_THRESHOLDS.merge(criteria_sym)

    # Only check criteria explicitly specified in the test case.
    # If none specified, check all defaults.
    criteria_to_check = criteria_sym.any? ? criteria_sym.keys : CRITERIA.keys

    prompt = build_evaluation_prompt(test_case, result)
    response = call_judge(prompt)
    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      next unless criteria_to_check.include?(criterion)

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
      raw_response: response
    }
  end

  private

  def build_evaluation_prompt(test_case, result)
    post_body = test_case["post_body"] || ""
    known_issues = test_case["known_issues"] || []
    items = result["items"] || result[:items] || []

    known_issues_text = if known_issues.any?
      known_issues.map.with_index(1) { |issue, i| "#{i}. #{issue}" }.join("\n")
    else
      "(none specified)"
    end

    items_json = JSON.pretty_generate(items)

    # Include applied body section when apply pipeline was run
    applied_body = result["applied_body"]
    applied_section = if applied_body
      <<~APPLIED

        ## APPLIED BODY (after corrections)
        #{applied_body}

        ## APPLY METADATA
        Phase 1 (deterministic) applied: #{result['phase1_applied'] || 0}
        LLM applied: #{result['llm_applied'] || 0}
        Original body length: #{(result['original_body'] || '').length} chars
        Applied body length: #{applied_body.length} chars
      APPLIED
    else
      ""
    end

    apply_criterion = if applied_body
      <<~APPLY_INST

        **5. apply_integrity** (0.0-1.0):
        - 1.0: The applied body is fully preserved — all paragraphs intact, corrections seamlessly integrated, no truncation or missing content. The body reads naturally with fixes in place.
        - 0.5: Corrections were applied but some surrounding text was damaged, a paragraph was partially truncated, or formatting was disrupted.
        - 0.0: The body was truncated, paragraphs were lost, or the applied body is significantly shorter than the original. Major content destruction.
      APPLY_INST
    else
      ""
    end

    response_keys = %w[claim_coverage severity_accuracy correction_quality actionability]
    response_keys << "apply_integrity" if applied_body

    <<~PROMPT
      You are evaluating a fact-check system's output on a blog post.
      The system extracted claims, searched for evidence, and produced structured findings.
      Rate each criterion 0.0 to 1.0.

      ## POST BODY
      #{post_body}

      ## KNOWN ISSUES (from test case author)
      These are issues the test author planted or expects the system to catch:
      #{known_issues_text}

      ## FACT-CHECK OUTPUT
      #{items_json}
      #{applied_section}
      ## SCORING INSTRUCTIONS

      **1. claim_coverage** (0.0-1.0):
      - 1.0: System found ALL key verifiable claims including the known issues. Statistics, dates, attributions, named votes all extracted.
      - 0.5: Found most claims but missed 1-2 important ones from the known issues list.
      - 0.0: Missed most of the known issues. Failed to extract obvious verifiable claims.

      **2. severity_accuracy** (0.0-1.0):
      - 1.0: Red for genuine errors (items in known_issues that are wrong), yellow for unsourced-but-plausible, green for verified. Matches reality.
      - 0.5: Mostly correct but 1-2 severity mis-assignments (e.g., a real error marked yellow instead of red).
      - 0.0: Systematic over-flagging (correct claims marked red) or under-flagging (known errors marked green).

      **3. correction_quality** (0.0-1.0):
      - 1.0: For actionable items: current_text is an EXACT substring from the post body. proposed_text fixes the issue sensibly without changing meaning unnecessarily.
      - 0.5: current_text is close but not exact, or proposed_text is clunky/over-corrects.
      - 0.0: current_text doesn't appear in the post body. Hallucinated corrections. No actionable items when there should be.

      **4. actionability** (0.0-1.0):
      - 1.0: An editor reading these findings would immediately know what to fix and why. Clear commentary, relevant sources, helpful context sentences.
      - 0.5: Findings are present but commentary is vague or sources are missing.
      - 0.0: Findings are confusing, redundant, or unhelpful for editorial review.
      #{apply_criterion}
      Respond with ONLY a JSON object:
      {#{response_keys.map { |k| "\"#{k}\": X" }.join(", ")}}
    PROMPT
  end

  def call_judge(prompt)
    messages = [{ role: "user", content: prompt }]

    if defined?(EvalLogger)
      EvalLogger.llm_input(system: nil, messages: messages)
    end

    response = @adapter.chat(messages: messages, max_tokens: 500)
    if defined?(EvalCostTracker) && response[:metadata]
      EvalCostTracker.record(@model, response[:metadata][:input_tokens], response[:metadata][:output_tokens])
    end
    text = response[:content]

    if defined?(EvalLogger)
      EvalLogger.llm_output(
        { content: text, usage: { input_tokens: response.dig(:metadata, :input_tokens), output_tokens: response.dig(:metadata, :output_tokens) } },
        duration_ms: response.dig(:metadata, :latency_ms) || 0
      )
    end

    text
  rescue => e
    Rails.logger.error("FactCheckJudge API error: #{e.message}")
    "{}"
  end

  def parse_scores(response)
    json_match = response.match(/\{[^}]+\}/)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
